import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { FabricApiError } from "../src/core/errors";
import { FabricApiClient, redactPath } from "../src/core/fabricApiClient";
import type { IAuthProvider } from "../src/core/types";

const auth: IAuthProvider = {
  getToken: async () => "test-token",
};
const TENANT = "87654321-4321-4321-4321-cba987654321";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeClient(responses: Array<() => Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (next === undefined) {
      throw new Error("unexpected extra request");
    }
    const result = next();
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }) as typeof fetch;
  const client = new FabricApiClient(auth, {
    fetchFn,
    sleep: async () => undefined,
  });
  return { client, calls };
}

test("successful request returns parsed body and correlation ID", async () => {
  const { client, calls } = makeClient([
    () => jsonResponse(200, { value: [1, 2] }, { "x-ms-request-id": "corr-1" }),
  ]);
  const response = await client.request<{ value: number[] }>({
    method: "GET",
    path: "/workspaces/x/lakehouses",
    tenantId: TENANT,
  });
  assert.deepEqual(response.body, { value: [1, 2] });
  assert.equal(response.correlationId, "corr-1");
  assert.equal(calls.length, 1);
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer test-token");
});

test("guarded requests recheck before authorization retries and after deferred authorization", async () => {
  for (const phase of ["authorization", "backoff"]) {
    let valid = true;
    let authorizations = 0;
    let sends = 0;
    const client = new FabricApiClient(
      {
        async getToken() {
          authorizations++;
          await Promise.resolve();
          if (phase === "authorization") valid = false;
          return "";
        },
      },
      {
        fetchFn: async () => {
          sends++;
          return jsonResponse(429, {});
        },
        sleep: async () => {
          valid = false;
        },
      },
    );
    await assert.rejects(
      client.request({
        method: "GET",
        tenantId: TENANT,
        path: "/workspaces/x",
        isCurrent: () => valid,
      }),
      /changed/,
    );
    assert.equal(authorizations, 1);
    assert.equal(sends, phase === "authorization" ? 0 : 1);
  }
});

