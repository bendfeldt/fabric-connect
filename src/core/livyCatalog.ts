import { LIVY_API_VERSION } from "./constants";
import { FabricApiError, LivyError } from "./errors";
import { listAll } from "./fabricCatalog";
import type { LivyTarget, SessionMode } from "./livySessionManager";
import type { IFabricApiClient } from "./types";

export interface LivySessionSummary {
  readonly livyId: string;
  readonly state: string;
  readonly jobType?: string;
  readonly jobInstanceId?: string;
  readonly name?: string;
  readonly itemName?: string;
  readonly submittedDateTime?: string;
  readonly isHighConcurrency?: boolean;
  readonly details?: Readonly<Record<string, string>>;
}

export interface SessionLink {
  readonly key: string;
  readonly mode: SessionMode;
  readonly id: string;
  readonly environmentId?: string;
  readonly generation: number;
  readonly replacing: boolean;
  readonly replId?: string;
  readonly hcState?: string;
}

export interface LinkedSession extends LivySessionSummary {
  readonly hasHcLink: boolean;
  readonly stopPending: boolean;
  readonly activity: "Pending" | "Idle" | "Busy" | "Stop pending";
  readonly mode: SessionMode;
  readonly environmentId?: string;
  readonly hcId?: string;
  readonly replId?: string;
  readonly current: boolean;
  readonly activeScope: boolean;
  readonly joinBlocked?: string;
  readonly replacing: boolean;
}

export function livyId(value: unknown): string | undefined {
  const text =
    typeof value === "number" && Number.isInteger(value) && value >= 0
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : "";
  return /^[0-9A-Za-z-]+$/.test(text) ? text : undefined;
}

export function livyBase(target: LivyTarget): string {
  return `/workspaces/${target.workspaceId}/lakehouses/${target.lakehouseId}/livyapi/versions/${LIVY_API_VERSION}`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length <= 256 &&
    !/[\x00-\x1f\\/?#=&]|%[0-9a-f]{2}/i.test(value)
    ? value
    : undefined;
}

function details(row: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of [
    "sparkApplicationId",
    "origin",
    "operationName",
    "itemType",
    "startDateTime",
    "endDateTime",
    "capacityId",
    "runtimeVersion",
  ]) {
    const value = text(row[key]);
    if (value) result[key] = value;
  }
  for (const key of [
    "attemptNumber",
    "maxNumberOfAttempts",
    "driverCores",
    "driverMemory",
    "executorCores",
    "executorMemory",
    "numExecutors",
    "dynamicAllocationMaxExecutors",
  ]) {
    if (Number.isSafeInteger(row[key])) result[key] = String(row[key]);
  }
  if (typeof row.isDynamicAllocationEnabled === "boolean")
    result.isDynamicAllocationEnabled = String(row.isDynamicAllocationEnabled);
  for (const key of ["queuedDuration", "runningDuration", "totalDuration"]) {
    const duration = row[key] as
      | { value?: unknown; timeUnit?: unknown }
      | undefined;
    const unit = text(duration?.timeUnit);
    if (unit && Number.isFinite(duration?.value))
      result[key] = `${duration?.value} ${unit}`;
  }
  return result;
}

/** The catalog is host-wide. Only return linked rows to an editor surface. */
export async function listLivySessions(
  api: IFabricApiClient,
  target: LivyTarget,
): Promise<LivySessionSummary[]> {
  try {
    const rows = await listAll<Record<string, unknown>>(
      api,
      target.tenantId,
      `/workspaces/${target.workspaceId}/lakehouses/${target.lakehouseId}/livySessions`,
    );
    return rows.flatMap((s) => {
      const id = s?.livyId;
      if (typeof id !== "string" || livyId(id) !== id) return [];
      const item = s.item as
        | { workspaceId?: unknown; itemId?: unknown }
        | undefined;
      if (
        item &&
        (item.workspaceId !== target.workspaceId ||
          item.itemId !== target.lakehouseId)
      )
        return [];
      const info = details(s);
      return [
        {
          livyId: id,
          ...(typeof s.isHighConcurrency === "boolean"
            ? { isHighConcurrency: s.isHighConcurrency }
            : {}),
          state: text(s.state) ?? "Unknown",
          jobType: text(s.jobType),
          ...(text(s.jobInstanceId)
            ? { jobInstanceId: text(s.jobInstanceId) }
            : {}),
          name: text(s.livyName),
          itemName: text(s.itemName),
          submittedDateTime: text(s.submittedDateTime),
          ...(Object.keys(info).length ? { details: info } : {}),
        },
      ];
    });
  } catch (cause) {
    throw new LivyError("Failed to list the Livy sessions of the Lakehouse.", {
      operation: "list Livy sessions",
      entity: "host Lakehouse",
      kind: "protocol",
      remediation:
        "Check that you have at least Viewer access to the workspace, then retry.",
      cause,
    });
  }
}

