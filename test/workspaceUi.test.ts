import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

const standIn = String.raw`
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const load = Module._load;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-workspace-ui-"));
const tenantId = "11111111-1111-1111-1111-111111111111";
const capacityId = "22222222-2222-2222-2222-222222222222";
const legacyCapacityId = "88888888-8888-8888-8888-888888888888";
const workspaceId = "33333333-3333-3333-3333-333333333333";
const lakehouseId = "44444444-4444-4444-4444-444444444444";
const nextLakehouseId = "55555555-5555-5555-5555-555555555555";
const environmentId = "66666666-6666-6666-6666-666666666666";
const nextEnvironmentId = "77777777-7777-7777-7777-777777777777";
const localFile = path.join(temp, ".fabric", "local.json");
const errors = [], executedCommands = [], quickPickTitles = [], warnings = [];
let messageHandler, applied = true, saved = true;
const notebookUri = {
  fsPath: path.join(temp, "Example.Notebook", "notebook-content.ipynb"),
  toString() { return this.fsPath; }
};
const notebook = {
  uri: notebookUri, notebookType: "fabric-notebook",
  metadata: { fabricRoot: { metadata: { keep: "untouched" } } },
  async save() { return saved; }
};
const disposable = () => ({ dispose() {} });
const vscode = {
  EventEmitter: class {
    event = () => disposable();
    fire() {}
    dispose() {}
  },
  StatusBarAlignment: { Left: 1 },
  ProgressLocation: { Notification: 1 },
  QuickPickItemKind: { Separator: -1 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TreeItem: class {
    constructor(label, collapsibleState) {
      this.label = label; this.collapsibleState = collapsibleState;
    }
  },
  ThemeIcon: class { constructor(id) { this.id = id; } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  ViewColumn: { Beside: 2 },
  WorkspaceEdit: class {
    set(uri, edits) { this.uri = uri; this.edits = edits; }
  },
  NotebookEdit: { updateNotebookMetadata: metadata => ({ metadata }) },
  commands: { async executeCommand(...args) { executedCommands.push(args); } },
  workspace: {
    notebookDocuments: [notebook], textDocuments: [],
    onDidSaveTextDocument: () => disposable(),
    onDidChangeNotebookDocument: () => disposable(),
    async applyEdit(edit) {
      if (applied) notebook.metadata = edit.edits[0].metadata;
      return applied;
    }
  },
  window: {
    visibleNotebookEditors: [{ notebook }],
    onDidChangeActiveNotebookEditor: () => disposable(),
    onDidChangeActiveTextEditor: () => disposable(),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    async showInformationMessage(_message, ...items) { return items.at(-1); },
    async showWarningMessage(message) { warnings.push(message); },
    async showErrorMessage(message) { errors.push(message); },
    async showInputBox() { return "My capacity"; },
    async showQuickPick(items, options = {}) {
      quickPickTitles.push(options.title ?? options.placeHolder);
      return items.find(item => item.value !== undefined && item.value.id !== "");
    },
    async withProgress(_options, action) { return action(); },
    createWebviewPanel: () => ({
      reveal() {}, onDidDispose: disposable,
      webview: {
        html: "",
        onDidReceiveMessage(handler) { messageHandler = handler; return disposable(); }
      }
    })
  }
};
Module._load = function(request, parent, isMain) {
  return request === "vscode" ? vscode : load.call(this, request, parent, isMain);
};
const { ComputeConnection } = require(sourceRoot + "/vscode/computeConnection.js");
const { LakehousePanel } = require(sourceRoot + "/vscode/lakehousePanel.js");
const { LakehousesView, lakehouseTreeItem } = require(sourceRoot + "/vscode/lakehousesView.js");
const { LakehouseBindingStore } = require(sourceRoot + "/vscode/lakehouseBindingStore.js");
const { readComputeProfile, writeComputeProfile } = require(sourceRoot + "/core/computeProfile.js");
const { getLakehouseAttachments } = require(sourceRoot + "/core/notebookCodec.js");
fs.mkdirSync(path.dirname(localFile));
fs.writeFileSync(path.join(temp, ".gitignore"), ".fabric/\n");
const initial = {
  tenantId, capacityId, capacityName: "Capacity " + capacityId.slice(0, 8),
  workspaceId, workspaceName: "Workspace", lakehouseId, lakehouseName: "Old host",
  environmentId, environmentName: "Old environment"
};
fs.writeFileSync(localFile, writeComputeProfile('{"unrelated":{"keep":true}}', initial));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function refreshFixture() {
  const response = deferred(), started = deferred();
  let capacityRequests = 0, workspaceRequests = 0;
  const api = { async request(options) {
    if (options.path === "/capacities") {
      capacityRequests += 1;
      if (capacityRequests > 1) return { body: { value: [{
        id: legacyCapacityId, displayName: "Capacity " + legacyCapacityId.slice(0, 8), sku: "", region: "", state: "Unknown"
      }] } };
      started.resolve();
      return response.promise;
    }
    if (options.path === "/v1.0/myorg/capacities") return { body: { value: [] } };
    if (options.path === "/workspaces") {
      workspaceRequests += 1;
      return { body: { value: [
        { id: workspaceId, displayName: "Workspace", capacityId: workspaceRequests === 1 ? capacityId : legacyCapacityId }
      ] } };
    }
    if (options.path.endsWith("/lakehouses")) return { body: { value: [
      { id: nextLakehouseId, displayName: "New host" }
    ] } };
    if (options.path.endsWith("/environments")) return { body: { value: [
      { id: nextEnvironmentId, displayName: "New environment" }
    ] } };
    throw new Error("Unexpected request: " + options.path);
  }};
  const connection = new ComputeConnection(api, temp, async () => tenantId);
  const refresh = connection.refreshCapacityName(tenantId);
  const finish = () => response.resolve({ body: { value: [{
    id: capacityId, displayName: "Actual capacity", sku: "F8", state: "Active"
  }] } });
  return { connection, refresh, started: started.promise, finish };
}
function hostFixture(state = "Active") {
  const api = { async request(options) {
    if (options.path === "/capacities") return { body: { value: [{
      id: capacityId, displayName: "Actual capacity", sku: "F8", region: "West Europe", state
    }] } };
    if (options.path === "/v1.0/myorg/capacities") return { body: { value: [] } };
    if (options.path === "/workspaces") return { body: { value: [{
      id: workspaceId, displayName: "Workspace", capacityId
    }] } };
    if (options.path.endsWith("/lakehouses")) return { body: { value: [{
      id: nextLakehouseId, displayName: "New host"
    }] } };
    if (options.path.endsWith("/environments")) return { body: { value: [{
      id: nextEnvironmentId, displayName: "New environment"
    }] } };
    throw new Error("Unexpected request: " + options.path);
  } };
  return new ComputeConnection(api, temp, async () => tenantId);
}
function probeFixture(respond) {
  return new ComputeConnection({ async request(options) {
    const answer = respond(options.path);
    if (answer instanceof Error) throw answer;
    return { body: answer };
  } }, temp, async () => tenantId);
}

function apiError(status) {
  const { FabricApiError } = require(sourceRoot + "/core/errors.js");
  return new FabricApiError("x", { operation: "call Fabric API", status });
}
async function panelFixture(bound = true) {
  const bindings = new LakehouseBindingStore(temp);
  if (bound) {
    await bindings.set(notebookUri, { tenantId, workspaceId, lakehouseId, lakehouseName: "Old host" });
  }
  const api = { async request() { return { body: { value: [
    { id: nextLakehouseId, displayName: "New default" }
  ] } }; } };
  const targets = { async resolveTargetIfMapped() { return { tenantId, workspaceId }; } };
  const panel = new LakehousePanel(
    api, targets, async () => undefined, bindings
  );
  await panel.show(notebookUri);
  return bindings;
}
`;

