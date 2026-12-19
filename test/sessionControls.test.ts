import assert from "node:assert/strict";
import Module from "node:module";
import { test } from "node:test";
import type { StatusBarItem } from "vscode";
import { FabricApiError } from "../src/core/errors";
import {
  LivySessionManager,
  type SessionMode,
} from "../src/core/livySessionManager";
import { NEVER_CANCELLED, type FabricRequestOptions } from "../src/core/types";
import { computeHost } from "../src/core/livyHost";

const profile = {
  tenantId: "87654321-4321-4321-4321-cba987654321",
  workspaceId: "12345678-1234-1234-1234-123456789abc",
  lakehouseId: "11111111-2222-3333-4444-555555555555",
  environmentId: "22222222-3333-4444-5555-666666666666",
  capacityId: "99999999-8888-7777-6666-555555555555",
  lakehouseName: "Test",
};
const host = computeHost(profile)!;
const uri = {
  scheme: "file",
  fsPath: "/repo/A.Notebook/notebook-content.py",
  toString() {
    return this.fsPath;
  },
};
const notebook = {
  uri,
  notebookType: "fabric-notebook-source",
  metadata: {
    fabricRoot: {
      metadata: { dependencies: { lakehouse: { default_lakehouse: "" } } },
    },
  },
};
const disposable = () => ({ dispose() {} });
let editorChanged: () => void = () => {};
let notebookChanged: () => void = () => {};
let saved: (document: { uri: typeof uri }) => void = () => {};
const bars: (StatusBarItem & { visible: boolean })[] = [];
const notices: string[] = [];
const commands: string[] = [];
const ui = {
  activeNotebookEditor: undefined as { notebook: typeof notebook } | undefined,
  activeTextEditor: undefined as
    | {
        document: {
          uri: typeof uri;
          isDirty?: boolean;
          getText?: () => string;
        };
      }
    | undefined,
  onDidChangeActiveNotebookEditor: (listener: () => void) => {
    notebookChanged = listener;
    return disposable();
  },
  onDidChangeActiveTextEditor: (listener: () => void) => {
    editorChanged = listener;
    return disposable();
  },
  createStatusBarItem(id: string, _alignment: number, priority: number) {
    const item = {
      id,
      priority,
      visible: false,
      show() {
        this.visible = true;
      },
      hide() {
        this.visible = false;
      },
      dispose() {
        this.hide();
      },
    };
    bars.push(item as unknown as (typeof bars)[number]);
    return item;
  },
  withProgress: (_: unknown, task: () => unknown) => task(),
  showWarningMessage: async (
    _message: string,
    _options?: { detail: string },
    _action?: string,
  ): Promise<string | undefined> => undefined,
  showInformationMessage: (message: string) => notices.push(message),
  showErrorMessage: (message: string) => notices.push(message),
};
const vscode = {
  commands: { executeCommand: async (name: string) => commands.push(name) },
  window: ui,
  workspace: {
    notebookDocuments: [notebook],
    onDidSaveTextDocument: (listener: typeof saved) => {
      saved = listener;
      return disposable();
    },
    onDidChangeNotebookDocument: disposable,
  },
  notebooks: { createNotebookController: disposable },
  StatusBarAlignment: { Left: 1 },
  ProgressLocation: { Notification: 1 },
  EventEmitter: class {
    event = disposable;
    fire() {}
    dispose() {}
  },
  TreeItem: class {
    constructor(
      readonly label: string,
      readonly collapsibleState?: number,
    ) {}
  },
  ThemeIcon: class {},
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
};
const loader = Module as unknown as {
  _load: (request: string, parent: unknown, main: boolean) => unknown;
};
const load = loader._load;
loader._load = (request, parent, main) =>
  request === "vscode" ? vscode : load(request, parent, main);
const { SessionControls } =
  require("../src/vscode/sessionControls") as typeof import("../src/vscode/sessionControls");
const { SessionsView } =
  require("../src/vscode/sessionsView") as typeof import("../src/vscode/sessionsView");
const { ConfigurationView } =
  require("../src/vscode/configurationView") as typeof import("../src/vscode/configurationView");
const { FabricNotebookController } =
  require("../src/vscode/notebookController") as typeof import("../src/vscode/notebookController");
loader._load = load;

