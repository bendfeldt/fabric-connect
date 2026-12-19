import * as vscode from "vscode";
import { AuthError, FabricApiError } from "../core/errors";
import type { LinkedSession } from "../core/livyCatalog";
import type { LivySessionManager } from "../core/livySessionManager";
import type {
  SessionContext,
  SessionControls,
  SessionDisplay,
} from "./sessionControls";

type Node = {
  item: vscode.TreeItem;
  children?: Node[];
  session?: LinkedSession;
};

function message(label: string, command?: vscode.Command): Node {
  const item = new vscode.TreeItem(label);
  item.tooltip = label;
  item.command = command;
  return { item };
}

const retry: vscode.Command = {
  command: "fabric-connect.sessions.refresh",
  title: "Refresh Sessions",
};

function sessionNode(context: SessionContext, session: LinkedSession): Node {
  const { host } = context;
  const { target } = host;
  if (session.stopPending) {
    const item = new vscode.TreeItem(session.livyId);
    item.id = `fabric-session-${session.livyId}`;
    item.contextValue = "";
    item.description = "Stop pending";
    item.tooltip = `Fabric accepted the stop for ${session.livyId} on ${host.label}. Refresh to confirm termination.`;
    item.accessibilityInformation = { label: item.tooltip };
    return { item, session };
  }
  const info = session.details ?? {};
  const children: Node[] = [];
  const tooltip: string[] = [];
  const group = (title: string, fields: Record<string, string | undefined>) => {
    const entries: Node[] = [];
    for (const [label, value] of Object.entries(fields)) {
      if (!value) continue;
      const item = new vscode.TreeItem(label);
      item.description = value;
      item.tooltip = `${label}: ${value}`;
      item.accessibilityInformation = { label: item.tooltip };
      entries.push({ item });
      tooltip.push(item.tooltip);
    }
    if (entries.length)
      children.push({
        item: new vscode.TreeItem(
          title,
          vscode.TreeItemCollapsibleState.Expanded,
        ),
        children: entries,
      });
  };
  const association = session.current
    ? "Current"
    : session.activeScope
      ? "Saved link"
      : "Other scope or mode";
  const mode =
    session.mode === "highConcurrency" ? "High concurrency" : "Isolated";
  group("Local link", {
    Association: association,
    "Linked account": "Signed-in account (not proof of submitter)",
    Mode: mode,
    Host: host.label,
    Tenant: target.tenantId,
    Workspace: target.workspaceId,
    Lakehouse: target.lakehouseId,
    Environment: session.environmentId,
    Join: session.joinBlocked ?? "Reconnect to this saved session",
    Terminate: session.replacing
      ? "Wait for replacement to finish."
      : undefined,
  });
  group("Fabric session", {
    State: session.activity,
    Monitoring: session.state,
    Name: session.name,
    "Session ID": session.livyId,
    "HC handle": session.hcId,
    "REPL ID": session.replId,
    Sharing:
      session.hasHcLink && session.isHighConcurrency === false
        ? "Conflicting evidence: HC link present"
        : session.isHighConcurrency === undefined
          ? "Unknown"
          : session.isHighConcurrency
            ? "High concurrency"
            : "Isolated",
    "Application ID": info.sparkApplicationId,
    "Job ID": session.jobInstanceId,
    Job: session.jobType,
    Item: session.itemName,
    Type: info.itemType,
    Origin: info.origin,
    Operation: info.operationName,
    Attempt: info.attemptNumber,
    "Max attempts": info.maxNumberOfAttempts,
  });
  group("Fabric timing", {
    Submitted: session.submittedDateTime,
    Started: info.startDateTime,
    Ended: info.endDateTime,
    Queued: info.queuedDuration,
    Running: info.runningDuration,
    Total: info.totalDuration,
  });
  group("Spark resources", {
    Runtime: info.runtimeVersion,
    Capacity: info.capacityId,
    "Driver cores": info.driverCores,
    "Driver memory (GB)": info.driverMemory,
    "Executor cores": info.executorCores,
    "Executor memory (GB)": info.executorMemory,
    Executors: info.numExecutors,
    "Dynamic allocation": info.isDynamicAllocationEnabled,
    "Max executors": info.dynamicAllocationMaxExecutors,
  });
  const item = new vscode.TreeItem(
    `${session.activity} · ${session.name ?? session.itemName ?? "Spark session"}`,
    vscode.TreeItemCollapsibleState.Collapsed,
  );
  item.id = `fabric-session-${session.livyId}`;
  item.description = `${session.livyId.slice(0, 8)} · ${mode} · ${association}`;
  item.tooltip = tooltip.join("\n");
  item.accessibilityInformation = {
    label: `${item.label}, ${item.description}. ${tooltip.join(". ")}`,
  };
  item.contextValue = [
    session.joinBlocked ? "" : "join",
    session.replacing ? "" : "terminate",
    session.current && session.hcId && !session.replacing ? "release" : "",
  ]
    .join(" ")
    .trim();
  return { item, session, children };
}

