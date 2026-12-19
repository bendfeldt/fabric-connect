import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Module from "node:module";
import { test } from "node:test";
import type { AuthenticationGetSessionOptions } from "vscode";
import type { SessionsView } from "../src/vscode/sessionsView";
import { FABRIC_SCOPES } from "../src/core/constants";

// Exercise the actual activate -> manager -> pane -> HTTP path. Unrelated
// extension registrations are inert, and both providers and fetch are local.
test("activation polls only with matching silent Microsoft access, pauses, and keeps Refresh explicit", async (t) => {
  const host = {
    tenantId: "87654321-4321-4321-4321-cba987654321",
    workspaceId: "12345678-1234-1234-1234-123456789abc",
    lakehouseId: "11111111-2222-3333-4444-555555555555",
    capacityId: "99999999-8888-7777-6666-555555555555",
  };
  let accountId = "one";
  const current = () => ({
    account: "Test",
    accountId,
    tenantId: host.tenantId,
  });
  const key = `livy-session/${host.tenantId}/${host.workspaceId}/${host.lakehouseId}/account-${createHash("sha256").update(accountId).digest("hex")}`;
  const cache = {
    keys: () => [key],
    get: (name: string) => (name === key ? "mine" : undefined),
    update: async () => undefined,
  };
  let pane!: SessionsView;
  let changed!: () => void;
  let refresh!: () => Promise<void>;
  const lookups: {
    provider: string;
    scopes: string[];
    options: AuthenticationGetSessionOptions;
  }[] = [];
  let foreground = 0;
  let sent = 0;
  const scopes = [...FABRIC_SCOPES, `VSCODE_TENANT:${host.tenantId}`];
  const session = () => ({
    account: { id: accountId, label: "Test" },
    scopes,
    accessToken: "fixture",
  });
  let lookup: () => Promise<
    ReturnType<typeof session> | undefined
  > = async () => session();
  const inert: object = new Proxy(function () {}, {
    get: (_, key) => (key === "then" ? undefined : inert),
    apply: () => inert,
    set: () => true,
    construct: () => inert,
  });
  const stub = (fields: Record<string, unknown>) =>
    new Proxy(fields, {
      get: (target, key: string) => (key in target ? target[key] : inert),
    });
  const vscode = stub({
    authentication: {
      getSession: (
        provider: string,
        requested: string[],
        options: AuthenticationGetSessionOptions,
      ) => {
        lookups.push({ provider, scopes: requested, options });
        return lookup();
      },
    },
    window: stub({
      activeNotebookEditor: undefined,
      activeTextEditor: undefined,
      createTreeView: (
        id: string,
        options: { treeDataProvider: SessionsView },
      ) => {
        if (id !== "fabricConnect.sessions") return inert;
        pane = options.treeDataProvider;
        return { visible: false, onDidChangeVisibility: () => inert };
      },
    }),
    commands: stub({
      registerCommand: (name: string, fn: () => Promise<void>) => {
        if (name === "fabric-connect.sessions.refresh") refresh = fn;
        return inert;
      },
    }),
    workspace: stub({
      workspaceFolders: [],
      notebookDocuments: [],
      getConfiguration: () => ({
        get: (_key: string, fallback: unknown) => fallback,
      }),
    }),
    TreeItem: class {
      constructor(readonly label: string) {}
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      sent++;
      assert.equal(options.method, "GET");
      const body = url.endsWith("/livySessions")
        ? {
            value: [
              {
                livyId: "mine",
                jobType: "SparkSession",
                state: "InProgress",
                isHighConcurrency: false,
              },
            ],
          }
        : { id: "mine", state: "idle" };
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    },
  );
  const loader = Module as unknown as {
    _load: (request: string, parent: unknown, main: boolean) => unknown;
  };
  const original = loader._load;
  loader._load = function (request, parent, main) {
    if (request === "vscode") return vscode;
    if (request === "./vscode/authProvider")
      return {
        EntraAuthProvider: class {
          async getToken() {
            foreground++;
            return "fixture";
          }
        },
      };
    if (request === "./vscode/signIn")
      return {
        SignInManager: class {
          current = current;
          tenant = () => host.tenantId;
          accountSignedIn = () => true;
          restore = async () => {};
          onDidChange(listener: () => void) {
            changed = listener;
            return inert;
          }
        },
      };
    if (request === "./vscode/computeConnection")
      return {
        ComputeConnection: class {
          current = async () => host;
          refreshStatus = async () => {};
          validateHost = async () => {};
          onDidChange = () => inert;
        },
      };
    return original.call(this, request, parent, main);
  };
  try {
    require("../src/extension").activate({
      subscriptions: [],
      workspaceState: cache,
      globalState: cache,
    });
  } finally {
    loader._load = original;
  }
  t.after(() => pane.dispose());
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  changed();
  await drain();
  const timers = new Map<object, () => void>();
  t.mock.method(globalThis, "setTimeout", (run: () => void, delay: number) => {
    assert.equal(delay, 30_000);
    const id = {};
    timers.set(id, () => {
      timers.delete(id);
      run();
    });
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id: object) => timers.delete(id));
  pane.setVisible(true);
  await drain();
  assert.equal(lookups.length, 2);
  for (const request of lookups)
    assert.deepEqual(request, {
      provider: "microsoft",
      scopes,
      options: { silent: true, account: { id: "one", label: "Test" } },
    });
  assert.equal(sent, 2);
  assert.equal(foreground, 0);
  assert.equal(pane.getChildren()[0].session?.livyId, "mine");
  assert.equal(timers.size, 1);
  const [poll] = timers.values();
  poll();
  await drain();
  assert.equal(lookups.length, 4);
  assert.equal(sent, 4);
  assert.equal(foreground, 0);
  assert.equal(timers.size, 1);
  for (const unavailable of [
    async () => undefined,
    async () => ({ ...session(), account: { id: "other", label: "Test" } }),
    async () => ({
      ...session(),
      scopes: [...FABRIC_SCOPES, "VSCODE_TENANT:other"],
    }),
    async () => {
      throw new Error("provider unavailable");
    },
  ]) {
    lookup = unavailable;
    const before: number = lookups.length;
    changed();
    await drain();
    assert.match(String(pane.getChildren()[0].item.label), /paused/i);
    assert.equal(timers.size, 0);
    await pane.refresh(false);
    assert.equal(lookups.length, before + 1);
    assert.equal(foreground, 0);
    assert.equal(sent, 4);
  }
  // Signing in again to the same account resumes automatic checks.
  lookup = async () => session();
  changed();
  await drain();
  assert.equal(sent, 6);
  assert.equal(foreground, 0);
  assert.equal(timers.size, 1);
  await refresh();
  assert.equal(foreground, 2);
  assert.equal(sent, 8);
  assert.equal(timers.size, 1);
  let resume!: () => void;
  lookup = () =>
    new Promise((resolve) => {
      const previous = session();
      resume = () => resolve(previous);
    });
  const waiting = pane.refresh(false);
  await drain();
  accountId = "other";
  changed();
  resume();
  await waiting;
  assert.equal(sent, 8);
  assert.equal(pane.getChildren()[0].session, undefined);
});