function runConsumer(script: string): void {
  execFileSync(
    process.execPath,
    [
      "-e",
      `const sourceRoot = ${JSON.stringify(path.resolve(__dirname, "../src"))};
${standIn}
(async () => {
  try {
    ${script}
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });`,
    ],
    { stdio: "pipe" },
  );
}

test("capacity-name refresh does not reconnect after disconnect", () => {
  runConsumer(`
    const fixture = refreshFixture();
    await fixture.started;
    await fixture.connection.disconnect();
    fixture.finish();
    await fixture.refresh;
    assert.equal(await fixture.connection.current(), undefined);
  `);
});

test("connecting selects a host and derives its capacity from the workspace", () => {
  runConsumer(`
    fs.writeFileSync(localFile, writeComputeProfile(undefined, {
      tenantId, capacityId: legacyCapacityId, capacityName: "Legacy capacity"
    }));
    const connection = hostFixture();
    assert.equal(await connection.connect(), true);
    assert.deepEqual(await connection.current(), {
      tenantId,
      capacityId,
      capacityName: "Actual capacity",
      sku: "F8",
      workspaceId,
      workspaceName: "Workspace",
      lakehouseId: nextLakehouseId,
      lakehouseName: "New host",
      environmentId: nextEnvironmentId,
      environmentName: "New environment"
    });
    assert.ok(quickPickTitles.some(title => /workspace/i.test(title)));
  `);
});

test("a legacy capacity-only profile is not a connected execution host", () => {
  runConsumer(`
    fs.writeFileSync(localFile, writeComputeProfile(undefined, {
      tenantId, capacityId, capacityName: "Legacy capacity"
    }));
    const connection = hostFixture();
    await connection.refreshStatus();
    assert.deepEqual(
      executedCommands.find(args => args[0] === "setContext" && args[1] === "fabricConnect.computeConnected"),
      ["setContext", "fabricConnect.computeConnected", false]
    );
  `);
});