export class SessionsView
  implements vscode.TreeDataProvider<Node>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private roots: Node[] = [];
  private display: SessionDisplay = { reason: "Resolving host…" };
  private visible = false;
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private acting = false;
  private revision = 0;
  private delay = 30_000;
  private notBefore = 0;
  private manualRevision = 0;
  private pausedAccount?: number;
  private readonly lifecycle: vscode.Disposable;

  constructor(
    private readonly manager: LivySessionManager,
    private readonly controls: SessionControls,
    private readonly current: () => SessionContext | undefined,
  ) {
    this.lifecycle = manager.onDidChangeSession(() => {
      void this.refresh(false);
    });
  }

  getTreeItem(node: Node) {
    return node.item;
  }
  getChildren(node?: Node) {
    return node ? (node.children ?? []) : this.roots;
  }

  update(display: SessionDisplay): void {
    this.display = display;
    this.invalidate();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible || this.disposed) return;
    this.visible = visible;
    this.invalidate();
  }

  private invalidate(): void {
    this.roots = [];
    void this.refresh(false);
  }

  private publish(rows: Node[]): void {
    this.roots = rows;
    this.changed.fire();
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.notBefore = 0;
      void this.refresh(false);
    }, delay);
  }

  private showPaused(): void {
    this.publish([
      message(
        "Automatic checks paused. Check sign-in and select Refresh to retry.",
        retry,
      ),
    ]);
  }

  refresh(manual = true): Promise<void> {
    clearTimeout(this.timer);
    ++this.revision;
    if (!this.visible || this.disposed || this.acting) return Promise.resolve();
    if ("reason" in this.display) {
      this.publish([message(this.display.reason, this.display.recovery)]);
      return Promise.resolve();
    }
    if (!manual && !this.manager.supportsSilentReads) {
      this.publish([
        message(
          "Refresh to verify linked sessions. Automatic checks require silent sign-in.",
          retry,
        ),
      ]);
      return Promise.resolve();
    }
    if (!manual && this.pausedAccount === this.manager.accountRevision) {
      this.showPaused();
      return Promise.resolve();
    }
    if (manual) this.manualRevision = this.revision;
    const remaining = this.notBefore - Date.now();
    if (!manual && remaining > 0) {
      this.publish([
        message(
          "Session checks paused after a failed request. Waiting to retry.",
          retry,
        ),
      ]);
      this.schedule(remaining);
      return Promise.resolve();
    }
    if (!this.roots.length)
      this.publish([message("Checking linked sessions…")]);
    // Coalesce lifecycle events. A switch invalidates the old result immediately,
    // but waits for its in-flight read before issuing any more requests.
    this.running ??= Promise.resolve().then(async () => {
      while (
        this.visible &&
        !this.disposed &&
        !this.acting &&
        (this.manager.supportsSilentReads ||
          this.manualRevision === this.revision) &&
        !("reason" in this.display)
      ) {
        const revision = this.revision;
        const polling = revision !== this.manualRevision;
        const context = this.display;
        const valid = () =>
          revision === this.revision && context === this.current();
        try {
          const result = await this.manager.linkedSessions(
            context.host.target,
            valid,
            { polling },
          );
          if (valid()) {
            const nodes = result.rows.map((row) => sessionNode(context, row));
            if (result.incomplete)
              nodes.push(
                message(
                  "Some links could not be verified. Refresh or check Fabric monitoring.",
                  retry,
                ),
              );
            else if (!nodes.length)
              nodes.push(
                message(
                  "No linked live sessions. Run a cell or check Fabric monitoring.",
                  retry,
                ),
              );
            this.delay = 30_000;
            this.notBefore = 0;
            this.pausedAccount = undefined;
            this.publish(nodes);
          }
        } catch (error) {
          const authUnavailable =
            error instanceof AuthError ||
            (error instanceof Error && error.cause instanceof AuthError);
          const cause =
            error instanceof FabricApiError
              ? error
              : error instanceof Error && error.cause instanceof FabricApiError
                ? error.cause
                : undefined;
          if (
            valid() &&
            polling &&
            (authUnavailable || cause?.status === 401)
          ) {
            this.pausedAccount = this.manager.accountRevision;
            this.showPaused();
            break;
          }
          if (valid() || cause?.status === 429) {
            this.delay = Math.min(
              2_147_483_647,
              Math.max(
                Math.min(this.delay * 2, 300_000),
                (cause?.retryAfterSeconds ?? 0) * 1000,
              ),
            );
            this.notBefore = Date.now() + this.delay;
          }
          if (valid()) {
            this.publish([
              message(
                "Session check incomplete. Check Lakehouse access and connectivity, then retry.",
                retry,
              ),
            ]);
          }
        }
        if (revision === this.revision) {
          if (
            valid() &&
            this.manager.supportsSilentReads &&
            this.pausedAccount !== this.manager.accountRevision
          )
            this.schedule(this.delay);
          break;
        }
        if (this.notBefore > Date.now() && this.manager.supportsSilentReads) {
          void this.refresh(false);
          break;
        }
      }
      this.running = undefined;
    });
    return this.running;
  }

  async act(
    action: "join" | "terminate" | "release",
    node?: Node,
  ): Promise<void> {
    if (
      this.acting ||
      !this.visible ||
      !node?.session ||
      !node.item.contextValue?.split(" ").includes(action)
    )
      return;
    const { livyId } = node.session;
    // Polls rebuild every node, so act on the row shown now for the same session.
    const shown = () =>
      this.roots.find(
        (row) =>
          row.session?.livyId === livyId &&
          row.item.contextValue?.split(" ").includes(action),
      )?.session;
    const context = this.current();
    if (!context || context !== this.display || !shown())
      return this.controls.stale();
    this.acting = true;
    clearTimeout(this.timer);
    ++this.revision;
    try {
      await this.running;
      if (!this.visible) return;
      const session = shown();
      if (this.current() !== context || !session) return this.controls.stale();
      // Release re-resolves the local handle; it must still be the row shown.
      if (action === "release") {
        if (session.hcId !== context.session.hcId) return this.controls.stale();
        await this.controls.stop(context.version);
      } else await this.controls[action](context, session);
    } finally {
      this.acting = false;
      await this.refresh(false);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.visible = false;
    this.revision++;
    clearTimeout(this.timer);
    this.lifecycle.dispose();
    this.roots = [];
    this.changed.dispose();
  }
}
