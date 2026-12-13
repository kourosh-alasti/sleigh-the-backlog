import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shipmentSchema, type Workstream } from "@sleigh/workstreams";
import { api } from "../src/api.ts";
import { shipmentBoard, Collaboration } from "../src/collaboration.ts";
import { example } from "../src/example.ts";
import { Worker } from "../src/worker.ts";
import { httpTms } from "../src/tms.ts";

function settled(worker: Worker, id: string): Promise<Workstream> {
  const w = worker.get(id)!;
  if (w.status !== "running") return Promise.resolve(w);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Workstream timed out"));
    }, 3000);
    const stop = worker.subscribe(id, (next) => {
      if (next.status === "running") return;
      clearTimeout(timer);
      stop();
      resolve(next);
    });
  });
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
  body: JSON.stringify(body),
});

test("authenticated API rejects invalid input, duplicates and stale versions, streams snapshots", async (t) => {
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1);
  t.after(() => worker.close());
  const app = api(worker, "test");
  const input = example("api");
  const path = "/workstreams/api";
  assert.equal((await app.request(path)).status, 401);
  assert.equal((await app.request("/workstreams", post({}))).status, 400);
  assert.equal((await app.request("/workstreams", post(input))).status, 202);
  assert.equal((await app.request("/workstreams", post(input))).status, 409);
  const response = await app.request(path + "/live", { headers: { Authorization: "Bearer test" } });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  assert.match(response.headers.get("content-type")!, /event-stream/);
  let version = 0;
  while (true) {
    const { value } = await reader.read();
    const snapshot: Workstream = JSON.parse(value!.split("data: ")[1].split("\n")[0]);
    assert.ok(snapshot.version > version);
    version = snapshot.version;
    if (snapshot.status === "awaiting_response") break;
    assert.equal(snapshot.status, "running");
  }
  const event = { type: "driver", driverId: "d1", accepted: true };
  const send = () => app.request(path + "/events", post({ version, event }));
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 409);
  assert.equal((await settled(worker, "api")).status, "in_transit");
  assert.equal(worker.list()[0].status, "in_transit");
});

test("restart resumes pending steps and preserves the offer and approval waits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sleigh-"));
  const file = join(dir, "test.sqlite");
  const team = new Collaboration(shipmentBoard("memory"));
  let worker = new Worker(file, team, 1);
  t.after(() => {
    worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = "restart";
  worker.create(shipmentSchema.parse(example(id)));
  worker.close();
  worker = new Worker(file, team, 1);
  const offer = await settled(worker, id);
  worker.close();
  worker = new Worker(file, team, 1);
  assert.deepEqual(worker.get(id), offer);
  worker.send(id, offer.version, {
    type: "driver",
    driverId: "d1",
    accepted: true,
    payCents: 120000,
  });
  const approval = await settled(worker, id);
  worker.close();
  worker = new Worker(file, team, 1);
  worker.send(id, approval.version, {
    type: "decision",
    approved: true,
    by: "Alex",
    exceptionId: approval.exceptions.at(-1)!.id,
  });
  worker.close();
  worker = new Worker(file, team, 1);
  assert.equal((await settled(worker, id)).dispatch?.authorizedBy, "Alex");
});

test("TMS imports, driver instructions and dispatch use the bridge, retries retain the operation key", async (t) => {
  const keys: string[] = [];
  const tms = httpTms("https://example.invalid/bridge", "test", async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.headers.get("authorization"), "Bearer test");
    if (request.method === "GET") return Response.json(example("tms"));
    assert.equal(request.url, "https://example.invalid/bridge/shipments/tms/events");
    const body = await request.json();
    if (body.status === "awaiting_response") {
      keys.push(request.headers.get("idempotency-key")!);
      if (keys.length === 1) return new Response(null, { status: 503 });
    }
    if (body.status === "in_transit") {
      assert.ok(body.instructions.pickup.address);
      assert.equal(body.dispatch.authorizedBy, "policy");
    }
    return new Response(null, { status: 204 });
  });
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1, tms);
  t.after(() => worker.close());
  const app = api(worker);
  assert.equal((await app.request("/imports/tms", post({}))).status, 202);
  const failure = await settled(worker, "tms");
  assert.equal(failure.status, "failed");
  worker.send("tms", failure.version, { type: "retry" });
  const offer = await settled(worker, "tms");
  assert.equal(offer.status, "awaiting_response");
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0] === keys[1]);
  worker.send("tms", offer.version, { type: "driver", driverId: "d1", accepted: true });
  assert.equal((await settled(worker, "tms")).status, "in_transit");
});

test("live list starts empty and reports new shipments without exposing manifests", async (t) => {
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1000);
  t.after(() => worker.close());
  const app = api(worker);
  const response = await app.request("/live");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  assert.match((await reader.read()).value!, /data: \[\]/);
  worker.create(shipmentSchema.parse(example("new-shipment")));
  const { value } = await reader.read();
  assert.match(value!, /event: workstreams/);
  assert.match(value!, /new-shipment/);
  assert.doesNotMatch(value!, /drivers|manifest/);
});