function setup(backgroundReads = true) {
  commands.length = notices.length = bars.length = 0;
  ui.activeNotebookEditor = ui.activeTextEditor = undefined;
  const state = {
    signedIn: true,
    bound: false,
    mode: "isolated" as SessionMode,
    rows: [
      {
        livyId: "session-id",
        state: "InProgress",
        jobType: "SparkSession",
        isHighConcurrency: false,
        jobInstanceId: "run-one",
      },
      {
        livyId: "shared",
        state: "InProgress",
        jobType: "SparkSession",
        isHighConcurrency: true,
      },
      { livyId: "finished", state: "Failed", jobType: "SparkSession" },
      { livyId: "unknown", state: "InProgress", jobType: "SparkSession" },
      { livyId: "batch", state: "InProgress", jobType: "SparkBatch" },
    ],
    fail: "",
    failure: new Error("remote error") as Error,
    deleteStatus: 200,
    hcRepl: "repl" as string | undefined,
    detailMissing: false,
    hcState: "Idle",
    hcId: "handle",
    hcSession: "shared",
    activity: "idle",
    pause: undefined as (() => Promise<void>) | undefined,
    calls: [] as FabricRequestOptions[],
    resolve: async () => host,
    compute: async () => profile,
  };
  const api = {
    async request<T>(options: FabricRequestOptions) {
      state.calls.push(options);
      const path = options.path;
      if (path.endsWith("/livySessions")) await state.pause?.();
      if (options.method === "DELETE" && state.deleteStatus === 404)
        throw new FabricApiError("Missing", {
          operation: "stop session",
          status: 404,
        });
      if (
        state.detailMissing &&
        options.method === "GET" &&
        path.includes("/sessions/")
      )
        throw new FabricApiError("Missing", {
          operation: "check session",
          status: 404,
        });
      if (
        state.fail &&
        path.endsWith(state.fail) &&
        (options.method === "DELETE" || state.fail === "/livySessions")
      )
        throw state.failure;
      const body = path.endsWith("/livySessions")
        ? { value: state.rows }
        : path.includes("/highConcurrencySessions")
          ? {
              id: state.hcId,
              state: state.hcState,
              sessionId: state.hcSession,
              replId: state.hcRepl,
            }
          : {
              id: path.includes("/sessions/")
                ? path.split("/").at(-1)
                : "session-id",
              state: state.activity,
            };
      return {
        status: options.method === "DELETE" ? state.deleteStatus : 200,
        body: body as T,
      };
    },
  };
  const store = new Map<string, string | undefined>();
  const manager = new LivySessionManager(api, store, {
    pollingClient: backgroundReads ? api : undefined,
    sessionMode: () => state.mode,
  });
  manager.identityChanged("one");
  const view = new ConfigurationView(
    { current: () => (state.signedIn ? {} : undefined) } as never,
    async () => profile,
    () => undefined,
    async () => ({
      mode: "remote",
      label: "Remote",
      tooltip: "",
      icon: "cloud",
    }),
    () => undefined,
    () => state.mode,
  );
  let pane: InstanceType<typeof SessionsView>;
  const controller = new FabricNotebookController(
    manager,
    { resolveTargetIfMapped: async () => undefined } as never,
    () => state.compute(),
    {} as never,
    () => (state.signedIn ? profile.tenantId : undefined),
    async (resolve) => resolve(),
    async () => ({}) as never,
    {
      logicalNames: async () => () => undefined,
      localBinding: async () => (state.bound ? profile : undefined),
    },
    (display) => {
      view.updateSession(display);
      pane?.update(display);
    },
  );
  const controls = new SessionControls(
    manager,
    () => controller.currentSession(),
    () => state.resolve(),
    () => controller.waitForHost(),
  );
  pane = new SessionsView(manager, controls, () => controller.currentSession());
  const open = async () => {
    pane.setVisible(true);
    await pane.refresh();
    return pane.getChildren();
  };
  return {
    pane,
    open,
    state,
    view,
    controller,
    manager,
    controls,
    store,
    deletes: () =>
      state.calls
        .filter((call) => call.method === "DELETE")
        .map((call) => call.path),
  };
}