test("Lakehouses remain browsable without a selected execution host", () => {
  runConsumer(`
    const bindings = new LakehouseBindingStore(temp);
    const api = { async request(options) {
      if (options.path === "/capacities") return { body: { value: [{
        id: capacityId, displayName: "Actual capacity", sku: "F8", region: "West Europe", state: "Active"
      }] } };
      if (options.path === "/v1.0/myorg/capacities") return { body: { value: [] } };
      if (options.path === "/workspaces") return { body: { value: [{
        id: workspaceId, displayName: "Workspace", capacityId
      }] } };
      throw new Error("Unexpected request: " + options.path);
    } };
    const view = new LakehousesView(
      api,
      async () => tenantId,
      bindings
    );
    view.setTarget(notebookUri);
    const children = await view.getChildren();
    const workspace = children.find(node => node.kind === "workspace" && node.workspace.id === workspaceId);
    assert.ok(workspace);
    assert.equal(view.getTreeItem(workspace).description, "F8 · Actual capacity");
    assert.ok(!children.some(node => node.kind === "message" && /Connect/i.test(node.label)));
    view.dispose();
  `);
});

const discovery = String.raw`
  const { LakehouseLiveness } = require(sourceRoot + "/vscode/lakehouseLiveness.js");
  const workspaces = ["Test", "Dev", "Prod", "Other", "Archive", "Stage"].map(
    displayName => ({ id: "id-" + displayName, displayName })
  );
  const stored = new Map(), calls = [], before = JSON.stringify(notebook.metadata);
  let query, prefill, active = 0, peak = 0, failure, gate, tenant = tenantId, cancel;
  const state = {
    get: key => stored.get(key),
    async update(key, value) {
      await new Promise(resolve => setImmediate(resolve));
      if (value === undefined) stored.delete(key);
      else stored.set(key, value);
    }
  };
  vscode.window.showInputBox = async options => { prefill = options.value; return query; };
  vscode.window.withProgress = async (options, action) => {
    assert.equal(options.cancellable, true);
    const token = { isCancellationRequested: false };
    cancel = () => { token.isCancellationRequested = true; };
    return action({ report() {} }, token);
  };
  const api = { async request({ path, method }) {
    assert.equal(method, "GET");
    calls.push(path);
    if (path === "/workspaces") return { body: { value: workspaces } };
    if (path.endsWith("/capacities")) return { body: { value: [] } };
    const name = path.split("/")[2].slice(3);
    active++;
    peak = Math.max(peak, active);
    try {
      if (gate) { gate.started.resolve(); await gate.finish.promise; }
      await new Promise(resolve => setImmediate(resolve));
      if (name === failure) throw Error("offline");
      const names = ["Dev", "Prod", "Test"].includes(name) ? ["Store", "Logs"] : ["Logs"];
      return { body: { value: names.map(displayName => ({ id: name + displayName, displayName })) } };
    } finally { active--; }
  } };
  function create(root = temp) {
    const current = async () => tenant;
    const view = new LakehousesView(api, current, new LakehouseBindingStore(root),
      undefined, undefined, new LakehouseLiveness(api, current), state);
    view.setTarget(notebookUri);
    return view;
  }
  const view = create();
  async function search(value) { query = value; await view.filter(); }
  const groups = nodes => nodes.filter(n => n.kind === "workspace");
  const names = nodes => groups(nodes).map(n => n.workspace.displayName);
  const messages = nodes => nodes.filter(n => n.kind === "message").map(n => n.label).join(" ");
`;

test("Lakehouses searches unopened workspaces, reuses live matches and clears back to lazy browsing", () => {
  runConsumer(
    discovery +
      `
    await search("  sToR  ");
    const roots = await view.getChildren();
    assert.equal(roots[0].kind, "attachedGroup");
    assert.match(messages(roots), /sToR/);
    assert.deepEqual(names(roots), ["Dev", "Prod", "Test"]);
    assert.ok(peak > 0 && peak <= 4);
    const reads = calls.length;
    for (const row of groups(roots)) {
      const children = await view.getChildren(row);
      assert.deepEqual(children.map(n => n.lakehouse.name), ["Store"]);
      assert.equal(children[0].lakehouse.workspaceId, row.workspace.id);
      assert.match(view.getTreeItem(children[0]).contextValue, / live/);
    }
    await search(undefined);
    assert.equal(prefill, "sToR");
    assert.deepEqual(names(await view.getChildren()), names(roots));
    assert.equal(calls.length, reads);
    await search("dev");
    const [dev] = groups(await view.getChildren());
    assert.deepEqual((await view.getChildren(dev)).map(n => n.lakehouse.name), ["Logs", "Store"]);
    await search(".*");
    assert.match(messages(await view.getChildren()), /no matches/i);
    const count = calls.filter(p => p.endsWith("/lakehouses")).length;
    await search(" ");
    const all = groups(await view.getChildren());
    assert.equal(all.length, workspaces.length);
    assert.equal(calls.filter(p => p.endsWith("/lakehouses")).length, count);
    await view.getChildren(all[0]);
    assert.equal(calls.filter(p => p.endsWith("/lakehouses")).length, count + 1);
    assert.equal(JSON.stringify(notebook.metadata), before);
    assert.equal(stored.size, 0);
  `,
  );
});

