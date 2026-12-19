/**
 * Livy Session Manager: owns session lifecycle (start, reuse, reattach)
 * against the workspace resolved by Target Config, serializes executions
 * on a session instead of racing them, and supports cancellation.
 *
 * Failure classes are deliberately distinct:
 *  - infra failures (capacity paused, permissions) → LivyError with an
 *    actionable message;
 *  - mid-execution session expiry → LivyError (kind 'session-expired');
 *  - a cell's own runtime error → NOT an error here: returned as a normal
 *    result with `status: 'error'` so it renders as the notebook's own
 *    traceback, exactly as the portal shows it.
 */

import { HC_MAX_REPLS, NETWORK_OUTAGE_GRACE_MS } from "./constants";
import { AuthError, FabricApiError, LivyError } from "./errors";
import {
  ExecutionDiagnostics,
  executionFailureOutcome,
  type ExecutionOutcome,
  type StatementRole,
} from "./executionDiagnostics";
import { type ApiClientLogger, isNetworkFailure } from "./fabricApiClient";
import {
  livyBase,
  livyId,
  ordinaryDetailLimit,
  verifyLinks,
  type LinkedSession,
  type SessionLink,
} from "./livyCatalog";
export {
  livyId,
  listLivySessions,
  type LivySessionSummary,
} from "./livyCatalog";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { CancelToken, IFabricApiClient } from "./types";

export interface LivyTarget {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly lakehouseId: string;
  /** Fabric Environment (libraries, Spark settings); starter pool if absent. */
  readonly environmentId?: string;
  readonly sessionScope?: string;
}

/**
 * `isolated`: one standard Livy session per notebook (and one for files).
 * `highConcurrency`: one Fabric high-concurrency REPL per notebook, packed
 * into a shared Livy session per host through a `sessionTag`.
 */
export type SessionMode = "isolated" | "highConcurrency";

/** A local observation, never a request to start or reattach compute. */
export interface SessionSnapshot {
  readonly mode: SessionMode;
  readonly state: string;
  readonly livySessionId?: string;
  readonly hcId?: string;
  readonly replId?: string;
  readonly replacing: boolean;
  readonly generation: number;
}

/** A target with the session mode resolved once per public operation. */
interface SessionTarget extends LivyTarget {
  readonly mode: SessionMode;
  readonly accountKey?: string;
}

export interface LivyStatementResult {
  readonly status: "ok" | "error" | "cancelled";
  /** MIME bundle on success, e.g. { 'text/plain': '42' }. */
  readonly data?: Record<string, unknown>;
  /** Populated when the cell itself raised: portal-style traceback. */
  readonly errorName?: string;
  readonly errorValue?: string;
  readonly traceback?: string[];
  /** Static guidance for a narrowly recognized runtime-context failure. */
  readonly hint?: string;
  readonly setupFailed?: boolean;
}

export interface LivySessionSetup {
  readonly key: string;
  readonly requiresFreshSession?: boolean;
  readonly createStatements: () => AsyncIterable<{
    code: string;
    kind: string;
  }>;
}

export interface ILivySessionManager {
  snapshot(target: LivyTarget, mode?: SessionMode): SessionSnapshot;
  onDidChangeSession(listener: () => void): { dispose(): void };
  /** `mode` overrides the configured mode, e.g. to find the previous one's. */
  hasSession(target: LivyTarget, mode?: SessionMode): boolean;
  execute(
    target: LivyTarget,
    code: string,
    kind: string,
    token: CancelToken,
    diagnostics?: ExecutionDiagnostics,
    role?: StatementRole,
    setup?: LivySessionSetup,
  ): Promise<LivyStatementResult>;
  /** Starts (or reattaches to) the session now, e.g. right after a restart. */
  startSession(target: LivyTarget, token: CancelToken): Promise<void>;
  /**
   * Replaces the target's session. A high-concurrency REPL is acquired
   * before the old one is deleted, so the shared Livy session survives.
   */
  restartSession(target: LivyTarget, token: CancelToken): Promise<void>;
  stopSession(target: LivyTarget, mode?: SessionMode): Promise<void>;
  forgetLocal(target: LivyTarget, mode: SessionMode): void;
  /** Stops a session by its Livy ID (e.g. an orphan from the session list). */
  stopSessionById(
    target: LivyTarget,
    livyId: string,
    mode?: SessionMode,
  ): Promise<void>;
  dispose(): Promise<void>;
}

/** Persists session IDs across VS Code reloads (backed by workspaceState). */
export interface SessionStore {
  keys?(): Iterable<string>;
  get(key: string): string | undefined;
  set(key: string, value: string | undefined): void;
}

/**
 * Fabric's Livy returns session IDs as GUID strings (open-source Livy uses
 * numbers); statement IDs are numbers. Both are only ever used in paths,
 * so they are normalized to strings with `livyId`.
 */
type RawLivyId = string | number;

interface LivySessionInfo {
  id?: RawLivyId;
  state: string;
  /** Livy's own diagnostics; Fabric fills these when a session dies. */
  log?: unknown;
  errorInfo?: unknown;
  livyInfo?: unknown;
}

interface LivyStatement {
  id?: RawLivyId;
  state: string;
  output?: {
    status?: string;
    data?: Record<string, unknown>;
    ename?: string;
    evalue?: string;
    traceback?: string[];
  };
}

const SESSION_READY_STATES = new Set(["idle", "busy", "running"]);
const SESSION_DEAD_STATES = new Set([
  "error",
  "dead",
  "killed",
  "success",
  "shutting_down",
]);
const STATEMENT_FINAL_STATES = new Set(["available", "error", "cancelled"]);

/** A Fabric high-concurrency session: one REPL in a shared Livy session. */
interface HcSessionInfo {
  id?: RawLivyId;
  state?: string;
  /** The underlying Livy session; absent until the REPL is ready. */
  sessionId?: RawLivyId | null;
  replId?: RawLivyId | null;
  fabricSessionStateInfo?: { state?: string; errorMessage?: string | null };
}

const HC_STARTING_STATES = new Set([
  "NotStarted",
  "AcquiringHighConcurrencySession",
]);
const HC_DEAD_STATES = new Set(["Dead", "Killed", "Failed", "Deleting"]);

export interface LivySessionManagerOptions {
  /** Separate GET-only client that never prompts or falls back to interactive access. */
  readonly pollingClient?: IFabricApiClient;
  readonly activeTenant?: () => string | undefined;
  readonly remoteModules?: () => boolean;
  /** Workspace-backed stores must never fall back to legacy, accountless keys. */
  readonly requireAccount?: boolean;
  readonly logger?: ApiClientLogger;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly sessionStartTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Code run once on every session this manager starts or reattaches to,
   * before any other statement (e.g. defining `display()`). A failing
   * bootstrap does not fail the user's statement.
   */
  readonly bootstrap?: { readonly code: string; readonly kind: string };
  /** The configured session mode, read once per operation (default isolated). */
  readonly sessionMode?: () => SessionMode;
}

interface Observation {
  readonly target: SessionTarget;
  readonly generation: number;
  readonly state: string;
  readonly livySessionId?: string;
  readonly replId?: string;
}

function sameHost(a: LivyTarget, b: LivyTarget): boolean {
  return (
    a.tenantId.toLowerCase() === b.tenantId.toLowerCase() &&
    a.workspaceId.toLowerCase() === b.workspaceId.toLowerCase() &&
    a.lakehouseId.toLowerCase() === b.lakehouseId.toLowerCase()
  );
}

export class StopPendingError extends LivyError {}

function pendingKey(target: LivyTarget, id: string): string {
  return `${target.tenantId}/${livyBase(target)}/${id}`;
}

export class LivySessionManager implements ILivySessionManager {
  private readonly pendingStops = new Map<
    string,
    {
      selected: LinkedSession;
      links: SessionLink[];
      target: LivyTarget;
      generation: number;
    }
  >();
  private continuation?: {
    activeKey: string;
    offset: number;
    pendingOffset: number;
  };
  private accountKey?: string;
  private tenantId?: string;
  private identity = 0;
  private signIns = 0;
  private readonly selections = new WeakMap<
    LinkedSession,
    {
      identity: number;
      activeKey: string;
      links: SessionLink[];
    }
  >();
  private readonly requireAccount: boolean;
  private readonly sessions = new Map<string, Promise<string>>();
  /** Per-session promise chain: executions queue instead of racing. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly activeSetups = new Map<string, string>();
  private readonly observations = new Map<string, Observation>();
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  /**
   * In-flight high-concurrency acquires per `sessionTag`. Fabric packs a
   * REPL into an existing Livy session only once that session exists, so
   * acquires for one tag wait for the previous one instead of racing a
   * second cold start.
   */
  private readonly hcAcquires = new Map<string, Promise<unknown>>();
  /**
   * Session key → the REPL a high-concurrency restart is replacing. Kept
   * until the new REPL is ready, so a failed restart restores it and a Stop
   * meanwhile deletes it.
   */
  private readonly replaced = new Map<
    string,
    { id: string; observation?: Observation }
  >();
  /** Session key → the high-concurrency restart in flight; they queue. */
  private readonly replacements = new Map<string, Promise<unknown>>();
  private readonly pollIntervalMs: number;
  private readonly sessionStartTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly bootstrap?: { readonly code: string; readonly kind: string };
  private readonly logger?: ApiClientLogger;
  private readonly now?: () => number;
  private readonly sessionMode: () => SessionMode;