const DETAIL_LIMIT = 32;

/** Pending stops share the session budget and must always make progress. */
export function ordinaryDetailLimit(hasPending: boolean): number {
  return DETAIL_LIMIT - (hasPending ? 1 : 0);
}

export interface JoinInput {
  readonly stopPending: boolean;
  readonly current: boolean;
  /** The active or the other-mode scope already has a local session. */
  readonly localSession: boolean;
  /** The row's link for the active scope, if the store still points at it. */
  readonly active?: SessionLink;
  /** `active ?? links[0]`. */
  readonly link: SessionLink;
  readonly links: readonly SessionLink[];
  readonly saved: readonly SessionLink[];
  /** A link is being replaced or local work is queued on the active scope. */
  readonly localWork: boolean;
  readonly activity: LinkedSession["activity"];
  readonly isHighConcurrency?: boolean;
  readonly remoteModules?: boolean;
  readonly setupState: boolean;
}

/** Why a verified row cannot be joined; first matching rule wins. */
export function joinBlocked(input: JoinInput): string | undefined {
  const { active, link, links } = input;
  const shared = link.mode === "highConcurrency";
  if (input.stopPending) return "Stop pending. Refresh to verify termination.";
  if (input.current) return "Current";
  if (input.localSession) return "Stop or release the current session first.";
  if (!active)
    return "Open the linked notebook or file host with the original mode and Environment.";
  if (input.localWork) return "Wait for local work to finish.";
  if (input.activity !== "Idle" || (shared && active.hcState !== "Idle"))
    return "Wait for idle compute and REPL.";
  if (
    input.isHighConcurrency !== shared ||
    input.saved.some(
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
          (!shared || other.id === link.id || other.replId === link.replId)),
    )
  )
    return "Session mode or link compatibility could not be verified.";
  if (input.remoteModules === false || input.setupState)
    return "Module setup cannot be verified. Use Run to check setup.";
  return undefined;
}

interface Verified {
  readonly row: LivySessionSummary;
  readonly links: SessionLink[];
  readonly activity: LinkedSession["activity"];
}

/** Resolve only this account's handles. Sequential detail reads cap concurrency
 * at one and allow stopping immediately on throttle or a context switch. */