test("Lakehouses reports incomplete coverage and refresh retries an active filter", () => {
  runConsumer(
    discovery +
      `
    failure = "Dev";
    await search("Store");
    const roots = await view.getChildren();
    assert.deepEqual(names(roots), ["Prod", "Test"]);
    assert.match(messages(roots), /incomplete.*Dev.*refresh/i);
    await search("missing");
    assert.doesNotMatch(messages(await view.getChildren()), /no matches/i);
    failure = undefined;
    await view.recheck();
    assert.match(messages(await view.getChildren()), /no matches/i);
  `,
  );
});

test("A new Lakehouse query filters the last sweep without new requests until Refresh", () => {
  runConsumer(
    discovery +
      `
    await search("Store");
    const reads = calls.length;
    await search("logs");
    assert.equal(calls.length, reads);
    const roots = await view.getChildren();
    assert.equal(groups(roots).length, workspaces.length);
    const [first] = groups(roots);
    assert.deepEqual((await view.getChildren(first)).map(n => n.lakehouse.name), ["Logs"]);
    await view.recheck();
    assert.equal(calls.filter(p => p.endsWith("/lakehouses")).length, 2 * workspaces.length);
    // A different tenant must not reuse the sweep even without identityChanged().
    tenant = "other-tenant";
    await search("Store");
    assert.equal(calls.filter(p => p.endsWith("/lakehouses")).length, 3 * workspaces.length);
    // Account change (same tenant) clears it via identityChanged().
    view.identityChanged();
    await search("Store");
    assert.equal(calls.filter(p => p.endsWith("/lakehouses")).length, 4 * workspaces.length);
  `,
  );
});

test("A cancelled Lakehouse sweep leaves nothing for the next query to reuse", () => {
  runConsumer(
    discovery +
      `
    gate = { started: deferred(), finish: deferred() };
    const pending = search("Store");
    await gate.started.promise;
    const previous = gate;
    gate = undefined;
    cancel();
    previous.finish.resolve();
    await pending;
    const lists = () => calls.filter(p => p.endsWith("/lakehouses")).length;
    const sent = lists();
    await search("Store");
    assert.equal(lists(), sent + workspaces.length);
    assert.deepEqual(names(await view.getChildren()), ["Dev", "Prod", "Test"]);
  `,
  );
});

test("Incomplete Lakehouse results name at most three workspaces", () => {
  runConsumer(
    discovery +
      `
    const request = api.request;
    api.request = options => options.path.endsWith("/lakehouses")
      ? Promise.reject(Error("offline")) : request(options);
    await search("Store");
    assert.match(messages(await view.getChildren()),
      /could not list Lakehouses in Test, Dev, Prod and 3 more\\. Refresh/);
  `,
  );
});

test("A matching workspace with unavailable Lakehouses remains pinnable with retry", () => {
  runConsumer(
    discovery +
      `
    failure = "Dev";
    await search("dev");
    const roots = await view.getChildren();
    assert.deepEqual(names(roots), ["Dev"]);
    const [dev] = groups(roots);
    const reads = calls.length;
    await view.setPinned(dev, true);
    assert.equal(groups(await view.getChildren())[0].pinned, true);
    const children = await view.getChildren(dev);
    assert.match(messages(children), /could not list.*Dev.*refresh/i);
    assert.equal(children[0].command.command, "fabric-connect.lakehouses.refresh");
    assert.equal(calls.length, reads);
    failure = undefined;
    await view.recheck();
    const [retry] = groups(await view.getChildren());
    assert.equal((await view.getChildren(retry)).length, 2);
  `,
  );
});

test("Malformed Lakehouse search pages cannot yield definitive no matches", () => {
  runConsumer(
    discovery +
      `
    const request = api.request;
    for (const body of [undefined, {}, { value: "bad" }, { value: [{ id: "x" }] },
      { value: [{ displayName: "Expected" }] }, { value: [], continuationToken: 1 }]) {
      let sent = false;
      api.request = options => options.path === "/workspaces/id-Dev/lakehouses"
        ? (sent = true, Promise.resolve({ body })) : request(options);
      view.clearFilter();
      await search("Expected");
      assert.ok(sent);
      const result = messages(await view.getChildren());
      assert.match(result, /incomplete.*Dev.*refresh/i);
      assert.doesNotMatch(result, /no matches/i);
    }
    api.request = options => options.path === "/workspaces"
      ? Promise.resolve({ body: { value: [], continuationToken: "more" } })
      : options.path.startsWith("/workspaces?")
        ? Promise.resolve({ body: {} }) : request(options);
    // Drop only the cached sweep so the query re-lists workspaces while the
    // previous incomplete filter stays visible.
    view.search.clear();
    await assert.rejects(search("missing"), /workspace/i);
    assert.match(messages(await view.getChildren()), /incomplete/i);
  `,
  );
});

