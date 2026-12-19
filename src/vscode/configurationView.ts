/**
 * Configuration view (top of the Fabric side bar), like the Databricks
 * extension's: what this repo signs in as and where its code runs.
 *
 * - Account: the Microsoft account; switch it or sign out.
 * - Tenant: the tenant the repo signs in to; switch it.
 * - Execution host: workspace, Lakehouse and optional Environment for code
 *   without a Lakehouse of its own; capacity is derived read-only context.
 * - Python modules: whether `import` uses your working tree (Local) or the
 *   Fabric environment's installed packages (Remote); change it. Same
 *   state and text as the status bar item (`ModuleStager`).
 * - Session mode: Isolated (a Livy session per notebook) or High
 *   concurrency (one shared Spark session, a REPL per notebook); change it.
 *
 * Session details use the same local observation as the status bar.
 */

import * as vscode from "vscode";
import {
  type ComputeProfile,
  capacityDisplayName,
  hostOf,
} from "../core/computeProfile";
import type { SessionMode } from "../core/livySessionManager";
import type { ModulesDescription } from "../core/moduleStaging";
import type { SignInManager } from "./signIn";
import {
  describeHost,
  sessionDetails,
  stopLabel,
  type SessionDisplay,
} from "./sessionControls";

type Node =
  | { kind: "account" }
  | { kind: "tenant" }
  | { kind: "compute"; profile: ComputeProfile | undefined; error?: string }
  | { kind: "modules"; description: ModulesDescription }
  | { kind: "sessionMode" }
  | {
      kind: "variableLibrary";
      library: { name: string; variableCount: number } | undefined;
    }
  | {
      kind: "detail";
      label: string;
      value: string;
      icon: string;
      contextValue?: string;
      tooltip?: string;
      command?: vscode.Command;
    };