export async function verifyLinks(
  api: IFabricApiClient,
  target: LivyTarget,
  links: SessionLink[],
  valid: () => boolean,
  pending: readonly LinkedSession[],
): Promise<{ verified: Verified[]; incomplete: boolean; ended: string[] }> {
  const verified: Verified[] = [];
  const ended: string[] = [];
  let incomplete = false;
  if (!links.length && !pending.length) return { verified, incomplete, ended };
  const guarded: IFabricApiClient = {
    async request<T>(options: Parameters<IFabricApiClient["request"]>[0]) {
      if (!valid()) throw new Error("Session selection changed");
      const response = await api.request<T>({ ...options, isCurrent: valid });
      if (
        options.path.includes("/livySessions") &&
        !Array.isArray((response.body as { value?: unknown })?.value)
      )
        throw new Error("Missing monitoring page");
      return response;
    },
  };
  const rows = await listLivySessions(guarded, target);
  const catalog = new Map<string, LivySessionSummary | undefined>();
  for (const row of rows)
    catalog.set(row.livyId, catalog.has(row.livyId) ? undefined : row);
  // Bound both kinds of detail request separately. Historical isolated IDs
  // do not consume the budget or hide active links later in workspace state.
  let handles = DETAIL_LIMIT;
  const ordinaryLimit = ordinaryDetailLimit(pending.length > 0);
  let sessionReads = 0;
  const groups = new Map<string, SessionLink[]>();
  const read = async (path: string, pendingId?: string) => {
    try {
      return (
        await guarded.request<Record<string, unknown>>({
          method: "GET",
          tenantId: target.tenantId,
          path: `${livyBase(target)}/${path}`,
        })
      ).body;
    } catch (error) {
      if (pendingId && error instanceof FabricApiError && error.status === 404)
        ended.push(pendingId);
      if (
        error instanceof FabricApiError &&
        (error.status === 404 || error.status === 403)
      )
        return;
      throw error;
    }
  };
  for (const link of links) {
    let id = link.id;
    let match = link;
    if (link.mode === "highConcurrency") {
      if (handles-- <= 0) {
        incomplete = true;
        continue;
      }
      const hc = await read(`highConcurrencySessions/${id}`);
      if (hc === undefined) {
        incomplete = true;
        continue;
      }
      if (["Dead", "Killed", "Failed", "Deleting"].includes(String(hc?.state)))
        continue;
      const session = livyId(hc?.sessionId);
      const repl = livyId(hc?.replId);
      const queued =
        session &&
        catalog.get(session)?.state === "NotStarted" &&
        (hc?.state === "NotStarted" ||
          hc?.state === "AcquiringHighConcurrencySession");
      const ready = (hc?.state === "Idle" || hc?.state === "Busy") && repl;
      if (
        hc?.id !== id ||
        !session ||
        hc.sessionId !== session ||
        (!queued && !ready) ||
        (hc.replId != null && String(hc.replId) !== repl)
      ) {
        incomplete = true;
        continue;
      }
      match = { ...link, replId: repl, hcState: String(hc.state) };
      id = session;
    }
    const group = groups.get(id) ?? [];
    group.push(match);
    groups.set(id, group);
  }
  for (const [id, matches] of groups) {
    const row = catalog.get(id);
    if (!row) {
      incomplete = true;
      continue;
    }
    if (!row.jobType || row.state === "Unknown") incomplete = true;
    if (row.jobType !== "SparkSession") continue;
    if (row.state === "NotStarted") {
      verified.push({ row, links: matches, activity: "Pending" });
      continue;
    }
    if (row.state !== "InProgress") {
      if (!["Cancelled", "Failed", "Succeeded"].includes(row.state))
        incomplete = true;
      continue;
    }
    if (sessionReads >= ordinaryLimit) {
      incomplete = true;
      continue;
    }
    sessionReads++;
    const live = await read(`sessions/${id}`);
    if (live?.id !== id || typeof live.state !== "string") {
      incomplete = true;
      continue;
    }
    if (live.state !== "idle" && live.state !== "busy") {
      if (
        ![
          "dead",
          "error",
          "killed",
          "success",
          "shutting_down",
          "cancelling",
        ].includes(live.state)
      )
        incomplete = true;
      continue;
    }
    verified.push({
      row,
      links: matches,
      activity: live.state === "idle" ? "Idle" : "Busy",
    });
  }
  // A stop is about the underlying Livy ID, even after every HC handle
  // disappears. An absent list row alone is not confirmation.
  for (const previous of pending) {
    const id = previous.livyId;
    const row = catalog.get(id);
    if (row) {
      if (
        row.jobType !== "SparkSession" ||
        row.jobInstanceId !== previous.jobInstanceId ||
        row.submittedDateTime !== previous.submittedDateTime
      ) {
        incomplete = true;
        continue;
      }
      if (["Cancelled", "Failed", "Succeeded"].includes(row.state)) {
        ended.push(id);
        continue;
      }
      // A queued job need not have a Livy detail resource yet. Its absence
      // cannot confirm cancellation while monitoring still reports it.
      if (row.state === "NotStarted") continue;
    } else if (catalog.has(id)) {
      incomplete = true;
      continue;
    }
    if (sessionReads >= DETAIL_LIMIT) {
      incomplete = true;
      continue;
    }
    sessionReads++;
    const live = await read(`sessions/${id}`, id);
    if (
      live?.id === id &&
      ["dead", "error", "killed", "success"].includes(String(live.state))
    )
      ended.push(id);
    else if (!row && !ended.includes(id)) incomplete = true;
  }
  return { verified, incomplete, ended };
}