test("Concurrent profile pin writes from different repos preserve both workspaces", () => {
  runConsumer(
    discovery +
      `
    const second = create(path.join(temp, "other"));
    const test = groups(await view.getChildren()).find(n => n.workspace.displayName === "Test");
    const prod = groups(await second.getChildren()).find(n => n.workspace.displayName === "Prod");
    await Promise.all([view.setPinned(test, true), second.setPinned(prod, true)]);
    assert.deepEqual(names(await create().getChildren()).slice(0, 2), ["Prod", "Test"]);
    assert.equal(stored.size, 2);
    await second.setPinned(prod, false);
    assert.deepEqual(names(await view.getChildren()).slice(0, 2), ["Test", "Archive"]);
    assert.equal(stored.size, 1);
  `,
  );
});

test("Two open repos render the latest profile pins after independent writes", () => {
  runConsumer(
    discovery +
      `
    const second = create(path.join(temp, "other"));
    const original = groups(await view.getChildren());
    const other = groups(await second.getChildren());
    await view.setPinned(original.find(n => n.workspace.displayName === "Test"), true);
    await second.setPinned(other.find(n => n.workspace.displayName === "Prod"), true);
    assert.deepEqual(names(await create().getChildren()).slice(0, 2), ["Prod", "Test"]);
    assert.deepEqual(names(await view.getChildren()).slice(0, 2), ["Prod", "Test"]);
    await view.setPinned(original.find(n => n.workspace.displayName === "Test"), false);
    assert.deepEqual(names(await second.getChildren()).slice(0, 2), ["Prod", "Archive"]);
  `,
  );
});

test("Lakehouses preserves attachment liveness when filtering and keeps overlapping pins", () => {
  runConsumer(
    discovery +
      `
    notebook.metadata.fabricRoot.metadata.dependencies = {
      lakehouse: { known_lakehouses: [{ id: "DevStore" }] }
    };
    async function attachment() {
      const [group] = await view.getChildren();
      assert.equal(group.kind, "attachedGroup");
      const [store] = await view.getChildren(group);
      assert.equal(store.lakehouse.id, "DevStore");
      return view.getTreeItem(store).contextValue;
    }
    assert.equal(await attachment(), "fabricLakehouse attached");
    const rows = groups(await view.getChildren());
    await view.getChildren(rows.find(n => n.workspace.displayName === "Dev"));
    assert.equal(await attachment(), "fabricLakehouse attached live");
    await search("Logs");
    assert.equal(await attachment(), "fabricLakehouse attached live");
    const [test, prod] = groups(await view.getChildren()).reverse().filter(n => ["Test", "Prod"].includes(n.workspace.displayName));
    await Promise.all([view.setPinned(test, true), view.setPinned(prod, true)]);
    assert.deepEqual(names(await view.getChildren()).slice(0, 2), ["Prod", "Test"]);
    assert.deepEqual(names(await create().getChildren()).slice(0, 2), ["Prod", "Test"]);
  `,
  );
});

test("Lakehouses ignores cancelled, replaced, cleared and previous identity results", () => {
  runConsumer(
    discovery +
      `
    for (const action of ["cancel", "replace", "clear", "identity"]) {
      view.clearFilter();
      gate = { started: deferred(), finish: deferred() };
      const pending = search("Store");
      await gate.started.promise;
      const previous = gate;
      gate = undefined;
      if (action === "cancel") cancel();
      const replacement = action === "replace" ? search("Archive") : undefined;
      await new Promise(resolve => setImmediate(resolve));
      if (action === "clear") view.clearFilter();
      if (action === "identity") view.identityChanged();
      previous.finish.resolve();
      await pending;
      await replacement;
      const roots = await view.getChildren();
      assert.doesNotMatch(messages(roots), /Store/);
      if (action === "replace") assert.deepEqual(names(roots), ["Archive"]);
      else assert.equal(groups(roots).length, workspaces.length);
      assert.equal(view.nameOf("DevStore"), undefined);
    }
  `,
  );
});

test("Cancelling a Lakehouse filter does not discard a pending lazy expansion", () => {
  runConsumer(
    discovery +
      `
    const [row] = groups(await view.getChildren());
    gate = { started: deferred(), finish: deferred() };
    const expansion = view.getChildren(row);
    await gate.started.promise;
    const pending = search("Store");
    await new Promise(resolve => setImmediate(resolve));
    cancel();
    gate.finish.resolve();
    await pending;
    assert.deepEqual((await expansion).map(n => n.lakehouse.name), ["Logs"]);
  `,
  );
});

