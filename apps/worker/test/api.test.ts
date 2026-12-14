import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shipmentSchema, workerClient, type Workstream } from "@sleigh/workstreams";
import { api } from "../src/api.ts";
import { shipmentBoard, Collaboration } from "../src/collaboration.ts";
import { example } from "../src/example.ts";
import { Worker } from "../src/worker.ts";
import { deploymentOrigin, httpTms, tmsGatewayUrl, tmsServiceOrigin } from "../src/tms.ts";

async function settled(worker: Worker, id: string, timeout = 3000): Promise<Workstream> {
  const w = (await worker.get(id))!;
  if (w.status !== "running") return Promise.resolve(w);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Workstream timed out"));
    }, timeout);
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
  t.after(async () => await worker.close());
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
  const event = {
    type: "driver",
    offerId: (await worker.get("api"))!.offer!.offerId,
    driverId: "d1",
    accepted: true,
  };
  const send = () => app.request(path + "/events", post({ version, event }));
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 409);
  assert.equal((await settled(worker, "api")).status, "in_transit");
  const [summary] = await worker.list();
  assert.equal(summary.status, "in_transit");
  assert.equal(summary.phase.id, 6);
  assert.equal(summary.driver, "Alex");
  assert.equal(summary.origin, input.manifest.pickup?.address);
  assert.equal(summary.destination, input.manifest.destination?.address);
  assert.equal(summary.profitCents, 52200);
  assert.equal(summary.completedTasks, 44);
  assert.equal(summary.totalTasks, 55);
  assert.deepEqual(summary.outstanding, []);
});

test("restart resumes pending steps and preserves the offer and approval waits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sleigh-"));
  const file = join(dir, "test.sqlite");
  const team = new Collaboration(shipmentBoard("memory"));
  let worker = new Worker(file, team, 1);
  t.after(async () => {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = "restart";
  await worker.create(shipmentSchema.parse(example(id)));
  await worker.close();
  worker = new Worker(file, team, 1);
  const offer = await settled(worker, id);
  await worker.close();
  worker = new Worker(file, team, 1);
  assert.deepEqual(await worker.get(id), offer);
  await worker.send(id, offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
    payCents: 120000,
  });
  const approval = await settled(worker, id);
  await worker.close();
  worker = new Worker(file, team, 1);
  const [summary] = await worker.list();
  assert.equal(summary.version, approval.version);
  assert.equal(summary.phase.id, 5);
  assert.equal(summary.outstanding[0].id, approval.exceptions.at(-1)?.id);
  await worker.send(id, approval.version, {
    type: "decision",
    approved: true,
    by: "Alex",
    resolutionId: "keep",
    exceptionId: approval.exceptions.at(-1)!.id,
  });
  await worker.close();
  worker = new Worker(file, team, 1);
  assert.equal((await settled(worker, id)).dispatch?.authorizedBy, "Alex");
  assert.deepEqual((await worker.list())[0].outstanding, []);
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
      return Response.json({ applied: true, appliedAt: Date.now() });
    }
    return new Response(null, { status: 204 });
  });
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1, tms);
  t.after(async () => await worker.close());
  const app = api(worker);
  assert.equal((await app.request("/imports/tms", post({}))).status, 202);
  const failure = await settled(worker, "tms");
  assert.equal(failure.status, "failed");
  await worker.send("tms", failure.version, { type: "retry" });
  const offer = await settled(worker, "tms");
  assert.equal(offer.status, "awaiting_response");
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0] === keys[1]);
  await worker.send("tms", offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
  });
  assert.equal((await settled(worker, "tms")).status, "in_transit");
});

test("live list starts empty and reports new shipments without exposing manifests", async (t) => {
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1000);
  t.after(async () => await worker.close());
  const app = api(worker);
  const response = await app.request("/live");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  assert.match((await reader.read()).value!, /data: \[\]/);
  await worker.create(shipmentSchema.parse(example("new-shipment")));
  const { value } = await reader.read();
  assert.match(value!, /event: workstreams/);
  assert.match(value!, /new-shipment/);
  assert.doesNotMatch(value!, /drivers|manifest/);
});

test("the local demo only accepts loopback hostnames for shipment reads and writes", async (t) => {
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")));
  t.after(async () => await worker.close());
  const app = api(worker);
  assert.equal((await app.request("http://127.0.0.1:3100/workstreams")).status, 200);
  assert.equal((await app.request("http://untrusted.invalid/workstreams")).status, 403);
  assert.equal(
    (await app.request("/live", { headers: { host: "untrusted.invalid:3100" } })).status,
    403,
  );
  assert.equal(
    (await app.request("http://untrusted.invalid/workstreams", post(example()))).status,
    403,
  );
  assert.deepEqual(await worker.list(), []);
});

test("client validates ID segments before fetch and retains valid detail routes", async (t) => {
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    paths.push(url.pathname);
    return Response.json({});
  });
  const client = workerClient("http://localhost");
  for (const bad of [".", "..", "", "/", "%2e"]) {
    assert.throws(() => client.live(bad));
    assert.throws(() => client.get(bad));
    assert.throws(() => client.importShipment(bad));
    assert.throws(() => client.send(bad, 1, { type: "retry" }));
  }
  await client.live("ABC_123-4");
  assert.deepEqual(paths, ["/workstreams/ABC_123-4/live"]);
});

