import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthError, FabricApiError, LivyError } from "../src/core/errors";
import { ExecutionDiagnostics } from "../src/core/executionDiagnostics";
import { FabricApiClient } from "../src/core/fabricApiClient";
import {
  joinBlocked,
  type JoinInput,
  type SessionLink,
} from "../src/core/livyCatalog";
import { computeHost } from "../src/core/livyHost";
import {
  LivySessionManager,
  listLivySessions,
  livyId,
  type LivyTarget,
  type SessionStore,
} from "../src/core/livySessionManager";
import {
  NEVER_CANCELLED,
  type CancelToken,
  type FabricRequestOptions,
  type FabricResponse,
  type IFabricApiClient,
} from "../src/core/types";

const TARGET: LivyTarget = {
  tenantId: "87654321-4321-4321-4321-cba987654321",
  workspaceId: "12345678-1234-1234-1234-123456789abc",
  lakehouseId: "11111111-2222-3333-4444-555555555555",
};

function memoryStore(initial: Record<string, string> = {}): SessionStore & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    keys: () => data.keys(),
    get: (key) => data.get(key),
    set: (key, value) => {
      if (value === undefined) {
        data.delete(key);
      } else {
        data.set(key, value);
      }
    },
  };
}

type Handler = (options: FabricRequestOptions) => unknown;

/** Scripted API: routes `METHOD suffix` to a handler; records every call. */
function scriptedApi(routes: Array<[RegExp, Handler]>): IFabricApiClient & {
  calls: FabricRequestOptions[];
} {
  const calls: FabricRequestOptions[] = [];
  return {
    calls,
    async request<T>(
      options: FabricRequestOptions,
    ): Promise<FabricResponse<T>> {
      calls.push(options);
      const key = `${options.method} ${options.path}`;
      for (const [pattern, handler] of routes) {
        if (pattern.test(key)) {
          const body = handler(options);
          if (body instanceof Error) {
            throw body;
          }
          return { status: 200, body: body as T };
        }
      }
      throw new Error(`no scripted route for ${key}`);
    },
  };
}

function manager(
  api: IFabricApiClient,
  store: SessionStore,
): LivySessionManager {
  return new LivySessionManager(api, store, {
    pollIntervalMs: 0,
    sleep: async () => undefined,
  });
}

test("the extension manager never reads, adopts or deletes legacy sessions while identity is unavailable", async () => {
  const base = `${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const legacy = memoryStore({
    [`livy-session/${base}`]: "legacy",
    [`livy-hc-session/${base}`]: "old-handle",
  });
  const touched: string[] = [];
  const store: SessionStore = {
    get: (key) => {
      touched.push(key);
      return legacy.get(key);
    },
    set: (key, value) => {
      touched.push(key);
      legacy.set(key, value);
    },
  };
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: "fresh", state: "idle" })],
    [/GET .*\/sessions\/fresh$/, () => ({ id: "fresh", state: "idle" })],
  ]);
  const options = { requireAccount: true, pollIntervalMs: 0 };
  const livy = new LivySessionManager(api, store, options);
  async function blocked() {
    assert.equal(livy.hasSession(TARGET), false);
    assert.equal(livy.snapshot(TARGET, "highConcurrency").hcId, undefined);
    await assert.rejects(
      livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED),
      /Sign in/i,
    );
    await assert.rejects(
      livy.restartSession(TARGET, NEVER_CANCELLED),
      /Sign in/i,
    );
    await assert.rejects(
      livy.startSession(TARGET, NEVER_CANCELLED),
      /Sign in/i,
    );
    await assert.rejects(
      livy.stopSession(TARGET, "highConcurrency"),
      /Sign in/i,
    );
    await assert.rejects(livy.stopSessionById(TARGET, "legacy"), /Sign in/i);
    assert.throws(() => livy.forgetLocal(TARGET, "isolated"), /Sign in/i);
    assert.deepEqual(touched, []);
    assert.deepEqual(api.calls, []);
  }
  await blocked();
  livy.identityChanged("signed-in-account");
  assert.equal(livy.hasSession(TARGET), false);
  await livy.startSession(TARGET, NEVER_CANCELLED);
  assert.equal(livy.snapshot(TARGET).livySessionId, "fresh");
  assert.ok(touched.every((key) => key.includes("/account-")));
  assert.equal(legacy.data.get(`livy-session/${base}`), "legacy");
  livy.identityChanged(undefined);
  touched.length = api.calls.length = 0;
  await blocked();
});

test("clearLegacyLinks deletes accountless saved sessions once and returns their IDs", () => {
  const base = `${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const scope = `notebook-${"a".repeat(64)}`;
  const store = memoryStore({
    [`livy-session/${base}`]: "7",
    [`livy-session/${base}/setup-state`]: "{}",
    [`livy-session/${base}/${scope}`]: "8",
    [`livy-hc-session/${base}`]: "hc-1",
    [`livy-hc-session/${base}/setup-state`]: "{}",
    [`livy-session/${base}/orphan/setup-state`]: "{}",
    [`livy-session/${base}/account-${"b".repeat(64)}`]: "9",
    [`livy-session/${base}/account-${"b".repeat(64)}/setup-state`]: "{}",
    "other/key": "x",
  });
  const api = scriptedApi([]);
  const unscoped = manager(api, store);
  unscoped.identityChanged("acct");
  assert.deepEqual(unscoped.clearLegacyLinks(), [], "live accountless links");
  const livy = new LivySessionManager(api, store, {
    requireAccount: true,
    pollIntervalMs: 0,
    sleep: async () => undefined,
  });
  assert.deepEqual(livy.clearLegacyLinks(), []);
  assert.equal(store.data.size, 9);
  livy.identityChanged("acct");
  assert.deepEqual(livy.clearLegacyLinks().sort(), ["7", "8", "hc-1"]);
  assert.deepEqual(
    [...store.data.keys()].sort(),
    [
      `livy-session/${base}/account-${"b".repeat(64)}`,
      `livy-session/${base}/account-${"b".repeat(64)}/setup-state`,
      "other/key",
    ].sort(),
  );
  assert.deepEqual(livy.clearLegacyLinks(), []);
  assert.deepEqual(api.calls, []);
});

test("notebooks on one host keep independent sessions and stop independently", async () => {
  const api = recoveryApi(() => undefined);
  const store = memoryStore();
  const livy = manager(api.client, store);
  const first = { ...TARGET, sessionScope: "file:///repo/First.Notebook" };
  const second = { ...TARGET, sessionScope: "file:///repo/Second.Notebook" };
  await livy.startSession(first, NEVER_CANCELLED);
  await livy.startSession(second, NEVER_CANCELLED);
  assert.equal(api.started, 2);
  assert.equal(store.data.size, 2);
  await livy.stopSession(first);
  assert.equal(store.data.size, 1);
  await livy.startSession(second, NEVER_CANCELLED);
  assert.equal(api.started, 2);
});

test("reports only sessions tracked for the exact target", async () => {
  const api = recoveryApi(() => undefined);
  const store = memoryStore();
  const livy = manager(api.client, store);
  const notebook = { ...TARGET, sessionScope: "file:///repo/First.Notebook" };

  assert.equal(livy.hasSession(TARGET), false);
  await livy.startSession(TARGET, NEVER_CANCELLED);
  assert.equal(livy.hasSession(TARGET), true);
  assert.equal(livy.hasSession(notebook), false);
  await livy.stopSession(TARGET);
  assert.equal(livy.hasSession(TARGET), false);
});

interface RecoveryCall {
  readonly method: string;
  readonly path: string;
  readonly code?: string;
}

function recoveryResponse(status: number, message?: unknown): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { "x-ms-request-id": "corr-terminal" },
  });
}

function terminalMessage(
  sessionId: string,
  workspaceId = TARGET.workspaceId,
): string {
  return `Session ${sessionId} of workspace ${workspaceId} is in a terminal state. Scheduler state : Ended. Plugin state : Ended. Livy state : dead`;
}

function requestSession(call: RecoveryCall): string {
  const id = /\/sessions\/([^/]+)\/statements(?:\/[^/]+)?$/.exec(
    call.path,
  )?.[1];
  assert.ok(id, "Expected a session statement request");
  return id;
}

function recoveryApi(
  respond: (call: RecoveryCall) => Response | Promise<Response> | undefined,
) {
  const calls: RecoveryCall[] = [];
  let started = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const call: RecoveryCall = {
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname,
      code:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as { code?: string }).code
          : undefined,
    };
    calls.push(call);
    const response = respond(call);
    if (response !== undefined) {
      return response;
    }
    let body: unknown;
    if (call.method === "POST" && call.path.endsWith("/sessions")) {
      body = {
        id: `00000000-0000-4000-8000-${String(++started).padStart(12, "0")}`,
        state: "starting",
      };
    } else if (call.method === "POST" && call.path.endsWith("/statements")) {
      body = { id: 0, state: "waiting" };
    } else if (call.method === "GET" && call.path.endsWith("/statements/0")) {
      body = { id: 0, state: "available", output: { status: "ok", data: {} } };
    } else if (call.method === "GET" && /\/sessions\/[^/]+$/.test(call.path)) {
      body = { state: "idle" };
    } else if (
      call.method === "DELETE" &&
      /\/sessions\/[^/]+$/.test(call.path)
    ) {
      body = {};
    } else {
      throw new Error(
        `Unexpected recovery request: ${call.method} ${call.path}`,
      );
    }
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return {
    calls,
    client: new FabricApiClient(
      { getToken: async () => "test-token" },
      { fetchFn, sleep: async () => undefined },
    ),
    get started() {
      return started;
    },
  };
}

test("starts a session, runs a statement, returns its data", async () => {
  let statementPolls = 0;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "not_started" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/sessions\/7\/statements$/, () => ({ id: 0, state: "waiting" })],
    [
      /GET .*\/sessions\/7\/statements\/0$/,
      () =>
        ++statementPolls < 2
          ? { id: 0, state: "running" }
          : {
              id: 0,
              state: "available",
              output: { status: "ok", data: { "text/plain": "42" } },
            },
    ],
  ]);
  const store = memoryStore();
  const result = await manager(api, store).execute(
    TARGET,
    "print(42)",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(result.data, { "text/plain": "42" });
  // Session ID persisted for reattachment after a reload.
  assert.equal([...store.data.values()][0], "7");
});