test("one passive target drives both surfaces through editor changes, binding, start, release and sign-out", async () => {
  const { controller, manager, state, view, controls, deletes } = setup();
  await controller.refreshHostStatus();
  const parent = (await view.getChildren()).find(
    (node) => node.kind === "sessionMode",
  )!;
  const details = async () =>
    (await view.getChildren(parent)).map((node) => view.getTreeItem(node));
  const [hostItem, item] = bars;
  assert.deepEqual(
    bars.map((bar) => bar.id),
    ["fabric-connect.livyHost", "fabric-connect.livySession"],
  );
  assert.equal(item.command, "fabric-connect.showLivySessions");
  assert.ok(item.priority! < hostItem.priority! && item.priority! > 48);
  assert.match(item.text, /No session/);
  assert.equal(
    controller.currentSession()?.host.target.environmentId,
    profile.environmentId,
  );
  assert.deepEqual(
    (await details()).map((row) => row.label),
    ["State", "Host", "Show Livy Sessions"],
  );
  assert.equal(state.calls.length, 0);
  await manager.startSession(host.target, NEVER_CANCELLED);
  assert.match(item.text, /idle.*session-/);
  assert.match(String(item.tooltip), /session-id/);
  assert.equal((await details())[1].description, "session-id");
  let finish!: () => void;
  state.compute = () =>
    new Promise((resolve) => {
      finish = () => resolve(profile);
    });
  const late = controller.refreshHostStatus();
  state.compute = async () => profile;
  ui.activeNotebookEditor = { notebook };
  notebookChanged();
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await late;
  assert.equal(item.visible, false);
  assert.equal(item.tooltip, undefined);
  assert.equal(
    typeof hostItem.command === "object" && hostItem.command.command,
    "fabric-connect.bindDefaultLakehouse",
  );
  assert.equal(
    (await details())[0].command?.command,
    "fabric-connect.bindDefaultLakehouse",
  );
  state.bound = true;
  state.mode = "highConcurrency";
  ui.activeNotebookEditor = undefined;
  ui.activeTextEditor = { document: { uri } };
  editorChanged();
  await new Promise((resolve) => setImmediate(resolve));
  const current = controller.currentSession()!;
  assert.equal(current.host.target.sessionScope, uri.toString());
  assert.match(hostItem.text, /bound on this machine/);
  assert.equal(hostItem.command, undefined);
  assert.match(item.text, /No session/);
  await manager.startSession(current.host.target, NEVER_CANCELLED);
  for (const value of ["shared", "handle", "repl"]) {
    assert.ok(String(item.tooltip).includes(value));
    assert.ok((await details()).some((row) => row.description === value));
  }
  const release = (await details()).at(-1)!;
  assert.equal(release.label, "Release current REPL");
  state.resolve = async () => current.host;
  ui.showWarningMessage = async (_, options, action) => {
    assert.match(options!.detail, /HC handle: handle/);
    return action;
  };
  await controls.stop(release.command?.arguments?.[0]);
  assert.equal(deletes().length, 1);
  assert.match(deletes()[0], /highConcurrencySessions\/handle$/);
  assert.match(item.text, /No session/);
  assert.equal((await details()).length, 3);
  state.signedIn = false;
  await controller.refreshHostStatus();
  assert.deepEqual(await view.getChildren(), []);
  assert.equal(item.visible, false);
  controller.dispose();
  view.dispose();
});

test("palette Show waits for activation and an in-flight text editor refresh; saving changes the active host", async () => {
  const { controller, controls } = setup();
  ui.showWarningMessage = async () => undefined;
  await controls.show();
  assert.deepEqual(commands, ["fabricConnect.sessions.focus"]);
  let lakehouseId = profile.lakehouseId;
  ui.activeTextEditor = {
    document: {
      uri,
      isDirty: false,
      getText: () =>
        `# Fabric notebook source\n\n# METADATA ********************\n\n# META ${JSON.stringify({ dependencies: { lakehouse: { default_lakehouse: lakehouseId, default_lakehouse_workspace_id: profile.workspaceId } } })}\n`,
    },
  };
  editorChanged();
  await controls.show();
  assert.equal(commands.length, 2);
  assert.equal(
    controller.currentSession()?.host.target.lakehouseId,
    profile.lakehouseId,
  );
  lakehouseId = "";
  saved({ uri });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.currentSession(), undefined);
  assert.equal(bars[1].visible, false);
  controller.dispose();
});

test("same-tenant account change cannot label the old account’s session current or reuse it", async () => {
  const { controller, manager, state, open, pane } = setup();
  await controller.waitForHost();
  manager.identityChanged("account-one");
  await manager.startSession(host.target, NEVER_CANCELLED);
  assert.match(bars[1].text, /idle/);
  const old = controller.currentSession()!;
  manager.identityChanged("account-two");
  assert.match(bars[1].text, /No session/);
  assert.equal(manager.hasSession(host.target), false);
  assert.notEqual(controller.currentSession(), old);
  const rows = await open();
  assert.equal(rows.length, 1);
  assert.match(String(rows[0].item.label), /No linked live sessions/);
  pane.dispose();
  assert.equal(state.calls.filter((call) => call.method === "POST").length, 1);
  manager.identityChanged("account-one");
  assert.equal(manager.snapshot(host.target).state, "Saved (unverified)");
  controller.dispose();
});

