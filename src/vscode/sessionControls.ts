import * as vscode from "vscode";
import type { LivyHost } from "../core/livyHost";
import type {
  LivySessionManager,
  SessionMode,
  SessionSnapshot,
} from "../core/livySessionManager";
import type { LinkedSession } from "../core/livyCatalog";
import { StopPendingError } from "../core/livySessionManager";

export interface SessionContext {
  readonly host: LivyHost;
  readonly session: SessionSnapshot;
  readonly version: number;
}

export type SessionDisplay =
  | SessionContext
  | {
      readonly reason: string;
      readonly recovery?: vscode.Command;
    };

export function describeHost({ label, target }: LivyHost): string {
  return (
    `${label}\nTenant: ${target.tenantId}\nWorkspace: ${target.workspaceId}\nLakehouse: ${target.lakehouseId}` +
    (target.environmentId ? `\nEnvironment: ${target.environmentId}` : "")
  );
}

export function sessionDetails({
  host,
  session,
}: SessionContext): [string, string][] {
  const rows: [string, string][] = [
    [
      "State",
      session.hcId || session.livySessionId
        ? `Last observed: ${session.state}`
        : session.state,
    ],
  ];
  if (session.livySessionId) rows.push(["Session ID", session.livySessionId]);
  rows.push(["Host", host.label]);
  if (session.hcId) rows.push(["HC handle", session.hcId]);
  if (session.replId) rows.push(["REPL ID", session.replId]);
  return rows;
}

export function stopLabel(session: SessionSnapshot): string | undefined {
  if (session.replacing) return;
  if (session.hcId) return "Release current REPL";
  if (session.mode === "isolated" && session.livySessionId)
    return "Stop Session";
}

/** The failure's own reason; its remediation is dropped so the notice keeps one next step. */
function causeText(error: unknown, action: string): string {
  if (error instanceof StopPendingError)
    return `Fabric accepted the request; ${action} pending.`;
  if (!(error instanceof Error)) return "Cause: unknown error.";
  const cause = error.message.split(" Next step:")[0].trim();
  if (!cause) return "Cause: Fabric returned no detail.";
  return `Cause: ${cause}${/[.!?]$/.test(cause) ? "" : "."}`;
}

/** Commands never take a target from a tree argument or a label. */
export class SessionControls {
  constructor(
    private readonly manager: LivySessionManager,
    private readonly current: () => SessionContext | undefined,
    private readonly resolve: () => Promise<LivyHost | undefined>,
    private readonly ready: () => Promise<void>,
  ) {}

  private context(version?: number): SessionContext | undefined {
    const context = this.current();
    if (version !== undefined && context?.version !== version) {
      this.stale();
      return;
    }
    if (!context)
      void vscode.window.showWarningMessage(
        "No active Livy host. Sign in and bind the notebook’s Lakehouse or select an execution host in Configuration, then retry.",
      );
    return context;
  }

  stale(): void {
    void vscode.window.showWarningMessage(
      "The active host or session selection changed. Refresh Sessions and select again.",
    );
  }

  private async valid(context: SessionContext): Promise<boolean> {
    const host = await this.resolve().catch(() => undefined);
    const expected = context.host.target;
    const actual = host?.target;
    return (
      this.current() === context &&
      actual?.tenantId === expected.tenantId &&
      actual.workspaceId === expected.workspaceId &&
      actual.lakehouseId === expected.lakehouseId &&
      actual.environmentId === expected.environmentId &&
      actual.sessionScope === expected.sessionScope
    );
  }