  constructor(
    private readonly api: IFabricApiClient,
    private readonly store: SessionStore,
    private readonly options: LivySessionManagerOptions = {},
  ) {
    this.requireAccount = options.requireAccount ?? false;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.sessionStartTimeoutMs = options.sessionStartTimeoutMs ?? 5 * 60 * 1000;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.bootstrap = options.bootstrap;
    this.logger = options.logger;
    this.now = options.now;
    this.sessionMode = options.sessionMode ?? (() => "isolated");
  }

  private get awaitingAccount(): boolean {
    return this.requireAccount && this.accountKey === undefined;
  }

  get supportsSilentReads(): boolean {
    return this.options.pollingClient !== undefined;
  }

  /** Changes on every sign-in event, so paused polling can resume. */
  get accountRevision(): number {
    return this.signIns;
  }

  matchesAccount(id: string): boolean {
    return (
      !!id && this.accountKey === createHash("sha256").update(id).digest("hex")
    );
  }

  private resolve(target: LivyTarget, mode?: SessionMode): SessionTarget {
    if (this.awaitingAccount) {
      throw new AuthError(
        "Cannot use the Livy session without a restored Fabric account.",
        {
          operation: "use Livy session",
          entity: hostEntity(target),
          remediation:
            "Wait for account restoration or run 'Fabric: Sign In', then retry.",
        },
      );
    }
    return {
      ...target,
      mode: mode ?? this.sessionMode(),
      accountKey: this.accountKey,
    };
  }

  /** Bind saved handles to an account without storing its sign-in name. */
  identityChanged(account: string | undefined, tenantId?: string): void {
    this.signIns++;
    const accountKey = !account?.trim()
      ? undefined
      : createHash("sha256").update(account).digest("hex");
    // Re-saving the same sign-in must keep queues and in-flight HC acquires.
    if (accountKey !== this.accountKey || tenantId !== this.tenantId) {
      this.accountKey = accountKey;
      this.tenantId = tenantId;
      this.resetSessions();
    }
    this.changed();
  }

  /**
   * Deletes session links saved without an account (1.6.0 and earlier) and
   * returns their IDs. They are cleared, never adopted or stopped: the account
   * that started them is unknown and may be someone else using this folder.
   */
  clearLegacyLinks(): string[] {
    // Without requireAccount, accountless keys are this run's live links.
    if (!this.requireAccount || !this.accountKey) return [];
    const ids = new Set<string>();
    for (const key of [...(this.store.keys?.() ?? [])]) {
      if (!/^livy-(?:hc-)?session\//.test(key) || key.includes("/account-")) {
        continue;
      }
      if (!key.endsWith("/setup-state")) {
        const id = livyId(this.store.get(key));
        if (id) ids.add(id);
        this.store.set(`${key}/setup-state`, undefined);
      }
      this.store.set(key, undefined);
    }
    return [...ids];
  }

  private links(target: LivyTarget): SessionLink[] {
    if (!this.accountKey) return [];
    const result: SessionLink[] = [];
    const suffix = `/account-${this.accountKey}`;
    const host = `${target.tenantId}/${target.workspaceId}/${target.lakehouseId}/`;
    for (const key of this.store.keys?.() ?? []) {
      if (!key.endsWith(suffix)) continue;
      const mode = key.startsWith("livy-hc-session/")
        ? "highConcurrency"
        : "isolated";
      const prefix =
        (mode === "isolated" ? "livy-session/" : "livy-hc-session/") + host;
      if (!key.startsWith(prefix)) continue;
      // Only a canonical Environment and/or a hashed notebook scope can sit
      // between the host and the exact account suffix. Never read foreign values.
      const middle = key.slice(prefix.length - 1, -suffix.length);
      const parsed =
        /^(?:\/([A-Fa-f\d]{8}-(?:[A-Fa-f\d]{4}-){3}[A-Fa-f\d]{12}))?(?:\/notebook-[a-f\d]{64})?$/.exec(
          middle,
        );
      if (!parsed) continue;
      const id = this.store.get(key);
      if (!id || livyId(id) !== id) continue;
      result.push({
        key,
        mode,
        id,
        environmentId: parsed[1],
        generation: this.observations.get(key)?.generation ?? 0,
        replacing: this.replaced.has(key) || this.replacements.has(key),
      });
    }
    return result;
  }

  private stale(target: LivyTarget): LivyError {
    return new LivyError(
      "The linked session, account, or execution target changed or is not ready.",
      {
        operation: "verify linked Livy session",
        entity: hostEntity(target),
        kind: "cancelled",
        remediation:
          "Wait for active work to finish and refresh Sessions before trying again.",
      },
    );
  }

  async linkedSessions(
    target: LivyTarget,
    valid: () => boolean = () => true,
    {
      mode = this.sessionMode(),
      selected,
      polling = false,
    }: {
      mode?: SessionMode;
      selected?: LinkedSession;
      polling?: boolean;
    } = {},
  ): Promise<{ rows: LinkedSession[]; incomplete: boolean }> {
    const reader = polling ? this.options.pollingClient : this.api;
    if (!reader) throw this.stale(target);
    const identity = this.identity;
    const available = () =>
      !!this.accountKey &&
      identity === this.identity &&
      valid() &&
      (!this.options.activeTenant ||
        this.options.activeTenant() === target.tenantId);
    if (!available()) return { rows: [], incomplete: true };
    const activeKey = sessionKey(this.resolve(target, mode));
    const otherKey = sessionKey(
      this.resolve(
        target,
        mode === "isolated" ? "highConcurrency" : "isolated",
      ),
    );
    const saved = this.links(target);
    // A confirmation must not wait behind unrelated detail reads. Check the
    // selected handles plus duplicate saved IDs, with the active scope first.
    const proof = selected && this.selections.get(selected);
    const candidates = proof
      ? saved.filter((link) =>
          proof.links.some(
            (other) => other.key === link.key || other.id === link.id,
          ),
        )
      : saved;
    const pending = proof
      ? []
      : [...this.pendingStops.values()].filter((stop) =>
          sameHost(target, stop.target),
        );
    const eligible = candidates.filter(
      (link) =>
        !pending.some((stop) =>
          stop.links.some(
            (original) =>
              original.key === link.key &&
              original.id === link.id &&
              original.generation === link.generation,
          ),
        ),
    );
    // Keep the active link first. Rotate siblings and stop confirmations
    // independently so neither queue can starve the other.
    const active = eligible.filter((link) => link.key === activeKey);
    const siblings = eligible.filter((link) => link.key !== activeKey);
    const cursor =
      !proof && this.continuation?.activeKey === activeKey
        ? this.continuation
        : undefined;
    const offset =
      cursor && cursor.offset < siblings.length ? cursor.offset : 0;
    const pendingOffset =
      cursor && cursor.pendingOffset < pending.length
        ? cursor.pendingOffset
        : 0;
    const limit = ordinaryDetailLimit(pending.length > 0);
    const ordered = [
      ...active,
      ...siblings.slice(offset),
      ...siblings.slice(0, offset),
    ];
    const { verified, incomplete, ended } = await verifyLinks(
      reader,
      target,
      ordered,
      available,
      [...pending.slice(pendingOffset), ...pending.slice(0, pendingOffset)].map(
        (stop) => stop.selected,
      ),
    );
    if (!available() || !isDeepStrictEqual(this.links(target), saved))
      throw this.stale(target);
    if (!proof)
      this.continuation = {
        activeKey,
        offset: incomplete && eligible.length > limit ? offset + limit - 1 : 0,
        pendingOffset: pending.length > 1 ? pendingOffset + 1 : 0,
      };
    for (const stop of pending) {
      const id = stop.selected.livyId;
      if (!ended.includes(id)) continue;
      this.pendingStops.delete(pendingKey(target, id));
      this.reconcileStop(target, id, stop.generation);
      this.clearDetached(stop.links);
      this.changed();
    }
    const rows = verified.map(({ row, links, activity }): LinkedSession => {
      const stopPending = this.pendingStops.has(pendingKey(target, row.livyId));
      const active = links.find(
        (link) =>
          link.key === activeKey && this.store.get(link.key) === link.id,
      );
      const link = active ?? links[0];
      const shared = link.mode === "highConcurrency";
      const observed = this.observations.get(activeKey);
      const current =
        !stopPending &&
        activity !== "Pending" &&
        !!active &&
        this.sessions.has(activeKey) &&
        observed?.livySessionId === row.livyId &&
        observed.replId === active.replId;
      const replacing = links.some((candidate) => candidate.replacing);
      const blocked = () => {
        if (stopPending) return "Stop pending. Refresh to verify termination.";
        if (current) return "Current";
        if (this.sessions.has(activeKey) || this.sessions.has(otherKey))
          return "Stop or release the current session first.";
        if (!active)
          return "Open the linked notebook or file host with the original mode and Environment.";
        if (replacing || this.queues.has(activeKey))
          return "Wait for local work to finish.";
        if (activity !== "Idle" || (shared && active.hcState !== "Idle"))
          return "Wait for idle compute and REPL.";
        if (
          row.isHighConcurrency !== shared ||
          saved.some(
            (other) =>
              other.key !== link.key &&
              other.mode === link.mode &&
              other.id === link.id,
          ) ||
          links.some(
            (other) =>
              other.mode !== link.mode ||
              other.environmentId !== link.environmentId ||
              (other !== link &&
                (!shared ||
                  other.id === link.id ||
                  other.replId === link.replId)),
          )
        )
          return "Session mode or link compatibility could not be verified.";
        if (
          this.options.remoteModules?.() === false ||
          this.store.get(`${activeKey}/setup-state`) !== undefined
        )
          return "Module setup cannot be verified. Use Run to check setup.";
        return undefined;
      };
      const session = Object.freeze({
        ...row,
        hasHcLink: links.some(
          (candidate) => candidate.mode === "highConcurrency",
        ),
        stopPending,
        activity,
        mode: link.mode,
        environmentId: link.environmentId,
        hcId: shared ? link.id : undefined,
        replId: link.replId,
        replacing,
        current,
        activeScope: !!active,
        joinBlocked: blocked(),
      });
      this.selections.set(session, {
        identity,
        activeKey,
        links: links.slice().sort((a, b) => a.key.localeCompare(b.key)),
      });
      return session;
    });
    for (const { selected: stopped } of pending) {
      if (
        !ended.includes(stopped.livyId) &&
        !rows.some((row) => row.livyId === stopped.livyId)
      ) {
        rows.push({
          livyId: stopped.livyId,
          hasHcLink: stopped.hasHcLink,
          mode: stopped.mode,
          state: "Unconfirmed",
          activity: "Stop pending",
          stopPending: true,
          current: false,
          activeScope: false,
          replacing: false,
          joinBlocked: "Stop pending. Refresh to verify termination.",
        });
      }
    }
    return { rows, incomplete };
  }