test("direct Stop cancels a changed remote identity after confirmation and offers recovery on list failure", async () => {
  const { controller, manager, state, controls, deletes } = setup();
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  ui.showWarningMessage = async (_, __, action) => {
    if (action === "Stop") state.rows[0].jobInstanceId = "run-two";
    return action;
  };
  await controls.stop();
  assert.equal(manager.hasSession(host.target), true);
  state.fail = "/livySessions";
  await controls.stop();
  assert.equal(manager.hasSession(host.target), false);
  assert.deepEqual(deletes(), []);
  controller.dispose();
});

test("direct Stop can stop the tracked session anyway when the host listing fails", async () => {
  const { controller, manager, state, controls, deletes } = setup();
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.fail = "/livySessions";
  let choose = async () => {};
  ui.showWarningMessage = async (_, __, ___, stop?: string) => {
    await choose();
    return stop;
  };
  choose = async () => {
    state.resolve = async () => ({
      ...host,
      target: { ...host.target, lakehouseId: "other" },
    });
  };
  await controls.stop();
  assert.equal(manager.hasSession(host.target), true);
  assert.deepEqual(deletes(), []);
  state.resolve = async () => host;
  choose = async () => {};
  await controls.stop();
  assert.equal(manager.hasSession(host.target), false);
  assert.equal(deletes().length, 1);
  assert.match(deletes()[0], /\/sessions\/session-id$/);
  assert.match(notices.at(-1)!, /session-id/);
  controller.dispose();
});

test("Release Anyway deletes only the tracked HC handle when the host listing fails", async () => {
  const { controller, manager, state, controls, deletes } = setup();
  state.mode = "highConcurrency";
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.fail = "/livySessions";
  ui.showWarningMessage = async (_, __, ___, release?: string) =>
    release === "Release Anyway" ? release : undefined;
  await controls.stop();
  assert.equal(manager.hasSession(host.target), false);
  assert.equal(deletes().length, 1);
  assert.match(deletes()[0], /\/highConcurrencySessions\/handle$/);
  assert.match(notices.at(-1)!, /Released REPL handle handle/);
  controller.dispose();
});

test("Stop Anyway reports a pending or failed DELETE with its cause", async () => {
  const { controller, manager, state, controls } = setup();
  await controller.waitForHost();
  state.rows = [];
  ui.showWarningMessage = async (_, __, ___, stop?: string) => stop;
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.deleteStatus = 202;
  await controls.stop();
  assert.match(
    notices.at(-1)!,
    /Stop Session not confirmed for session-id .*forgotten.*stop pending\./,
  );
  state.deleteStatus = 200;
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.fail = "/sessions/session-id";
  await controls.stop();
  assert.match(notices.at(-1)!, /Cause: remote error/);
  controller.dispose();
});

test("direct Stop rechecks saved isolated IDs, requires shared warning and can forget a terminal ID locally", async () => {
  const { controller, controls, manager, store, state, deletes } = setup();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const [key] = store.keys();
  manager.identityChanged("one");
  store.set(key, "unknown");
  await controller.refreshHostStatus();
  const prompts: string[] = [];
  ui.showWarningMessage = async (_, __, action) => {
    if (action) prompts.push(action);
    return action === "Stop Shared Compute" ? undefined : action;
  };
  await controls.stop();
  assert.ok(prompts.includes("Stop Shared Compute"));
  assert.deepEqual(deletes(), []);
  assert.equal(store.get(key), "unknown");
  state.rows[3].state = "Succeeded";
  await controls.stop();
  assert.ok(prompts.includes("Forget Locally"));
  assert.equal(store.get(key), undefined);
  assert.deepEqual(deletes(), []);
  controller.dispose();
});

test("queued HC links need exact IDs but not a ready REPL, and cannot be joined", async (t) => {
  const { controller, state, manager, pane, open, controls, deletes } = setup();
  t.after(() => pane.dispose());
  state.mode = "highConcurrency";
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  manager.identityChanged(undefined); // sign out and in: forget in-memory state
  manager.identityChanged("one");
  state.rows[1].state = "NotStarted";
  state.hcRepl = undefined;
  ui.showWarningMessage = async (_, __, action) => action;
  for (const stage of ["NotStarted", "AcquiringHighConcurrencySession"]) {
    state.hcState = stage;
    const [row] = await open();
    assert.equal(row.session?.activity, "Pending");
    assert.equal(row.session.hcId, "handle");
    assert.equal(row.session.replId, undefined);
    assert.equal(row.item.contextValue, "terminate");
    await assert.rejects(
      manager.reconnect(host.target, row.session, () => true),
    );
    await controls.stop();
    assert.deepEqual(deletes(), []);
  }
  state.hcId = "mismatch";
  assert.equal((await open())[0].session, undefined);
  state.hcId = "handle";
  state.hcSession = "unlisted";
  assert.equal((await open())[0].session, undefined);
  state.hcSession = "shared";
  state.rows[1].state = "InProgress";
  assert.equal((await open())[0].session, undefined);
  state.hcState = "Idle";
  assert.equal((await open())[0].session, undefined);
  controller.dispose();
});