for (const applied of [true, false]) {
  test(
    "expired dispatch reconciles an " +
      (applied ? "applied" : "unapplied") +
      " TMS key after restart",
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "sleigh-dispatch-"));
      const file = join(dir, "worker.sqlite");
      const id = "deadline";
      const team = new Collaboration(shipmentBoard("memory"));
      const input = example(id);
      let key = "";
      let appliedAt = 0;
      let lookups = 0;
      let writes = 0;
      const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
        const request = new Request(url, init);
        if (request.url.endsWith("/" + id)) return Response.json(input);
        if (request.method === "GET") {
          lookups++;
          assert.equal(request.url, "https://example.invalid/shipments/deadline/events/" + key);
          return applied
            ? Response.json({ applied: true, appliedAt })
            : new Response(null, { status: 410 });
        }
        const body = await request.json();
        if (body.status === "in_transit") {
          writes++;
          appliedAt = body.dispatch.at + 60000;
          key = request.headers.get("idempotency-key")!;
          assert.ok(body.dispatch.validUntil < Date.parse(input.manifest.pickup!.to!));
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 204 });
      });
      let worker = new Worker(file, team, 1, tms);
      t.after(async () => {
        await worker.close();
        rmSync(dir, { recursive: true, force: true });
      });
      await worker.importShipment(id);
      const offer = await settled(worker, id);
      await worker.send(id, offer.version, {
        type: "driver",
        offerId: offer.offer!.offerId,
        driverId: "d1",
        accepted: true,
      });
      const failure = await settled(worker, id);
      assert.equal(failure.status, "failed");
      assert.ok(key);
      const now = Date.now() + 120 * 60000;
      t.mock.method(Date, "now", () => now);
      await worker.send(id, failure.version, { type: "retry" });
      await worker.close();
      worker = new Worker(file, team, 1, tms);
      const result = await settled(worker, id);
      assert.equal(writes, 1);
      assert.equal(lookups, 1);
      assert.equal(result.status, applied ? "in_transit" : "needs_input");
      assert.equal(!!result.dispatch, applied);
      if (!applied) assert.match(result.exceptions.at(-1)!.reason, /deadline/);
      else assert.equal(result.plan!.pickupAt, appliedAt + 12 * 60000);
    },
  );
}

test("expiry before first dispatch write replans without looking up an unseen key", async (t) => {
  const input = example("unsent");
  input.manifest.drivers![0].remainingMinutes = 516;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const team = new Collaboration(shipmentBoard("memory"));
  const publish = team.publish.bind(team);
  t.mock.method(team, "publish", async (...args: Parameters<typeof publish>) => {
    const result = await publish(...args);
    if (args[1] === 5 && args[2] === "coordinator") now += 1000;
    return result;
  });
  let lookups = 0;
  let dispatches = 0;
  const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
    const request = new Request(url, init);
    if (request.url.endsWith("/unsent")) return Response.json(input);
    if (request.method === "GET") {
      lookups++;
      return new Response(null, { status: 404 });
    }
    if ((await request.json()).dispatching) dispatches++;
    return new Response(null, { status: 204 });
  });
  const worker = new Worker(":memory:", team, 1, tms);
  t.after(async () => await worker.close());
  await worker.importShipment("unsent");
  const offer = await settled(worker, "unsent");
  await worker.send("unsent", offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
  });
  const result = await settled(worker, "unsent");
  assert.equal(result.status, "needs_input");
  assert.match(result.exceptions.at(-1)!.reason, /deadline/);
  assert.equal(result.dispatch, undefined);
  assert.equal(lookups, 0);
  assert.equal(dispatches, 0);
});

for (const lostAck of [false, true]) {
  test(
    lostAck
      ? "an early TMS application retains its original pickup after a lost acknowledgement"
      : "a delayed first TMS application consumes duty slack on retry",
    async (t) => {
      const start = Date.now();
      let now = start;
      t.mock.method(Date, "now", () => now);
      const input = example("timing");
      input.manifest.drivers![0].remainingMinutes = 550;
      const attempts: { key: string | null; payload: string }[] = [];
      const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
        const request = new Request(url, init);
        if (request.method === "GET") return Response.json(input);
        const payload = await request.text();
        if (!JSON.parse(payload).dispatching) return new Response(null, { status: 204 });
        attempts.push({ key: request.headers.get("idempotency-key"), payload });
        if (attempts.length === 1) return new Response(null, { status: 503 });
        return Response.json({ applied: true, appliedAt: lostAck ? start : now });
      });
      const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1, tms);
      t.after(async () => await worker.close());
      await worker.importShipment("timing");
      const offer = await settled(worker, "timing");
      await worker.send("timing", offer.version, {
        type: "driver",
        offerId: offer.offer!.offerId,
        driverId: "d1",
        accepted: true,
      });
      const failed = await settled(worker, "timing");
      assert.equal(failed.status, "failed");
      now += 30 * 60000;
      await worker.send("timing", failed.version, { type: "retry" });
      const dispatched = await settled(worker, "timing");
      assert.equal(dispatched.status, "in_transit");
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0], attempts[1]);
      const applied = lostAck ? start : now;
      assert.equal(dispatched.dispatch!.appliedAt, applied);
      assert.equal(dispatched.dispatch!.dutyEndsAt, start + 550 * 60000);
      assert.equal(dispatched.plan!.pickupAt, applied + 12 * 60000);
      assert.equal(dispatched.plan!.eta, applied + 486 * 60000);
      await worker.send("timing", dispatched.version, {
        type: "disruption",
        reason: "Diversion",
        expenseCents: 0,
        delayMinutes: 10,
      });
      const detour = await settled(worker, "timing");
      assert.equal(detour.status, lostAck ? "in_transit" : "needs_input");
    },
  );
}