test("Workspace pin toggles switch the hover context and restore order with and without a filter", () => {
  runConsumer(
    discovery +
      `
    for (const filter of ["Store", ""]) {
      await search(filter);
      const roots = await view.getChildren();
      const order = names(roots);
      const test = groups(roots).at(-1);
      assert.equal(test.workspace.displayName, "Test");
      assert.equal(view.getTreeItem(test).contextValue, "fabricLakehousesWorkspace");
      await view.setPinned(test, true);
      const pinned = await view.getChildren();
      assert.equal(pinned[0].kind, "attachedGroup");
      assert.deepEqual(names(pinned), ["Test", ...order.slice(0, -1)]);
      const first = groups(pinned)[0];
      assert.equal(view.getTreeItem(first).contextValue, "fabricLakehousesPinnedWorkspace");
      await view.setPinned(first, false);
      const restored = await view.getChildren();
      assert.deepEqual(names(restored), order);
      assert.equal(view.getTreeItem(groups(restored).at(-1)).contextValue, "fabricLakehousesWorkspace");
    }
  `,
  );
});

test("Lakehouse pins only reorder accessible rows and persist by tenant across repos", () => {
  runConsumer(
    discovery +
      `
    await search("Store");
    const test = groups(await view.getChildren()).at(-1);
    const reads = calls.length;
    assert.equal(view.getTreeItem(test).contextValue, "fabricLakehousesWorkspace");
    await view.setPinned(test, true);
    const roots = await view.getChildren();
    assert.equal(roots[0].kind, "attachedGroup");
    assert.deepEqual(names(roots), ["Test", "Dev", "Prod"]);
    assert.equal(calls.length, reads);
    assert.deepEqual([...stored], [["lakehouses.pinnedWorkspaces." + tenantId + ".id-test", true]]);
    const other = create(path.join(temp, "other"));
    const pinned = groups(await other.getChildren())[0];
    assert.equal(pinned.workspace.displayName, "Test");
    const item = other.getTreeItem(pinned);
    assert.equal(item.contextValue, "fabricLakehousesPinnedWorkspace");
    assert.match(item.description, /pinned/i);
    assert.match(item.accessibilityInformation.label, /pinned/i);
    tenant = legacyCapacityId;
    other.identityChanged();
    assert.equal(names(await other.getChildren())[0], "Archive");
    tenant = tenantId;
    other.identityChanged();
    await other.setPinned(groups(await other.getChildren())[0], false);
    assert.equal(stored.size, 0);
    assert.equal(names(await other.getChildren())[0], "Archive");
    await other.setPinned(groups(await other.getChildren()).at(-1), true);
    workspaces.shift();
    assert.ok(!names(await create().getChildren()).includes("Test"));
    state.update = async () => { throw Error("disk full"); };
    await assert.rejects(other.setPinned(groups(await other.getChildren())[0], false), /pin/i);
    assert.equal(names(await other.getChildren())[0], "Test");
    assert.equal(JSON.stringify(notebook.metadata), before);
  `,
  );
});

test("logical Lakehouse binding searches every accessible workspace", () => {
  runConsumer(`
    const otherWorkspaceId = legacyCapacityId;
    notebook.metadata.fabricRoot = { metadata: { dependencies: { lakehouse: {
      default_lakehouse: "00000000-0000-0000-0000-000000000000",
      default_lakehouse_name: "New host",
      known_lakehouses: []
    } } } };
    const bindings = new LakehouseBindingStore(temp);
    const api = { async request(options) {
      if (options.path === "/workspaces") return { body: { value: [
        { id: workspaceId, displayName: "First", capacityId },
        { id: otherWorkspaceId, displayName: "Second", capacityId: legacyCapacityId }
      ] } };
      if (options.path === "/workspaces/" + workspaceId + "/lakehouses") {
        return { body: { value: [] } };
      }
      if (options.path === "/workspaces/" + otherWorkspaceId + "/lakehouses") {
        return { body: { value: [{ id: nextLakehouseId, displayName: "New host" }] } };
      }
      throw new Error("Unexpected request: " + options.path);
    } };
    const view = new LakehousesView(api, async () => tenantId, bindings);
    await view.bindDefault(notebookUri);
    assert.deepEqual(await bindings.get(notebookUri), {
      workspaceId: otherWorkspaceId,
      workspaceName: "Second",
      lakehouseId: nextLakehouseId,
      lakehouseName: "New host"
    });
    view.dispose();
  `);
});

test("capacity-name refresh does not overwrite a newly selected execution host", () => {
  runConsumer(`
    const fixture = refreshFixture();
    await fixture.started;
    await fixture.connection.connect();
    const selected = await fixture.connection.current();
    fixture.finish();
    await fixture.refresh;
    assert.deepEqual(await fixture.connection.current(), selected);
  `);
});

test("capacity-name refresh preserves a newly selected host and Environment", () => {
  runConsumer(`
    const fixture = refreshFixture();
    await fixture.started;
    await fixture.connection.changeHost();
    fixture.finish();
    await fixture.refresh;
    const current = await fixture.connection.current();
    assert.equal(current.lakehouseId, nextLakehouseId);
    assert.equal(current.environmentId, nextEnvironmentId);
    assert.equal(current.capacityName, "Capacity " + legacyCapacityId.slice(0, 8));
  `);
});