  /** Re-check opaque manager-issued evidence, not a command argument's fields. */
  private async recheck(
    target: LivyTarget,
    selected: LinkedSession,
    valid: () => boolean,
    mode: SessionMode,
  ) {
    const proof = this.selections.get(selected);
    if (
      !proof ||
      !valid() ||
      proof.identity !== this.identity ||
      proof.activeKey !== sessionKey(this.resolve(target, mode)) ||
      selected.replacing ||
      selected.stopPending
    )
      throw this.stale(target);
    const { rows } = await this.linkedSessions(target, valid, {
      mode,
      selected,
    });
    const fresh = rows.find((row) => row.livyId === selected.livyId);
    if (
      !fresh ||
      fresh.stopPending ||
      !valid() ||
      !isDeepStrictEqual(proof, this.selections.get(fresh)) ||
      fresh.state !== selected.state ||
      fresh.activity !== selected.activity ||
      fresh.jobInstanceId !== selected.jobInstanceId ||
      fresh.isHighConcurrency !== selected.isHighConcurrency ||
      fresh.submittedDateTime !== selected.submittedDateTime
    )
      throw this.stale(target);
    return { fresh, proof };
  }

  /** Deliberately bypasses acquisition and bootstrap. The saved ID is already
   * persisted; commit synchronously only if no execution won the race. */
  async reconnect(
    target: LivyTarget,
    selected: LinkedSession,
    valid: () => boolean,
  ): Promise<void> {
    if (selected.joinBlocked) throw this.stale(target);
    const resolved = this.resolve(target);
    const key = sessionKey(resolved);
    const generation = this.generation;
    const ready = () =>
      valid() &&
      generation === this.generation &&
      this.sessionMode() === resolved.mode &&
      !this.queues.has(key) &&
      !this.sessions.has(key) &&
      !this.replacements.has(key) &&
      !this.replaced.has(key);
    const { fresh, proof } = await this.recheck(
      target,
      selected,
      ready,
      resolved.mode,
    );
    const saved = fresh.hcId ?? fresh.livyId;
    if (
      !ready() ||
      proof.identity !== this.identity ||
      fresh.joinBlocked ||
      this.store.get(key) !== saved
    )
      throw this.stale(target);
    this.sessions.set(key, Promise.resolve(saved));
    this.observations.delete(key);
    this.observe(resolved, "idle", fresh.livyId, fresh.replId);
  }

  async releaseLinked(
    target: LivyTarget,
    selected: LinkedSession,
    valid: () => boolean,
  ): Promise<void> {
    const { fresh, proof } = await this.recheck(
      target,
      selected,
      valid,
      "highConcurrency",
    );
    if (
      !valid() ||
      proof.identity !== this.identity ||
      !fresh.activeScope ||
      fresh.activity === "Pending" ||
      !fresh.replId ||
      !fresh.hcId ||
      this.store.get(proof.activeKey) !== fresh.hcId ||
      this.replaced.has(proof.activeKey)
    )
      throw this.stale(target);
    await this.stopSession(target, "highConcurrency");
  }

  async terminateLinked(
    target: LivyTarget,
    selected: LinkedSession,
    valid: () => boolean,
    mode = this.sessionMode(),
  ): Promise<void> {
    const { proof } = await this.recheck(target, selected, valid, mode);
    if (!valid() || proof.identity !== this.identity) throw this.stale(target);
    const generation = this.generation;
    try {
      await this.stopSessionById(
        target,
        selected.livyId,
        mode,
        selected.activity === "Pending",
      );
    } catch (error) {
      if (
        error instanceof StopPendingError &&
        proof.identity === this.identity
      ) {
        this.pendingStops.set(pendingKey(target, selected.livyId), {
          selected,
          links: proof.links,
          generation,
          target: {
            tenantId: target.tenantId,
            workspaceId: target.workspaceId,
            lakehouseId: target.lakehouseId,
          },
        });
        this.changed();
      }
      throw error;
    }
    if (proof.identity !== this.identity) return;
    this.clearDetached(proof.links);
    this.changed();
  }

  private clearDetached(links: SessionLink[]): void {
    // Unattached sibling handles have no observations to reconcile by ID.
    for (const link of links) {
      if (
        !this.sessions.has(link.key) &&
        !this.observations.has(link.key) &&
        !this.replaced.has(link.key) &&
        this.store.get(link.key) === link.id
      ) {
        this.store.set(link.key, undefined);
        this.store.set(`${link.key}/setup-state`, undefined);
      }
    }
  }

  hasSession(target: LivyTarget, mode?: SessionMode): boolean {
    if (this.awaitingAccount) return false;
    return this.store.get(sessionKey(this.resolve(target, mode))) !== undefined;
  }