async function dispatchWithSkew(
  t: import("node:test").TestContext,
  skewMs: number,
  replay = false,
) {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const id = "clock";
  const input = example(id);
  let dispatches = 0;
  let lookups = 0;
  const receipt = () => Response.json({ applied: true, appliedAt: start + skewMs });
  const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
    const request = new Request(url, init);
    if (request.url.endsWith("/clock")) return Response.json(input);
    if (request.method === "GET") {
      lookups++;
      return receipt();
    }
    if (!(await request.json()).dispatching) return new Response(null, { status: 204 });
    dispatches++;
    return replay ? new Response(null, { status: 503 }) : receipt();
  });
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1, tms);
  t.after(async () => await worker.close());
  await worker.importShipment(id);
  const offer = await settled(worker, id);
  await worker.send(id, offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
  });
  let result = await settled(worker, id);
  if (replay) {
    assert.equal(result.status, "failed");
    now += 120 * 60000;
    await worker.send(id, result.version, { type: "retry" });
    result = await settled(worker, id);
  }
  assert.equal(lookups, replay ? 1 : 0);
  return { worker, result, start, id, dispatchCount: () => dispatches };
}

for (const replay of [false, true]) {
  for (const offset of [-1, -5000, 5000]) {
    test(`dispatch ${replay ? "receipt lookup" : "POST"} tolerates ${offset}ms gateway skew`, async (t) => {
      const { result, start, worker, id, dispatchCount } = await dispatchWithSkew(
        t,
        offset,
        replay,
      );
      assert.equal(result.status, "in_transit");
      assert.equal(result.dispatch!.appliedAt, start + offset);
      const basis = replay ? start + Math.max(offset, 0) : start;
      assert.equal(result.dispatch!.scheduleStartAt, basis);
      assert.equal(result.plan!.pickupAt, basis + 12 * 60000);
      assert.equal(result.dispatch!.dutyEndsAt, start + 720 * 60000);
      await worker.send(id, result.version, {
        type: "deliver",
        dispatchId: result.dispatch!.id,
        proof: "POD",
        received: [{ sku: "BOX", quantity: 120, damaged: 0 }],
        detentionCents: 0,
        additionalCents: 0,
      });
      assert.equal((await settled(worker, id)).status, "closed");
      assert.equal(dispatchCount(), 1);
    });
  }
}

test("a confirmed dispatch with excessive skew needs audited reconciliation, never a second dispatch", async (t) => {
  const { result, start, worker, id, dispatchCount } = await dispatchWithSkew(t, -5001);
  assert.equal(result.status, "needs_input");
  assert.equal(result.dispatch!.appliedAt, start - 5001);
  await assert.rejects(async () => await worker.send(id, result.version, { type: "retry" }));
  const correction = {
    type: "reconcile_dispatch" as const,
    appliedAt: start,
    by: "dispatcher",
    note: "Verified with gateway logs",
  };
  await assert.rejects(
    async () => await worker.send(id, result.version, { ...correction, appliedAt: start - 1 }),
  );
  await worker.send(id, result.version, correction);
  const verified = await settled(worker, id);
  assert.equal(verified.status, "in_transit");
  assert.equal(verified.dispatch!.scheduleStartAt, start);
  assert.equal(verified.dispatch!.appliedAt, start - 5001);
  assert.deepEqual(verified.dispatch!.reconciliation, correction);
  assert.equal(verified.exceptions.at(-1)?.status, "resolved");
  assert.equal(dispatchCount(), 1);
});

test("a confirmed receipt past validUntil cannot extend the original deadline", async (t) => {
  const { result, start, worker, id, dispatchCount } = await dispatchWithSkew(
    t,
    78 * 60000 + 1,
    true,
  );
  assert.equal(result.status, "needs_input");
  assert.equal(result.dispatch!.validUntil, start + 78 * 60000);
  await assert.rejects(
    async () =>
      await worker.send(id, result.version, {
        type: "reconcile_dispatch",
        appliedAt: result.dispatch!.appliedAt!,
        by: "operator",
        note: "Late",
      }),
  );
  await worker.send(id, result.version, {
    type: "deliver",
    dispatchId: result.dispatch!.id,
    proof: "signed",
    received: [],
    detentionCents: 0,
    additionalCents: 0,
  });
  const closed = await settled(worker, id);
  assert.equal(closed.status, "closed");
  assert.equal(closed.exceptions.at(-1)?.status, "superseded");
  assert.equal(dispatchCount(), 1);
});