test("a queued DELETE 404 preserves the link for retry once compute exists", async (t) => {
  const { controller, manager, state, controls, pane, open } = setup();
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.rows[0].state = "NotStarted";
  state.deleteStatus = 404;
  ui.showWarningMessage = async (_, __, action) => action;
  await controls.stop();
  assert.equal(manager.hasSession(host.target), true);
  assert.equal((await open())[0].session?.activity, "Pending");
  state.rows[0].state = "InProgress";
  state.deleteStatus = 200;
  await controls.stop();
  assert.equal(manager.hasSession(host.target), false);
  controller.dispose();
});

test("a detail 404 does not confirm termination while monitoring still lists a queued session", async (t) => {
  const { controller, manager, state, controls, pane, open } = setup();
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.rows[0].state = "NotStarted";
  state.detailMissing = true;
  state.deleteStatus = 202;
  ui.showWarningMessage = async (_, __, action) => action;
  await controls.stop();
  assert.equal((await open())[0].session?.stopPending, true);
  assert.equal((await open())[0].session?.stopPending, true);
  state.rows.shift();
  assert.equal((await open())[0].session, undefined);
  controller.dispose();
});

test("an isolated first link and isolated monitoring flag cannot suppress a sibling HC warning", async (t) => {
  const { controller, manager, state, controls, pane, open, store, deletes } =
    setup();
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const [key] = store.keys();
  store.set(key.replace("livy-session/", "livy-hc-session/"), "handle");
  state.hcSession = "session-id";
  const prompts: string[] = [];
  ui.showWarningMessage = async (_, __, action) => {
    if (action) prompts.push(action);
    return action === "Stop" ? action : undefined;
  };
  const rows = await open();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item.contextValue, "terminate");
  assert.match(
    String(rows[0].item.tooltip),
    /Conflicting evidence: HC link present/,
  );
  await pane.act("terminate", rows[0]);
  await controls.stop();
  assert.deepEqual(prompts, [
    "Stop",
    "Stop Shared Compute",
    "Stop",
    "Stop Shared Compute",
  ]);
  assert.deepEqual(deletes(), []);
  controller.dispose();
});

test("accepted HC stop remains pending through cancellation and expired handles; terminal evidence clears original links", async (t) => {
  const { controller, state, manager, pane, open, store } = setup();
  t.after(() => pane.dispose());
  state.mode = "highConcurrency";
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const [key] = store.keys();
  const sibling = key.replace(
    "/account-",
    `/notebook-${"a".repeat(64)}/account-`,
  );
  store.set(sibling, "handle");
  state.deleteStatus = 202;
  ui.showWarningMessage = async (_, __, action) => action;
  const [shared] = await open();
  assert.match(shared.item.contextValue!, /release/);
  await pane.act("terminate", shared);
  assert.equal(manager.snapshot(host.target).hcId, "handle");
  state.activity = "shutting_down";
  state.hcState = "Dead";
  await pane.refresh();
  const [pending] = pane.getChildren();
  assert.match(String(pending.item.description), /Stop pending/);
  assert.ok(!pending.item.contextValue);
  assert.equal(manager.snapshot(host.target).hcId, "handle");
  state.rows[1].state = "Cancelled";
  await pane.refresh();
  assert.equal(manager.snapshot(host.target).hcId, undefined);
  assert.equal(store.get(sibling), undefined);
  assert.match(notices.join("\n"), /not confirmed/i);
  assert.doesNotMatch(notices.join("\n"), /stopped or already gone/i);
  controller.dispose();
});