test("session setup follows the active key and runs again after replacement", async () => {
  const api = recoveryApi(() => undefined);
  const store = memoryStore();
  const livy = manager(api.client, store);
  let created = 0;
  const setup = {
    key: "wheel:sha256-a",
    requiresFreshSession: true,
    createStatements: async function* () {
      yield await (async () => {
        created++;
        return { code: "install-wheel", kind: "pyspark" };
      })();
    },
  };

  await livy.execute(
    TARGET,
    "first",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  await livy.execute(
    TARGET,
    "second",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(created, 1);

  await livy.dispose();
  const reattached = manager(api.client, store);
  await reattached.execute(
    TARGET,
    "reattached",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(created, 1);
  await reattached.execute(
    TARGET,
    "changed wheel",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    { ...setup, key: "wheel:sha256-b" },
  );
  assert.equal(created, 2);
  await reattached.execute(
    TARGET,
    "restored wheel",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(created, 3);

  await reattached.stopSession(TARGET);
  await reattached.execute(
    TARGET,
    "third",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(created, 4);
  assert.equal(api.started, 4);

  const setupStatements = api.calls.filter(
    (call) => call.method === "POST" && call.code === "install-wheel",
  );
  assert.equal(setupStatements.length, 4);
});

test("setup statements execute sequentially before user code", async () => {
  const api = recoveryApi(() => undefined);
  const livy = manager(api.client, memoryStore());
  const result = await livy.execute(
    TARGET,
    "user-code",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    {
      key: "wheel:ordered",
      createStatements: async function* () {
        yield { code: "initialize", kind: "pyspark" };
        yield { code: "transfer-chunk", kind: "pyspark" };
        yield { code: "install", kind: "pyspark" };
      },
    },
  );

  assert.equal(result.status, "ok");
  assert.deepEqual(
    api.calls
      .filter(
        (call) => call.method === "POST" && call.path.endsWith("/statements"),
      )
      .map((call) => call.code),
    ["initialize", "transfer-chunk", "install", "user-code"],
  );
});

test("cancellation between setup statements blocks user code and retries fresh", async () => {
  let cancelled = false;
  const api = recoveryApi((call) => {
    if (call.method === "GET" && call.path.endsWith("/statements/0"))
      cancelled = true;
    return undefined;
  });
  const livy = manager(api.client, memoryStore());
  const token: CancelToken = {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
  const cancelledSetup = {
    key: "wheel:cancelled",
    requiresFreshSession: true,
    createStatements: async function* () {
      yield { code: "cancelled-first-statement", kind: "pyspark" };
      yield { code: "must-not-run-after-cancellation", kind: "pyspark" };
    },
  };

  await assert.rejects(
    livy.execute(
      TARGET,
      "must-not-run",
      "pyspark",
      token,
      undefined,
      "user",
      cancelledSetup,
    ),
    (error) => error instanceof LivyError && error.kind === "cancelled",
  );
  cancelled = false;
  await livy.execute(
    TARGET,
    "user-code",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    {
      ...cancelledSetup,
      createStatements: async function* () {
        yield { code: "retry-first", kind: "pyspark" };
        yield { code: "retry-second", kind: "pyspark" };
      },
    },
  );

  assert.equal(api.started, 2);
  assert.deepEqual(
    api.calls
      .filter(
        (call) => call.method === "POST" && call.path.endsWith("/statements"),
      )
      .map((call) => call.code),
    ["cancelled-first-statement", "retry-first", "retry-second", "user-code"],
  );
});

test("a fresh setup replaces a tracked session without setup state", async () => {
  const api = recoveryApi(() => undefined);
  const store = memoryStore();
  const livy = manager(api.client, store);
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await livy.dispose();
  const reattached = manager(api.client, store);

  await reattached.execute(
    TARGET,
    "user-code",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    {
      key: "wheel:sha256-a",
      requiresFreshSession: true,
      createStatements: async function* () {
        yield await (async () => ({
          code: "install-wheel",
          kind: "pyspark",
        }))();
      },
    },
  );

  assert.equal(api.started, 2);
  assert.equal(api.calls.filter((call) => call.method === "DELETE").length, 1);
  assert.deepEqual(
    api.calls.filter((call) => call.code).map((call) => call.code),
    ["install-wheel", "user-code"],
  );
});

test("setup cache separates targets even when Livy reuses a numeric session ID", async () => {
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "starting" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/sessions\/7\/statements$/, () => ({ id: 0, state: "running" })],
    [
      /GET .*\/sessions\/7\/statements\/0$/,
      () => ({
        id: 0,
        state: "available",
        output: { status: "ok", data: {} },
      }),
    ],
    [/DELETE .*\/sessions\/7$/, () => undefined],
  ]);
  const livy = manager(api, memoryStore());
  let created = 0;
  const setup = {
    key: "wheel:same-hash",
    createStatements: async function* () {
      yield await (async () => {
        created++;
        return { code: "install-wheel", kind: "pyspark" };
      })();
    },
  };
  const other = {
    ...TARGET,
    lakehouseId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  };

  await livy.execute(
    TARGET,
    "first",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  await livy.execute(
    other,
    "second",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(created, 2);

  await livy.stopSession(TARGET);
  await livy.execute(
    TARGET,
    "replacement",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(created, 3);
});

test("a failed setup switch invalidates the previous active key", async () => {
  let failPoll = false;
  const api = recoveryApi((call) => {
    if (call.method === "POST" && call.path.endsWith("/statements")) {
      failPoll = call.code === "setup-b";
    }
    return call.method === "GET" &&
      call.path.endsWith("/statements/0") &&
      failPoll
      ? new Response(
          JSON.stringify({
            id: 0,
            state: "available",
            output: {
              status: "error",
              ename: "InstallError",
              evalue: "partially installed",
            },
          }),
          { status: 200 },
        )
      : undefined;
  });
  const livy = manager(api.client, memoryStore());
  let createdA = 0;
  const setupA = {
    key: "wheel:a",
    createStatements: async function* () {
      yield await (async () => {
        createdA++;
        return { code: "setup-a", kind: "pyspark" };
      })();
    },
  };

  await livy.execute(
    TARGET,
    "user-a",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setupA,
  );
  const failed = await livy.execute(
    TARGET,
    "must-not-run",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    {
      key: "wheel:b",
      createStatements: async function* () {
        yield await (async () => ({ code: "setup-b", kind: "pyspark" }))();
      },
    },
  );
  assert.equal(failed.setupFailed, true);

  await livy.execute(
    TARGET,
    "user-a-again",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setupA,
  );
  assert.equal(createdA, 2);
});

test("failed session setup blocks user code and retries in a fresh session", async () => {
  const api = recoveryApi((call) =>
    call.method === "GET" && call.path.endsWith("/statements/0")
      ? new Response(
          JSON.stringify({
            id: 0,
            state: "available",
            output: {
              status: "error",
              ename: "InstallError",
              evalue: "pip failed",
            },
          }),
          { status: 200 },
        )
      : undefined,
  );
  const livy = manager(api.client, memoryStore());
  const result = await livy.execute(
    TARGET,
    "must-not-run",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    {
      key: "wheel:bad",
      requiresFreshSession: true,
      createStatements: async function* () {
        yield { code: "install-bad-wheel", kind: "pyspark" };
        yield { code: "must-not-run-after-failure", kind: "pyspark" };
      },
    },
  );

  assert.equal(result.setupFailed, true);
  const retried = await livy.execute(
    TARGET,
    "still-must-not-run",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    {
      key: "wheel:bad",
      requiresFreshSession: true,
      createStatements: async function* () {
        yield { code: "install-bad-wheel", kind: "pyspark" };
        yield { code: "must-not-run-after-failure", kind: "pyspark" };
      },
    },
  );
  assert.equal(retried.setupFailed, true);
  assert.equal(api.started, 2);
  assert.deepEqual(
    api.calls
      .filter(
        (call) => call.method === "POST" && call.path.endsWith("/statements"),
      )
      .map((call) => call.code),
    ["install-bad-wheel", "install-bad-wheel"],
  );
});

test("Fabric's GUID session IDs work end to end", async () => {
  const SESSION = "6a9d3b2e-1f4c-4e8a-9b7d-2c5e8f1a3d40";
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: SESSION, state: "starting" })],
    [new RegExp(`GET .*/sessions/${SESSION}$`), () => ({ state: "idle" })],
    [
      new RegExp(`POST .*/sessions/${SESSION}/statements$`),
      () => ({ id: 0, state: "waiting" }),
    ],
    [
      new RegExp(`GET .*/sessions/${SESSION}/statements/0$`),
      () => ({
        id: 0,
        state: "available",
        output: { status: "ok", data: { "text/plain": "1" } },
      }),
    ],
  ]);
  const store = memoryStore();
  const result = await manager(api, store).execute(
    TARGET,
    "spark.sql('SELECT 1')",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.deepEqual([...store.data.values()], [SESSION]);
});

test("a persisted GUID session is reattached", async () => {
  const SESSION = "6a9d3b2e-1f4c-4e8a-9b7d-2c5e8f1a3d40";
  const key = `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const api = scriptedApi([
    [new RegExp(`GET .*/sessions/${SESSION}$`), () => ({ state: "idle" })],
    [
      new RegExp(`POST .*/sessions/${SESSION}/statements$`),
      () => ({ id: "3", state: "waiting" }),
    ],
    [
      new RegExp(`GET .*/sessions/${SESSION}/statements/3$`),
      () => ({ id: 3, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const result = await manager(api, memoryStore({ [key]: SESSION })).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.ok(
    !api.calls.some((c) => /POST .*\/sessions$/.test(`${c.method} ${c.path}`)),
  );
});

test("a session response without a usable ID names its fields, not values", async () => {
  const api = scriptedApi([
    [
      /POST .*\/sessions$/,
      () => ({ sessionId: "secret-value-xyz", state: "starting" }),
    ],
  ]);
  await assert.rejects(
    manager(api, memoryStore()).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) =>
      error instanceof LivyError &&
      error.kind === "protocol" &&
      /Response fields: sessionId, state\./.test(error.message) &&
      !/secret-value-xyz/.test(error.message),
  );
});

test("Livy IDs are path-safe: integers and GUID-like tokens only", () => {
  assert.equal(livyId(7), "7");
  assert.equal(livyId(" 6a9d3b2e-1f4c "), "6a9d3b2e-1f4c");
  for (const bad of [undefined, null, "", "../x", "a/b", -1, 1.5, NaN, {}]) {
    assert.equal(livyId(bad), undefined, String(bad));
  }
});

test("reattaches to a persisted live session instead of starting fresh", async () => {
  const api = scriptedApi([
    [/GET .*\/sessions\/42$/, () => ({ id: 42, state: "idle" })],
    [/POST .*\/sessions\/42\/statements$/, () => ({ id: 1, state: "waiting" })],
    [
      /GET .*\/sessions\/42\/statements\/1$/,
      () => ({ id: 1, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const store = memoryStore({
    [`livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`]:
      "42",
  });
  const result = await manager(api, store).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.ok(
    !api.calls.some((c) => /POST .*\/sessions$/.test(`${c.method} ${c.path}`)),
  );
});

test("a cell's own exception is a result, not an extension error", async () => {
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/statements$/, () => ({ id: 0, state: "waiting" })],
    [
      /GET .*\/statements\/0$/,
      () => ({
        id: 0,
        state: "available",
        output: {
          status: "error",
          ename: "NameError",
          evalue: "name 'x' is not defined",
          traceback: ["Traceback...", "NameError: name 'x' is not defined"],
        },
      }),
    ],
  ]);
  const result = await manager(api, memoryStore()).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "error");
  assert.equal(result.errorName, "NameError");
  assert.equal(result.traceback?.length, 2);
});

test("session start failure is an actionable infra error, distinct from cell errors", async () => {
  const api = scriptedApi([
    [
      /POST .*\/sessions$/,
      () =>
        new FabricApiError("boom", {
          operation: "call Fabric API",
          status: 500,
        }),
    ],
  ]);
  await assert.rejects(
    manager(api, memoryStore()).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) => {
      assert.ok(error instanceof LivyError);
      assert.equal(error.kind, "session-start");
      assert.match(error.message, /capacity may be paused/);
      assert.match(error.message, /Resume the capacity/);
      return true;
    },
  );
});

test("an unmapped session-start failure keeps the service's message and names the host", async () => {
  const api = scriptedApi([
    [
      /POST .*\/sessions$/,
      () =>
        new FabricApiError(
          "The Fabric API request 'POST /x' failed with HTTP 400 because the request was rejected. Service message: LakehouseNotFound",
          { operation: "call Fabric API", status: 400, correlationId: "c-1" },
        ),
    ],
  ]);
  await assert.rejects(
    manager(api, memoryStore()).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) => {
      assert.ok(error instanceof LivyError);
      assert.match(error.message, /Fabric rejected the session request/);
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /LakehouseNotFound/);
      assert.match(error.message, /c-1/);
      assert.match(
        error.message,
        new RegExp(
          `Lakehouse ${TARGET.lakehouseId} in workspace ${TARGET.workspaceId}`,
        ),
      );
      assert.doesNotMatch(error.message, /could not be started/);
      return true;
    },
  );
});

test("a session that dies while starting reports Livy's own reason", async () => {
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "starting" })],
    [
      /GET .*\/sessions\/7$/,
      () => ({
        id: 7,
        state: "dead",
        errorInfo: [{ message: "Workspace capacity is paused" }],
      }),
    ],
  ]);
  await assert.rejects(
    manager(api, memoryStore()).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) =>
      error instanceof LivyError &&
      /state 'dead'/.test(error.message) &&
      /Workspace capacity is paused/.test(error.message),
  );
});

test("mid-execution 404 is classified as session expiry and clears the store", async () => {
  const store = memoryStore();
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [
      /POST .*\/statements$/,
      () =>
        new FabricApiError("gone", {
          operation: "call Fabric API",
          status: 404,
        }),
    ],
  ]);
  await assert.rejects(
    manager(api, store).execute(TARGET, "x", "pyspark", NEVER_CANCELLED),
    (error: unknown) => {
      assert.ok(error instanceof LivyError);
      assert.equal(error.kind, "session-expired");
      return true;
    },
  );
  assert.equal(store.data.size, 0);
});

test("terminal-session HTTP 400 recovers on the next run without reload or replay", async () => {
  let dead = false;
  const api = recoveryApi((call) =>
    dead && call.method === "POST" && call.path.endsWith("/statements")
      ? recoveryResponse(400, terminalMessage(requestSession(call)))
      : undefined,
  );
  const store = memoryStore();
  const livy = manager(api.client, store);
  await livy.execute(TARGET, "first", "pyspark", NEVER_CANCELLED);
  dead = true;
  await assert.rejects(
    livy.execute(TARGET, "failed", "pyspark", NEVER_CANCELLED),
    (error: unknown) => {
      assert.ok(error instanceof LivyError);
      assert.equal(error.kind, "session-expired");
      assert.ok(error.cause instanceof FabricApiError);
      assert.equal(error.cause.status, 400);
      assert.equal(error.cause.correlationId, "corr-terminal");
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /Livy state : dead/);
      assert.match(error.message, /corr-terminal/);
      return true;
    },
  );
  assert.equal(store.data.size, 0);
  assert.equal(api.started, 1);
  await assert.rejects(
    livy.execute(TARGET, "cancelled", "pyspark", {
      isCancellationRequested: true,
      onCancellationRequested: () => ({ dispose: () => undefined }),
    }),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "cancelled",
  );
  assert.equal(api.started, 1);
  dead = false;
  assert.equal(
    (await livy.execute(TARGET, "next", "pyspark", NEVER_CANCELLED)).status,
    "ok",
  );
  assert.equal(api.started, 2);
  assert.deepEqual(
    api.calls.filter((call) => call.code).map((call) => call.code),
    ["first", "failed", "next"],
  );
  assert.equal(
    api.calls.filter(
      (call) => call.method === "GET" && /\/sessions\/[^/]+$/.test(call.path),
    ).length,
    2,
  );
  assert.ok(!api.calls.some((call) => call.method === "DELETE"));
});

for (const [label, status, detail] of [
  ["generic rejection", 400, () => "Invalid statement"],
  [
    "nonterminal state",
    400,
    (id: string) => terminalMessage(id).replace("dead", "busy"),
  ],
  [
    "nonterminal scheduler",
    400,
    (id: string) =>
      terminalMessage(id).replace(
        "Scheduler state : Ended",
        "Scheduler state : Starting",
      ),
  ],
  [
    "truncated detail",
    400,
    (id: string) => terminalMessage(id).split(" Plugin")[0],
  ],
  ["wrong session", 400, () => terminalMessage("other-session")],
  [
    "wrong workspace",
    400,
    (id: string) => terminalMessage(id, "other-workspace"),
  ],
  [
    "embedded user text",
    400,
    (id: string) => `Invalid code: ${terminalMessage(id)}`,
  ],
  [
    "trailing user text",
    400,
    (id: string) => `${terminalMessage(id)} in supplied code`,
  ],
  ["malformed detail", 400, () => ({ state: "dead" })],
  ["authentication failure", 401, (id: string) => terminalMessage(id)],
  ["access failure", 403, (id: string) => terminalMessage(id)],
] as const) {
  test(`${label} does not invalidate a cached session`, async () => {
    let failed = false;
    const api = recoveryApi((call) =>
      failed && call.method === "POST" && call.path.endsWith("/statements")
        ? recoveryResponse(status, detail(requestSession(call)))
        : undefined,
    );
    const store = memoryStore();
    const livy = manager(api.client, store);
    await livy.execute(TARGET, "first", "pyspark", NEVER_CANCELLED);
    const original = [...store.data.entries()];
    failed = true;
    await assert.rejects(
      livy.execute(TARGET, "failed", "pyspark", NEVER_CANCELLED),
      FabricApiError,
    );
    assert.deepEqual([...store.data.entries()], original);
    failed = false;
    await livy.execute(TARGET, "next", "pyspark", NEVER_CANCELLED);
    assert.equal(api.started, 1);
  });
}

for (const status of [400, 404]) {
  for (const reattach of [false, true]) {
    test(`late HTTP ${status} cannot clear a newer ${reattach ? "reattached" : "replacement"} session generation`, async () => {
      let finishOld: ((response: Response) => void) | undefined;
      let submitted: (() => void) | undefined;
      const oldSubmitted = new Promise<void>((resolve) => {
        submitted = resolve;
      });
      const api = recoveryApi((call) => {
        if (call.code !== "old") {
          return undefined;
        }
        submitted?.();
        return new Promise<Response>((resolve) => {
          finishOld = resolve;
        });
      });
      const store = memoryStore();
      const livy = manager(api.client, store);
      await livy.startSession(TARGET, NEVER_CANCELLED);
      const oldId = [...store.data.values()][0];
      const old = livy.execute(TARGET, "old", "pyspark", NEVER_CANCELLED);
      const rejected = assert.rejects(old);
      await oldSubmitted;
      if (reattach) {
        await livy.dispose();
      } else {
        await livy.stopSession(TARGET);
      }
      await livy.startSession(TARGET, NEVER_CANCELLED);
      const current = [...store.data.entries()];
      finishOld?.(recoveryResponse(status, terminalMessage(oldId)));
      await rejected;
      assert.deepEqual([...store.data.entries()], current);
      await livy.execute(TARGET, "next", "pyspark", NEVER_CANCELLED);
      assert.equal(api.started, reattach ? 1 : 2);
    });
  }
}

test("terminal recovery leaves other hosts and Environments cached", async () => {
  const api = recoveryApi((call) =>
    call.code === "failed"
      ? recoveryResponse(400, terminalMessage(requestSession(call)))
      : undefined,
  );
  const store = memoryStore();
  const livy = manager(api.client, store);
  const otherHost = {
    ...TARGET,
    lakehouseId: "22222222-2222-3333-4444-555555555555",
  };
  const otherEnvironment = {
    ...TARGET,
    environmentId: "33333333-2222-3333-4444-555555555555",
  };
  for (const target of [TARGET, otherHost, otherEnvironment]) {
    await livy.startSession(target, NEVER_CANCELLED);
  }
  const others = [...store.data.entries()].slice(1);
  await assert.rejects(
    livy.execute(TARGET, "failed", "pyspark", NEVER_CANCELLED),
  );
  assert.deepEqual([...store.data.entries()], others);
  for (const target of [otherHost, otherEnvironment]) {
    await livy.execute(target, "next", "pyspark", NEVER_CANCELLED);
  }
  assert.equal(api.started, 3);
});

for (const phase of ["readiness", "creation", "reattachment"] as const) {
  test(`late ${phase} response cannot change a replacement's persisted ID`, async () => {
    let finishOld: ((response: Response) => void) | undefined;
    let announceOld: (() => void) | undefined;
    const oldPending = new Promise<void>((resolve) => {
      announceOld = resolve;
    });
    let intercepted = false;
    const api = recoveryApi((call) => {
      const acquisitionRequest =
        phase === "creation"
          ? call.method === "POST" && call.path.endsWith("/sessions")
          : call.method === "GET" && /\/sessions\/[^/]+$/.test(call.path);
      if (intercepted || !acquisitionRequest) {
        return undefined;
      }
      intercepted = true;
      announceOld?.();
      return new Promise<Response>((resolve) => {
        finishOld = resolve;
      });
    });
    const key = `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
    const store = memoryStore(
      phase === "reattachment" ? { [key]: "old-session" } : {},
    );
    const livy = manager(api.client, store);
    const oldOutcome = livy.startSession(TARGET, NEVER_CANCELLED).then(
      () => ({ status: "ok" as const }),
      (error: unknown) => ({ status: "error" as const, error }),
    );
    await oldPending;
    await livy.stopSession(TARGET);
    await livy.startSession(TARGET, NEVER_CANCELLED);
    const replacement = [...store.data.entries()];
    assert.equal(replacement.length, 1);
    assert.ok(finishOld);
    finishOld(
      new Response(
        JSON.stringify(
          phase === "creation"
            ? { id: "old-session", state: "starting" }
            : { state: "dead" },
        ),
        { status: 200 },
      ),
    );
    const outcome = await oldOutcome;
    assert.deepEqual([...store.data.entries()], replacement);
    assert.equal(outcome.status, "error");
    if (outcome.status === "error") {
      assert.ok(outcome.error instanceof LivyError);
      assert.equal(
        outcome.error.kind,
        phase === "readiness" ? "session-start" : "cancelled",
      );
    }
    const requests = api.calls.length;
    await livy.execute(TARGET, "next", "pyspark", NEVER_CANCELLED);
    assert.equal(api.calls.length, requests + 2);
    assert.equal(api.started, phase === "readiness" ? 2 : 1);
  });
}

test("stop before acquisition begins makes no remote session request", async () => {
  const api = recoveryApi(() => undefined);
  const store = memoryStore();
  const livy = manager(api.client, store);
  const outcome = livy.startSession(TARGET, NEVER_CANCELLED).then(
    () => ({ status: "ok" as const }),
    (error: unknown) => ({ status: "error" as const, error }),
  );
  await livy.stopSession(TARGET);
  const result = await outcome;
  assert.deepEqual(api.calls, []);
  assert.equal(store.data.size, 0);
  assert.equal(result.status, "error");
  if (result.status === "error") {
    assert.ok(result.error instanceof LivyError);
    assert.equal(result.error.kind, "cancelled");
  }
});

test("terminal recovery bootstraps the replacement and preserves explicit preparation", async () => {
  const api = recoveryApi((call) =>
    call.code === "failed"
      ? recoveryResponse(400, terminalMessage(requestSession(call)))
      : undefined,
  );
  const livy = new LivySessionManager(api.client, memoryStore(), {
    bootstrap: { code: "bootstrap", kind: "pyspark" },
    pollIntervalMs: 0,
    sleep: async () => undefined,
  });
  await livy.execute(TARGET, "first", "pyspark", NEVER_CANCELLED);
  await assert.rejects(
    livy.execute(TARGET, "failed", "pyspark", NEVER_CANCELLED),
  );
  await livy.execute(
    TARGET,
    "prepare",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "module-setup",
  );
  await livy.execute(TARGET, "next", "pyspark", NEVER_CANCELLED);
  assert.equal(api.started, 2);
  assert.deepEqual(
    api.calls.filter((call) => call.code).map((call) => call.code),
    ["bootstrap", "first", "failed", "bootstrap", "prepare", "next"],
  );
});

test("statement polling preserves 404 recovery but does not classify terminal-shaped HTTP 400", async () => {
  for (const status of [400, 404]) {
    const api = recoveryApi((call) =>
      call.method === "GET" && call.path.endsWith("/statements/0")
        ? recoveryResponse(status, terminalMessage(requestSession(call)))
        : undefined,
    );
    const store = memoryStore();
    await assert.rejects(
      manager(api.client, store).execute(
        TARGET,
        "x",
        "pyspark",
        NEVER_CANCELLED,
      ),
      status === 404 ? LivyError : FabricApiError,
    );
    assert.equal(store.data.size, status === 404 ? 0 : 1);
  }
});

test("executions on the same session are queued, not raced", async () => {
  const events: string[] = [];
  let statementCounter = 0;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [
      /POST .*\/statements$/,
      (options) => {
        const body = options.body as { code: string };
        events.push(`start:${body.code}`);
        return { id: statementCounter++, state: "waiting" };
      },
    ],
    [
      /GET .*\/statements\/\d+$/,
      (options) => {
        const id = options.path.split("/").pop();
        events.push(`finish:${id}`);
        return {
          id: Number(id),
          state: "available",
          output: { status: "ok", data: {} },
        };
      },
    ],
  ]);
  const livy = manager(api, memoryStore());
  await Promise.all([
    livy.execute(TARGET, "first", "pyspark", NEVER_CANCELLED),
    livy.execute(TARGET, "second", "pyspark", NEVER_CANCELLED),
  ]);
  assert.deepEqual(events, [
    "start:first",
    "finish:0",
    "start:second",
    "finish:1",
  ]);
});

test("re-signing in to the same account and tenant keeps the session and queue", async () => {
  const events: string[] = [];
  let statementCounter = 0;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [
      /GET .*\/sessions\/7$/,
      () => {
        events.push("check");
        return { id: 7, state: "idle" };
      },
    ],
    [
      /POST .*\/statements$/,
      (options) => {
        events.push(`start:${(options.body as { code: string }).code}`);
        return { id: statementCounter++, state: "waiting" };
      },
    ],
    [
      /GET .*\/statements\/\d+$/,
      (options) => {
        const id = options.path.split("/").pop();
        events.push(`finish:${id}`);
        return {
          id: Number(id),
          state: "available",
          output: { status: "ok", data: {} },
        };
      },
    ],
  ]);
  const livy = manager(api, memoryStore());
  const run = (code: string) =>
    livy.execute(TARGET, code, "pyspark", NEVER_CANCELLED);
  livy.identityChanged("one", TARGET.tenantId);
  const first = run("first");
  livy.identityChanged("one", TARGET.tenantId);
  await Promise.all([first, run("second")]);
  assert.deepEqual(events, [
    "check",
    "start:first",
    "finish:0",
    "start:second",
    "finish:1",
  ]);
  events.length = 0;
  // A tenant switch with the same account drops the in-memory session.
  livy.identityChanged("one", "other-tenant");
  livy.identityChanged("one", TARGET.tenantId);
  await run("third");
  assert.deepEqual(events, ["check", "start:third", "finish:2"]);
});

test("cancellation cancels the running statement and reports cancelled", async () => {
  let cancelled = false;
  const token: CancelToken = {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/statements$/, () => ({ id: 0, state: "waiting" })],
    [
      /GET .*\/statements\/0$/,
      () => {
        cancelled = true; // cancel while the statement is running
        return { id: 0, state: "running" };
      },
    ],
    [/POST .*\/statements\/0\/cancel$/, () => ({})],
  ]);
  const result = await manager(api, memoryStore()).execute(
    TARGET,
    "x",
    "pyspark",
    token,
  );
  assert.equal(result.status, "cancelled");
  assert.ok(
    api.calls.some((c) => c.path.endsWith("/statements/0/cancel")),
    "expected a cancel call to Livy",
  );
});

test("stopSession deletes the session and clears persisted state", async () => {
  const store = memoryStore({
    [`livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`]:
      "9",
  });
  const api = scriptedApi([[/DELETE .*\/sessions\/9$/, () => ({})]]);
  await manager(api, store).stopSession(TARGET);
  assert.equal(store.data.size, 0);
  assert.equal(api.calls.length, 1);
});

test("a statement response without an ID is a protocol error, not a poll of /undefined", async () => {
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/sessions\/7\/statements$/, () => ({ state: "waiting" })],
  ]);
  await assert.rejects(
    manager(api, memoryStore()).execute(
      TARGET,
      "print(42)",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) => {
      assert.ok(error instanceof LivyError);
      assert.equal(error.kind, "protocol");
      assert.match(error.message, /statement ID/);
      return true;
    },
  );
  assert.ok(
    !api.calls.some((c) => c.path.includes("undefined")),
    "must not poll a statement path containing 'undefined'",
  );
});

test("an Environment is attached at session start and keys its own session", async () => {
  const ENV = "33333333-3333-3333-3333-333333333333";
  let startBody: unknown;
  const api = scriptedApi([
    [
      /POST .*\/sessions$/,
      (options) => {
        startBody = options.body;
        return { id: 9, state: "starting" };
      },
    ],
    [/GET .*\/sessions\/9$/, () => ({ id: 9, state: "idle" })],
    [/POST .*\/sessions\/9\/statements$/, () => ({ id: 0, state: "waiting" })],
    [
      /GET .*\/sessions\/9\/statements\/0$/,
      () => ({ id: 0, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const store = memoryStore();
  await manager(api, store).execute(
    { ...TARGET, environmentId: ENV },
    "1",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.deepEqual(startBody, {
    conf: { "spark.fabric.environmentDetails": JSON.stringify({ id: ENV }) },
  });
  assert.deepEqual(
    [...store.data.keys()],
    [
      `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}/${ENV}`,
    ],
  );
});

test("the bootstrap runs once per session, before the first statement", async () => {
  const submitted: string[] = [];
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 5, state: "idle" })],
    [/GET .*\/sessions\/5$/, () => ({ id: 5, state: "idle" })],
    [
      /POST .*\/sessions\/5\/statements$/,
      (options) => {
        const code = (options.body as { code: string }).code;
        submitted.push(code);
        return { id: submitted.length, state: "waiting" };
      },
    ],
    [
      /GET .*\/sessions\/5\/statements\/\d+$/,
      () => ({ id: 1, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const livy = new LivySessionManager(api, memoryStore(), {
    pollIntervalMs: 0,
    sleep: async () => undefined,
    bootstrap: { code: "def display(x): pass", kind: "pyspark" },
  });
  await livy.execute(TARGET, "a = 1", "pyspark", NEVER_CANCELLED);
  await livy.execute(TARGET, "b = 2", "pyspark", NEVER_CANCELLED);
  assert.deepEqual(submitted, ["def display(x): pass", "a = 1", "b = 2"]);
});

test("a failing bootstrap does not fail the user's statement", async () => {
  let first = true;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 5, state: "idle" })],
    [/GET .*\/sessions\/5$/, () => ({ id: 5, state: "idle" })],
    [
      /POST .*\/sessions\/5\/statements$/,
      () => {
        if (first) {
          first = false;
          return new Error("bootstrap rejected");
        }
        return { id: 2, state: "waiting" };
      },
    ],
    [
      /GET .*\/sessions\/5\/statements\/2$/,
      () => ({
        id: 2,
        state: "available",
        output: { status: "ok", data: { "text/plain": "ok" } },
      }),
    ],
  ]);
  const livy = new LivySessionManager(api, memoryStore(), {
    pollIntervalMs: 0,
    sleep: async () => undefined,
    bootstrap: { code: "boom", kind: "pyspark" },
  });
  const result = await livy.execute(TARGET, "x", "pyspark", NEVER_CANCELLED);
  assert.deepEqual(result.data, { "text/plain": "ok" });
});

test("startSession starts eagerly; stopSessionById stops orphans and our own", async () => {
  const deleted: string[] = [];
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 8, state: "idle" })],
    [/GET .*\/sessions\/8$/, () => ({ id: 8, state: "idle" })],
    [
      /DELETE .*\/sessions\/[\w-]+$/,
      (options) => {
        deleted.push(options.path.split("/").pop() ?? "");
        return {};
      },
    ],
  ]);
  const store = memoryStore();
  const livy = manager(api, store);
  await livy.startSession(TARGET, NEVER_CANCELLED);
  assert.equal([...store.data.values()][0], "8");
  await livy.stopSessionById(TARGET, "orphan-1");
  assert.equal([...store.data.values()][0], "8", "orphan stop keeps ours");
  await livy.stopSessionById(TARGET, "8");
  assert.deepEqual(deleted, ["orphan-1", "8"]);
  assert.equal(store.data.size, 0);
});

test("stopping our compute-host session by ID forgets it when the host has an Environment", async () => {
  const hosted = computeHost({
    ...TARGET,
    capacityId: "99999999-8888-7777-6666-555555555555",
    environmentId: "22222222-3333-4444-5555-666666666666",
  });
  assert.ok(hosted);
  const target = hosted.target;
  let next = 8;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: next++, state: "idle" })],
    [/GET .*\/sessions\/\d+$/, () => ({ state: "idle" })],
    [/DELETE .*\/sessions\/8$/, () => ({})],
    [/POST .*\/sessions\/9\/statements$/, () => ({ id: 1, state: "waiting" })],
    [
      /GET .*\/sessions\/9\/statements\/1$/,
      () => ({ id: 1, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const store = memoryStore();
  const livy = manager(api, store);
  await livy.startSession(target, NEVER_CANCELLED);
  // As Show Livy Sessions does for the execution host.
  await livy.stopSessionById(target, "8");
  assert.equal(store.data.size, 0);
  const result = await livy.execute(target, "x", "pyspark", NEVER_CANCELLED);
  assert.equal(result.status, "ok");
  assert.equal([...store.data.values()][0], "9");
});

for (const mode of ["isolated", "highConcurrency"] as const) {
  test(`linked ${mode} reconnect is GET-only, scope-bound and routes the next Run to that exact REPL`, async () => {
    const hc = mode === "highConcurrency";
    const store = memoryStore();
    let repl = "repl-a";
    let state = "idle";
    const handle = () => ({
      id: "handle",
      sessionId: "mine",
      replId: repl,
      state: "Idle",
    });
    const api = scriptedApi([
      [/POST .*\/highConcurrencySessions$/, handle],
      [/GET .*\/highConcurrencySessions\/handle$/, handle],
      [/POST .*\/sessions$/, () => ({ id: "mine", state })],
      [/GET .*\/sessions\/mine$/, () => ({ id: "mine", state })],
      [
        /GET .*\/livySessions$/,
        () => ({
          value: [
            {
              livyId: "mine",
              jobType: "SparkSession",
              state: "InProgress",
              isHighConcurrency: hc,
            },
            { livyId: "other", jobType: "SparkSession", state: "InProgress" },
          ],
        }),
      ],
      [/POST .*\/statements$/, () => ({ id: 3 })],
      [
        /GET .*\/statements\/3$/,
        () => ({ state: "available", output: { status: "ok" } }),
      ],
    ]);
    const livy = new LivySessionManager(api, store, {
      sessionMode: () => mode,
      pollIntervalMs: 0,
    });
    const target = { ...TARGET, sessionScope: "/private/notebook" };
    livy.identityChanged("one");
    await livy.startSession(target, NEVER_CANCELLED);
    const [key] = store.data.keys();
    store.data.set(key.split("/account-")[0], "other");
    store.data.set(key.replace("/notebook-", "/bad-"), "other");
    store.data.set(key.replace(TARGET.tenantId, "different"), "other");
    const read: string[] = [];
    store.get = (k) => {
      read.push(k);
      return store.data.get(k);
    };
    api.calls.length = 0;
    livy.identityChanged("two");
    assert.equal((await livy.linkedSessions(target)).rows.length, 0);
    assert.equal(api.calls.length, 0);
    assert.ok(!read.includes(key));
    livy.identityChanged("one");
    const [sibling] = (await livy.linkedSessions(TARGET)).rows;
    assert.ok(sibling.joinBlocked);
    assert.ok(!JSON.stringify(sibling).includes("/private/"));
    await assert.rejects(livy.reconnect(TARGET, sibling, () => true));
    const { rows } = await livy.linkedSessions(target);
    assert.deepEqual(
      rows.map((row) => row.livyId),
      ["mine"],
    );
    assert.equal(rows[0].joinBlocked, undefined);
    if (hc) repl = "repl-b";
    else state = "busy";
    await assert.rejects(livy.reconnect(target, rows[0], () => true));
    assert.equal(livy.snapshot(target).state, "Saved (unverified)");
    repl = "repl-a";
    state = "idle";
    await livy.reconnect(target, rows[0], () => true);
    assert.ok(
      api.calls.every(
        (call) => call.method === "GET" && !call.path.includes("other"),
      ),
    );
    assert.ok(
      read.every(
        (k) =>
          k !== key.split("/account-")[0] &&
          !k.includes("different") &&
          !k.includes("/bad-"),
      ),
    );
    assert.equal((await livy.linkedSessions(target)).rows[0].current, true);
    await livy.execute(target, "1", "pyspark", NEVER_CANCELLED);
    assert.deepEqual(
      api.calls
        .filter((call) => call.method === "POST")
        .map((call) => call.path.split("/2023-12-01/")[1]),
      [
        hc
          ? "highConcurrencySessions/mine/repls/repl-a/statements"
          : "sessions/mine/statements",
      ],
    );
  });
}

test("Join rejects changed generations, duplicate isolated links, unknown setup, and different attached mode", async () => {
  const store = memoryStore();
  let mode: "isolated" | "highConcurrency" = "isolated";
  let remote = true;
  const handle = {
    id: "hc",
    sessionId: "shared",
    replId: "repl",
    state: "Idle",
  };
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: "mine", state: "idle" })],
    [/GET .*\/sessions\/mine$/, () => ({ id: "mine", state: "idle" })],
    [/POST .*\/highConcurrencySessions$/, () => handle],
    [/GET .*\/highConcurrencySessions\/hc$/, () => handle],
    [
      /GET .*\/livySessions$/,
      () => ({
        value: [
          {
            livyId: "mine",
            state: "InProgress",
            jobType: "SparkSession",
            isHighConcurrency: false,
          },
        ],
      }),
    ],
  ]);
  const manager = new LivySessionManager(api, store, {
    sessionMode: () => mode,
    remoteModules: () => remote,
  });
  manager.identityChanged("one");
  await manager.startSession(TARGET, NEVER_CANCELLED);
  const [key] = store.data.keys();
  const duplicate = key.replace(
    "/account-",
    `/notebook-${"a".repeat(64)}/account-`,
  );
  manager.identityChanged("one");
  const [selection] = (await manager.linkedSessions(TARGET)).rows;
  api.calls.length = 0;
  const join = () => manager.reconnect(TARGET, selection, () => true);
  store.set(duplicate, "mine");
  await assert.rejects(join());
  store.set(duplicate, undefined);
  store.set(`${key}/setup-state`, "unverified");
  await assert.rejects(join());
  store.set(`${key}/setup-state`, undefined);
  remote = false;
  await assert.rejects(join());
  remote = true;
  manager.identityChanged("two");
  manager.identityChanged("one");
  await assert.rejects(join());
  assert.ok(api.calls.every((call) => call.method === "GET"));
  mode = "highConcurrency";
  await manager.startSession(TARGET, NEVER_CANCELLED);
  mode = "isolated";
  const [row] = (await manager.linkedSessions(TARGET)).rows;
  assert.match(row.joinBlocked!, /stop or release/i);
  assert.equal(manager.snapshot(TARGET, "highConcurrency").hcId, "hc");
});

test("catalog verifies only linked Spark activity, distinguishes pending and incomplete, and blocks ambiguous Join", async () => {
  const store = memoryStore();
  let tenant = TARGET.tenantId;
  const states: Record<string, string> = {
    idle: "idle",
    busy: "busy",
    cancelling: "shutting_down",
    dead: "dead",
    unknown: "unrecognized",
    mismatch: "idle",
    ambiguous: "idle",
  };
  const rows = [
    ...Object.keys(states).map((livyId) => ({
      livyId,
      jobType: "SparkSession",
      state: "InProgress",
    })),
    { livyId: "pending", jobType: "SparkSession", state: "NotStarted" },
    { livyId: "batch", jobType: "SparkBatch", state: "InProgress" },
    { livyId: "ended", jobType: "SparkSession", state: "Succeeded" },
    { livyId: "hidden", jobType: "SparkSession", state: "InProgress" },
  ];
  let broken = true;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: "idle", state: "idle" })],
    [
      /GET .*\/livySessions$/,
      () => ({ value: rows.slice(0, 2), continuationToken: "next" }),
    ],
    [
      /GET .*\/livySessions\?continuationToken=next$/,
      () => (broken ? new Error("failed page") : { value: rows.slice(2) }),
    ],
    [
      /GET .*\/sessions\/\w+$/,
      ({ path }) => {
        const id = path.split("/").at(-1)!;
        return { id: id === "mismatch" ? "hidden" : id, state: states[id] };
      },
    ],
  ]);
  const manager = new LivySessionManager(api, store, {
    activeTenant: () => tenant,
  });
  manager.identityChanged("one");
  await manager.startSession(TARGET, NEVER_CANCELLED);
  manager.identityChanged(undefined); // sign out and in: forget in-memory state
  manager.identityChanged("one");
  const [key] = store.data.keys();
  rows
    .slice(1, -1)
    .forEach(({ livyId }, i) =>
      store.set(
        key.replace(
          "/account-",
          `/notebook-${String(i).padStart(64, "0")}/account-`,
        ),
        livyId,
      ),
    );
  api.calls.length = 0;
  tenant = "other";
  assert.equal((await manager.linkedSessions(TARGET)).rows.length, 0);
  assert.equal(api.calls.length, 0);
  tenant = TARGET.tenantId;
  await assert.rejects(manager.linkedSessions(TARGET), /Failed to list/);
  broken = false;
  const result = await manager.linkedSessions(TARGET);
  assert.equal(result.incomplete, true);
  assert.deepEqual(
    result.rows.map((row) => row.activity),
    ["Idle", "Busy", "Idle", "Pending"],
  );
  assert.ok(result.rows.every((row) => row.joinBlocked));
  assert.match(result.rows[0].joinBlocked!, /compatibility/);
  assert.ok(
    api.calls.every(
      (call) =>
        call.method === "GET" &&
        !/\/(pending|batch|ended|hidden)$/.test(call.path),
    ),
  );
});

test("an invalidated catalog read never fetches the next attempt after 429", async () => {
  const store = memoryStore();
  let visible = true;
  let reads = 0;
  const api = new FabricApiClient(
    { getToken: async () => "" },
    {
      fetchFn: async (url) => {
        if (String(url).endsWith("/livySessions")) {
          reads++;
          return new Response("{}", { status: 429 });
        }
        return new Response(JSON.stringify({ id: "mine", state: "idle" }), {
          headers: { "content-type": "application/json" },
        });
      },
      sleep: async () => {
        visible = false;
      },
    },
  );
  const livy = manager(api, store);
  livy.identityChanged("one");
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(livy.linkedSessions(TARGET, () => visible));
  assert.equal(reads, 1);
});

test("a direct isolated DELETE tolerates local detach, but never retries under another account", async () => {
  const store = memoryStore();
  let deletes = 0;
  const api = new FabricApiClient(
    { getToken: async () => "" },
    {
      fetchFn: async (_, init) => {
        if (init?.method === "DELETE") {
          deletes++;
          return new Response("{}", { status: 429 });
        }
        return new Response(JSON.stringify({ id: "mine", state: "idle" }), {
          headers: { "content-type": "application/json" },
        });
      },
      sleep: async () => livy.identityChanged("two"),
    },
  );
  const livy = manager(api, store);
  livy.identityChanged("one");
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(livy.stopSession(TARGET));
  assert.equal(deletes, 1);
});

test("a full live catalog reserves and rotates pending confirmation GETs without displacing Current", async () => {
  const store = memoryStore();
  const ids = ["current", "stopping", "gone"];
  const reads: string[] = [];
  const livy = manager(
    {
      async request<T>({ method, path }: FabricRequestOptions) {
        if (method === "DELETE") return { status: 202, body: undefined as T };
        if (path.endsWith("/livySessions")) {
          const value = ids.map((livyId) => ({
            livyId,
            jobType: "SparkSession",
            state: "InProgress",
            isHighConcurrency: false,
          }));
          return { status: 200, body: { value } as T };
        }
        const id = method === "POST" ? "current" : path.split("/").at(-1)!;
        reads.push(id);
        if (id === "gone" && !ids.includes(id))
          throw new FabricApiError("Gone", { operation: "check", status: 404 });
        return { status: 200, body: { id, state: "idle" } as T };
      },
    },
    store,
  );
  livy.identityChanged("one");
  await livy.startSession(TARGET, NEVER_CANCELLED);
  const [key] = store.data.keys();
  const sibling = (i: number) =>
    key.replace(
      "/account-",
      `/notebook-${String(i).padStart(64, "0")}/account-`,
    );
  store.set(sibling(0), "stopping");
  store.set(sibling(1), "gone");
  const selection = await livy.linkedSessions(TARGET);
  for (const row of selection.rows.slice(1))
    await assert.rejects(
      livy.terminateLinked(TARGET, row, () => true),
      /accepted/,
    );
  ids.splice(1);
  for (let i = 0; i < 32; i++) {
    ids.push(`live-${i}`);
    store.set(sibling(i + 2), `live-${i}`);
  }
  const seen = new Set<string>();
  for (let pass = 0; pass < 2; pass++) {
    reads.length = 0;
    const result = await livy.linkedSessions(TARGET);
    assert.ok(result.rows[0].current);
    assert.ok(
      result.rows.some((row) => row.livyId === "stopping" && row.stopPending),
    );
    assert.ok(reads.length <= 32);
    reads.forEach((id) => seen.add(id));
  }
  assert.ok(seen.has("gone"));
  assert.ok(ids.every((id) => seen.has(id)));
  assert.equal(store.get(sibling(1)), undefined);
  assert.equal(store.get(sibling(0)), "stopping");
});

test("verification budget advances beyond expired handles while the active HC link stays visible", async () => {
  const store = memoryStore();
  const handle = (id: string) => ({
    id,
    state: "Idle",
    sessionId: id + "-livy",
    replId: "r",
  });
  const api = scriptedApi([
    [/POST .*\/highConcurrencySessions$/, () => handle("active")],
    [/GET .*\/highConcurrencySessions\/expired-/, () => ({ state: "Dead" })],
    [
      /GET .*\/highConcurrencySessions\//,
      ({ path }) => handle(path.split("/").at(-1)!),
    ],
    [
      /GET .*\/livySessions$/,
      () => ({
        value: ["active", "last"].map((id) => ({
          livyId: id + "-livy",
          jobType: "SparkSession",
          state: "InProgress",
          isHighConcurrency: true,
        })),
      }),
    ],
    [
      /GET .*\/sessions\//,
      ({ path }) => ({ id: path.split("/").at(-1), state: "idle" }),
    ],
  ]);
  const livy = new LivySessionManager(api, store, {
    sessionMode: () => "highConcurrency",
  });
  livy.identityChanged("one");
  await livy.startSession(TARGET, NEVER_CANCELLED);
  const [key] = store.data.keys();
  for (let i = 0; i <= 32; i++)
    store.set(
      key.replace(
        "/account-",
        `/notebook-${String(i).padStart(64, "0")}/account-`,
      ),
      i === 32 ? "last" : `expired-${i}`,
    );
  for (let pass = 0; pass < 2; pass++) {
    api.calls.length = 0;
    const { rows, incomplete } = await livy.linkedSessions(TARGET);
    assert.equal(incomplete, true);
    assert.equal(rows[0].current, true);
    assert.ok(
      api.calls.filter((call) =>
        call.path.includes("/highConcurrencySessions/"),
      ).length <= 32,
    );
    assert.equal(
      rows.some((row) => row.hcId === "last"),
      pass === 1,
    );
  }
});

test("HC sibling handles collapse to one row and an expired current handle cannot fall back to a sibling", async () => {
  const store = memoryStore();
  let expired = false;
  const api = scriptedApi([
    [
      /POST .*\/highConcurrencySessions$/,
      () => ({ id: "active", state: "Idle", sessionId: "shared", replId: "a" }),
    ],
    [
      /GET .*\/highConcurrencySessions\/active$/,
      () =>
        expired
          ? { id: "active", state: "Dead" }
          : { id: "active", state: "Idle", sessionId: "shared", replId: "a" },
    ],
    [
      /GET .*\/highConcurrencySessions\/sibling$/,
      () => ({
        id: "sibling",
        state: "Idle",
        sessionId: "shared",
        replId: "b",
      }),
    ],
    [
      /GET .*\/livySessions$/,
      () => ({
        value: [
          {
            livyId: "shared",
            jobType: "SparkSession",
            state: "InProgress",
            isHighConcurrency: true,
          },
        ],
      }),
    ],
    [/GET .*\/sessions\/shared$/, () => ({ id: "shared", state: "idle" })],
  ]);
  const manager = new LivySessionManager(api, store, {
    sessionMode: () => "highConcurrency",
  });
  manager.identityChanged("one");
  await manager.startSession(TARGET, NEVER_CANCELLED);
  const [key] = store.data.keys();
  store.set(
    key.replace("/account-", `/notebook-${"a".repeat(64)}/account-`),
    "sibling",
  );
  manager.identityChanged("one");
  api.calls.length = 0;
  const { rows } = await manager.linkedSessions(TARGET);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hcId, "active");
  assert.equal(
    api.calls.filter((call) => call.path.endsWith("/sessions/shared")).length,
    1,
  );
  expired = true;
  await assert.rejects(manager.reconnect(TARGET, rows[0], () => true));
  const [sibling] = (await manager.linkedSessions(TARGET)).rows;
  assert.ok(sibling.joinBlocked);
  assert.equal(sibling.current, false);
  assert.equal(store.get(key), "active");
  assert.ok(api.calls.every((call) => call.method === "GET"));
});

test("monitoring follows host pagination, preserving sharing and rejecting invalid IDs", async () => {
  const api = scriptedApi([
    [
      /livySessions$/,
      () => ({
        value: [
          { livyId: "a", isHighConcurrency: true },
          { livyId: "../other" },
        ],
        continuationToken: "a+b",
      }),
    ],
    [
      /livySessions\?continuationToken=a%2Bb$/,
      () => ({ value: [{ livyId: "b", isHighConcurrency: false }] }),
    ],
  ]);
  assert.deepEqual(
    await listLivySessions(api, TARGET).then((rows) =>
      rows.map((row) => [row.livyId, row.isHighConcurrency]),
    ),
    [
      ["a", true],
      ["b", false],
    ],
  );
});

test("listLivySessions maps the monitoring API and skips entries without IDs", async () => {
  const api = scriptedApi([
    [
      /GET \/workspaces\/.*\/lakehouses\/.*\/livySessions$/,
      () => ({
        value: [
          {
            livyId: "abc",
            state: "InProgress",
            jobType: "SparkSession",
            livyName: "my session",
            submittedDateTime: "2026-09-26T10:00:00Z",
          },
          { state: "Succeeded" },
        ],
      }),
    ],
  ]);
  assert.deepEqual(await listLivySessions(api, TARGET), [
    {
      livyId: "abc",
      state: "InProgress",
      jobType: "SparkSession",
      name: "my session",
      itemName: undefined,
      submittedDateTime: "2026-09-26T10:00:00Z",
    },
  ]);
});

test("execution diagnostics distinguish startup, bootstrap and warm statements without logging code or IDs", async () => {
  const logs: string[] = [];
  let clock = 0;
  let statements = 0;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "starting" })],
    [
      /GET .*\/sessions\/7$/,
      () => {
        clock += 40;
        return { state: "idle" };
      },
    ],
    [
      /POST .*\/statements$/,
      () => {
        clock += 3;
        return { id: statements++, state: "waiting" };
      },
    ],
    [
      /GET .*\/statements\/\d+$/,
      () => {
        clock += 12;
        return {
          state: "available",
          output: { status: "ok", data: { "text/plain": "private-result" } },
        };
      },
    ],
  ]);
  const options = {
    pollIntervalMs: 0,
    sleep: async () => undefined,
    bootstrap: { code: "private-bootstrap", kind: "pyspark" },
    logger: { debug: (message: string) => logs.push(message) },
    now: () => clock,
  };
  const livy = new LivySessionManager(api, memoryStore(), options);
  await livy.execute(TARGET, "private-code", "pyspark", NEVER_CANCELLED);
  await livy.execute(TARGET, "private-code", "pyspark", NEVER_CANCELLED);
  const phases = logs.map((line) => /phase=([^ ]+)/.exec(line)?.[1]);
  assert.deepEqual(phases, [
    "queue.user",
    "session.start",
    "bootstrap.submit",
    "bootstrap.wait",
    "session.acquire",
    "statement.submit.user",
    "statement.wait.user",
    "total",
    "queue.user",
    "session.acquire",
    "statement.submit.user",
    "statement.wait.user",
    "total",
  ]);
  assert.ok(
    logs.some((line) =>
      /phase=session.start durationMs=40 outcome=ok$/.test(line),
    ),
  );
  assert.ok(
    logs.some((line) =>
      /phase=statement.wait.user durationMs=12 outcome=ok$/.test(line),
    ),
  );
  const log = logs.join("\n");
  for (const value of [
    ...Object.values(TARGET),
    "private-code",
    "private-bootstrap",
    "private-result",
  ]) {
    assert.ok(!log.includes(value), `diagnostics must not contain ${value}`);
  }
});

test("the Variable Library notebook-state failure gets guidance without replacing its traceback", async () => {
  const errorValue =
    'Failed to resolve variable reference: $(/**/vl_analytics/*), status code: 400, response:{"reason":"The notebook example-id state was not found."}';
  const traceback = [
    "analytics/config.py: notebookutils.variableLibrary.getLibrary(library_name)",
    errorValue,
  ];
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ state: "idle" })],
    [/POST .*\/statements$/, () => ({ id: 0, state: "waiting" })],
    [
      /GET .*\/statements\/0$/,
      () => ({
        state: "available",
        output: {
          status: "error",
          ename: "Py4JJavaError",
          evalue: errorValue,
          traceback,
        },
      }),
    ],
  ]);
  const result = await manager(api, memoryStore()).execute(
    TARGET,
    "configuration()",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "error");
  assert.equal(result.errorName, "Py4JJavaError");
  assert.equal(result.errorValue, errorValue);
  assert.deepEqual(result.traceback, traceback);
  assert.ok("hint" in result && typeof result.hint === "string");
  assert.match(result.hint, /Lakehouse Livy session/);
  assert.match(result.hint, /deployed.*notebook/);
  assert.ok(!result.hint.includes("example-id"));
  assert.equal(
    api.calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/statements"),
    ).length,
    1,
  );
});

test("runtime guidance matches error values or traceback but not unrelated library and Py4J errors", async () => {
  const signature =
    "notebookutils.variableLibrary.getLibrary: Failed to resolve variable reference: The notebook example-id state was not found.";
  const cases = [
    { evalue: signature, traceback: [], expected: true },
    { evalue: "Py4JJavaError", traceback: [signature], expected: true },
    {
      evalue: signature.replace("state was not found", "library was not found"),
      traceback: [],
      expected: false,
    },
    {
      evalue: signature.replace("variableLibrary", "otherApi"),
      traceback: [],
      expected: false,
    },
    {
      evalue: signature.replace(
        "Failed to resolve variable reference",
        "Access denied",
      ),
      traceback: [],
      expected: false,
    },
    { evalue: "HTTP 400: SQL syntax error", traceback: [], expected: false },
    { evalue: undefined, traceback: undefined, expected: false },
  ];
  for (const { evalue, traceback, expected } of cases) {
    const api = scriptedApi([
      [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
      [/GET .*\/sessions\/7$/, () => ({ state: "idle" })],
      [/POST .*\/statements$/, () => ({ id: 0, state: "waiting" })],
      [
        /GET .*\/statements\/0$/,
        () => ({
          state: "available",
          output: {
            status: "error",
            ename: "Py4JJavaError",
            evalue,
            traceback,
          },
        }),
      ],
    ]);
    const result = await manager(api, memoryStore()).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    );
    assert.equal(result.hint !== undefined, expected);
    assert.equal(result.status, "error");
    assert.equal(result.errorValue, evalue ?? "");
    assert.deepEqual(result.traceback, traceback ?? []);
  }
});

test("a reattached session and module setup are labelled separately from user statements", async () => {
  const logs: string[] = [];
  let clock = 0;
  const api = scriptedApi([
    [
      /GET .*\/sessions\/42$/,
      () => {
        clock += 8;
        return { state: "idle" };
      },
    ],
    [/POST .*\/statements$/, () => ({ id: 0, state: "waiting" })],
    [
      /GET .*\/statements\/0$/,
      () => ({
        state: "available",
        output: { status: "ok", data: {} },
      }),
    ],
  ]);
  const logger = { debug: (message: string) => logs.push(message) };
  const livy = new LivySessionManager(
    api,
    memoryStore({
      [`livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`]:
        "42",
    }),
    { logger, now: () => clock },
  );
  const diagnostics = new ExecutionDiagnostics(logger, () => clock);
  await livy.execute(
    TARGET,
    "module prelude",
    "pyspark",
    NEVER_CANCELLED,
    diagnostics,
    "module-setup",
  );
  await livy.execute(
    TARGET,
    "user cell",
    "pyspark",
    NEVER_CANCELLED,
    diagnostics,
  );
  diagnostics.finish("ok");
  assert.ok(
    logs.some((line) =>
      /phase=session.reattach durationMs=8 outcome=ok$/.test(line),
    ),
  );
  assert.equal(logs.filter((line) => line.includes("phase=total")).length, 1);
  assert.ok(
    logs.some((line) => line.includes("phase=statement.wait.module-setup")),
  );
  assert.ok(logs.some((line) => line.includes("phase=statement.wait.user")));
  assert.ok(!logs.some((line) => line.includes("phase=session.start")));
  assert.equal(api.calls.length, 5);
});

test("diagnostics measure queue wait and report cancellation without a new session request", async () => {
  const logs: string[] = [];
  let clock = 0;
  let statement = 0;
  let waiting = true;
  let release: () => void = () => undefined;
  let sleeping: () => void = () => undefined;
  const reachedSleep = new Promise<void>((resolve) => {
    sleeping = resolve;
  });
  const sleep = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ state: "idle" })],
    [/POST .*\/statements$/, () => ({ id: statement++, state: "waiting" })],
    [
      /GET .*\/statements\/\d+$/,
      () =>
        waiting
          ? { state: "running" }
          : { state: "available", output: { status: "ok", data: {} } },
    ],
  ]);
  const livy = new LivySessionManager(api, memoryStore(), {
    logger: { debug: (message) => logs.push(message) },
    now: () => clock,
    sleep: async () => {
      sleeping();
      await sleep;
    },
  });
  const first = livy.execute(TARGET, "first", "pyspark", NEVER_CANCELLED);
  await reachedSleep;
  const second = livy.execute(TARGET, "second", "pyspark", NEVER_CANCELLED);
  clock += 30;
  waiting = false;
  release();
  await Promise.all([first, second]);
  assert.ok(
    logs.some((line) =>
      /phase=queue.user durationMs=30 outcome=ok$/.test(line),
    ),
  );
  const callsBeforeCancel = api.calls.length;
  const cancelled: CancelToken = {
    ...NEVER_CANCELLED,
    isCancellationRequested: true,
  };
  await assert.rejects(
    livy.execute(TARGET, "cancelled", "pyspark", cancelled),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "cancelled",
  );
  assert.equal(api.calls.length, callsBeforeCancel);
  assert.match(
    logs.at(-1) ?? "",
    /phase=total durationMs=0 outcome=cancelled$/,
  );
});

test("failed startup and bootstrap are diagnosed without changing existing failure handling", async () => {
  const logs: string[] = [];
  const failure = new FabricApiError("private failure", {
    operation: "start",
    status: 403,
  });

  const failedApi = scriptedApi([[/POST .*\/sessions$/, () => failure]]);
  const options = {
    logger: { debug: (message: string) => logs.push(message) },
    now: () => 0,
    bootstrap: { code: "bootstrap", kind: "pyspark" },
  };
  await assert.rejects(
    new LivySessionManager(failedApi, memoryStore(), options).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "session-start",
  );
  assert.ok(
    logs.some((line) =>
      /phase=session.start durationMs=0 outcome=error$/.test(line),
    ),
  );
  assert.match(logs.at(-1) ?? "", /outcome=error$/);
  logs.length = 0;
  let submitted = 0;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ state: "idle" })],
    [/POST .*\/statements$/, () => ({ id: submitted++, state: "waiting" })],
    [
      /GET .*\/statements\/0$/,
      () => ({
        state: "available",
        output: { status: "error", ename: "ValueError", evalue: "private" },
      }),
    ],
    [
      /GET .*\/statements\/1$/,
      () => ({
        state: "available",
        output: { status: "ok", data: {} },
      }),
    ],
  ]);
  const result = await new LivySessionManager(
    api,
    memoryStore(),
    options,
  ).execute(TARGET, "x", "pyspark", NEVER_CANCELLED);
  assert.equal(result.status, "ok");
  assert.ok(
    logs.some((line) =>
      /phase=bootstrap.wait durationMs=0 outcome=error$/.test(line),
    ),
  );
  assert.match(logs.at(-1) ?? "", /outcome=ok$/);
});

test("reattachment readiness failures propagate without starting a replacement session", async () => {
  for (const mode of ["cancelled", "dead"] as const) {
    const logs: string[] = [];
    let cancelled = false;
    let polls = 0;
    const token: CancelToken = {
      ...NEVER_CANCELLED,
      get isCancellationRequested() {
        return cancelled;
      },
    };
    const api = scriptedApi([
      [
        /GET .*\/sessions\/42$/,
        () => {
          if (++polls === 1) {
            cancelled = mode === "cancelled";
            return { state: "starting" };
          }
          return { state: "dead" };
        },
      ],
      [/POST .*\/sessions$/, () => ({ id: 99, state: "idle" })],
      [/GET .*\/sessions\/99$/, () => ({ state: "dead" })],
    ]);
    const livy = new LivySessionManager(
      api,
      memoryStore({
        [`livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`]:
          "42",
      }),
      { logger: { debug: (message) => logs.push(message) } },
    );
    await assert.rejects(
      livy.execute(TARGET, "x", "pyspark", token),
      (error: unknown) =>
        error instanceof LivyError &&
        error.kind === (mode === "cancelled" ? "cancelled" : "session-start"),
    );
    assert.ok(!api.calls.some((call) => call.method === "POST"), mode);
    assert.ok(
      logs.some((line) =>
        new RegExp(
          `phase=session.reattach .*outcome=${mode === "cancelled" ? "cancelled" : "error"}$`,
        ).test(line),
      ),
    );
    assert.ok(!logs.some((line) => line.includes("phase=session.start")));
  }
});

test("a reattach failure other than 404 keeps the saved session instead of starting another", async () => {
  const key = `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const failures: Array<[string, Error]> = [
    [
      "503",
      new FabricApiError("unavailable", {
        operation: "call Fabric API",
        status: 503,
      }),
    ],
    [
      "403",
      new FabricApiError("forbidden", {
        operation: "call Fabric API",
        status: 403,
      }),
    ],
    [
      "network",
      new FabricApiError("network", { operation: "call Fabric API" }),
    ],
  ];
  failures.push([
    "sign-in",
    new AuthError("cancelled", { operation: "acquire token" }),
  ]);
  for (const [label, failure] of failures) {
    const api = scriptedApi([
      [/GET .*\/sessions\/42$/, () => failure],
      [/POST .*\/sessions$/, () => ({ id: 99, state: "idle" })],
    ]);
    const store = memoryStore({ [key]: "42" });
    await assert.rejects(
      manager(api, store).execute(TARGET, "x", "pyspark", NEVER_CANCELLED),
      (error: unknown) =>
        error instanceof LivyError &&
        error.kind === "session-start" &&
        error.cause === failure,
      label,
    );
    assert.ok(!api.calls.some((call) => call.method === "POST"), label);
    assert.equal(store.get(key), "42", label);
  }
});

test("a saved session that cannot be checked fails with recovery steps and is kept", async () => {
  const key = `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const apiFailure = (status: number) =>
    new FabricApiError(`HTTP ${status} from Fabric`, {
      operation: "call Fabric API",
      status,
    });
  const failures: Array<[string, Error]> = [
    ["400", apiFailure(400)],
    ["403", apiFailure(403)],
    ["500", apiFailure(500)],
    [
      "network",
      new FabricApiError("connection reset", { operation: "call Fabric API" }),
    ],
  ];
  for (const [label, failure] of failures) {
    const api = scriptedApi([
      [/GET .*\/sessions\/42$/, () => failure],
      [/POST .*\/sessions$/, () => ({ id: 99, state: "idle" })],
    ]);
    const store = memoryStore({ [key]: "42" });
    await assert.rejects(
      manager(api, store).execute(TARGET, "x", "pyspark", NEVER_CANCELLED),
      (error: unknown) =>
        error instanceof LivyError &&
        error.kind === "session-start" &&
        error.cause === failure &&
        /Could not check the saved Livy session/.test(error.message) &&
        error.message.includes(failure.message) &&
        (error.entity ?? "").includes("session 42") &&
        /run the cell again/i.test(error.remediation ?? "") &&
        /'Fabric: Stop Livy Session' with this notebook active \(for a file, with no notebook active\)/.test(
          error.remediation ?? "",
        ),
      label,
    );
    assert.ok(!api.calls.some((call) => call.method === "POST"), label);
    assert.equal(store.get(key), "42", label);
  }
});

test("stopping a saved session drops it even when the DELETE fails, so the next run starts fresh", async () => {
  const key = `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const api = scriptedApi([
    [
      /DELETE .*\/sessions\/42$/,
      () =>
        new FabricApiError("bad request", {
          operation: "call Fabric API",
          status: 400,
        }),
    ],
    [
      /GET .*\/sessions\/42$/,
      () => assert.fail("the saved session is checked"),
    ],
    [/POST .*\/sessions$/, () => ({ id: 99, state: "idle" })],
    [/GET .*\/sessions\/99$/, () => ({ id: 99, state: "idle" })],
    [/POST .*\/sessions\/99\/statements$/, () => ({ id: 1, state: "waiting" })],
    [
      /GET .*\/sessions\/99\/statements\/1$/,
      () => ({ id: 1, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const store = memoryStore({ [key]: "42" });
  const livy = manager(api, store);
  await assert.rejects(livy.stopSession(TARGET), FabricApiError);
  assert.equal(store.get(key), undefined);
  const result = await livy.execute(TARGET, "x", "pyspark", NEVER_CANCELLED);
  assert.equal(result.status, "ok");
  assert.equal(store.get(key), "99");
  assert.equal(
    api.calls.filter((call) =>
      /POST .*\/sessions$/.test(`${call.method} ${call.path}`),
    ).length,
    1,
  );
});

test("a saved session that is gone (404) is replaced by a new one", async () => {
  const key = `livy-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const api = scriptedApi([
    [
      /GET .*\/sessions\/42$/,
      () =>
        new FabricApiError("gone", {
          operation: "call Fabric API",
          status: 404,
        }),
    ],
    [/POST .*\/sessions$/, () => ({ id: 99, state: "idle" })],
    [/GET .*\/sessions\/99$/, () => ({ id: 99, state: "idle" })],
    [/POST .*\/sessions\/99\/statements$/, () => ({ id: 1, state: "waiting" })],
    [
      /GET .*\/sessions\/99\/statements\/1$/,
      () => ({ id: 1, state: "available", output: { status: "ok", data: {} } }),
    ],
  ]);
  const store = memoryStore({ [key]: "42" });
  const result = await manager(api, store).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.equal(store.get(key), "99");
});

function networkFailure(): FabricApiError {
  return new FabricApiError("network", { operation: "call Fabric API" });
}

function clockedManager(api: IFabricApiClient, pollIntervalMs: number) {
  let clock = 0;
  return new LivySessionManager(api, memoryStore(), {
    pollIntervalMs,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
}

function pollingApi(statementPoll: () => unknown) {
  return scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/sessions\/7\/statements$/, () => ({ id: 1, state: "waiting" })],
    [/GET .*\/sessions\/7\/statements\/1$/, statementPoll],
  ]);
}

test("a running cell keeps polling through a short network outage", async () => {
  let polls = 0;
  const api = pollingApi(() =>
    ++polls <= 3
      ? networkFailure()
      : { id: 1, state: "available", output: { status: "ok", data: {} } },
  );
  const result = await clockedManager(api, 1000).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.equal(polls, 4);
});

test("a running cell reports the network error once an outage outlasts two minutes", async () => {
  let polls = 0;
  const failure = networkFailure();
  const api = pollingApi(() => {
    polls++;
    return failure;
  });
  await assert.rejects(
    clockedManager(api, 30_000).execute(
      TARGET,
      "x",
      "pyspark",
      NEVER_CANCELLED,
    ),
    (error: unknown) => error === failure,
  );
  // Polls at 0, 30, 60, 90 and 120 seconds; the last one gives up.
  assert.equal(polls, 5);
});

test("an HTTP error while polling is not treated as an outage", async () => {
  let polls = 0;
  const api = pollingApi(() => {
    polls++;
    return new FabricApiError("gone", {
      operation: "call Fabric API",
      status: 404,
    });
  });
  await assert.rejects(
    clockedManager(api, 1000).execute(TARGET, "x", "pyspark", NEVER_CANCELLED),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "session-expired",
  );
  assert.equal(polls, 1);
});

test("a successful poll ends an outage, so separate short outages never add up", async () => {
  // Polls every 30 s: four failures, one running answer, four failures, done.
  // Counted as one outage, the second run of failures would pass two minutes.
  const script = [
    ...Array(4).fill("fail"),
    "running",
    ...Array(4).fill("fail"),
    "available",
  ];
  let polls = 0;
  const api = pollingApi(() => {
    const step = script[polls++];
    return step === "fail"
      ? networkFailure()
      : step === "running"
        ? { id: 1, state: "running" }
        : { id: 1, state: "available", output: { status: "ok", data: {} } };
  });
  const result = await clockedManager(api, 30_000).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.equal(polls, script.length);
});

test("a statement Livy reports as 'error' is a failed cell even without output", async () => {
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/sessions\/7\/statements$/, () => ({ id: 1, state: "waiting" })],
    // No id in the body: the message still names the polled statement.
    [/GET .*\/sessions\/7\/statements\/1$/, () => ({ state: "error" })],
  ]);
  const result = await manager(api, memoryStore()).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "error");
  assert.equal(result.errorName, "Error");
  assert.match(
    result.errorValue ?? "",
    /statement 1 in session 7 as failed without error details\. Check the session's log in the Fabric monitoring hub/,
  );
  assert.deepEqual(result.traceback, []);
  assert.equal(result.hint, undefined);
});

test("a statement in state 'error' with error output keeps its own error", async () => {
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [/POST .*\/sessions\/7\/statements$/, () => ({ id: 1, state: "waiting" })],
    [
      /GET .*\/sessions\/7\/statements\/1$/,
      () => ({
        id: 1,
        state: "error",
        output: {
          status: "error",
          ename: "ValueError",
          evalue: "bad",
          traceback: ["ValueError: bad"],
        },
      }),
    ],
  ]);
  const result = await manager(api, memoryStore()).execute(
    TARGET,
    "x",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.deepEqual(result, {
    status: "error",
    errorName: "ValueError",
    errorValue: "bad",
    traceback: ["ValueError: bad"],
  });
});

/** Shaped like the API client's own errors, entity suffix included. */
function apiFailure(status: number | undefined): FabricApiError {
  const what = "POST /workspaces/<redacted-id>/…/statements/1/cancel";
  return new FabricApiError(
    status === undefined
      ? `The Fabric API request '${what}' failed at the network level.`
      : `The Fabric API request '${what}' failed with HTTP ${status} because the request was rejected.`,
    {
      operation: "call Fabric API",
      entity: what,
      ...(status === undefined ? {} : { status }),
      remediation: "Retry the operation.",
    },
  );
}

/**
 * Runs one statement that the user cancels while it runs. `cancel` answers
 * the cancel request; `after` answers each statement poll after the cancel.
 */
async function cancelScenario(cancel: () => unknown, after: () => unknown) {
  let cancelled = false;
  const token: CancelToken = {
    ...NEVER_CANCELLED,
    get isCancellationRequested() {
      return cancelled;
    },
  };
  let cancelCalls = 0;
  const api = scriptedApi([
    [/POST .*\/sessions$/, () => ({ id: 7, state: "idle" })],
    [/GET .*\/sessions\/7$/, () => ({ id: 7, state: "idle" })],
    [
      /POST .*\/statements\/1\/cancel$/,
      () => {
        cancelCalls++;
        return cancel();
      },
    ],
    [/POST .*\/sessions\/7\/statements$/, () => ({ id: 1, state: "waiting" })],
    [
      /GET .*\/sessions\/7\/statements\/1$/,
      () => {
        if (cancelled) {
          return after();
        }
        cancelled = true; // the user cancels while the statement runs
        return { id: 1, state: "running" };
      },
    ],
  ]);
  const run = manager(api, memoryStore()).execute(
    TARGET,
    "x",
    "pyspark",
    token,
  );
  return { run, cancelCalls: () => cancelCalls };
}

test("a cell cancel that does not take effect is reported: the statement may still run", async () => {
  const failures: Array<[string, () => Error]> = [
    ["403", () => apiFailure(403)],
    ["503", () => apiFailure(503)],
    ["network", () => apiFailure(undefined)],
  ];
  for (const [label, failure] of failures) {
    const { run, cancelCalls } = await cancelScenario(failure, () => ({
      id: 1,
      state: "running",
    }));
    await assert.rejects(
      run,
      (error: unknown) =>
        error instanceof LivyError &&
        error.kind === "cancel-failed" &&
        /may still be running/.test(error.message) &&
        error.message.includes(
          "Details: The Fabric API request 'POST /workspaces/<redacted-id>/…/statements/1/cancel' failed",
        ) &&
        !error.message.includes("Retry the operation") &&
        /Stop Livy Session/.test(error.remediation ?? "") &&
        error.cause instanceof FabricApiError,
      label,
    );
    assert.equal(cancelCalls(), 1, label);
  }
});

test("a cell cancel that failed for sign-in reasons says to sign in again", async () => {
  const expired = () =>
    new AuthError("expired", { operation: "acquire token" });
  // Sign-in failed on the cancel itself, or only on the follow-up check.
  for (const [label, cancel] of [
    ["cancel", expired],
    ["check", () => apiFailure(503)],
  ] as const) {
    const { run } = await cancelScenario(cancel, expired);
    await assert.rejects(
      run,
      (error: unknown) =>
        error instanceof LivyError &&
        error.kind === "cancel-failed" &&
        /Fabric: Sign In/.test(error.remediation ?? ""),
      label,
    );
  }
});

test("a failed cancel request is checked against the statement before it is reported", async () => {
  // The cancel landed although its answer was lost: cancelled.
  for (const state of ["cancelling", "cancelled"]) {
    const { run } = await cancelScenario(
      () => apiFailure(undefined),
      () => ({ id: 1, state }),
    );
    assert.equal((await run).status, "cancelled", state);
  }
  // The statement or session is gone: as good as cancelled.
  for (const [label, cancel, after] of [
    ["cancel 404", () => apiFailure(404), () => ({ id: 1, state: "running" })],
    ["poll 404", () => apiFailure(503), () => apiFailure(404)],
  ] as const) {
    const { run } = await cancelScenario(cancel, after);
    assert.equal((await run).status, "cancelled", label);
  }
  // It finished just before the cancel: its real result, not an error.
  const { run } = await cancelScenario(
    () => apiFailure(503),
    () => ({
      id: 1,
      state: "available",
      output: { status: "ok", data: { "text/plain": "42" } },
    }),
  );
  assert.deepEqual(await run, {
    status: "ok",
    data: { "text/plain": "42" },
  });
});

test("a cell cancel whose state check also fails is reported with both reasons", async () => {
  const { run } = await cancelScenario(
    () => apiFailure(503),
    () =>
      new FabricApiError(
        "The Fabric API request 'GET …/statements/1' failed at the network level.",
        { operation: "call Fabric API", remediation: "Retry." },
      ),
  );
  await assert.rejects(
    run,
    (error: unknown) =>
      error instanceof LivyError &&
      error.kind === "cancel-failed" &&
      error.message.includes("failed with HTTP 503") &&
      error.message.includes(
        "Checking the statement also failed: The Fabric API request 'GET …/statements/1' failed at the network level.",
      ) &&
      !/Fabric: Sign In/.test(error.remediation ?? ""),
  );
});

test("a cell that failed just before the cancel shows its own error", async () => {
  // Livy reports a failed statement as "available" or "error", with output.
  for (const state of ["available", "error"]) {
    const { run } = await cancelScenario(
      () => apiFailure(503),
      () => ({
        id: 1,
        state,
        output: {
          status: "error",
          ename: "ValueError",
          evalue: "bad",
          traceback: ["ValueError: bad"],
        },
      }),
    );
    const result = await run;
    assert.equal(result.status, "error", state);
    assert.equal(result.errorName, "ValueError", state);
  }
});

/** Scripted HC API: a shared Livy session by default, a REPL per acquire. */
function hcApi(
  options: {
    state?: (hcId: string) => string;
    get?: (hcId: string) => unknown;
    submit?: () => unknown;
    del?: (hcId: string) => unknown;
  } = {},
) {
  const log: string[] = [];
  let acquired = 0;
  const hc = (id: string, state: string) => ({
    id,
    state,
    sessionId: "livy-1",
    replId: `repl-${id}`,
  });
  const api = scriptedApi([
    [
      /POST .*\/highConcurrencySessions$/,
      (request) => {
        const body = request.body as {
          sessionTag: string;
          conf: Record<string, string>;
        };
        acquired += 1;
        log.push(
          `acquire hc-${acquired} ${body.sessionTag} ${body.conf["spark.highConcurrency.max"]}`,
        );
        return { id: `hc-${acquired}`, state: "NotStarted" };
      },
    ],
    [
      /GET .*\/highConcurrencySessions\/(hc-\d+)$/,
      (request) => {
        const id = /(hc-\d+)$/.exec(request.path)![1];
        log.push(`get ${id}`);
        return options.get === undefined
          ? hc(id, options.state?.(id) ?? "Idle")
          : options.get(id);
      },
    ],
    [
      /DELETE .*\/highConcurrencySessions\/(hc-\d+)$/,
      (request) => {
        const id = /(hc-\d+)$/.exec(request.path)![1];
        log.push(`delete ${id}`);
        return options.del?.(id) ?? {};
      },
    ],
    [
      /POST .*\/highConcurrencySessions\/livy-\d+\/repls\/repl-hc-\d+\/statements$/,
      (request) => {
        log.push(`submit ${/(repl-hc-\d+)/.exec(request.path)![1]}`);
        return options.submit?.() ?? { id: 7, state: "available" };
      },
    ],
    [
      /GET .*\/highConcurrencySessions\/livy-\d+\/repls\/repl-hc-\d+\/statements\/7$/,
      () => ({
        id: 7,
        state: "available",
        output: { status: "ok", data: { "text/plain": "ok" } },
      }),
    ],
  ]);
  return { api, log };
}

function hcManager(
  api: IFabricApiClient,
  store: SessionStore,
): LivySessionManager {
  return new LivySessionManager(api, store, {
    pollIntervalMs: 0,
    sleep: async () => undefined,
    sessionMode: () => "highConcurrency",
  });
}

test("stopping shared Livy clears every matching notebook and setup, not other hosts", async () => {
  const { api } = hcApi();
  const store = memoryStore();
  const livy = hcManager(
    {
      request: async <T>(options: FabricRequestOptions) =>
        options.method === "DELETE" && options.path.endsWith("/sessions/livy-1")
          ? { status: 200, body: {} as T }
          : api.request<T>(options),
    },
    store,
  );
  const other = { ...TARGET, lakehouseId: "other" };
  for (const target of [TARGET, { ...TARGET, sessionScope: "A" }, other]) {
    await livy.execute(
      target,
      "x",
      "pyspark",
      NEVER_CANCELLED,
      undefined,
      "user",
      { key: "setup", createStatements: async function* () {} },
    );
  }
  assert.equal(store.data.size, 6);
  await livy.stopSessionById(TARGET, "livy-1");
  assert.equal(store.data.size, 2);
  assert.ok(livy.hasSession(other));
});

test("a delayed shared stop cannot forget a replacement, even when Fabric reports the same underlying ID", async () => {
  const { api } = hcApi();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const store = memoryStore();
  const livy = hcManager(
    {
      request: async <T>(options: FabricRequestOptions) => {
        if (
          options.method === "DELETE" &&
          options.path.endsWith("/sessions/livy-1")
        ) {
          await pending;
          return { status: 200, body: {} as T };
        }
        return api.request<T>(options);
      },
    },
    store,
  );
  await livy.startSession(TARGET, NEVER_CANCELLED);
  const stopping = livy.stopSessionById(TARGET, "livy-1");
  await livy.restartSession(TARGET, NEVER_CANCELLED);
  finish();
  await stopping;
  assert.equal(livy.snapshot(TARGET).hcId, "hc-2");
  const fresh = hcManager(api, store);
  const saved = fresh.snapshot(TARGET);
  assert.equal(saved.state, "Saved (unverified)");
  assert.equal(saved.hcId, "hc-2");
  assert.equal(saved.livySessionId, undefined);
  await fresh.startSession(TARGET, NEVER_CANCELLED);
  assert.equal(fresh.snapshot(TARGET).livySessionId, "livy-1");
  assert.equal(fresh.snapshot(TARGET).replId, "repl-hc-2");
});

test("shared stop reconciles a known HC mapping after readiness failed with a saved handle", async () => {
  const { api } = hcApi({
    get: () => ({ state: "Idle", sessionId: "livy-1" }),
  });
  const store = memoryStore();
  const livy = hcManager(
    {
      request: async <T>(options: FabricRequestOptions) =>
        options.method === "DELETE"
          ? { status: 200, body: {} as T }
          : api.request<T>(options),
    },
    store,
  );
  await assert.rejects(livy.startSession(TARGET, NEVER_CANCELLED), /missing/);
  assert.equal(livy.hasSession(TARGET), true);
  await livy.stopSessionById(TARGET, "livy-1");
  assert.equal(livy.hasSession(TARGET), false);
});

test("high concurrency packs notebooks and files into one tag, one acquire at a time", async () => {
  const { api, log } = hcApi();
  const livy = hcManager(api, memoryStore());
  const first = { ...TARGET, sessionScope: "file:///repo/First.Notebook" };
  const second = { ...TARGET, sessionScope: "file:///repo/Second.Notebook" };
  const results = await Promise.all(
    [first, second, TARGET].map((target) =>
      livy.execute(target, "1", "pyspark", NEVER_CANCELLED),
    ),
  );
  assert.deepEqual(
    results.map((result) => result.status),
    ["ok", "ok", "ok"],
  );
  const acquires = log.filter((line) => line.startsWith("acquire"));
  assert.equal(acquires.length, 3);
  const tags = new Set(acquires.map((line) => line.split(" ")[2]));
  assert.equal(tags.size, 1);
  assert.match([...tags][0], /^fabric-connect-[0-9a-f]{32}$/);
  assert.ok(acquires.every((line) => line.endsWith(" 10")));
  // Each acquire starts only after the previous REPL is ready.
  const order = log.filter((line) => !line.startsWith("submit"));
  assert.deepEqual(order, [
    acquires[0],
    "get hc-1",
    acquires[1],
    "get hc-2",
    acquires[2],
    "get hc-3",
  ]);
  assert.deepEqual(log.filter((line) => line.startsWith("submit")).sort(), [
    "submit repl-hc-1",
    "submit repl-hc-2",
    "submit repl-hc-3",
  ]);
});

for (const shared of [true, false]) {
  test(`sequential HC notebooks keep their REPLs when Fabric ${shared ? "shares" : "splits"} the underlying session`, async () => {
    const { api } = hcApi({
      get: (id) => ({
        id,
        state: "Idle",
        sessionId: !shared && id === "hc-2" ? "livy-2" : "livy-1",
        replId: `repl-${id}`,
      }),
    });
    const livy = hcManager(api, memoryStore());
    const first = {
      ...TARGET,
      environmentId: "env-1",
      sessionScope: "file:///repo/First.Notebook",
    };
    const second = {
      ...first,
      sessionScope: "file:///repo/Second.Notebook",
    };
    for (const [target, code] of [
      [first, "first"],
      [second, "second"],
      [first, "first again"],
    ] as const) {
      const result = await livy.execute(
        target,
        code,
        "pyspark",
        NEVER_CANCELLED,
      );
      assert.equal(result.status, "ok");
    }

    const acquires = api.calls.filter(
      (call) =>
        call.method === "POST" &&
        call.path.endsWith("/highConcurrencySessions"),
    );
    assert.equal(acquires.length, 2);
    assert.deepEqual(acquires[0].body, acquires[1].body);
    const statements = api.calls.filter((call) =>
      call.path.includes("/statements"),
    );
    const paths = [
      "livy-1/repls/repl-hc-1/statements",
      `${shared ? "livy-1" : "livy-2"}/repls/repl-hc-2/statements`,
      "livy-1/repls/repl-hc-1/statements",
    ];
    assert.deepEqual(
      statements.map(
        (call) =>
          `${call.method} ${call.path.split("/highConcurrencySessions/")[1]}`,
      ),
      paths.flatMap((path) => [`POST ${path}`, `GET ${path}/7`]),
    );
    assert.deepEqual(
      statements
        .filter((call) => call.method === "POST")
        .map((call) => call.body),
      ["first", "second", "first again"].map((code) => ({
        code,
        kind: "pyspark",
      })),
    );
  });
}

test("high concurrency reattaches a saved REPL and keeps isolated sessions apart", async () => {
  const { api, log } = hcApi();
  const store = memoryStore();
  await hcManager(api, store).startSession(TARGET, NEVER_CANCELLED);
  assert.equal(store.data.size, 1);
  assert.match([...store.data.keys()][0], /^livy-hc-session\//);

  const reloaded = hcManager(api, store);
  log.length = 0;
  const result = await reloaded.execute(
    TARGET,
    "1",
    "pyspark",
    NEVER_CANCELLED,
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(log, ["get hc-1", "submit repl-hc-1"]);
  assert.equal(reloaded.hasSession(TARGET), true);
  assert.equal(reloaded.hasSession(TARGET, "isolated"), false);
});

test("an empty saved HC response polls the same REPL without acquiring or repeating setup", async () => {
  let reloading = false;
  let checks = 0;
  const { api, log } = hcApi({
    get: (id) => {
      if (reloading && ++checks === 1) {
        return undefined;
      }
      return {
        id,
        state: "Idle",
        sessionId: "livy-1",
        replId: `repl-${id}`,
      };
    },
  });
  let setups = 0;
  const setup = {
    key: "wheel:sha256-a",
    requiresFreshSession: true,
    createStatements: async function* () {
      setups++;
      yield { code: "install-wheel", kind: "pyspark" };
    },
  };
  const store = memoryStore();
  const original = hcManager(api, store);
  await original.execute(
    TARGET,
    "before reload",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  await original.dispose();
  const saved = new Map(store.data);
  reloading = true;
  log.length = 0;

  const result = await hcManager(api, store).execute(
    TARGET,
    "after reload",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    setup,
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(log, ["get hc-1", "get hc-1", "submit repl-hc-1"]);
  assert.deepEqual(store.data, saved);
  assert.equal(setups, 1);
});

test("an empty saved HC response times out without replacing its handle or setup state", async () => {
  const key = `livy-hc-session/${TARGET.tenantId}/${TARGET.workspaceId}/${TARGET.lakehouseId}`;
  const store = memoryStore({
    [key]: "hc-1",
    [`${key}/setup-state`]: JSON.stringify({
      sessionId: "hc-1",
      key: "wheel:sha256-a",
    }),
  });
  const saved = new Map(store.data);
  const { api } = hcApi({ get: () => undefined });
  const livy = new LivySessionManager(api, store, {
    sessionMode: () => "highConcurrency",
    sessionStartTimeoutMs: 0,
  });

  await assert.rejects(
    livy.execute(TARGET, "must not run", "pyspark", NEVER_CANCELLED),
    (error: unknown) =>
      error instanceof LivyError &&
      error.kind === "session-start" &&
      /Timed out/.test(error.message),
  );
  assert.ok(api.calls.every((call) => call.method === "GET"));
  assert.deepEqual(store.data, saved);
  assert.equal(livy.hasSession(TARGET), true);
});

test("a missing or terminal saved HC handle is still replaced", async () => {
  for (const missing of [true, false]) {
    let reloading = false;
    const { api, log } = hcApi({
      get: (id) =>
        reloading && id === "hc-1"
          ? missing
            ? new FabricApiError("gone", {
                operation: "call Fabric API",
                status: 404,
              })
            : { id, state: "Failed" }
          : {
              id,
              state: "Idle",
              sessionId: "livy-1",
              replId: `repl-${id}`,
            },
    });
    const store = memoryStore();
    const original = hcManager(api, store);
    await original.startSession(TARGET, NEVER_CANCELLED);
    await original.dispose();
    reloading = true;
    log.length = 0;

    const result = await hcManager(api, store).execute(
      TARGET,
      "after reload",
      "pyspark",
      NEVER_CANCELLED,
    );
    assert.equal(result.status, "ok");
    assert.deepEqual(
      log.map((line) => line.split(" ").slice(0, 2).join(" ")),
      ["get hc-1", "acquire hc-2", "get hc-2", "submit repl-hc-2"],
    );
    assert.deepEqual([...store.data.values()], ["hc-2"]);
  }
});

test("a high-concurrency REPL that dies while starting reports Fabric's reason", async () => {
  const { api } = hcApi({ state: () => "Failed" });
  const store = memoryStore();
  await assert.rejects(
    hcManager(api, store).startSession(TARGET, NEVER_CANCELLED),
    (error: unknown) =>
      error instanceof LivyError &&
      error.kind === "session-start" &&
      /state 'Failed'/.test(error.message),
  );
  assert.equal(store.data.size, 0);
});

test("a failed submit drops the REPL only when Fabric reports it dead", async () => {
  let dead = false;
  const { api, log } = hcApi({
    state: () => (dead ? "Dead" : "Idle"),
    submit: () =>
      new FabricApiError("rejected", {
        operation: "call Fabric API",
        status: 500,
      }),
  });
  const store = memoryStore();
  const livy = hcManager(api, store);
  await assert.rejects(
    livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED),
    (error: unknown) => error instanceof FabricApiError && error.status === 500,
  );
  assert.equal(livy.hasSession(TARGET), true);

  dead = true;
  await assert.rejects(
    livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "session-expired",
  );
  assert.equal(livy.hasSession(TARGET), false);
  assert.equal(log.filter((line) => line.startsWith("acquire")).length, 1);
});

test("restart acquires the new REPL before deleting the old; stop deletes it", async () => {
  const { api, log } = hcApi();
  const livy = hcManager(api, memoryStore());
  await livy.startSession(TARGET, NEVER_CANCELLED);
  log.length = 0;
  await livy.restartSession(TARGET, NEVER_CANCELLED);
  assert.deepEqual(
    log.map((line) => line.split(" ").slice(0, 2).join(" ")),
    ["acquire hc-2", "get hc-2", "delete hc-1"],
  );
  log.length = 0;
  await livy.stopSession(TARGET);
  assert.deepEqual(log, ["delete hc-2"]);
  assert.equal(livy.hasSession(TARGET), false);
});

test("isolated restart still stops the old session before starting a new one", async () => {
  const log: string[] = [];
  let started = 0;
  const api = scriptedApi([
    [
      /POST .*\/sessions$/,
      () => {
        started += 1;
        log.push(`start ${started}`);
        return { id: started, state: "idle" };
      },
    ],
    [/GET .*\/sessions\/\d+$/, () => ({ state: "idle" })],
    [
      /DELETE .*\/sessions\/\d+$/,
      (request) => {
        log.push(`delete ${/(\d+)$/.exec(request.path)![1]}`);
        return {};
      },
    ],
  ]);
  const livy = manager(api, memoryStore());
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await livy.restartSession(TARGET, NEVER_CANCELLED);
  assert.deepEqual(log, ["start 1", "delete 1", "start 2"]);
  assert.ok(api.calls.every((call) => !/highConcurrency/.test(call.path)));
});

test("a high-concurrency REPL that answers 404 is dropped and re-acquired", async () => {
  let gone = true;
  const { api, log } = hcApi({
    submit: () =>
      gone
        ? new FabricApiError("gone", {
            operation: "call Fabric API",
            status: 404,
          })
        : undefined,
  });
  const livy = hcManager(api, memoryStore());
  await assert.rejects(
    livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "session-expired",
  );
  gone = false;
  assert.equal(
    (await livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED)).status,
    "ok",
  );
  assert.equal(log.filter((line) => line.startsWith("acquire")).length, 2);
});

test("high-concurrency tags separate fresh setups, match the same wheel and carry the Environment conf", async () => {
  const { api } = hcApi();
  const livy = hcManager(api, memoryStore());
  const withEnvironment = { ...TARGET, environmentId: "env-1" };
  const wheel = (key: string) => ({
    key,
    requiresFreshSession: true,
    createStatements: async function* () {
      yield { code: "setup", kind: "pyspark" };
    },
  });
  await livy.execute(withEnvironment, "1", "pyspark", NEVER_CANCELLED);
  await livy.execute(
    withEnvironment,
    "1",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    wheel("wheel:a"),
  );
  await livy.execute(
    { ...withEnvironment, sessionScope: "file:///repo/Second.Notebook" },
    "1",
    "pyspark",
    NEVER_CANCELLED,
    undefined,
    "user",
    wheel("wheel:a"),
  );
  const bodies = api.calls
    .filter((call) => call.method === "POST" && /Sessions$/.test(call.path))
    .map(
      (call) =>
        call.body as { sessionTag: string; conf: Record<string, string> },
    );
  assert.equal(bodies.length, 3);
  assert.notEqual(bodies[0].sessionTag, bodies[1].sessionTag);
  assert.deepEqual(bodies[1], bodies[2]);
  for (const body of bodies) {
    assert.equal(body.conf["spark.highConcurrency.max"], "10");
    assert.match(body.conf["spark.fabric.environmentDetails"], /env-1/);
  }
});

test("cancelling a run queued behind another notebook's acquire returns at once", async () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => (release = resolve));
  let waiting = true;
  const { api, log } = hcApi({
    state: () => (waiting ? "AcquiringHighConcurrencySession" : "Idle"),
  });
  const livy = new LivySessionManager(api, memoryStore(), {
    pollIntervalMs: 0,
    sleep: () => ready,
    sessionMode: () => "highConcurrency",
  });
  const first = livy.startSession(
    { ...TARGET, sessionScope: "file:///repo/First.Notebook" },
    NEVER_CANCELLED,
  );
  let cancel!: () => void;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested: (listener: () => void) => {
      cancel = () => {
        token.isCancellationRequested = true;
        listener();
      };
      return { dispose: () => undefined };
    },
  };
  const second = livy.startSession(
    { ...TARGET, sessionScope: "file:///repo/Second.Notebook" },
    token,
  );
  await new Promise((resolve) => setImmediate(resolve));
  cancel();
  await assert.rejects(
    second,
    (error: unknown) =>
      error instanceof LivyError && error.kind === "cancelled",
  );
  assert.equal(log.filter((line) => line.startsWith("acquire")).length, 1);
  // A later run still waits for the first acquire, not for the cancelled one.
  const third = livy.startSession(
    { ...TARGET, sessionScope: "file:///repo/Third.Notebook" },
    NEVER_CANCELLED,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(log.filter((line) => line.startsWith("acquire")).length, 1);
  waiting = false;
  release();
  await Promise.all([first, third]);
  // The cancelled run's queued acquire ended without a request.
  assert.equal(log.filter((line) => line.startsWith("acquire")).length, 2);
});

test("a REPL acquired after a stop is released, not leaked", async () => {
  const store = memoryStore();
  const { api, log } = hcApi();
  const livy: LivySessionManager = hcManager(
    {
      request: (options: FabricRequestOptions) => {
        if (options.method === "POST" && /Sessions$/.test(options.path)) {
          void livy.stopSession(TARGET);
        }
        return api.request(options);
      },
    } as IFabricApiClient,
    store,
  );
  await assert.rejects(
    livy.startSession(TARGET, NEVER_CANCELLED),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "cancelled",
  );
  assert.deepEqual(log.slice(1), ["delete hc-1"]);
  assert.equal(store.data.size, 0);
});

test("a failed high-concurrency restart keeps the old REPL instead of deleting it", async () => {
  const { api, log } = hcApi({
    state: (id) => (id === "hc-2" ? "Failed" : "Idle"),
  });
  const livy = hcManager(api, memoryStore());
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(livy.restartSession(TARGET, NEVER_CANCELLED));
  assert.ok(!log.includes("delete hc-1"));
  assert.equal(livy.hasSession(TARGET), true);
  log.length = 0;
  assert.equal(
    (await livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED)).status,
    "ok",
  );
  assert.deepEqual(log, ["get hc-1", "submit repl-hc-1"]);
});

test("a cancelled high-concurrency restart restores the old REPL and releases the new one", async () => {
  const { api, log } = hcApi({
    state: (id) => (id === "hc-1" ? "Idle" : "AcquiringHighConcurrencySession"),
  });
  const token = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
  const livy = new LivySessionManager(api, memoryStore(), {
    pollIntervalMs: 0,
    sleep: async () => {
      token.isCancellationRequested = log.includes("get hc-2");
    },
    sessionMode: () => "highConcurrency",
  });
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(
    livy.restartSession(TARGET, token),
    (error: unknown) =>
      error instanceof LivyError && error.kind === "cancelled",
  );
  assert.ok(log.includes("delete hc-2"));
  assert.ok(!log.includes("delete hc-1"));
  log.length = 0;
  await livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED);
  assert.deepEqual(log, ["get hc-1", "submit repl-hc-1"]);
});

test("stopping during a high-concurrency restart deletes the old REPL for good", async () => {
  let livy!: LivySessionManager;
  let stopped: Promise<void> | undefined;
  const { api, log } = hcApi({
    state: (id) => {
      if (id === "hc-2" && stopped === undefined) {
        stopped = livy.stopSession(TARGET);
      }
      return "Idle";
    },
  });
  livy = hcManager(api, memoryStore());
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(livy.restartSession(TARGET, NEVER_CANCELLED));
  await stopped;
  assert.ok(log.includes("delete hc-1"));
  assert.ok(log.includes("delete hc-2"));
  assert.equal(livy.hasSession(TARGET), false);
});

test("a Stop while a failed restart releases its new REPL still deletes the old one", async () => {
  let livy!: LivySessionManager;
  let stopped: Promise<void> | undefined;
  const { api, log } = hcApi({
    state: (id) => (id === "hc-1" ? "Idle" : "AcquiringHighConcurrencySession"),
    del: (id) => {
      if (id === "hc-2" && stopped === undefined) {
        stopped = livy.stopSession(TARGET);
      }
      return undefined;
    },
  });
  const token = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
  livy = new LivySessionManager(api, memoryStore(), {
    pollIntervalMs: 0,
    sleep: async () => {
      token.isCancellationRequested = log.includes("get hc-2");
    },
    sessionMode: () => "highConcurrency",
  });
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(livy.restartSession(TARGET, token));
  assert.ok(stopped !== undefined, "Stop ran while the new REPL was released");
  await stopped;
  assert.ok(log.includes("delete hc-1"));
  assert.equal(livy.hasSession(TARGET), false);
});

test("Stop during a restart deletes the new REPL even when deleting the old one fails", async () => {
  let livy!: LivySessionManager;
  let stopped: Promise<void> | undefined;
  const { api, log } = hcApi({
    state: (id) => {
      if (id === "hc-2" && stopped === undefined) {
        stopped = livy.stopSession(TARGET);
      }
      return "Idle";
    },
    del: (id) =>
      id === "hc-1"
        ? new FabricApiError("boom", {
            operation: "call Fabric API",
            status: 500,
          })
        : undefined,
  });
  livy = hcManager(api, memoryStore());
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await assert.rejects(livy.restartSession(TARGET, NEVER_CANCELLED));
  await assert.rejects(
    stopped!,
    (error: unknown) => error instanceof FabricApiError && error.status === 500,
  );
  assert.ok(log.includes("delete hc-2"));
});

test("overlapping high-concurrency restarts release every replaced REPL", async () => {
  const { api, log } = hcApi();
  const livy = hcManager(api, memoryStore());
  await livy.startSession(TARGET, NEVER_CANCELLED);
  await Promise.all([
    livy.restartSession(TARGET, NEVER_CANCELLED),
    livy.restartSession(TARGET, NEVER_CANCELLED),
  ]);
  assert.deepEqual(log.filter((line) => line.startsWith("delete")).sort(), [
    "delete hc-1",
    "delete hc-2",
  ]);
  log.length = 0;
  await livy.execute(TARGET, "1", "pyspark", NEVER_CANCELLED);
  assert.deepEqual(log, ["submit repl-hc-3"]);
});

test("cancelling a restart queued behind another restart returns at once", async () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => (release = resolve));
  let waiting = true;
  const { api, log } = hcApi({
    state: (id) =>
      id === "hc-1" || !waiting ? "Idle" : "AcquiringHighConcurrencySession",
  });
  let gate = false;
  const livy = new LivySessionManager(api, memoryStore(), {
    pollIntervalMs: 0,
    sleep: () => (gate ? ready : Promise.resolve()),
    sessionMode: () => "highConcurrency",
  });
  await livy.startSession(TARGET, NEVER_CANCELLED);
  gate = true;
  const first = livy.restartSession(TARGET, NEVER_CANCELLED);
  let cancel!: () => void;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested: (listener: () => void) => {
      cancel = () => {
        token.isCancellationRequested = true;
        listener();
      };
      return { dispose: () => undefined };
    },
  };
  const second = livy.restartSession(TARGET, token);
  await new Promise((resolve) => setImmediate(resolve));
  cancel();
  await assert.rejects(
    second,
    (error: unknown) =>
      error instanceof LivyError && error.kind === "cancelled",
  );
  waiting = false;
  release();
  await first;
  assert.equal(log.filter((line) => line.startsWith("acquire")).length, 2);
  assert.ok(log.includes("delete hc-1"));
});

test("joinBlocked applies each rule in order with its message", () => {
  const hc: SessionLink = {
    key: "active",
    mode: "highConcurrency",
    id: "hc-1",
    environmentId: "env",
    generation: 1,
    replacing: false,
    replId: "repl-1",
    hcState: "Idle",
  };
  const ok: JoinInput = {
    stopPending: false,
    current: false,
    localSession: false,
    active: hc,
    link: hc,
    links: [hc],
    saved: [hc],
    localWork: false,
    activity: "Idle",
    isHighConcurrency: true,
    remoteModules: true,
    setupState: false,
  };
  const blocked = (change: Partial<JoinInput>) =>
    joinBlocked({ ...ok, ...change });
  const mismatch = "Session mode or link compatibility could not be verified.";
  const setup = "Module setup cannot be verified. Use Run to check setup.";
  assert.equal(joinBlocked(ok), undefined);
  // Precedence: each earlier rule wins over every later one.
  assert.equal(
    blocked({ stopPending: true, current: true, localSession: true }),
    "Stop pending. Refresh to verify termination.",
  );
  assert.equal(blocked({ current: true, localSession: true }), "Current");
  assert.equal(
    blocked({ localSession: true, active: undefined }),
    "Stop or release the current session first.",
  );
  assert.equal(
    blocked({ active: undefined, localWork: true }),
    "Open the linked notebook or file host with the original mode and Environment.",
  );
  assert.equal(
    blocked({ localWork: true, activity: "Busy" }),
    "Wait for local work to finish.",
  );
  assert.equal(
    blocked({ activity: "Busy", isHighConcurrency: false }),
    "Wait for idle compute and REPL.",
  );
  assert.equal(
    blocked({ active: { ...hc, hcState: "Busy" } }),
    "Wait for idle compute and REPL.",
  );
  assert.equal(
    blocked({ isHighConcurrency: false, remoteModules: false }),
    mismatch,
  );
  assert.equal(blocked({ saved: [hc, { ...hc, key: "other" }] }), mismatch);
  assert.equal(
    blocked({ links: [hc, { ...hc, key: "x", environmentId: "e2" }] }),
    mismatch,
  );
  assert.equal(
    blocked({ links: [hc, { ...hc, key: "x", id: "hc-2" }] }),
    mismatch,
  );
  // Distinct HC siblings on separate REPLs are compatible.
  assert.equal(
    blocked({ links: [hc, { ...hc, key: "x", id: "hc-2", replId: "r2" }] }),
    undefined,
  );
  const isolated: SessionLink = { ...hc, mode: "isolated", hcState: "Busy" };
  assert.equal(
    blocked({
      active: isolated,
      link: isolated,
      links: [isolated],
      isHighConcurrency: false,
    }),
    undefined,
  );
  assert.equal(
    blocked({
      active: isolated,
      link: isolated,
      links: [isolated, { ...isolated, key: "x", id: "s2", replId: "r2" }],
      isHighConcurrency: false,
    }),
    mismatch,
  );
  assert.equal(blocked({ remoteModules: false }), setup);
  assert.equal(blocked({ setupState: true }), setup);
  assert.equal(blocked({ remoteModules: undefined }), undefined);
});