test("dispatch timing hold reaches Board, Factory and TMS with durable status-only retries", async (t) => {
  const id = "notice";
  const dir = mkdtempSync(join(tmpdir(), "sleigh-notify-"));
  const file = join(dir, "worker.sqlite");
  const messages: string[] = [];
  let failFactory = true;
  const board = shipmentBoard("memory");
  const team = new Collaboration(board, {
    async start() {
      return "review-session";
    },
    async send(_session, text) {
      if (failFactory && text.includes("needs_input")) {
        failFactory = false;
        throw new Error("Factory unavailable after Board post");
      }
      messages.push(text);
    },
    async review(_session, _key, investigating) {
      if (investigating)
        return JSON.stringify({
          findings: [{ specialist: "driver", finding: "Qualified" }],
          proposals: [{ id: "offer_0", reasoning: "Closest" }],
          recommendedId: "offer_0",
          reasoning: "Nearest",
        });
      return "PASS verified";
    },
  });
  const dispatchKeys: string[] = [];
  const updates: { key: string; payload: string }[] = [];
  const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
    const request = new Request(url, init);
    if (request.method === "GET") return Response.json(example(id));
    const payload = await request.text();
    const body = JSON.parse(payload);
    const key = request.headers.get("idempotency-key")!;
    if (body.dispatching) {
      dispatchKeys.push(key);
      return Response.json({ applied: true, appliedAt: body.dispatch.at - 6000 });
    }
    if (body.status === "needs_input") {
      updates.push({ key, payload });
      if (updates.length === 1) return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 204 });
  });
  let worker = new Worker(file, team, 1, tms);
  t.after(async () => {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await worker.importShipment(id);
  const offer = await settled(worker, id);
  await worker.send(id, offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
  });
  const factoryFailure = await settled(worker, id, 10000);
  assert.equal(factoryFailure.status, "failed");
  assert.equal(updates.length, 0);
  const reason = factoryFailure.exceptions.at(-1)!.reason;
  const posted = (await board.channel(factoryFailure.channel).messages()).messages.filter((m) =>
    m.text.includes(reason),
  );
  assert.equal(posted.length, 1);
  await worker.send(id, factoryFailure.version, { type: "retry" });
  await worker.close();
  worker = new Worker(file, team, 1, tms);
  const failed = await settled(worker, id);
  assert.equal(failed.status, "failed");
  assert.ok(failed.dispatch?.receivedAt);
  assert.equal(failed.exceptions.at(-1)?.status, "needs_input");
  assert.equal(updates.length, 1);
  assert.notEqual(updates[0].key, dispatchKeys[0]);
  const hold = JSON.parse(updates[0].payload);
  assert.equal(hold.dispatching, false);
  assert.equal(hold.exception.id, failed.exceptions.at(-1)!.id);
  assert.equal(hold.dispatch.appliedAt, failed.dispatch.appliedAt);
  await worker.send(id, failed.version, { type: "retry" });
  await worker.close();
  worker = new Worker(file, team, 1, tms);
  const result = await settled(worker, id);
  assert.equal(result.status, "needs_input");
  assert.equal(dispatchKeys.length, 1);
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[0], updates[1]);
  const boardMessages = (await board.channel(result.channel).messages()).messages;
  assert.deepEqual(
    result.activity.filter((a) => a.agent === "exceptions" && a.boardId).map((a) => a.boardId),
    [posted[0].id],
  );
  assert.equal(boardMessages.filter((m) => m.text.includes(hold.exception.reason)).length, 1);
  assert.equal(
    messages.filter((text) => text.includes(hold.exception.reason) && text.includes("needs_input"))
      .length,
    1,
  );
  await worker.send(id, result.version, {
    type: "reconcile_dispatch",
    appliedAt: result.dispatch!.at,
    by: "operator",
    note: "Verified",
  });
  const reconciled = await settled(worker, id);
  const notices = reconciled.activity.filter((a) => a.agent === "exceptions" && a.boardId);
  assert.equal(notices.length, 2);
  assert.notEqual(notices[0].boardId, notices[1].boardId);
  assert.match(notices[1].result, /resolved/);
  assert.equal(dispatchKeys.length, 1);
});

test("a worker clock rollback preserves the raw receipt and permits verification after recovery", async (t) => {
  const id = "rollback";
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  let dispatches = 0;
  const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
    const request = new Request(url, init);
    if (request.method === "GET") return Response.json(example(id));
    if ((await request.json()).dispatching) {
      dispatches++;
      now = start - 1;
      return Response.json({ applied: true, appliedAt: start });
    }
    return new Response(null, { status: 204 });
  });
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1, tms);
  t.after(async () => await worker.close());
  await worker.importShipment(id);
  const offer = await settled(worker, id);
  await worker.send(id, offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
  });
  const held = await settled(worker, id);
  assert.equal(held.status, "needs_input");
  assert.equal(held.dispatch!.receivedAt, start - 1);
  const correction = {
    type: "reconcile_dispatch" as const,
    appliedAt: start,
    by: "dispatcher",
    note: "Confirmed against logs",
  };
  await assert.rejects(async () => await worker.send(id, held.version, correction));
  now = start + 1000;
  await assert.rejects(
    async () => await worker.send(id, held.version, { ...correction, appliedAt: now + 1 }),
  );
  now = held.dispatch!.validUntil + 1000;
  await assert.rejects(
    async () => await worker.send(id, held.version, { ...correction, appliedAt: now }),
  );
  await worker.send(id, held.version, correction);
  const verified = await settled(worker, id);
  assert.equal(verified.status, "in_transit");
  assert.equal(verified.dispatch!.receivedAt, start - 1);
  assert.equal(verified.dispatch!.scheduleStartAt, start);
  assert.equal(verified.dispatch!.dutyEndsAt, held.dispatch!.dutyEndsAt);
  assert.equal(dispatches, 1);
});