test("an inconclusive missing monitor row stays pending and later confirmation does not detach a replacement", async (t) => {
  const { controller, state, manager, pane, open } = setup();
  t.after(() => pane.dispose());
  state.mode = "highConcurrency";
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.deleteStatus = 202;
  ui.showWarningMessage = async (_, __, action) => action;
  await pane.act("terminate", (await open())[0]);
  const [old] = state.rows.splice(1, 1);
  await pane.refresh();
  assert.match(String(pane.getChildren()[0].item.description), /Stop pending/);
  assert.ok(
    pane
      .getChildren()
      .some((node) => /could not be verified/.test(String(node.item.label))),
  );
  manager.forgetLocal(host.target, state.mode);
  state.hcId = "replacement";
  state.hcSession = "new-session";
  state.rows.push({ ...old, livyId: state.hcSession });
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.rows.push({ ...old, state: "Cancelled" });
  await pane.refresh();
  assert.equal(manager.snapshot(host.target).hcId, "replacement");
  assert.equal(pane.getChildren().length, 1);
  assert.equal(pane.getChildren()[0].session?.current, true);
  controller.dispose();
});

test("HTTP 202 detaches the local session but keeps verified pending compute visible until gone", async (t) => {
  const { controller, manager, state, controls, deletes, pane, open } = setup();
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.deleteStatus = 202;
  ui.showWarningMessage = async (_, __, action) => action;
  await controls.stop();
  assert.equal(deletes().length, 1);
  assert.equal(manager.hasSession(host.target), false);
  const [pending] = await open();
  assert.equal(pending.session?.livyId, "session-id");
  assert.match(String(pending.item.description), /Stop pending/);
  assert.doesNotMatch(pending.item.contextValue!, /join/);
  state.rows[0].state = "Cancelled";
  await pane.refresh();
  assert.equal(pane.getChildren()[0].session, undefined);
  pane.dispose();
  assert.match(notices.join("\n"), /could not confirm/i);
  assert.doesNotMatch(notices.join("\n"), /stopped or already gone/i);
  controller.dispose();
});

test("pane hides unlinked and non-session rows, confirms sibling shared impact and reports failure", async () => {
  const { controller, manager, state, deletes, open, pane } = setup();
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.mode = "highConcurrency";
  await manager.startSession(
    { ...host.target, sessionScope: "other-notebook" },
    NEVER_CANCELLED,
  );
  state.mode = "isolated";
  state.fail = "/sessions/shared";
  const rows = await open();
  assert.deepEqual(
    rows.map((node) => node.session?.livyId),
    ["session-id", "shared"],
  );
  assert.match(String(rows[0].item.description), /Current/);
  assert.equal(rows[1].item.contextValue, "terminate");
  assert.doesNotMatch(String(rows[1].item.tooltip), /other-notebook/);
  // A forged argument cannot name a session the pane is not showing.
  const stale: string[] = [];
  ui.showWarningMessage = async (message) => (stale.push(message), undefined);
  await pane.act("terminate", {
    ...rows[0],
    session: { ...rows[0].session!, livyId: "forged" },
  });
  assert.deepEqual(deletes(), []);
  assert.match(stale.join(), /selection changed/);
  const confirmations: string[] = [];
  ui.showWarningMessage = async (message, options, action) => {
    if (!action) return;
    confirmations.push(message);
    assert.ok(options!.detail.includes(profile.lakehouseId));
    assert.match(options!.detail, /session-id|shared/);
    return action;
  };
  await pane.act("terminate", rows[1]);
  await pane.act("terminate", pane.getChildren()[0]);
  pane.dispose();
  assert.equal(confirmations.length, 3);
  assert.match(confirmations[1], /ALL attached notebooks/);
  assert.equal(deletes().length, 2);
  assert.match(notices.join("\n"), /Stopped or already gone.*session-id/);
  assert.match(notices.join("\n"), /not confirmed.*shared/);
  controller.dispose();
});

test("a failed Stop names the service cause once", async (t) => {
  const { controller, manager, state, open, pane } = setup();
  t.after(() => (pane.dispose(), controller.dispose()));
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.fail = "/sessions/session-id";
  state.failure = new FabricApiError("Forbidden by workspace policy.", {
    operation: "stop session",
    status: 403,
    remediation: "Ask a workspace admin for access.",
  });
  ui.showWarningMessage = async (_, __, action) => action;
  await pane.act("terminate", (await open())[0]);
  const error = notices.at(-1)!;
  assert.match(error, /Cause: Forbidden by workspace policy\. Check access/);
  assert.doesNotMatch(error, /Next step|workspace admin/);
});