test("retries 429 and 5xx with backoff, then succeeds", async () => {
  const { client, calls } = makeClient([
    () => jsonResponse(429, {}, { "retry-after": "0" }),
    () => jsonResponse(503, {}),
    () => jsonResponse(200, { ok: true }),
  ]);
  const response = await client.request({
    method: "GET",
    path: "/workspaces/x",
    tenantId: TENANT,
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
});

test("does not retry non-retryable statuses like 403", async () => {
  const { client, calls } = makeClient([
    () => jsonResponse(403, { error: { message: "Forbidden by policy" } }),
  ]);
  await assert.rejects(
    client.request({ method: "GET", path: "/workspaces/x", tenantId: TENANT }),
    (error: unknown) => {
      assert.ok(error instanceof FabricApiError);
      assert.equal(error.status, 403);
      assert.match(error.message, /lacks permission/);
      assert.match(error.message, /Forbidden by policy/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test("exhausted retries surface the last FabricApiError with correlation ID", async () => {
  const { client, calls } = makeClient([
    () => jsonResponse(503, {}, { "x-ms-request-id": "corr-a" }),
    () => jsonResponse(503, {}, { "x-ms-request-id": "corr-b" }),
    () => jsonResponse(503, {}, { "x-ms-request-id": "corr-c" }),
    () => jsonResponse(503, {}, { "x-ms-request-id": "corr-d" }),
  ]);
  await assert.rejects(
    client.request({ method: "GET", path: "/workspaces/x", tenantId: TENANT }),
    (error: unknown) => {
      assert.ok(error instanceof FabricApiError);
      assert.equal(error.correlationId, "corr-d");
      assert.match(error.message, /corr-d/);
      return true;
    },
  );
  assert.equal(calls.length, 4);
});

test("network-level failures are retried and normalized", async () => {
  const { client } = makeClient([
    () => new Error("socket hang up"),
    () => jsonResponse(200, { ok: true }),
  ]);
  const response = await client.request({
    method: "GET",
    path: "/workspaces/x",
    tenantId: TENANT,
  });
  assert.equal(response.status, 200);
});

test("malformed (non-JSON) success body becomes a FabricApiError", async () => {
  const { client } = makeClient([
    () => new Response("<html>gateway</html>", { status: 200 }),
  ]);
  await assert.rejects(
    client.request({ method: "GET", path: "/workspaces/x", tenantId: TENANT }),
    /malformed/,
  );
});

test("GUIDs are redacted from logged paths", () => {
  assert.equal(
    redactPath("/workspaces/12345678-1234-1234-1234-123456789abc/lakehouses"),
    "/workspaces/<redacted-id>/lakehouses",
  );
});

test("HTTP 400 retains typed service detail without retrying the rejection", async () => {
  for (const body of [
    { message: "Session is in a terminal state." },
    { error: { message: "Session is in a terminal state." } },
  ]) {
    const { client, calls } = makeClient([
      () => jsonResponse(400, body, { "x-ms-request-id": "corr-terminal" }),
    ]);
    await assert.rejects(
      client.request({
        method: "GET",
        path: "/workspaces/x",
        tenantId: TENANT,
      }),
      (error: unknown) => {
        assert.ok(error instanceof FabricApiError);
        assert.ok("serviceMessage" in error);
        assert.equal(error.serviceMessage, "Session is in a terminal state.");
        assert.equal(error.status, 400);
        assert.equal(error.correlationId, "corr-terminal");
        assert.match(error.message, /Session is in a terminal state/);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  }
});

test("malformed service detail cannot become typed terminal-session evidence", async () => {
  for (const body of [
    null,
    {},
    { message: 42 },
    { error: { message: { state: "dead" } } },
  ]) {
    const { client } = makeClient([() => jsonResponse(400, body)]);
    await assert.rejects(
      client.request({
        method: "GET",
        path: "/workspaces/x",
        tenantId: TENANT,
      }),
      (error: unknown) => {
        assert.ok(error instanceof FabricApiError);
        assert.ok(
          !("serviceMessage" in error) || error.serviceMessage === undefined,
        );
        assert.equal(error.status, 400);
        return true;
      },
    );
  }
});

const STATEMENTS =
  "/workspaces/w1/lakehouses/l1/livyapi/versions/2023-12-01/sessions/s1/statements";

test("a POST answered with 5xx is not resent: it may already have run", async () => {
  const { client, calls } = makeClient([() => jsonResponse(503, {})]);
  await assert.rejects(
    client.request({
      method: "POST",
      path: STATEMENTS,
      tenantId: TENANT,
      body: { code: "1", kind: "pyspark" },
    }),
    (error: unknown) =>
      error instanceof FabricApiError &&
      error.status === 503 &&
      /may already have run/.test(error.message) &&
      /before running it again/.test(error.remediation ?? ""),
  );
  assert.equal(calls.length, 1);
});

test("a POST that fails at the network level is not resent and says it may have run", async () => {
  const { client, calls } = makeClient([() => new Error("socket hang up")]);
  await assert.rejects(
    client.request({
      method: "POST",
      path: STATEMENTS,
      tenantId: TENANT,
      body: { code: "1", kind: "pyspark" },
    }),
    (error: unknown) =>
      error instanceof FabricApiError &&
      error.status === undefined &&
      /may already have run/.test(error.message) &&
      /before running it again/.test(error.remediation ?? ""),
  );
  assert.equal(calls.length, 1);
});

test("a POST throttled with 429 is retried: the service refused it unrun", async () => {
  const { client, calls } = makeClient([
    () => jsonResponse(429, {}, { "retry-after": "0" }),
    () => jsonResponse(200, { id: 1 }),
  ]);
  const response = await client.request({
    method: "POST",
    path: STATEMENTS,
    tenantId: TENANT,
    body: { code: "1", kind: "pyspark" },
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

test("a DELETE is retried on 5xx: stopping twice is harmless", async () => {
  const { client, calls } = makeClient([
    () => jsonResponse(503, {}),
    () => jsonResponse(200, {}),
  ]);
  const response = await client.request({
    method: "DELETE",
    path: "/workspaces/w1/lakehouses/l1/livyapi/versions/2023-12-01/sessions/s1",
    tenantId: TENANT,
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

/** Node's fetch failure: a TypeError whose `cause` carries the socket code. */
function fetchFailure(code: string): Error {
  const error = new TypeError("fetch failed");
  (error as Error & { cause: unknown }).cause = Object.assign(new Error(code), {
    code,
  });
  return error;
}

test("a POST that never reached the service (DNS, refused, connect timeout) is retried", async () => {
  for (const code of [
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "UND_ERR_CONNECT_TIMEOUT",
  ]) {
    const { client, calls } = makeClient([
      () => fetchFailure(code),
      () => jsonResponse(200, { id: 1 }),
    ]);
    const response = await client.request({
      method: "POST",
      path: STATEMENTS,
      tenantId: TENANT,
      body: { code: "1", kind: "pyspark" },
    });
    assert.equal(response.status, 200, code);
    assert.equal(calls.length, 2, code);
  }
});

test("a POST that never reached the service does not claim it may have run", async () => {
  const { client, calls } = makeClient([
    () => fetchFailure("ENOTFOUND"),
    () => fetchFailure("ENOTFOUND"),
    () => fetchFailure("ENOTFOUND"),
    () => fetchFailure("ENOTFOUND"),
  ]);
  await assert.rejects(
    client.request({
      method: "POST",
      path: STATEMENTS,
      tenantId: TENANT,
      body: { code: "1", kind: "pyspark" },
    }),
    (error: unknown) =>
      error instanceof FabricApiError &&
      error.status === undefined &&
      !/may already have run/.test(error.message),
  );
  assert.equal(calls.length, 4);
});

test("a POST whose connection broke mid-request is still not resent", async () => {
  const { client, calls } = makeClient([() => fetchFailure("ECONNRESET")]);
  await assert.rejects(
    client.request({
      method: "POST",
      path: STATEMENTS,
      tenantId: TENANT,
      body: { code: "1", kind: "pyspark" },
    }),
    (error: unknown) =>
      error instanceof FabricApiError &&
      /may already have run/.test(error.message),
  );
  assert.equal(calls.length, 1);
});

test("contract: Node's real fetch rejection for a refused connection is recognized as never sent", async () => {
  // A port that was just free: connecting to it is refused, as when a host
  // is down. This pins the real rejection shape the classification reads.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  let calls = 0;
  const client = new FabricApiClient(auth, {
    baseUrl: `http://127.0.0.1:${port}`,
    fetchFn: (async (...args: Parameters<typeof fetch>) => {
      calls++;
      return fetch(...args);
    }) as typeof fetch,
    sleep: async () => undefined,
  });
  await assert.rejects(
    client.request({
      method: "POST",
      path: STATEMENTS,
      tenantId: TENANT,
      body: { code: "1", kind: "pyspark" },
    }),
    (error: unknown) =>
      error instanceof FabricApiError &&
      error.status === undefined &&
      !/may already have run/.test(error.message),
  );
  assert.equal(calls, 4, "every attempt is made: the request never left");
});