test("replaying a Board operation only reuses unchanged reports", async (t) => {
  const board = shipmentBoard("memory");
  const team = new Collaboration(board);
  const worker = new Worker(":memory:", team, 1000);
  t.after(async () => await worker.close());
  const w = await worker.create(shipmentSchema.parse(example("reports")));
  const before = structuredClone(w);
  const original = await team.publish({ w, operationId: "original" }, 2, "scheduling", "ETA 10:00");
  before.version += 2;
  const replayed = await team.publish(
    { w: before, operationId: "original" },
    2,
    "scheduling",
    "ETA 10:00",
  );
  assert.equal(replayed, original);
  assert.deepEqual(before.activity, w.activity);
  const fresh = await team.publish(
    { w: structuredClone((await worker.get("reports"))!), operationId: "original" },
    2,
    "scheduling",
    "ETA 10:01",
  );
  assert.notEqual(fresh, original);
  assert.equal((await board.channel(w.channel).messages()).messages.length, 2);
});

for (const interruption of [
  "Factory retry",
  "slow Factory update",
  "Factory polling",
  "TMS retry",
]) {
  test(`expired pickup during ${interruption} sends a planning hold without reservations`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const id = "expired-pickup";
    const input = example(id);
    const board = shipmentBoard("memory");
    let planningUpdates = 0;
    const team = new Collaboration(board, {
      async start() {
        return "session";
      },
      async send(_session, text) {
        if (!text.startsWith("Intake complete.") || ++planningUpdates > 1) return;
        if (interruption === "Factory retry") throw new Error("Factory unavailable");
        if (interruption === "slow Factory update") now += 120 * 60000;
      },
      async review() {
        if (interruption === "Factory polling") now += 120 * 60000;
        return "PASS";
      },
    });
    const updates: {
      status: string;
      plan?: Workstream["plan"];
      offer?: Workstream["offer"];
      exception?: Workstream["exceptions"][number];
    }[] = [];
    const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
      const request = new Request(url, init);
      if (request.method === "GET") return Response.json(input);
      const update = await request.json();
      updates.push(update);
      if (interruption === "TMS retry" && update.plan) return new Response(null, { status: 503 });
      return new Response(null, { status: 204 });
    });
    const worker = new Worker(":memory:", team, 1, tms);
    t.after(async () => await worker.close());
    await worker.importShipment(id);
    let result = await settled(worker, id);
    if (interruption === "Factory retry" || interruption === "TMS retry") {
      assert.equal(result.status, "failed");
      now += 120 * 60000;
      await worker.send(id, result.version, { type: "retry" });
      result = await settled(worker, id);
    }
    assert.equal(result.status, "needs_input");
    assert.equal(result.plan, undefined);
    assert.equal(result.exceptions.at(-1)?.phase, 2);
    assert.equal(planningUpdates, 1);
    assert.equal(updates.length, interruption === "TMS retry" ? 2 : 1);
    const hold = updates.at(-1)!;
    assert.equal(hold.status, "needs_input");
    assert.equal(hold.plan, undefined);
    assert.equal(hold.offer, undefined);
    assert.match(hold.exception!.reason, /Appointment windows unreachable/);
    const report = result.activity.findLast((a) => a.agent === "scheduling" && a.boardId)!;
    assert.match(report.result, /Appointment windows unreachable/);
    const { messages } = await board.channel(result.channel).messages();
    assert.equal(messages.filter((m) => m.text.includes("Pickup confirmed")).length, 2);
    assert.ok(messages.some((m) => m.id === report.boardId && m.text === report.result));
    assert.equal(
      messages.filter((m) => m.text.includes("Warehouse available")).length,
      interruption === "Factory polling" || interruption === "TMS retry" ? 2 : 1,
    );
  });
}

