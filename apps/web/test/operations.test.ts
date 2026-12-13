import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { workerClient } from "@sleigh/workstreams";
import { accessFor, operations } from "../src/operations.ts";

const client = workerClient("http://worker.invalid", "private-token");
const api = "/operations/api/workstreams";
const post = (event: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ version: 3, event }),
});
const decision = {
  type: "decision",
  exceptionId: "issue",
  approved: false,
  note: "Hold",
  by: "spoofed",
};

function appFor(id?: string) {
  return new Hono().route(
    "/operations",
    operations(client, async () => (id ? { id, name: '"><script>unsafe()</script>' } : undefined)),
  );
}

test("only allowlisted sessions can read operations, only operators can act", async (t) => {
  process.env.OPERATIONS_OPERATOR_IDS = "other, operator";
  process.env.OPERATIONS_VIEWER_IDS = "viewer";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([]));
  assert.equal((await appFor().request("/operations")).status, 302);
  for (const path of [api, api + "/one", api + "/one/live", "/operations/api/live"]) {
    assert.equal((await appFor().request(path)).status, 401);
    assert.equal((await appFor("outsider").request(path)).status, 403);
  }
  const viewer = appFor("viewer");
  assert.equal((await viewer.request(api + "/one/events", post(decision))).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await viewer.request(api)).status, 200);
  const page = await (await viewer.request("/operations")).text();
  assert.match(page, /data-actions="false"/);
  assert.doesNotMatch(page, /<script>unsafe|private-token/);
  assert.equal(accessFor({ id: "operator", name: "Test" })?.canAct, true);
});

test("forwards versioned decisions as the session user, accepts retry and limits commands", async (t) => {
  process.env.OPERATIONS_OPERATOR_IDS = "operator";
  const app = appFor("operator");
  const path = api + "/one/events";
  const calls: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    calls.push(new Request(url, init));
    return Response.json({});
  });
  for (const event of [
    null,
    { ...decision, approved: "false" },
    { type: "driver", driverId: "d1", accepted: true },
    { type: "retry", factorySessionId: "!" },
  ])
    assert.equal((await app.request(path, post(event))).status, 400);
  assert.equal((await app.request(api + "/bad.id")).status, 400);
  assert.equal((await app.request(path, post(decision))).status, 202);
  const retry = { type: "retry", factorySessionId: "existing-id" };
  assert.equal((await app.request(path, post(retry))).status, 202);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.get("Authorization"), "Bearer private-token");
  assert.deepEqual(await calls[0].json(), { version: 3, event: { ...decision, by: "operator" } });
  assert.deepEqual(await calls[1].json(), { version: 3, event: retry });
});

test("reports conflicts without leaking upstream details or resubmitting", async (t) => {
  process.env.OPERATIONS_OPERATOR_IDS = "operator";
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("sensitive detail", { status: 409 }),
  );
  const response = await appFor("operator").request(api + "/one/events", post(decision));
  assert.equal(response.status, 409);
  assert.doesNotMatch(await response.text(), /sensitive detail/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("forwards both event streams and propagates disconnects", async (t) => {
  process.env.OPERATIONS_VIEWER_IDS = "viewer";
  const app = appFor("viewer");
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push(new Request(url, init));
    return new Response("event: workstream\ndata: {}\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const controller = new AbortController();
  for (const path of ["/live", "/workstreams/one/live"]) {
    const response = await app.request("/operations/api" + path, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(requests.at(-1)?.url, "http://worker.invalid" + path);
    assert.match(await response.text(), /event: workstream/);
  }
  controller.abort();
  assert.ok(requests.every((request) => request.signal.aborted));
});