export class ConfigurationView
  implements vscode.TreeDataProvider<Node>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly sessionNode: Node = { kind: "sessionMode" };
  private display: SessionDisplay = { reason: "Resolving host…" };

  updateSession(display: SessionDisplay): void {
    this.display = display;
    this.changed.fire(this.sessionNode);
  }

  constructor(
    private readonly signIn: SignInManager,
    private readonly compute: () => Promise<ComputeProfile | undefined>,
    /** Why the capacity's real name is not shown, when it is not. */
    private readonly nameHiddenReason: (
      profile: ComputeProfile,
    ) => string | undefined,
    /** Python modules mode, as `ModuleStager.describe` reports it. */
    private readonly modules: () => Promise<ModulesDescription>,
    private readonly variableLibrary: () =>
      | { name: string; variableCount: number }
      | undefined,
    private readonly sessionMode: () => SessionMode,
  ) {}

  dispose(): void {
    this.changed.dispose();
  }

  refresh(): void {
    this.changed.fire(undefined);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const none = vscode.TreeItemCollapsibleState.None;
    switch (node.kind) {
      case "account": {
        const profile = this.signIn.current();
        const item = new vscode.TreeItem("Account", none);
        item.description = profile?.account;
        if (this.signIn.accountSignedIn()) {
          item.iconPath = new vscode.ThemeIcon("account");
          item.tooltip = "The Microsoft account this repo signs in with.";
        } else {
          item.iconPath = new vscode.ThemeIcon("warning");
          item.tooltip = `This repo signs in as ${profile?.account ?? "an account"} that is not signed in to VS Code. Sign in again to use it.`;
        }
        item.contextValue = "fabricConfigAccount";
        return item;
      }
      case "tenant": {
        const profile = this.signIn.current();
        const item = new vscode.TreeItem("Tenant", none);
        item.description = profile?.tenantName ?? profile?.tenantId;
        item.tooltip = `Tenant ${profile?.tenantId ?? ""}`;
        item.iconPath = new vscode.ThemeIcon("organization");
        item.contextValue = "fabricConfigTenant";
        return item;
      }
      case "compute": {
        const profile = node.profile;
        const hosted = profile === undefined ? undefined : hostOf(profile);
        const item = new vscode.TreeItem(
          "Execution host",
          hosted === undefined
            ? none
            : vscode.TreeItemCollapsibleState.Expanded,
        );
        if (node.error !== undefined) {
          item.description = "invalid";
          item.tooltip = node.error;
          item.iconPath = new vscode.ThemeIcon("warning");
        } else if (hosted === undefined) {
          item.description = "not selected";
          item.tooltip =
            "Pick the workspace and Lakehouse that host code without its own Lakehouse.";
          item.iconPath = new vscode.ThemeIcon("plug");
          item.command = {
            title: "Select Execution Host",
            command: "fabric-connect.connectCompute",
          };
        } else {
          item.description = `${hosted.workspaceName ?? "workspace"} / ${hosted.lakehouseName ?? "Lakehouse"}`;
          item.iconPath = new vscode.ThemeIcon("server-environment");
        }
        item.contextValue =
          hosted === undefined
            ? "fabricConfigCompute"
            : "fabricConfigCompute connected";
        return item;
      }
      case "modules": {
        const item = new vscode.TreeItem("Python modules", none);
        item.description = node.description.label;
        item.tooltip = node.description.tooltip;
        item.iconPath = new vscode.ThemeIcon(node.description.icon);
        item.contextValue = "fabricConfigModules";
        item.command = {
          title: "Python Modules",
          command: "fabric-connect.pythonModules",
        };
        return item;
      }
      case "sessionMode": {
        const shared = this.sessionMode() === "highConcurrency";
        const item = new vscode.TreeItem(
          "Session mode",
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = "fabric-connect.configuration.sessionMode";
        item.description = shared ? "High concurrency" : "Isolated";
        item.tooltip = shared
          ? "Notebooks and files share one Spark session per host Lakehouse; each notebook runs in its own REPL."
          : "Each notebook runs in its own Livy session; files share one.";
        item.iconPath = new vscode.ThemeIcon(shared ? "layers" : "vm");
        item.contextValue = "fabricConfigSessionMode";
        item.tooltip +=
          " Use the inline Session Mode action or the Command Palette to change mode.";
        return item;
      }
      case "variableLibrary": {
        const item = new vscode.TreeItem("Variable library", none);
        item.description = node.library
          ? `${node.library.name} · ${node.library.variableCount} variables`
          : "not selected";
        item.iconPath = new vscode.ThemeIcon("symbol-variable");
        item.contextValue = "fabricConfigVariableLibrary";
        item.command = {
          title: "Variable Library",
          command: "fabric-connect.variableLibrary",
        };
        return item;
      }
      case "detail": {
        const item = new vscode.TreeItem(node.label, none);
        item.description = node.value;
        item.iconPath = new vscode.ThemeIcon(node.icon);
        item.contextValue = node.contextValue;
        item.tooltip = node.tooltip;
        item.command = node.command;
        item.accessibilityInformation = {
          label: [node.label, node.value].filter(Boolean).join(": "),
        };
        return item;
      }
    }
  }

  /** Why a capacity shows the name it does, when that needs saying. */
  private capacityTooltip(p: ComputeProfile): string | undefined {
    if (p.capacityLabel !== undefined) {
      const { capacityLabel: _label, ...listed } = p;
      return `Your name for this capacity (listed as '${capacityDisplayName(listed)}'). Rename it with the pencil.`;
    }
    const hidden = this.nameHiddenReason(p);
    return hidden === undefined
      ? undefined
      : `${hidden} Give it a name with the pencil (Name This Capacity…).`;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (node === undefined) {
      // Signed out: the view's welcome content offers Sign In.
      if (this.signIn.current() === undefined) {
        return [];
      }
      let compute: Node;
      try {
        compute = { kind: "compute", profile: await this.compute() };
      } catch (error) {
        compute = {
          kind: "compute",
          profile: undefined,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return [
        { kind: "account" },
        { kind: "tenant" },
        compute,
        { kind: "modules", description: await this.modules() },
        this.sessionNode,
        { kind: "variableLibrary", library: this.variableLibrary() },
      ];
    }
    if (node.kind === "sessionMode") {
      if (!this.signIn.current()) return [];
      const display = this.display;
      if ("reason" in display) {
        return [
          {
            kind: "detail",
            label: display.recovery?.title ?? "Host",
            value: display.reason,
            icon: "info",
            command: display.recovery,
            tooltip: display.reason,
          },
        ];
      }
      const details: Node[] = sessionDetails(display).map(([label, value]) => ({
        kind: "detail",
        label,
        value,
        icon: label === "Host" ? "database" : "info",
        tooltip:
          label === "Host" ? describeHost(display.host) : `${label}: ${value}`,
      }));
      const action = (label: string, command: string, icon: string): Node => ({
        kind: "detail",
        label,
        value: "",
        icon,
        tooltip: `${label} · ${describeHost(display.host)}`,
        command: { title: label, command, arguments: [display.version] },
      });
      details.push(
        action(
          "Show Livy Sessions",
          "fabric-connect.showLivySessions",
          "list-unordered",
        ),
      );
      const stop = stopLabel(display.session);
      if (stop)
        details.push(
          action(stop, "fabric-connect.stopLivySession", "debug-stop"),
        );
      return details;
    }
    if (node.kind !== "compute" || node.profile === undefined) {
      return [];
    }
    const p = node.profile;
    const hosted = hostOf(p);
    if (hosted === undefined) {
      return [];
    }
    const unnamed = "(name not saved)";
    const details: Node[] = [
      {
        kind: "detail",
        label: "Host Lakehouse",
        value: `${hosted.lakehouseName ?? unnamed} · ${hosted.workspaceName ?? unnamed}`,
        icon: "database",
        contextValue: "fabricConfigHost",
      },
    ];
    if (hosted.environmentId !== undefined) {
      details.push({
        kind: "detail",
        label: "Environment",
        value: hosted.environmentName ?? unnamed,
        icon: "package",
      });
    }
    details.push({
      kind: "detail",
      label: "Capacity",
      value: [capacityDisplayName(p), p.sku].filter(Boolean).join(" · "),
      icon: "server",
      contextValue: "fabricConfigCapacity",
      tooltip: this.capacityTooltip(p),
    });
    return details;
  }
}