test("a lost Board acknowledgement followed by a different preferred driver refreshes the offer and costs", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const input = example("offers");
  input.manifest.pickup!.from = new Date(now + 60 * 60000).toISOString();
  input.manifest.drivers![0].remainingMinutes = 530;
  const board = shipmentBoard("memory");
  const team = new Collaboration(board);
  const publish = team.publish.bind(team);
  let first = true;
  t.mock.method(team, "publish", async (...args: Parameters<typeof publish>) => {
    const result = await publish(...args);
    if (first && args[1] === 4 && args[2] === "driver") {
      first = false;
      throw new Error("Lost Board acknowledgement");
    }
    return result;
  });
  const worker = new Worker(":memory:", team, 1);
  t.after(async () => await worker.close());
  await worker.create(shipmentSchema.parse(input));
  const failed = await settled(worker, input.shipmentId);
  assert.equal(failed.status, "failed");
  now += 40 * 60000;
  await worker.send(input.shipmentId, failed.version, { type: "retry" });
  const result = await settled(worker, input.shipmentId);
  assert.equal(result.status, "awaiting_response");
  assert.equal(result.offer!.id, "d1");
  assert.equal(result.offer!.payCents, 65000);
  const offer = result.activity.find((a) => a.agent === "driver" && a.boardId)!;
  assert.equal(offer.result, "Request confirmation from d1 for 65000 cents");
  const finance = result.activity.find((a) => a.agent === "finance" && a.boardId)!;
  assert.deepEqual(JSON.parse(finance.result), result.financials);
  assert.equal(result.financials!.driverCents, 65000);
  const { messages } = await board.channel(result.channel).messages();
  const offers = messages.filter((m) => m.text.startsWith("Request confirmation"));
  assert.equal(offers.length, 2);
  assert.ok(offers.some((m) => m.text === "Request confirmation from d2 for 70000 cents"));
  assert.ok(offers.some((m) => m.id === offer.boardId && m.text === offer.result));
});