  onDidChangeSession(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  snapshot(target: LivyTarget, mode?: SessionMode): SessionSnapshot {
    if (this.awaitingAccount) {
      return {
        mode: mode ?? this.sessionMode(),
        state: "No session",
        replacing: false,
        generation: 0,
      };
    }
    const resolved = this.resolve(target, mode);
    const key = sessionKey(resolved);
    const id = livyId(this.store.get(key));
    const observed = this.observations.get(key);
    return {
      mode: resolved.mode,
      state: observed?.state ?? (id ? "Saved (unverified)" : "No session"),
      livySessionId:
        resolved.mode === "isolated" ? id : observed?.livySessionId,
      hcId: resolved.mode === "highConcurrency" ? id : undefined,
      replId: observed?.replId,
      replacing: this.replaced.has(key),
      generation: observed?.generation ?? 0,
    };
  }

  private observe(
    target: SessionTarget,
    state: string,
    livySessionId?: string,
    replId?: string,
  ): void {
    const key = sessionKey(target);
    const previous = this.observations.get(key);
    if (
      previous?.state === state &&
      previous.livySessionId === livySessionId &&
      previous.replId === replId
    )
      return;
    this.observations.set(key, {
      target,
      state,
      generation: previous?.generation ?? ++this.generation,
      livySessionId,
      replId,
    });
    this.changed();
  }

  async startSession(target: LivyTarget, token: CancelToken): Promise<void> {
    const resolved = this.resolve(target);
    await this.traceAcquire((diagnostics) =>
      this.getOrCreateSession(resolved, token, diagnostics),
    );
  }

  async restartSession(target: LivyTarget, token: CancelToken): Promise<void> {
    const resolved = this.resolve(target);
    await this.traceAcquire(
      async (diagnostics) =>
        (await this.replaceSession(resolved, token, diagnostics)).sessionId,
    );
  }

  private async traceAcquire(
    acquire: (diagnostics: ExecutionDiagnostics) => Promise<string>,
  ): Promise<void> {
    const diagnostics = new ExecutionDiagnostics(this.logger, this.now);
    let outcome: ExecutionOutcome = "error";
    try {
      await diagnostics.measure("session.acquire", () => acquire(diagnostics));
      outcome = "ok";
    } catch (error) {
      outcome = executionFailureOutcome(error);
      throw error;
    } finally {
      diagnostics.finish(outcome);
    }
  }

  async stopSessionById(
    target: LivyTarget,
    id: string,
    mode?: SessionMode,
    queued = false,
  ): Promise<void> {
    if (livyId(id) !== id) {
      throw new LivyError(
        "Cannot stop the selected Livy session: invalid session ID.",
        {
          operation: "stop Livy session",
          entity: hostEntity(target),
          kind: "protocol",
          remediation: "Refresh the session list and select a valid session.",
        },
      );
    }
    const resolved = this.resolve(target, mode);
    // A handle can move into or out of the restart fallback during DELETE.
    // Inspect both collections on completion, but never evict a newer acquire.
    const generation = this.generation;
    const identity = this.identity;
    if (
      !queued &&
      resolved.mode === "isolated" &&
      this.store.get(sessionKey(resolved)) === id
    ) {
      await this.stopSession(target, "isolated");
    } else {
      // Queued compute may not have a Livy endpoint yet. Keep its link
      // until DELETE succeeds or monitoring confirms termination.
      await this.deleteSession({ ...resolved, mode: "isolated" }, id, queued);
    }
    if (identity !== this.identity) return;
    this.reconcileStop(target, id, generation);
    this.changed();
  }

  private reconcileStop(
    target: LivyTarget,
    id: string,
    generation: number,
  ): void {
    const matches = (entry: Observation | undefined) =>
      entry !== undefined &&
      entry.generation <= generation &&
      entry.livySessionId === id &&
      sameHost(target, entry.target);
    for (const [key, entry] of this.replaced) {
      if (matches(entry.observation)) this.replaced.delete(key);
    }
    for (const [key, entry] of this.observations) {
      if (matches(entry)) {
        this.forgetSession(entry.target, this.store.get(key));
      }
    }
  }

  async execute(
    target: LivyTarget,
    code: string,
    kind: string,
    token: CancelToken,
    diagnostics?: ExecutionDiagnostics,
    role: StatementRole = "user",
    setup?: LivySessionSetup,
  ): Promise<LivyStatementResult> {
    const resolved = this.resolve(target);
    const trace =
      diagnostics ?? new ExecutionDiagnostics(this.logger, this.now);
    const endQueue = trace.begin(`queue.${role}`);
    const key = sessionKey(resolved);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined) // one failed cell must not poison the queue
      .then(async () => {
        endQueue(token.isCancellationRequested ? "cancelled" : "ok");
        let outcome: ExecutionOutcome = "error";
        try {
          const result = await this.executeNow(
            resolved,
            code,
            kind,
            token,
            trace,
            role,
            setup,
          );
          outcome = result.status;
          return result;
        } catch (error) {
          outcome = executionFailureOutcome(error);
          throw error;
        } finally {
          if (diagnostics === undefined) {
            trace.finish(outcome);
          }
        }
      });
    this.queues.set(key, run);
    const settled = () => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    };
    run.then(settled, settled);
    return run;
  }

  async stopSession(target: LivyTarget, mode?: SessionMode): Promise<void> {
    const resolved = this.resolve(target, mode);
    const key = sessionKey(resolved);
    const sessionId = this.store.get(key);
    const replacing = this.replaced.get(key)?.id;
    this.replaced.delete(key);
    this.forgetSession(resolved, sessionId);
    // Both are attempted, so one failed delete cannot leak the other REPL.
    const results = await Promise.allSettled(
      [...new Set([sessionId, replacing])]
        .filter((id): id is string => id !== undefined)
        .map((id) => this.deleteSession(resolved, id)),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed !== undefined) {
      throw failed.reason;
    }
  }

  /** Drops the tracked session locally; nothing is sent to Fabric. */
  forgetLocal(target: LivyTarget, mode: SessionMode): void {
    const resolved = this.resolve(target, mode);
    const key = sessionKey(resolved);
    if (!this.replaced.has(key))
      this.forgetSession(resolved, this.store.get(key));
  }

  private forgetSession(
    target: SessionTarget,
    sessionId: string | undefined,
  ): void {
    const key = sessionKey(target);
    this.sessions.delete(key);
    this.store.set(key, undefined);
    this.clearSetupState(target, sessionId);
    this.observations.delete(key);
    this.changed();
  }

  private async deleteSession(
    target: SessionTarget,
    sessionId: string,
    queued = false,
  ): Promise<void> {
    this.checkAccount(target);
    // Stop deliberately detaches before DELETE. Guard retries by identity,
    // not by the selection or observation which that detach invalidates.
    const identity = this.identity;
    const path =
      target.mode === "highConcurrency"
        ? `${livyBase(target)}/highConcurrencySessions/${sessionId}`
        : `${livyBase(target)}/sessions/${sessionId}`;
    try {
      const response = await this.api.request({
        method: "DELETE",
        path,
        tenantId: target.tenantId,
        isCurrent: () =>
          identity === this.identity &&
          this.accountKey === target.accountKey &&
          (!this.options.activeTenant ||
            this.options.activeTenant() === target.tenantId),
      });
      if (response.status === 202) {
        throw new StopPendingError(
          "Fabric accepted the stop request but has not confirmed termination.",
          {
            operation: "stop Livy session",
            entity: hostEntity(target),
            kind: "protocol",
            remediation:
              "Refresh Show Livy Sessions to verify the remote state.",
          },
        );
      }
    } catch (cause) {
      if (!queued && cause instanceof FabricApiError && cause.status === 404) {
        return; // already gone — nothing to stop
      }
      throw cause;
    }
  }

  /**
   * Replaces the target's session. Isolated: stop, then start. High
   * concurrency: acquire the new REPL first, then delete the old one, so
   * deleting the last REPL never tears the shared Livy session down. If the
   * new REPL fails, the old one stays tracked (the next run reattaches it
   * if it is still alive) instead of being deleted or leaked.
   */
  private async replaceSession(
    target: SessionTarget,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    packKey?: string,
  ): Promise<{ session: Promise<string>; sessionId: string }> {
    this.checkAccount(target);
    if (target.mode === "isolated") {
      await this.stopSession(target, target.mode);
      const session = this.getOrCreateSession(
        target,
        token,
        diagnostics,
        packKey,
      );
      return { session, sessionId: await session };
    }
    // One restart per key at a time, so each sees the REPL the previous left.
    return this.runQueued(
      this.replacements,
      sessionKey(target),
      target,
      token,
      () => this.replaceHc(target, token, diagnostics, packKey),
    );
  }

  private async replaceHc(
    target: SessionTarget,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    packKey: string | undefined,
  ): Promise<{ session: Promise<string>; sessionId: string }> {
    this.throwIfCancelled(token, target);
    const key = sessionKey(target);
    const old = this.store.get(key);
    const oldRepl = this.observations.get(key);
    this.forgetSession(target, old);
    if (old !== undefined) {
      this.replaced.set(key, { id: old, observation: oldRepl });
    }
    const session = this.getOrCreateSession(
      target,
      token,
      diagnostics,
      packKey,
    );
    let sessionId: string;
    try {
      sessionId = await session;
    } catch (error) {
      // Unless a Stop already took the old REPL, keep it: deleting it could
      // end the shared Livy session. A new REPL still starting is released.
      if (old !== undefined && this.replaced.get(key)?.id === old) {
        this.replaced.delete(key);
        const pending = this.store.get(key);
        if (!this.sessions.has(key)) {
          // Restore before any await, so a Stop meanwhile finds the old REPL.
          this.store.set(key, old);
          if (oldRepl !== undefined) {
            this.observations.set(key, oldRepl);
          } else {
            this.observations.delete(key);
          }
          this.changed();
          if (pending !== undefined && pending !== old) {
            await this.deleteSession(target, pending).catch(() => undefined);
          }
        } else {
          // A newer session already replaced it: release, don't orphan, it.
          await this.deleteSession(target, old).catch(() => undefined);
        }
      }
      throw error;
    }
    if (old !== undefined && this.replaced.get(key)?.id === old) {
      this.replaced.delete(key);
      this.changed();
      if (old !== sessionId) {
        // Best effort: an undeleted REPL ends with the Livy session's timeout.
        await this.deleteSession(target, old).catch(() => undefined);
      }
    }
    return { session, sessionId };
  }

  async dispose(): Promise<void> {
    // Sessions are intentionally left running on dispose: reattachment on
    // the next VS Code reload reuses them (matching portal behavior)
    // instead of orphaning a new session per reload.
    this.resetSessions();
    this.listeners.clear();
  }

  private resetSessions(): void {
    this.identity++;
    this.pendingStops.clear();
    this.continuation = undefined;
    this.sessions.clear();
    this.queues.clear();
    this.activeSetups.clear();
    this.observations.clear();
    this.replaced.clear();
    this.replacements.clear();
    this.hcAcquires.clear();
  }

  private async executeNow(
    target: SessionTarget,
    code: string,
    kind: string,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    role: StatementRole,
    setup?: LivySessionSetup,
  ): Promise<LivyStatementResult> {
    this.throwIfCancelled(token, target);
    const key = sessionKey(target);
    const previousSession = this.sessions.get(key);
    const previousSessionId = this.store.get(key);
    // A fresh-session setup (a wheel) packs only with the same setup.
    const packKey =
      setup?.requiresFreshSession === true ? setup.key : undefined;
    let session = this.getOrCreateSession(target, token, diagnostics, packKey);
    let sessionId = await diagnostics.measure("session.acquire", () => session);
    const reusedSession =
      previousSessionId === sessionId ||
      (previousSessionId === undefined && previousSession === session);
    if (
      setup?.requiresFreshSession === true &&
      reusedSession &&
      this.activeSetupFor(target, sessionId) !== setup.key
    ) {
      ({ session, sessionId } = await diagnostics.measure(
        "session.acquire",
        () => this.replaceSession(target, token, diagnostics, packKey),
      ));
    }
    if (setup !== undefined) {
      if (this.activeSetupFor(target, sessionId) !== setup.key) {
        this.clearSetupState(target, sessionId);
        for await (const statement of setup.createStatements()) {
          this.throwIfCancelled(token, target);
          const result = await this.executeStatement(
            target,
            sessionId,
            session,
            statement.code,
            statement.kind,
            token,
            diagnostics,
            "module-setup",
          );
          if (result.status !== "ok") {
            return { ...result, setupFailed: true };
          }
        }
        this.throwIfSuperseded(target, session);
        this.activeSetups.set(this.setupCacheKey(target, sessionId), setup.key);
        this.store.set(
          `${sessionKey(target)}/setup-state`,
          JSON.stringify({ sessionId, key: setup.key }),
        );
      }
    }
    return this.executeStatement(
      target,
      sessionId,
      session,
      code,
      kind,
      token,
      diagnostics,
      role,
    );
  }

  private async executeStatement(
    target: SessionTarget,
    sessionId: string,
    session: Promise<string>,
    code: string,
    kind: string,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    role: StatementRole,
  ): Promise<LivyStatementResult> {
    const repl = this.replPath(target, sessionId);

    let statement: LivyStatement;
    try {
      const response = await diagnostics.measure(
        `statement.submit.${role}`,
        () =>
          this.api.request<LivyStatement>({
            method: "POST",
            path: `${repl}/statements`,
            tenantId: target.tenantId,
            body: { code, kind },
          }),
      );
      statement = response.body;
    } catch (cause) {
      throw await this.classifySessionLoss(
        cause,
        target,
        sessionId,
        session,
        "submit",
      );
    }
    const statementId = livyId(statement?.id);
    if (statementId === undefined) {
      throw new LivyError(
        `The Livy API accepted the statement but returned no statement ID, so its result cannot be polled.${responseKeys(statement)}`,
        {
          operation: "execute cell",
          entity: `session ${sessionId}`,
          kind: "protocol",
          remediation:
            "Run the cell again; if it persists, stop the Livy session and retry.",
        },
      );
    }

    return diagnostics.measure(
      `statement.wait.${role}`,
      () => this.pollStatement(target, sessionId, statementId, token, session),
      (result) => result.status,
    );
  }

  private activeSetupFor(
    target: SessionTarget,
    sessionId: string,
  ): string | undefined {
    const cacheKey = this.setupCacheKey(target, sessionId);
    const active = this.activeSetups.get(cacheKey);
    if (active !== undefined) return active;
    try {
      const saved: unknown = JSON.parse(
        this.store.get(`${sessionKey(target)}/setup-state`) ?? "null",
      );
      if (
        typeof saved === "object" &&
        saved !== null &&
        "sessionId" in saved &&
        saved.sessionId === sessionId &&
        "key" in saved &&
        typeof saved.key === "string"
      ) {
        this.activeSetups.set(cacheKey, saved.key);
        return saved.key;
      }
    } catch {
      // An invalid local setup cache only causes a safe reinstall.
    }
    return undefined;
  }

  private setupCacheKey(target: SessionTarget, sessionId: string): string {
    return `${sessionKey(target)}\n${sessionId}`;
  }

  private clearSetupState(
    target: SessionTarget,
    sessionId: string | undefined,
  ): void {
    this.store.set(`${sessionKey(target)}/setup-state`, undefined);
    if (sessionId !== undefined) {
      this.activeSetups.delete(this.setupCacheKey(target, sessionId));
    }
  }

  private async pollStatement(
    target: SessionTarget,
    sessionId: string,
    statementId: string,
    token: CancelToken,
    session: Promise<string> | undefined,
  ): Promise<LivyStatementResult> {
    const repl = this.replPath(target, sessionId);
    const now = this.now ?? Date.now;
    let outageSince: number | undefined;
    for (;;) {
      if (token.isCancellationRequested) {
        return this.cancelStatement(target, sessionId, statementId);
      }
      let statement: LivyStatement;
      try {
        const response = await this.api.request<LivyStatement>({
          method: "GET",
          path: `${repl}/statements/${statementId}`,
          tenantId: target.tenantId,
        });
        statement = response.body;
        outageSince = undefined;
      } catch (cause) {
        // The statement keeps running remotely: ride out a short outage.
        if (isNetworkFailure(cause)) {
          outageSince ??= now();
          if (now() - outageSince < NETWORK_OUTAGE_GRACE_MS) {
            await this.sleep(this.pollIntervalMs);
            continue;
          }
        }
        throw await this.classifySessionLoss(
          cause,
          target,
          sessionId,
          session,
          "poll",
        );
      }

      if (STATEMENT_FINAL_STATES.has(statement.state)) {
        return this.toResult(statement, sessionId, statementId);
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  private toResult(
    statement: LivyStatement,
    sessionId: string,
    statementId: string,
  ): LivyStatementResult {
    if (statement.state === "cancelled") {
      return { status: "cancelled" };
    }
    const output = statement.output;
    // Livy can report a failed statement by its state alone, without output.
    if (output?.status === "error" || statement.state === "error") {
      const hint = variableLibraryHint(output?.evalue, output?.traceback);
      // The cell's own exception: a notebook traceback, not an extension error.
      return {
        status: "error",
        errorName: output?.ename ?? "Error",
        errorValue:
          output?.status === "error"
            ? (output.evalue ?? "")
            : `Livy reported statement ${statementId} in session ${sessionId} as failed without error details. Check the session's log in the Fabric monitoring hub, then run the code again.`,
        traceback: output?.traceback ?? [],
        ...(hint === undefined ? {} : { hint }),
      };
    }
    return { status: "ok", data: output?.data ?? {} };
  }

  /**
   * Cancels a running statement. When the cancel request fails, Livy is
   * asked where the statement stands before anything is reported: the
   * cancel may have landed although its answer was lost, or the statement
   * may have just finished.
   */
  private async cancelStatement(
    target: SessionTarget,
    sessionId: string,
    statementId: string,
  ): Promise<LivyStatementResult> {
    const path = `${this.replPath(target, sessionId)}/statements/${statementId}`;
    try {
      await this.api.request({
        method: "POST",
        path: `${path}/cancel`,
        tenantId: target.tenantId,
      });
      return { status: "cancelled" };
    } catch (cause) {
      if (isGone(cause)) {
        return { status: "cancelled" };
      }
      let statement: LivyStatement | undefined;
      let checkCause: unknown;
      try {
        statement = (
          await this.api.request<LivyStatement>({
            method: "GET",
            path,
            tenantId: target.tenantId,
          })
        ).body;
      } catch (error) {
        if (isGone(error)) {
          return { status: "cancelled" };
        }
        checkCause = error;
      }
      // "cancelling" means the cancel landed, the same as a successful
      // cancel request: Livy is ending the statement.
      if (statement?.state === "cancelling") {
        return { status: "cancelled" };
      }
      if (statement && STATEMENT_FINAL_STATES.has(statement.state)) {
        return this.toResult(statement, sessionId, statementId);
      }
      const reason = (error: unknown): string =>
        error instanceof Error ? error.message.split(" Next step:")[0] : "";
      const detail =
        (cause instanceof Error ? ` Details: ${reason(cause)}` : "") +
        (checkCause instanceof Error
          ? ` Checking the statement also failed: ${reason(checkCause)}`
          : "");
      throw new LivyError(
        `Could not confirm the cancel: the statement may still be running.${detail}`,
        {
          operation: "cancel cell",
          entity: `session ${sessionId}`,
          kind: "cancel-failed",
          remediation:
            (cause instanceof AuthError || checkCause instanceof AuthError
              ? "Sign in again with 'Fabric: Sign In'. "
              : "") +
            "To end the statement for certain, stop the Livy session ('Fabric: Stop Livy Session'), or wait for it to finish.",
          cause,
        },
      );
    }
  }

  private getOrCreateSession(
    target: SessionTarget,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    packKey?: string,
  ): Promise<string> {
    this.checkAccount(target);
    const key = sessionKey(target);
    const existing = this.sessions.get(key);
    if (existing !== undefined) {
      return existing;
    }
    // Register this generation before acquisition can write persisted state.
    const created: Promise<string> = Promise.resolve()
      .then(() =>
        target.mode === "highConcurrency"
          ? this.attachOrAcquireHc(target, token, diagnostics, created, packKey)
          : this.attachOrStartSession(target, token, diagnostics, created),
      )
      .then(async (sessionId) => {
        this.throwIfSuperseded(target, created);
        await this.runBootstrap(target, sessionId, token, diagnostics, created);
        return sessionId;
      })
      .catch((error) => {
        if (this.sessions.get(key) === created) {
          this.sessions.delete(key); // allow retry after a failed start
          const known = this.observations.get(key);
          if (
            target.mode === "highConcurrency" &&
            this.store.get(key) &&
            known?.livySessionId
          ) {
            this.observations.set(key, {
              ...known,
              state: "Saved (unverified)",
            });
          } else {
            this.observations.delete(key);
          }
          this.changed();
        }
        throw error;
      });
    this.sessions.set(key, created);
    const previous = this.observations.get(key);
    this.observations.delete(key);
    this.observe(
      target,
      this.store.get(key) ? "Checking saved session" : "Starting",
      previous?.livySessionId,
      previous?.replId,
    );
    return created;
  }

  private async runBootstrap(
    target: SessionTarget,
    sessionId: string,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    session: Promise<string>,
  ): Promise<void> {
    const bootstrap = this.bootstrap;
    if (bootstrap === undefined) {
      return;
    }
    try {
      const response = await diagnostics.measure("bootstrap.submit", () =>
        this.api.request<LivyStatement>({
          method: "POST",
          path: `${this.replPath(target, sessionId)}/statements`,
          tenantId: target.tenantId,
          body: { code: bootstrap.code, kind: bootstrap.kind },
        }),
      );
      const statementId = livyId(response.body?.id);
      if (statementId !== undefined) {
        await diagnostics.measure(
          "bootstrap.wait",
          () =>
            this.pollStatement(target, sessionId, statementId, token, session),
          (result) => result.status,
        );
      }
    } catch {
      // Best effort: without the bootstrap, display() output stays plain
      // text; the user's own statement still runs (and reports real errors).
      // Its wait rides out network outages like any statement, so a cell
      // on a new session may wait up to NETWORK_OUTAGE_GRACE_MS here. A
      // cancel that does not take effect is dropped too: the bootstrap only
      // defines display(), it never writes data.
    }
  }

  /** Where a session's statements live: a Livy session, or an HC REPL. */
  private replPath(target: SessionTarget, sessionId: string): string {
    this.checkAccount(target);
    if (target.mode === "isolated") {
      return `${livyBase(target)}/sessions/${sessionId}`;
    }
    const repl = this.observations.get(sessionKey(target));
    if (
      repl?.livySessionId === undefined ||
      repl.replId === undefined ||
      this.store.get(sessionKey(target)) !== sessionId
    ) {
      throw new LivyError(
        "The high-concurrency session has no known Livy session or REPL.",
        {
          operation: "execute cell",
          entity: `high-concurrency session ${sessionId}`,
          kind: "protocol",
          remediation:
            "Run 'Fabric: Restart Livy Session' (or stop it), then run the code again.",
        },
      );
    }
    return `${livyBase(target)}/highConcurrencySessions/${repl.livySessionId}/repls/${repl.replId}`;
  }

  /**
   * High concurrency: reattach to the saved REPL if it is alive, else
   * acquire a new one under the host's `sessionTag` so Fabric packs it into
   * the shared Livy session.
   */
  private async attachOrAcquireHc(
    target: SessionTarget,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    acquisition: Promise<string>,
    packKey: string | undefined,
  ): Promise<string> {
    this.throwIfSuperseded(target, acquisition);
    const key = sessionKey(target);
    const persisted = this.store.get(key);
    if (persisted !== undefined) {
      const reattached = await diagnostics.measure(
        "session.reattach",
        async () => {
          let hc: HcSessionInfo | undefined;
          try {
            hc =
              (
                await this.api.request<HcSessionInfo>({
                  method: "GET",
                  path: `${livyBase(target)}/highConcurrencySessions/${persisted}`,
                  tenantId: target.tenantId,
                })
              ).body ?? undefined;
          } catch (cause) {
            // Only a REPL that is gone (404) is replaced.
            if (!isGone(cause)) {
              throw this.savedSessionCheckError(cause, target, persisted);
            }
            return undefined;
          }
          if (HC_DEAD_STATES.has(hc?.state ?? "")) {
            return undefined;
          }
          return this.waitForHcReady(target, persisted, token, acquisition, hc);
        },
        (id) => (id === undefined ? "error" : "ok"),
      );
      if (reattached !== undefined) {
        return reattached;
      }
      this.throwIfSuperseded(target, acquisition);
      if (this.store.get(key) === persisted) {
        this.store.set(key, undefined);
        this.clearSetupState(target, persisted);
        this.observe(target, "Starting");
      }
    }

    const tag = hcSessionTag(target, packKey);
    return diagnostics.measure("session.start", () =>
      // Fabric packs a REPL only into a session that already exists, so
      // acquires for one tag wait for the previous one to be ready.
      this.runQueued(this.hcAcquires, tag, target, token, async () => {
        this.throwIfCancelled(token, target);
        this.throwIfSuperseded(target, acquisition);
        let hc: HcSessionInfo;
        try {
          const response = await this.api.request<HcSessionInfo>({
            method: "POST",
            path: `${livyBase(target)}/highConcurrencySessions`,
            tenantId: target.tenantId,
            body: hcRequestBody(target, tag),
          });
          hc = response.body;
        } catch (cause) {
          throw this.sessionStartError(cause, target);
        }
        const hcId = livyId(hc?.id);
        if (hcId === undefined) {
          throw new LivyError(
            `The Livy API accepted the high-concurrency session request but returned no session ID.${responseKeys(hc)}`,
            {
              operation: "start Livy session",
              entity: hostEntity(target),
              kind: "protocol",
              remediation:
                "Run the cell again; if it persists, switch 'Fabric: Session Mode' to Isolated.",
            },
          );
        }
        if (this.sessions.get(key) !== acquisition) {
          // Stopped or restarted meanwhile: release the REPL just created.
          await this.deleteSession(target, hcId).catch(() => undefined);
        }
        this.throwIfSuperseded(target, acquisition);
        this.store.set(key, hcId);
        this.changed();
        return this.waitForHcReady(target, hcId, token, acquisition, hc);
      }),
    );
  }

  /**
   * Runs `work` after the previous work queued under `key`. A cancel while
   * waiting returns at once; the queued `work` then starts by checking the
   * token and ends without a request. Later work chains on this run even
   * after its caller cancelled, so the entry goes only once it settled.
   */
  private async runQueued<T>(
    queue: Map<string, Promise<unknown>>,
    key: string,
    target: SessionTarget,
    token: CancelToken,
    work: () => Promise<T>,
  ): Promise<T> {
    this.throwIfCancelled(token, target);
    const previous = queue.get(key) ?? Promise.resolve();
    const run = previous.then(
      () => work(),
      () => work(),
    );
    queue.set(key, run);
    const settle = () => {
      if (queue.get(key) === run) {
        queue.delete(key);
      }
    };
    run.then(settle, settle);
    let subscription: { dispose(): void } | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      subscription = token.onCancellationRequested(() =>
        reject(this.cancelledError(target)),
      );
    });
    try {
      return await Promise.race([run, cancelled]);
    } finally {
      subscription?.dispose();
    }
  }

  /** Polls a high-concurrency session until its REPL is ready. */
  private async waitForHcReady(
    target: SessionTarget,
    hcId: string,
    token: CancelToken,
    acquisition: Promise<string>,
    initial: HcSessionInfo | undefined,
  ): Promise<string> {
    const deadline = Date.now() + this.sessionStartTimeoutMs;
    let hc = initial;
    for (;;) {
      this.throwIfCancelled(token, target);
      this.throwIfSuperseded(target, acquisition);
      if (hc === undefined) {
        try {
          hc = (
            await this.api.request<HcSessionInfo>({
              method: "GET",
              path: `${livyBase(target)}/highConcurrencySessions/${hcId}`,
              tenantId: target.tenantId,
            })
          ).body;
        } catch (cause) {
          throw this.sessionStartError(cause, target);
        }
      }
      const state = hc?.state ?? "";
      if (HC_DEAD_STATES.has(state)) {
        const key = sessionKey(target);
        if (
          this.sessions.get(key) === acquisition &&
          this.store.get(key) === hcId
        ) {
          this.store.set(key, undefined);
          this.clearSetupState(target, hcId);
        }
        const reason = hc?.fabricSessionStateInfo?.errorMessage;
        throw new LivyError(
          `The high-concurrency session for this code entered state '${state}' before becoming ready.` +
            (typeof reason === "string" && reason.length > 0
              ? ` Fabric said: ${reason.slice(0, 500)}`
              : ""),
          {
            operation: "start Livy session",
            entity: `high-concurrency session ${hcId} on ${hostEntity(target)}`,
            kind: "session-start",
            remediation:
              "Check that the workspace capacity is running and its Spark pool exists, then run the cell again.",
          },
        );
      }
      const livySessionId = livyId(hc?.sessionId);
      const replId = livyId(hc?.replId);
      if (this.sessions.get(sessionKey(target)) === acquisition) {
        const previous = this.observations.get(sessionKey(target));
        this.observe(
          target,
          state || "Starting",
          livySessionId ?? previous?.livySessionId,
          replId,
        );
      }
      if (
        livySessionId !== undefined &&
        replId !== undefined &&
        !HC_STARTING_STATES.has(state)
      ) {
        return hcId;
      }
      if (state === "Idle") {
        throw new LivyError(
          "The high-concurrency session is ready but its Livy session or REPL ID is missing or not a plain ID.",
          {
            operation: "start Livy session",
            entity: `high-concurrency session ${hcId}`,
            kind: "protocol",
            remediation:
              "Switch 'Fabric: Session Mode' to Isolated and report the issue.",
          },
        );
      }
      if (Date.now() >= deadline) {
        throw new LivyError(
          "Timed out waiting for the high-concurrency session to become ready.",
          {
            operation: "start Livy session",
            entity: `high-concurrency session ${hcId}`,
            kind: "session-start",
            remediation:
              "The capacity may be under heavy load or starting cold. Wait a moment and run the cell again.",
          },
        );
      }
      await this.sleep(this.pollIntervalMs);
      hc = undefined;
    }
  }

  private async attachOrStartSession(
    target: SessionTarget,
    token: CancelToken,
    diagnostics: ExecutionDiagnostics,
    acquisition: Promise<string>,
  ): Promise<string> {
    this.throwIfSuperseded(target, acquisition);
    const key = sessionKey(target);
    const base = livyBase(target);

    // Reattach to a session from a previous VS Code window if it's alive.
    const persisted = this.store.get(key);
    if (persisted !== undefined) {
      const reattached = await diagnostics.measure(
        "session.reattach",
        async () => {
          try {
            const response = await this.api.request<LivySessionInfo>({
              method: "GET",
              path: `${base}/sessions/${persisted}`,
              tenantId: target.tenantId,
            });
            if (response.body === undefined || response.body === null) {
              return undefined; // an empty answer: treat the session as gone
            }
            if (SESSION_READY_STATES.has(response.body.state)) {
              if (this.sessions.get(key) === acquisition)
                this.observe(target, response.body.state, persisted);
              return persisted;
            }
            if (!SESSION_DEAD_STATES.has(response.body.state)) {
              // Return, don't await: readiness failures must not trigger a replacement.
              return this.waitForSessionReady(
                target,
                persisted,
                token,
                acquisition,
              );
            }
          } catch (cause) {
            // Only a session that is gone (404) is replaced; any other
            // failure would leave a live session running untracked.
            if (!(cause instanceof FabricApiError && cause.status === 404)) {
              throw this.savedSessionCheckError(cause, target, persisted);
            }
          }
          return undefined;
        },
        (id) => (id === undefined ? "error" : "ok"),
      );
      if (reattached !== undefined) {
        return reattached;
      }
      this.throwIfSuperseded(target, acquisition);
      if (this.store.get(key) === persisted) {
        this.store.set(key, undefined);
        this.clearSetupState(target, persisted);
        this.observe(target, "Starting");
      }
    }

    return diagnostics.measure("session.start", async () => {
      let session: LivySessionInfo;
      try {
        const response = await this.api.request<LivySessionInfo>({
          method: "POST",
          path: `${base}/sessions`,
          tenantId: target.tenantId,
          body: sessionRequestBody(target),
        });
        session = response.body;
      } catch (cause) {
        throw this.sessionStartError(cause, target);
      }
      const sessionId = livyId(session?.id);
      if (sessionId === undefined) {
        throw new LivyError(
          `The Livy API accepted the session request but returned no session ID.${responseKeys(session)}`,
          {
            operation: "start Livy session",
            entity: hostEntity(target),
            kind: "protocol",
            remediation:
              "Run the cell again; if it persists, check the workspace capacity in the Fabric portal.",
          },
        );
      }
      this.throwIfSuperseded(target, acquisition);
      this.store.set(key, sessionId);
      this.observe(target, session.state ?? "Starting", sessionId);
      return this.waitForSessionReady(target, sessionId, token, acquisition);
    });
  }

  private async waitForSessionReady(
    target: SessionTarget,
    sessionId: string,
    token: CancelToken,
    acquisition: Promise<string>,
  ): Promise<string> {
    const base = livyBase(target);
    const deadline = Date.now() + this.sessionStartTimeoutMs;
    for (;;) {
      this.throwIfCancelled(token, target);
      this.throwIfSuperseded(target, acquisition);
      let session: LivySessionInfo;
      try {
        const response = await this.api.request<LivySessionInfo>({
          method: "GET",
          path: `${base}/sessions/${sessionId}`,
          tenantId: target.tenantId,
        });
        session = response.body;
      } catch (cause) {
        throw this.sessionStartError(cause, target);
      }
      if (this.sessions.get(sessionKey(target)) === acquisition) {
        this.observe(target, session.state, sessionId);
      }
      if (SESSION_READY_STATES.has(session.state)) {
        return sessionId;
      }
      if (SESSION_DEAD_STATES.has(session.state)) {
        const key = sessionKey(target);
        if (
          this.sessions.get(key) === acquisition &&
          this.store.get(key) === sessionId
        ) {
          this.store.set(key, undefined);
          this.clearSetupState(target, sessionId);
        }
        const reason = sessionDiagnostics(session);
        throw new LivyError(
          `The Livy session for this notebook entered state '${session.state}' before becoming ready.` +
            (reason === undefined ? "" : ` Livy said: ${reason}`),
          {
            operation: "start Livy session",
            entity: `session ${sessionId} on ${hostEntity(target)}`,
            kind: "session-start",
            remediation:
              "Check that the workspace capacity is running and its Spark pool exists, then run the cell again.",
          },
        );
      }
      if (Date.now() >= deadline) {
        throw new LivyError(
          "Timed out waiting for the Livy session to become ready.",
          {
            operation: "start Livy session",
            entity: `session ${sessionId}`,
            kind: "session-start",
            remediation:
              "The capacity may be under heavy load or starting cold. Wait a moment and run the cell again.",
          },
        );
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  /**
   * The saved session could not be checked. It is kept, since it may still
   * be running; the user retries, or stops it to drop the saved ID.
   */
  private savedSessionCheckError(
    cause: unknown,
    target: SessionTarget,
    sessionId: string,
  ): LivyError {
    if (cause instanceof LivyError) {
      return cause;
    }
    const signIn =
      cause instanceof AuthError ||
      (cause instanceof FabricApiError && cause.status === 401);
    const detail =
      cause instanceof Error
        ? ` Details: ${cause.message.split(" Next step:")[0]}`
        : "";
    return new LivyError(
      `Could not check the saved Livy session, so it was kept and no new session was started.${detail}`,
      {
        operation: "check saved Livy session",
        entity: `session ${sessionId} on ${hostEntity(target)}`,
        kind: "session-start",
        remediation: signIn
          ? "Sign in again with 'Fabric: Sign In', then run the cell again."
          : "Run the cell again. If it keeps failing, run 'Fabric: Stop Livy Session' with this notebook active (for a file, with no notebook active): it drops the saved session even if stopping it fails, and the next run starts a new one (the old session may run until it times out).",
        cause,
      },
    );
  }

  private sessionStartError(cause: unknown, target: SessionTarget): LivyError {
    if (cause instanceof LivyError) {
      return cause;
    }
    let why = "the session could not be started";
    let next =
      "Check the Fabric portal for the workspace and its capacity, then run the cell again.";
    if (cause instanceof FabricApiError) {
      if (cause.status === 400) {
        why = "Fabric rejected the session request";
        next =
          "Check that the Lakehouse and its workspace exist and the workspace is on a running Fabric capacity, then run the cell again.";
      } else if (cause.status === 401) {
        why = "the sign-in was not accepted (expired or wrong tenant)";
        next = "Sign in again with 'Fabric: Sign In', then run the cell again.";
      } else if (cause.status === 403) {
        why =
          "the signed-in identity lacks permission to run Spark in this workspace";
        next = "Ask a workspace admin for Contributor (or higher) access.";
      } else if (cause.status === 404) {
        why =
          "the workspace or Lakehouse was not found (wrong workspace ID, or no Spark pool)";
        next =
          "Check the notebook's default Lakehouse in the Lakehouses view (or the host Lakehouse in Configuration).";
      } else if (cause.status === 429) {
        why = "the capacity is throttling Spark requests";
        next = "Wait a moment, then run the cell again.";
      } else if (cause.status !== undefined && cause.status >= 500) {
        why =
          "the Fabric service failed to start the session (capacity may be paused)";
        next =
          "Resume the capacity in the Fabric portal, then run the cell again. A session may already have started: stop extra ones from the Lakehouse's session list.";
      }
    }
    // The service's own words (status, message, correlation ID) are kept in
    // the surfaced text, not only in `cause`.
    const detail =
      cause instanceof Error
        ? ` Details: ${cause.message.split(" Next step:")[0]}`
        : "";
    return new LivyError(`Failed to start a Livy session: ${why}.${detail}`, {
      operation: "start Livy session",
      entity: hostEntity(target),
      kind: "session-start",
      remediation: next,
      cause,
    });
  }

  private async classifySessionLoss(
    cause: unknown,
    target: SessionTarget,
    sessionId: string,
    session: Promise<string> | undefined,
    phase: "submit" | "poll",
  ): Promise<unknown> {
    if (!(await this.isSessionLost(cause, target, sessionId, phase))) {
      return cause;
    }
    const key = sessionKey(target);
    if (session !== undefined && this.sessions.get(key) === session) {
      this.sessions.delete(key);
      if (this.store.get(key) === sessionId) {
        this.store.set(key, undefined);
        this.clearSetupState(target, sessionId);
      }
      this.observations.delete(key);
      this.changed();
    }
    const detail =
      cause instanceof Error ? cause.message.split(" Next step:")[0] : "";
    return new LivyError(
      `The Livy session expired or was stopped while the cell was running. Details: ${detail}`,
      {
        operation: "execute cell",
        entity: `session ${sessionId}`,
        kind: "session-expired",
        remediation:
          "Run the setup code again, then retry the failed code; the next run starts a fresh session.",
        cause,
      },
    );
  }

  /**
   * A 404 always means the session is gone. Isolated: a recognized
   * terminal-state 400 on submit too. High concurrency: the REPL's own
   * error text is not documented, so a failed submit asks Fabric whether
   * the HC session is gone or dead instead of matching text.
   */
  private async isSessionLost(
    cause: unknown,
    target: SessionTarget,
    sessionId: string,
    phase: "submit" | "poll",
  ): Promise<boolean> {
    if (isGone(cause)) {
      return true;
    }
    if (target.mode === "isolated") {
      return (
        phase === "submit" &&
        cause instanceof FabricApiError &&
        cause.status === 400 &&
        isTerminalSessionRejection(cause, target, sessionId)
      );
    }
    if (
      phase !== "submit" ||
      isNetworkFailure(cause) ||
      cause instanceof AuthError ||
      (cause instanceof FabricApiError && cause.status === 401)
    ) {
      return false;
    }
    try {
      const hc = (
        await this.api.request<HcSessionInfo>({
          method: "GET",
          path: `${livyBase(target)}/highConcurrencySessions/${sessionId}`,
          tenantId: target.tenantId,
        })
      ).body;
      return (
        hc === undefined || hc === null || HC_DEAD_STATES.has(hc.state ?? "")
      );
    } catch (error) {
      return isGone(error);
    }
  }

  private checkAccount(target: SessionTarget): void {
    if (target.accountKey !== this.accountKey) {
      throw new LivyError("The account changed during the Livy operation.", {
        operation: "use Livy session",
        entity: hostEntity(target),
        kind: "cancelled",
        remediation: "Check the active account and host, then retry.",
      });
    }
  }

  private throwIfCancelled(token: CancelToken, target: SessionTarget): void {
    this.checkAccount(target);
    if (token.isCancellationRequested) {
      throw this.cancelledError(target);
    }
  }

  private cancelledError(target: SessionTarget): LivyError {
    return new LivyError("Execution was cancelled before it started.", {
      operation: "execute cell",
      entity: hostEntity(target),
      kind: "cancelled",
    });
  }

  private throwIfSuperseded(
    target: SessionTarget,
    acquisition: Promise<string>,
  ): void {
    if (this.sessions.get(sessionKey(target)) !== acquisition) {
      throw new LivyError(
        "Livy session startup was superseded by a stop, restart or reload.",
        {
          operation: "start Livy session",
          entity: hostEntity(target),
          kind: "cancelled",
          remediation: "Run the code again to use the current session.",
        },
      );
    }
  }
}

/** A 404: the statement or session no longer exists. */
function isGone(error: unknown): boolean {
  return error instanceof FabricApiError && error.status === 404;
}

function isTerminalSessionRejection(
  cause: FabricApiError,
  target: LivyTarget,
  sessionId: string,
): boolean {
  if (cause.serviceMessage === undefined) {
    return false;
  }
  const match =
    /^Session ([a-z0-9-]+) of workspace ([a-z0-9-]+) is in a terminal state\.\s+Scheduler state\s*:\s*Ended\.\s+Plugin state\s*:\s*Ended\.\s+Livy state\s*:\s*dead\s*$/i.exec(
      cause.serviceMessage,
    );
  return (
    match !== null &&
    match[1].toLowerCase() === sessionId.toLowerCase() &&
    match[2].toLowerCase() === target.workspaceId.toLowerCase()
  );
}

function variableLibraryHint(
  errorValue: string | undefined,
  traceback: readonly string[] | undefined,
): string | undefined {
  const text = [errorValue ?? "", ...(traceback ?? [])].join("\n");
  if (
    !/variableLibrary/i.test(text) ||
    !/Failed to resolve variable reference/i.test(text) ||
    !/\bThe notebook [^\r\n"]+ state was not found\b/i.test(text)
  ) {
    return undefined;
  }
  return "Fabric Connect runs local code in a Lakehouse Livy session, not a deployed Fabric notebook. Variable Library resolution reported missing notebook runtime state; this may be a runtime-context limitation or stale Fabric state. Compare the same call in a deployed notebook in the intended workspace. If it only fails over Livy, report the compatibility issue; if it also fails in Fabric, check the notebook state, library workspace and active value set. No configuration fallback was applied.";
}

function sessionKey(target: SessionTarget): string {
  const environment =
    target.environmentId === undefined ? "" : `/${target.environmentId}`;
  const scope =
    target.sessionScope === undefined
      ? ""
      : `/notebook-${createHash("sha256").update(target.sessionScope).digest("hex")}`;
  const prefix =
    target.mode === "highConcurrency" ? "livy-hc-session" : "livy-session";
  const account = target.accountKey ? `/account-${target.accountKey}` : "";
  return `${prefix}/${target.tenantId}/${target.workspaceId}/${target.lakehouseId}${environment}${scope}${account}`;
}

/**
 * The `sessionTag` Fabric packs REPLs by: one per host and Environment, and
 * per fresh-session setup (a wheel), so different wheels never share a
 * Livy session. A hash: the tag is visible to Fabric, the IDs need not be.
 */
function hcSessionTag(target: LivyTarget, packKey: string | undefined): string {
  const hash = createHash("sha256")
    .update(
      [
        target.tenantId,
        target.workspaceId,
        target.lakehouseId,
        target.environmentId ?? "",
        packKey ?? "",
      ].join("\n"),
    )
    .digest("hex");
  return `fabric-connect-${hash.slice(0, 32)}`;
}

/** The same conf on every acquire, so Fabric can pack the REPLs together. */
function hcRequestBody(
  target: LivyTarget,
  sessionTag: string,
): Record<string, unknown> {
  const environment = sessionRequestBody(target).conf;
  return {
    sessionTag,
    conf: {
      "spark.highConcurrency.max": String(HC_MAX_REPLS),
      ...(typeof environment === "object" ? environment : {}),
    },
  };
}

/** Attaches the Environment the way Fabric documents it for Livy sessions. */
function sessionRequestBody(target: LivyTarget): Record<string, unknown> {
  if (target.environmentId === undefined) {
    return {};
  }
  return {
    conf: {
      "spark.fabric.environmentDetails": JSON.stringify({
        id: target.environmentId,
      }),
    },
  };
}

/** " Response fields: a, b." — names only, never values (they may hold IDs). */
function responseKeys(body: unknown): string {
  if (typeof body !== "object" || body === null) {
    return " The response had no JSON body.";
  }
  const keys = Object.keys(body);
  return keys.length === 0
    ? " The response body was empty."
    : ` Response fields: ${keys.slice(0, 20).join(", ")}.`;
}

/** Which Lakehouse a session runs on, for error messages (never logs). */
function hostEntity(target: LivyTarget): string {
  return `Lakehouse ${target.lakehouseId} in workspace ${target.workspaceId}`;
}

/** Livy's own reason a session died, from whichever field carries it. */
export function sessionDiagnostics(session: {
  log?: unknown;
  errorInfo?: unknown;
  livyInfo?: unknown;
}): string | undefined {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0) {
      texts.push(value.trim());
    } else if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      for (const key of ["message", "errorMessage", "currentState", "source"]) {
        collect(record[key]);
      }
    }
  };
  collect(session.errorInfo);
  collect(session.livyInfo);
  if (texts.length === 0 && Array.isArray(session.log)) {
    // The last log lines usually hold the failure.
    collect(session.log.slice(-3));
  }
  const text = [...new Set(texts)].join(" | ");
  return text.length === 0 ? undefined : text.slice(0, 500);
}