test("a row rebuilt by a refresh still acts; a vanished row reads as stale and sends nothing", async (t) => {
  const { controller, manager, state, deletes, open, pane } = setup();
  t.after(() => (pane.dispose(), controller.dispose()));
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const warnings: string[] = [];
  ui.showWarningMessage = async (message, _, action) => {
    warnings.push(message);
    return action === "Stop" ? action : undefined;
  };
  const [row] = await open();
  await pane.refresh();
  assert.notEqual(pane.getChildren()[0], row);
  await pane.act("terminate", row);
  assert.deepEqual(warnings, [
    "Stop this Livy session and interrupt running work?",
  ]);
  const stopped = deletes();
  assert.equal(stopped.length, 1, "the refreshed row is stopped");
  state.rows = state.rows.filter((entry) => entry.livyId !== "session-id");
  await pane.refresh();
  warnings.length = 0;
  await pane.act("terminate", row);
  assert.deepEqual(deletes(), stopped);
  assert.deepEqual(warnings, [
    "The active host or session selection changed. Refresh Sessions and select again.",
  ]);
});

test("cancelling unknown-sharing warning, changing hosts or stale remote state never deletes", async () => {
  const { controller, manager, state, deletes, pane, open, store } = setup();
  await manager.startSession(host.target, NEVER_CANCELLED);
  manager.identityChanged("one");
  store.set(store.keys().next().value!, "unknown");
  await controller.refreshHostStatus();
  await open();
  const prompts: string[] = [];
  ui.showWarningMessage = async (_, __, action) => {
    if (action) prompts.push(action);
    return action === "Stop" ? action : undefined;
  };
  await pane.act("terminate", pane.getChildren()[0]);
  assert.deepEqual(prompts, ["Stop", "Stop Shared Compute"]);
  state.resolve = async () => ({
    ...host,
    target: { ...host.target, sessionScope: "other" },
  });
  ui.showWarningMessage = async (_, __, action) => action;
  await pane.act("terminate", pane.getChildren()[0]);
  state.resolve = async () => host;
  ui.showWarningMessage = async (_, __, action) => {
    if (action === "Stop Shared Compute") state.rows[3].state = "Succeeded";
    return action;
  };
  await pane.act("terminate", pane.getChildren()[0]);
  pane.dispose();
  assert.deepEqual(deletes(), []);
  controller.dispose();
});

test("pane marks current compute and rejects a selection after an identity change", async () => {
  const { controller, state, manager, open, pane, deletes } = setup();
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const [row] = await open();
  assert.match(String(row.item.description), /Current/);
  ui.showWarningMessage = async (_, __, action) => {
    if (action) {
      state.signedIn = false;
      await controller.refreshHostStatus();
    }
    return action;
  };
  await pane.act("terminate", row);
  pane.dispose();
  assert.deepEqual(deletes(), []);
  controller.dispose();
});

test("confirmed isolated stop returns to No session even on a failed DELETE without claiming success", async () => {
  const { controller, controls, state, manager, deletes } = setup();
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const before = controller.currentSession()!;
  state.fail = "/sessions/session-id";
  ui.showWarningMessage = async (_, __, action) => action;
  await controls.stop(before.version);
  assert.equal(deletes().length, 1);
  assert.match(bars[1].text, /No session/);
  assert.deepEqual(
    notices.map((message) => message.startsWith("Could not confirm")),
    [true],
  );
  await controls.stop(before.version);
  assert.equal(deletes().length, 1);
  controller.dispose();
});

test("Join requires confirmation; a changed HC mapping cannot be released", async (t) => {
  const { manager, controller, pane, state, open, deletes } = setup();
  t.after(() => pane.dispose());
  state.mode = "highConcurrency";
  await controller.refreshHostStatus();
  await manager.startSession(host.target, NEVER_CANCELLED);
  manager.identityChanged(undefined); // sign out and in: forget in-memory state
  manager.identityChanged("one");
  state.calls = [];
  const [row] = await open();
  assert.match(row.item.contextValue!, /join/);
  ui.showWarningMessage = async (message) => {
    assert.match(message, /variables and state/);
    return undefined;
  };
  await pane.act("join", row);
  assert.equal(manager.snapshot(host.target).state, "Saved (unverified)");
  ui.showWarningMessage = async (_, __, action) => action;
  await pane.act("join", pane.getChildren()[0]);
  assert.equal(pane.getChildren()[0].session?.current, true);
  assert.ok(state.calls.every((call) => call.method === "GET"));
  ui.showWarningMessage = async (_, __, action) => {
    state.hcRepl = "changed";
    return action;
  };
  await pane.act("release", pane.getChildren()[0]);
  pane.dispose();
  assert.deepEqual(deletes(), []);
  controller.dispose();
});