test("a timed-out reservation cannot overwrite a newer planning hold after restart", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const id = "late-reservation";
  const input = example(id);
  // The first driver needs 12 minutes to reach pickup, leaving five seconds of slack.
  input.manifest.pickup!.to = new Date(now + 12 * 60000 + 5000).toISOString();
  const dir = mkdtempSync(join(tmpdir(), "sleigh-order-"));
  const file = join(dir, "worker.sqlite");
  const team = new Collaboration(shipmentBoard("memory"));
  type Update = { sequence: number; status: string; plan?: Workstream["plan"] };
  let gateway: Update = { sequence: 0, status: "new" };
  function apply(update: Update) {
    if (update.sequence <= gateway.sequence) return new Response(null, { status: 409 });
    gateway = update;
    return new Response(null, { status: 204 });
  }
  const delayed: { key: string; update: Update }[] = [];
  const tms = httpTms("https://example.invalid/", "token", async (url, init) => {
    const request = new Request(url, init);
    if (request.method === "GET") return Response.json(input);
    const update: Update = await request.json();
    if (update.plan) {
      delayed.push({ key: request.headers.get("idempotency-key")!, update });
      throw new Error("Client timed out before gateway application");
    }
    return await apply(update);
  });
  let worker = new Worker(file, team, 1, tms);
  t.after(async () => {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await worker.importShipment(id);
  const failed = await settled(worker, id);
  assert.equal(failed.status, "failed");
  await worker.close();
  worker = new Worker(file, team, 1, tms);
  await worker.send(id, failed.version, { type: "retry" });
  const retried = await settled(worker, id);
  assert.equal(retried.status, "failed");
  assert.equal(delayed.length, 2);
  assert.deepEqual(delayed[0], delayed[1]);
  const reservation = delayed[0].update;
  assert.ok(Number.isSafeInteger(reservation.sequence) && reservation.sequence > 0);
  assert.deepEqual(reservation.plan!.reserved, [{ sku: "BOX", quantity: 120 }]);

  now += 11000;
  await worker.send(id, retried.version, { type: "retry" });
  const held = await settled(worker, id);
  assert.equal(held.status, "needs_input");
  assert.equal(held.exceptions.at(-1)?.phase, 2);
  assert.ok(gateway.sequence > reservation.sequence);
  for (const { update } of delayed) assert.equal((await apply(update)).status, 409);
  assert.equal(gateway.status, "needs_input");
  assert.equal(gateway.plan, undefined);
  assert.equal((await worker.get(id))!.status, "needs_input");
  assert.equal((await worker.get(id))!.plan, undefined);
});

test("restart resumes the same Factory investigation and applies the recommended quote once", async (t) => {
  const id = "resume-inquiry";
  const dir = mkdtempSync(join(tmpdir(), "sleigh-resume-"));
  const file = join(dir, "worker.sqlite");
  let requests = 0;
  let pending = true;
  let issueId = "";
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "session";
    },
    async send(_session, text) {
      if (text.startsWith("Investigate this exception")) requests++;
    },
    async review(_session, key) {
      const planning = !requests;
      if (!planning) {
        issueId = key;
        if (pending) return;
      }
      const option = planning ? "offer_0" : "expedite";
      return JSON.stringify({
        findings: [{ specialist: "routing", finding: "Route available" }],
        proposals: [{ id: option, reasoning: "Earlier arrival" }],
        recommendedId: option,
        reasoning: "Protect the appointment",
      });
    },
  });
  let worker = new Worker(file, team, 1);
  t.after(async () => {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await worker.create(shipmentSchema.parse(example(id)));
  const offer = await settled(worker, id);
  await worker.send(id, offer.version, {
    type: "disruption",
    driverDelay: true,
    reason: "Late",
    delayMinutes: 100,
    expenseCents: 0,
    expedited: { delayMinutes: 15, expenseCents: 14000 },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Missing investigation")), 3000);
    const stop = worker.subscribe(id, (w) => {
      if (w.exceptions.length) {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
  });
  const issue = (await worker.get(id))!.exceptions.at(-1)!;
  await worker.close();
  pending = false;
  worker = new Worker(file, team, 1);
  const result = await settled(worker, id);
  assert.equal(requests, 1);
  assert.equal(issueId, issue.id);
  assert.equal(result.status, "awaiting_approval");
  const decision = {
    type: "decision",
    by: "ops",
    approved: true,
    exceptionId: issue.id,
    resolutionId: result.exceptions.at(-1)!.investigation!.recommendedId!,
  } as const;
  await worker.send(id, result.version, decision);
  const updated = await settled(worker, id);
  assert.equal(updated.status, "awaiting_response");
  assert.equal(updated.expenseCents, 14000);
  assert.equal(updated.delayMinutes, 15);
  await assert.rejects(async () => await worker.send(id, updated.version, decision));
});

test("replaying an acknowledged Board delay cannot add the incident twice", async (t) => {
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1);
  t.after(async () => await worker.close());
  const id = "duplicate-delay";
  await worker.create(shipmentSchema.parse(example(id)));
  const offered = await settled(worker, id);
  const event = {
    type: "disruption",
    sourceEventId: "evt-123",
    reason: "Traffic",
    delayMinutes: 10,
    expenseCents: 500,
  } as const;
  await worker.send(id, offered.version, event);
  const updated = await settled(worker, id);
  const replay = (await worker.send(id, updated.version, event))!;
  assert.equal(replay.version, updated.version);
  assert.equal(replay.delayMinutes, 10);
  assert.equal(replay.expenseCents, 500);
  assert.equal(replay.exceptions.length, 1);
});

test(
  "two imports sharing stock cannot both reserve it during Factory planning",
  { timeout: 5000 },
  async (t) => {
    process.env.TMS_DB = ":memory:";
    const { gateway } = await import("../../tms/src/gateway.ts");
    const { demoShipment, createShipment, shipment, closeDb } = await import("../../tms/src/db.ts");
    const app = gateway("test");
    const tms = httpTms("http://tms.invalid", "test", async (input, init) =>
      app.fetch(new Request(input, init)),
    );
    const order = { ...demoShipment(), items: [{ sku: "ELEC-SPK-02", quantity: 500 }] };
    const first = await createShipment(order, "test");
    const second = await createShipment(order, "test");
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const team = new Collaboration(shipmentBoard("memory"), {
      async start(w) {
        return w.shipmentId;
      },
      async send() {},
      async review(id) {
        if (id === first) {
          entered();
          await resume;
        }
        return JSON.stringify({
          findings: [{ specialist: "driver", finding: "Closest" }],
          proposals: [{ id: "offer_0", reasoning: "Closest" }],
          recommendedId: "offer_0",
          reasoning: "Closest",
        });
      },
    });
    const worker = new Worker(":memory:", team, 1, tms);
    t.after(async () => {
      release();
      await worker.close();
      await closeDb();
    });
    await worker.importShipment(first);
    await waiting;
    await worker.importShipment(second);
    assert.equal((await settled(worker, second)).status, "awaiting_response");
    release();
    const held = await settled(worker, first);
    assert.equal(held.status, "needs_input");
    assert.equal(held.manifest.items[0].available, 400);
    assert.match(held.exceptions.at(-1)!.reason, /Insufficient available stock/);
    assert.equal(held.offer, undefined);
    assert.equal(held.plan, undefined);
    assert.equal((await shipment(first))!.reserved, null);
    assert.deepEqual(JSON.parse((await shipment(second))!.reserved!), order.items);
  },
);

test("a revision replay after restart preserves the new driver offer", async (t) => {
  const id = "revision-replay";
  const dir = mkdtempSync(join(tmpdir(), "sleigh-revision-"));
  const file = join(dir, "worker.sqlite");
  const team = new Collaboration(shipmentBoard("memory"));
  let worker = new Worker(file, team, 1);
  t.after(async () => {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await worker.create(shipmentSchema.parse(example(id)));
  const initial = await settled(worker, id);
  const event = {
    type: "revise",
    sourceEventId: "evt-destination",
    manifest: { ...initial.manifest, drivers: initial.manifest.drivers.slice(1) },
  } as const;
  const accepted = (await worker.send(id, initial.version, event))!;
  assert.equal((await worker.send(id, initial.version, event))?.version, accepted.version);
  const updated = await settled(worker, id);
  assert.equal(updated.offer?.id, "d2");
  await worker.close();
  worker = new Worker(file, team, 1);
  assert.deepEqual(await worker.send(id, updated.version, event), updated);
  assert.deepEqual(await worker.send(id, initial.version, event), updated);
});

test("delivery during a held trip revision closes both exceptions and retains the original manifest", async (t) => {
  const id = "deliver-held-revision";
  const input = example(id);
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return id;
    },
    async send() {},
    async review(_id, _key, investigation) {
      if (!investigation) return "PASS verified";
      return JSON.stringify({
        findings: [{ specialist: "driver", finding: "Closest" }],
        proposals: [{ id: "offer_0", reasoning: "Closest" }],
        recommendedId: "offer_0",
        reasoning: "Closest",
      });
    },
  });
  let last: Workstream | undefined;
  const worker = new Worker(":memory:", team, 1, {
    async load() {
      return shipmentSchema.parse(input);
    },
    async publish(w, _key, { dispatching }) {
      last = structuredClone(w);
      if (dispatching) return { appliedAt: w.dispatch!.at };
    },
  });
  t.after(async () => await worker.close());
  await worker.importShipment(id);
  const offer = await settled(worker, id);
  await worker.send(id, offer.version, {
    type: "driver",
    offerId: offer.offer!.offerId,
    driverId: "d1",
    accepted: true,
  });
  const transit = await settled(worker, id, 10000);
  assert.equal(transit.status, "in_transit");
  await worker.send(id, transit.version, {
    type: "disruption",
    delayMinutes: 600,
    expenseCents: 0,
    reason: "Duty exceeded",
  });
  const held = await settled(worker, id);
  assert.equal(held.status, "needs_input");
  const revision = { ...held.manifest, revenueCents: held.manifest.revenueCents + 1000 };
  const pending = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Revision inquiry did not start")), 3000);
    const stop = worker.subscribe(id, (w) => {
      if (w.status === "running" && w.exceptions.at(-1)?.proposal.type === "revise") {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
  });
  await worker.send(id, held.version, { type: "revise", manifest: revision });
  await pending;
  await worker.send(id, (await worker.get(id))!.version, {
    type: "deliver",
    dispatchId: transit.dispatch!.id,
    proof: "POD",
    received: [{ sku: "BOX", quantity: 120, damaged: 0 }],
    detentionCents: 0,
    additionalCents: 0,
  });
  const closed = await settled(worker, id);
  assert.equal(closed.status, "closed");
  assert.equal(closed.manifest.revenueCents, held.manifest.revenueCents);
  assert.equal(closed.exceptions.length, 2);
  for (const issue of closed.exceptions) {
    assert.equal(issue.status, "superseded");
    assert.equal(issue.resolvedAt, closed.delivery!.deliveredAt);
  }
  assert.deepEqual((await worker.list())[0].outstanding, []);
  assert.equal(last?.status, "closed");
  assert.equal(last?.exceptions.at(-1)?.status, "superseded");
});

test("concurrent SQLite commands cannot overwrite an acknowledged event", async (t) => {
  const worker = new Worker(":memory:", new Collaboration(shipmentBoard("memory")), 1);
  t.after(() => worker.close());
  const id = "concurrent-commands";
  await worker.create(shipmentSchema.parse(example(id)));
  const offered = await settled(worker, id);
  const events = [5, 9].map((delayMinutes, index) => ({
    type: "disruption" as const,
    sourceEventId: "concurrent-" + index,
    reason: "concurrent-" + index,
    delayMinutes,
    expenseCents: 0,
  }));
  const results = await Promise.allSettled(
    events.map((event) => worker.send(id, offered.version, event)),
  );
  const accepted = results.findIndex((result) => result.status === "fulfilled");
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.ok(rejected?.status === "rejected");
  assert.match(rejected.reason.message, /changed or busy/);
  const completed = await settled(worker, id);
  assert.deepEqual(completed.acceptedEventIds, [events[accepted].sourceEventId]);
  assert.equal(completed.delayMinutes, events[accepted].delayMinutes);
});

test("the deployment host becomes a full origin for reaching TMS", () => {
  assert.equal(deploymentOrigin(undefined), undefined);
  assert.equal(deploymentOrigin("sleigh-abc123.vercel.app"), "https://sleigh-abc123.vercel.app");
  assert.equal(deploymentOrigin("localhost:3000"), "http://localhost:3000");
  assert.equal(
    tmsGatewayUrl(deploymentOrigin("sleigh-abc123.vercel.app")!, true),
    "https://sleigh-abc123.vercel.app/tms/api/",
  );
});

test("bound TMS URLs add hosted routes while standalone gateway paths stay intact", () => {
  for (const url of [
    "https://tms.example/",
    "https://tms.example/bridge",
    "https://tms.example/api/",
  ])
    assert.equal(tmsGatewayUrl(url), url);
  assert.equal(
    tmsGatewayUrl("https://internal.example/", true),
    "https://internal.example/tms/api/",
  );
  assert.equal(
    tmsGatewayUrl("https://internal.example/service/", true),
    "https://internal.example/service/tms/api/",
  );
});

test("production TMS requests use the public origin instead of a protected deployment URL", () => {
  const env = {
    VERCEL_ENV: "production",
    VERCEL_URL: "protected-deployment.vercel.app",
    VERCEL_PROJECT_PRODUCTION_URL: "sleigh.vercel.app",
    APP_ORIGIN: "https://sleigh.example",
  };
  assert.equal(tmsServiceOrigin(env, true), "https://sleigh.example");
  assert.equal(
    tmsServiceOrigin({ ...env, APP_ORIGIN: undefined }, true),
    "https://sleigh.vercel.app",
  );
  assert.equal(
    tmsServiceOrigin({ ...env, VERCEL_ENV: "preview" }, true),
    "https://protected-deployment.vercel.app",
  );
  assert.equal(tmsServiceOrigin(env, false), undefined);
  assert.equal(
    tmsServiceOrigin({ ...env, TMS_URL: "http://localhost:3200/api" }, false),
    "http://localhost:3200/api",
  );
});