  async stop(version?: number, previous?: SessionMode): Promise<void> {
    if (version === undefined) await this.ready();
    const context = this.context(version);
    if (!context) return;
    const { host } = context;
    const session = previous
      ? this.manager.snapshot(host.target, previous)
      : context.session;
    const label = stopLabel(session);
    if (!label) {
      if (!previous)
        void vscode.window.showWarningMessage(
          "No local session is ready to stop. Wait for startup or open Show Livy Sessions to inspect this host.",
        );
      return;
    }
    const rows = await this.manager
      .linkedSessions(host.target, () => this.current() === context, {
        mode: session.mode,
      })
      .then(
        (result) => result.rows,
        () => undefined,
      );
    if (this.current() !== context) return this.stale();
    const match = rows?.find(
      (row) =>
        row.activeScope &&
        (!session.hcId || row.hcId === session.hcId) &&
        (!session.replId || row.replId === session.replId) &&
        (!session.livySessionId || row.livyId === session.livySessionId),
    );
    if (!match) {
      const forget = "Forget Locally";
      const release = session.mode === "highConcurrency";
      const anyway = release ? "Release Anyway" : "Stop Anyway";
      // The handle stopSession DELETEs: the HC REPL handle, not the shared Livy session.
      const handle = release ? session.hcId : session.livySessionId;
      const reason =
        rows === undefined
          ? "The host listing failed. Check Lakehouse access and retry."
          : "No unique active Spark session matched. Refresh Show Livy Sessions to check the host.";
      const answer = await vscode.window.showWarningMessage(
        `Could not verify the tracked session. ${label} anyway or forget the local handle?`,
        {
          modal: true,
          detail: `${describeHost(host)}\nSession or handle: ${handle}\n${reason}\nForget Locally will not stop remote work. ${anyway} forgets the local handle, then sends the request to Fabric for it without verifying it on the host. If that request fails, remote work may still be running; verify in Fabric monitoring.`,
        },
        forget,
        anyway,
      );
      if (answer !== forget && answer !== anyway) return;
      if (!(await this.valid(context)) || !this.unchanged(context, session))
        return this.stale();
      if (answer === forget)
        return this.manager.forgetLocal(host.target, session.mode);
      try {
        await this.manager.stopSession(host.target, session.mode);
        void vscode.window.showInformationMessage(
          release
            ? `Released REPL handle ${handle} on ${host.label}.`
            : `Stopped or already gone on ${host.label}: ${handle}.`,
        );
      } catch (error) {
        const cause = causeText(error, release ? "release" : "stop");
        const forgotten = this.manager.hasSession(host.target, session.mode)
          ? ""
          : " The local handle was forgotten.";
        void vscode.window.showErrorMessage(
          `${label} not confirmed for ${handle} on ${host.label}.${forgotten} ${cause} Check access and refresh Sessions or use Fabric monitoring to verify remote state.`,
        );
      }
      return;
    }
    if (session.mode === "isolated")
      return this.terminate(context, match, session);
    if (match.activity === "Pending" || !match.replId) {
      void vscode.window.showWarningMessage(
        "The linked REPL is not ready to release. Wait for startup or inspect pending compute in Sessions.",
      );
      return;
    }
    const details = sessionDetails({ ...context, session })
      .filter(([name]) => name !== "Host")
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n");
    const question = previous
      ? `Session mode changed. ${label} for the previous mode?`
      : `${label}?`;
    const answer = await vscode.window.showWarningMessage(
      question,
      {
        modal: true,
        detail: `${describeHost(host)}\n${details}\nThis releases only the current context, not other attached notebooks.`,
      },
      label,
    );
    if (answer !== label) return;
    if (!(await this.valid(context)) || !this.unchanged(context, session))
      return this.stale();
    try {
      await this.manager.releaseLinked(host.target, match, () =>
        this.unchanged(context, session),
      );
      void vscode.window.showInformationMessage(
        `Released REPL handle ${session.hcId} on ${host.label}.`,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not confirm ${label} for ${session.hcId ?? session.livySessionId} on ${host.label}. ${causeText(error, "release")} Check access and refresh Sessions to verify remote state.`,
      );
    }
  }

  private unchanged(
    context: SessionContext,
    session: SessionSnapshot,
  ): boolean {
    const latest = this.manager.snapshot(context.host.target, session.mode);
    return (
      this.current() === context &&
      latest.generation === session.generation &&
      latest.hcId === session.hcId &&
      latest.livySessionId === session.livySessionId &&
      !latest.replacing
    );
  }

  async show(version?: number): Promise<void> {
    if (version === undefined) await this.ready();
    if (version !== undefined && !this.context(version)) return;
    await vscode.commands.executeCommand("fabricConnect.sessions.focus");
  }

  async join(context: SessionContext, row: LinkedSession): Promise<void> {
    if (this.current() !== context || row.joinBlocked) return this.stale();
    const { host } = context;
    const answer = await vscode.window.showWarningMessage(
      "Reconnect to the existing session and reuse its variables and state?",
      {
        modal: true,
        detail: `${describeHost(host)}\nSession: ${row.livyId}\nThis will not create new compute or run code.`,
      },
      "Join",
    );
    if (answer !== "Join") return;
    if (!(await this.valid(context))) return this.stale();
    try {
      await this.manager.reconnect(
        host.target,
        row,
        () => this.current() === context,
      );
      void vscode.window.showInformationMessage(
        `Reconnected to ${row.livyId} on ${host.label}.`,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not verify the saved session on ${host.label}. ${causeText(error, "join")} Check the active notebook, account, module setup and idle state, then refresh Sessions. No compute was created.`,
      );
    }
  }

  async terminate(
    context: SessionContext,
    row: LinkedSession,
    local?: SessionSnapshot,
  ): Promise<void> {
    if (this.current() !== context || row.replacing) return this.stale();
    const { host, session } = context;
    const detail = `${describeHost({ ...host, target: { ...host.target, environmentId: row.environmentId } })}\nSession: ${row.livyId} · ${row.activity}${local ? `\nTracked as isolated: ${local.state}` : ""}${row.activity === "Pending" ? "\nFabric may not support cancelling this queued session. Check monitoring to confirm." : ""}`;
    if (
      (await vscode.window.showWarningMessage(
        local && local.mode !== session.mode
          ? "Session mode changed. Stop the previous session and interrupt running work?"
          : "Stop this Livy session and interrupt running work?",
        { modal: true, detail },
        "Stop",
      )) !== "Stop"
    )
      return;
    if (this.current() !== context) return this.stale();
    if (
      row.isHighConcurrency !== false ||
      row.hasHcLink ||
      (session.hcId && session.livySessionId === row.livyId)
    ) {
      const warning =
        "Shared or unknown session: stopping compute interrupts running work in ALL attached notebooks. This is not a REPL release.";
      if (
        (await vscode.window.showWarningMessage(
          warning,
          { modal: true, detail },
          "Stop Shared Compute",
        )) !== "Stop Shared Compute"
      )
        return;
    }
    if (
      !(await this.valid(context)) ||
      (local && !this.unchanged(context, local))
    )
      return this.stale();
    try {
      await this.manager.terminateLinked(
        host.target,
        row,
        () => this.current() === context,
        local?.mode,
      );
      void vscode.window.showInformationMessage(
        `Stopped or already gone on ${host.label}: ${row.livyId}.`,
      );
    } catch (error) {
      const forgotten =
        local &&
        this.current()?.host === host &&
        !this.manager.hasSession(host.target, local.mode);
      void vscode.window.showErrorMessage(
        `${local ? "Could not confirm Stop Session" : "Stop not confirmed"} for ${row.livyId} on ${host.label}.${forgotten ? " The local handle was forgotten." : ""} ${causeText(error, "stop")} Check access and refresh Sessions or use Fabric monitoring to verify remote state.`,
      );
    }
  }
}