test("capacity-name refresh preserves a name given during the listing", () => {
  runConsumer(`
    const fixture = refreshFixture();
    await fixture.started;
    await fixture.connection.nameCapacity();
    const named = await fixture.connection.current();
    fixture.finish();
    await fixture.refresh;
    assert.deepEqual(await fixture.connection.current(), named);
  `);
});

test("capacity-name refresh updates names without dropping unrelated local state", () => {
  runConsumer(`
    const fixture = refreshFixture();
    await fixture.started;
    fixture.finish();
    await fixture.refresh;
    assert.deepEqual(await fixture.connection.current(), {
      ...initial, capacityName: "Actual capacity", sku: "F8"
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(localFile, "utf8")).unrelated, { keep: true });
  `);
});

test("Lakehouse panel Make default clears the binding after a successful edit", () => {
  runConsumer(`
    const bindings = await panelFixture();
    await messageHandler({ command: "makeDefault", id: nextLakehouseId, name: "New default" });
    assert.equal(errors.length, 0);
    assert.equal(getLakehouseAttachments(notebook.metadata.fabricRoot).defaultLakehouse.id, nextLakehouseId);
    assert.equal(await bindings.get(notebookUri), undefined);
    assert.equal(notebook.metadata.fabricRoot.metadata.keep, "untouched");
  `);
});

test("Lakehouse panel retains the binding when the metadata edit is rejected", () => {
  runConsumer(`
    const bindings = await panelFixture();
    const binding = await bindings.get(notebookUri);
    applied = false;
    await messageHandler({ command: "makeDefault", id: nextLakehouseId, name: "New default" });
    assert.match(errors[0], /rejected the metadata edit/);
    assert.deepEqual(await bindings.get(notebookUri), binding);
  `);
});

test("Lakehouse panel retains the binding when saving fails", () => {
  runConsumer(`
    const bindings = await panelFixture();
    const binding = await bindings.get(notebookUri);
    vscode.window.visibleNotebookEditors = [];
    saved = false;
    await messageHandler({ command: "makeDefault", id: nextLakehouseId, name: "New default" });
    assert.match(errors[0], /saving the notebook failed/);
    assert.deepEqual(await bindings.get(notebookUri), binding);
  `);
});

test("Lakehouse panel Attach retains the local binding", () => {
  runConsumer(`
    const bindings = await panelFixture();
    const binding = await bindings.get(notebookUri);
    await messageHandler({ command: "attach", id: nextLakehouseId, name: "Attached" });
    assert.equal(errors.length, 0);
    assert.deepEqual(await bindings.get(notebookUri), binding);
  `);
});

test("Lakehouse panel Make default works outside the repo without a binding", () => {
  runConsumer(`
    notebookUri.fsPath = path.join(path.dirname(temp), "Outside.Notebook", "notebook-content.ipynb");
    await panelFixture(false);
    const before = fs.readFileSync(localFile, "utf8");
    await messageHandler({ command: "makeDefault", id: nextLakehouseId, name: "New default" });
    assert.equal(errors.length, 0);
    assert.equal(getLakehouseAttachments(notebook.metadata.fabricRoot).defaultLakehouse.id, nextLakehouseId);
    assert.equal(fs.readFileSync(localFile, "utf8"), before);
  `);
});

test("a host whose Lakehouse is gone is cleared with a warning", () => {
  runConsumer(`
    const connection = probeFixture(path =>
      path === "/workspaces/" + workspaceId
        ? { capacityId, displayName: "Workspace" }
        : apiError(404)
    );
    await connection.validateHost(tenantId);
    assert.equal(await connection.current(), undefined);
    assert.match(warnings[0], /Lakehouse 'Old host' in workspace 'Workspace' no longer exists/);
    assert.deepEqual(JSON.parse(fs.readFileSync(localFile, "utf8")).unrelated, { keep: true });
  `);
});

test("a host Fabric cannot check is kept", () => {
  runConsumer(`
    const connection = probeFixture(() => apiError(403));
    await connection.validateHost(tenantId);
    assert.equal((await connection.current()).lakehouseId, lakehouseId);
    assert.equal(warnings.length, 0);
  `);
});

test("a host on a moved workspace takes the new capacity", () => {
  runConsumer(`
    const connection = probeFixture(path => {
      if (path === "/workspaces/" + workspaceId) return { capacityId: legacyCapacityId, displayName: "Renamed" };
      if (path.includes("/lakehouses/")) return { displayName: "Old host" };
      if (path === "/v1.0/myorg/capacities" || path === "/capacities") return { value: [] };
      if (path === "/workspaces") return { value: [] };
      throw new Error("Unexpected request: " + path);
    });
    await connection.validateHost(tenantId);
    const profile = await connection.current();
    assert.equal(profile.capacityId, legacyCapacityId);
    assert.equal(profile.capacityName, undefined);
    assert.equal(profile.workspaceName, "Workspace", "names are not synced");
    assert.equal(profile.lakehouseId, lakehouseId);
  `);
});