test("visible pane coalesces refresh, drops late account results and stops on hide", async () => {
  const { manager, controller, pane, state } = setup();
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  let resume!: () => void;
  state.pause = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  state.calls = [];
  pane.setVisible(true);
  assert.match(String(pane.getChildren()[0].item.label), /Checking/);
  await new Promise((resolve) => setImmediate(resolve));
  const next = pane.refresh();
  assert.equal(state.calls.length, 1);
  manager.identityChanged("second");
  resume();
  await next;
  assert.match(String(pane.getChildren()[0].item.label), /No linked/);
  assert.equal(state.calls.length, 1);
  pane.setVisible(false);
  manager.identityChanged("one");
  await pane.refresh();
  assert.equal(state.calls.length, 1);
  pane.dispose();
  controller.dispose();
});

test("a transport without a silent contract requires explicit refresh even on lifecycle changes", async (t) => {
  const { manager, controller, pane, state } = setup(false);
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  state.calls = [];
  pane.setVisible(true);
  await controller.refreshHostStatus();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.calls.length, 0);
  assert.match(String(pane.getChildren()[0].item.label), /Refresh/);
  await pane.refresh();
  assert.equal(pane.getChildren()[0].session?.current, true);
  controller.dispose();
});

test("visible polling backs off after failure, retries, and disposes every timer", async (t) => {
  const { manager, controller, pane, state, open } = setup();
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  const timers = new Map<object, { ms: number; run: () => void }>();
  let clock = 100_000;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(
    globalThis,
    "setTimeout",
    (callback: () => void, ms: number) => {
      const id = {};
      timers.set(id, {
        ms,
        run: () => {
          timers.delete(id);
          callback();
        },
      });
      return id;
    },
  );
  t.mock.method(globalThis, "clearTimeout", (id: object) => timers.delete(id));
  const tick = async (ms: number) => {
    assert.equal(timers.size, 1);
    const [timer] = timers.values();
    assert.equal(timer.ms, ms);
    timer.run();
    await new Promise((resolve) => setImmediate(resolve));
  };
  await open();
  state.fail = "/livySessions";
  await tick(30_000);
  assert.match(String(pane.getChildren()[0].item.label), /incomplete/);
  clock += 10_000;
  const calls = state.calls.length;
  const [deadline] = timers.values();
  await controller.refreshHostStatus();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.calls.length, calls);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, deadline.ms - 10_000);
  state.fail = "";
  await tick(50_000);
  assert.ok(pane.getChildren()[0].session?.current);
  state.pause = async () => {
    throw new FabricApiError("throttled", {
      operation: "list",
      status: 429,
      retryAfterSeconds: 90,
    });
  };
  await tick(30_000);
  state.pause = undefined;
  clock += 5_000;
  manager.identityChanged("one");
  await tick(85_000);
  pane.setVisible(false);
  assert.equal(timers.size, 0);
  await open();
  await tick(30_000);
  state.signedIn = false;
  await controller.refreshHostStatus();
  assert.equal(timers.size, 0);
  state.signedIn = true;
  await controller.refreshHostStatus();
  await pane.refresh();
  pane.dispose();
  assert.equal(timers.size, 0);
  controller.dispose();
});

test("expanded tree and accessible tooltip expose only grouped, typed session details", async (t) => {
  const { manager, controller, pane, state, open } = setup();
  t.after(() => pane.dispose());
  await controller.waitForHost();
  await manager.startSession(host.target, NEVER_CANCELLED);
  Object.assign(state.rows[0], {
    livyName: "Spark work",
    sparkApplicationId: "application_1",
    capacityId: profile.capacityId,
    runtimeVersion: "1.3",
    driverMemory: 4,
    executorCores: 2,
    isDynamicAllocationEnabled: false,
    queuedDuration: { value: 5, timeUnit: "Seconds" },
    submitter: { id: "do-not-render" },
    log: "do-not-render",
    livySessionItemResourceUri: "https://example.com/?sig=do-not-render",
  });
  const [node] = await open();
  assert.equal(
    node.item.collapsibleState,
    vscode.TreeItemCollapsibleState.Collapsed,
  );
  const groups = pane.getChildren(node);
  assert.deepEqual(
    groups.map((group) => group.item.label),
    ["Local link", "Fabric session", "Fabric timing", "Spark resources"],
  );
  const descriptions = groups.flatMap((group) =>
    pane.getChildren(group).map((child) => child.item.description),
  );
  for (const value of [
    "application_1",
    "run-one",
    "5 Seconds",
    "false",
    "1.3",
    "4",
    profile.capacityId,
  ]) {
    assert.ok(descriptions.includes(value));
    assert.ok(node.item.accessibilityInformation?.label.includes(value));
  }
  assert.doesNotMatch(JSON.stringify(node), /do-not-render/);
  controller.dispose();
});