test("only a default Lakehouse that exists shows a link and offers no star", () => {
  runConsumer(`
    const node = (isDefault, attached = isDefault) => ({
      kind: "lakehouse", notebook: notebookUri,
      lakehouse: { id: lakehouseId, name: "Sales" }, attached, isDefault
    });
    const live = lakehouseTreeItem(node(true), undefined, false, false, true);
    assert.equal(live.iconPath.id, "link");
    assert.equal(live.contextValue, "fabricLakehouse attached default live");
    const unknown = lakehouseTreeItem(node(true), undefined, false, false, undefined);
    assert.equal(unknown.iconPath.id, "database");
    assert.ok(!/live/.test(unknown.contextValue));
    const missing = lakehouseTreeItem(node(true), undefined, true, false, false);
    assert.equal(missing.iconPath.id, "database");
    assert.equal(missing.description, "default");
    assert.doesNotMatch(missing.tooltip, /no longer exists/);
    const attached = lakehouseTreeItem(node(false, true), undefined, false, false, false);
    assert.equal(attached.iconPath.id, "check");
    assert.equal(attached.description, "attached");
    assert.doesNotMatch(attached.tooltip, /no longer exists/);
    const listed = lakehouseTreeItem(node(false, false), undefined, false, false, true);
    assert.equal(listed.contextValue, "fabricLakehouse live");
    assert.equal(listed.iconPath.id, "database");
  `);
});

test("Lakehouse liveness: listed or found is live, 404 is missing, else unknown", () => {
  runConsumer(`
    const { LakehouseLiveness } = require(sourceRoot + "/vscode/lakehouseLiveness.js");
    const gone = "99999999-9999-9999-9999-999999999999";
    const flaky = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const requests = [];
    let release;
    const held = new Promise(done => { release = done; });
    const liveness = new LakehouseLiveness({ async request(options) {
      requests.push(options.path);
      if (options.path.endsWith(gone)) throw apiError(404);
      if (options.path.endsWith(flaky)) throw apiError(500);
      if (options.path.endsWith(nextLakehouseId)) { await held; return { body: {} }; }
      return { body: {} };
    } }, async () => tenantId);
    const at = () => workspaceId;
    liveness.check([{ id: lakehouseId }, { id: gone }, { id: flaky }, { id: "not-a-guid" }], at);
    liveness.check([{ id: lakehouseId }], () => undefined);
    await new Promise(done => setImmediate(done));
    assert.equal(liveness.isLive(lakehouseId), true);
    assert.equal(liveness.isLive(gone), false);
    assert.equal(liveness.isLive(flaky), undefined);
    assert.equal(requests.length, 3, "one GET each; no GET for a non-GUID");
    liveness.markListed([gone]);
    assert.equal(liveness.isLive(gone), true, "a listing wins");

    liveness.check([{ id: nextLakehouseId }], at);
    liveness.clear();
    release();
    await new Promise(done => setImmediate(done));
    assert.equal(liveness.isLive(nextLakehouseId), undefined, "a stale answer is dropped");
    liveness.dispose();
  `);
});

test("checking a host leaves a host selected meanwhile alone", () => {
  runConsumer(`
    const otherHost = {
      tenantId, capacityId, workspaceId, workspaceName: "Workspace",
      lakehouseId: nextLakehouseId, lakehouseName: "New host"
    };
    const connection = probeFixture(path => {
      if (path === "/workspaces/" + workspaceId) {
        // The user picks another host while the check is in flight.
        fs.writeFileSync(localFile, writeComputeProfile(fs.readFileSync(localFile, "utf8"), otherHost));
        return { capacityId, displayName: "Workspace" };
      }
      return apiError(404);
    });
    await connection.validateHost(tenantId);
    assert.equal((await connection.current()).lakehouseId, nextLakehouseId);
    assert.equal(warnings.length, 0);
  `);
});

test("a Lakehouse Fabric could not answer for is not asked about again until a recheck", () => {
  runConsumer(`
    const { LakehouseLiveness } = require(sourceRoot + "/vscode/lakehouseLiveness.js");
    let requests = 0;
    const liveness = new LakehouseLiveness({ async request() {
      requests += 1;
      throw apiError(500);
    } }, async () => tenantId);
    const at = () => workspaceId;
    liveness.check([{ id: lakehouseId }], at);
    await new Promise(done => setImmediate(done));
    liveness.check([{ id: lakehouseId }], at);
    await new Promise(done => setImmediate(done));
    assert.equal(requests, 1);
    liveness.clear();
    liveness.check([{ id: lakehouseId }], at);
    await new Promise(done => setImmediate(done));
    assert.equal(requests, 2);
  `);
});
