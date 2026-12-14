import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workstream } from "@sleigh/workstreams";
import type { TmsEvent } from "../src/events.ts";

process.env.TMS_DB = ":memory:";
process.env.WORKER_URL = "http://worker.invalid";
const { shipment, get, run } = await import("../src/db.ts");
const { applyToTms, toCommand } = await import("../src/events.ts");
const { deliver, retryDeferred } = await import("../src/bridge.ts");
const row = {
  ...(await shipment("SHP-10481"))!,
  platform: JSON.stringify({
    status: "awaiting_response",
    offer: { id: "drv-chen", offerId: "offer-1" },
  }),
};
const event = (type: TmsEvent["type"], data: TmsEvent["data"]): TmsEvent => ({
  id: "evt-" + type,
  shipmentId: row.id,
  type,
  source: "test",
  occurredAt: new Date().toISOString(),
  data,
});
const offered = { offer: { id: "drv-chen", offerId: "offer-1" } } as Workstream;
const replaced = { offer: { id: "drv-nair", offerId: "offer-2" } } as Workstream;

test("driver replies retain the displayed offer across Board delivery", async () => {
  for (const type of ["driver.accepted", "driver.declined"] as const) {
    await assert.rejects(
      async () => await applyToTms(row, type, { driverId: "drv-nair" }),
      /stale/,
    );
    const reply = event(
      type,
      await applyToTms(row, type, { driverId: "drv-chen", offerId: "offer-1" }),
    );
    assert.deepEqual(await toCommand(reply, offered), {
      type: "driver",
      sourceEventId: reply.id,
      driverId: "drv-chen",
      offerId: "offer-1",
      accepted: type === "driver.accepted",
    });
    await assert.rejects(async () => await toCommand(reply, replaced), /stale/);
    await assert.rejects(async () => await toCommand(event(type, {}), replaced), /stale/);
  }
});

test("delay affects the offered driver and requires a complete explicit quote", async () => {
  assert.equal(row.driver_id, "drv-nair");
  const driverStatus = async (id: string) =>
    (await get<{ status: string }>("SELECT status FROM drivers WHERE id=?", id))!.status;
  const before = await driverStatus(row.driver_id);
  for (const input of [
    {},
    { expediteDollars: "", expediteMinutes: "" },
    { expediteDollars: 140, expediteMinutes: " " },
    { expediteDollars: -1, expediteMinutes: 10 },
  ]) {
    const data = await applyToTms(row, "driver.delayed", input);
    assert.equal(data.driverId, "drv-chen");
    assert.equal(data.expediteCents, undefined);
    const delay = event("driver.delayed", data);
    await assert.rejects(async () => await toCommand(delay, replaced), /stale/);
    const command = await toCommand(delay, offered);
    assert.ok(command.type === "disruption" && !command.expedited);
  }
  assert.equal(await driverStatus("drv-chen"), "Delayed 120 min");
  assert.equal(await driverStatus(row.driver_id), before);
  const data = await applyToTms(row, "driver.delayed", {
    expediteDollars: "140",
    expediteMinutes: "0",
  });
  const command = await toCommand(event("driver.delayed", data), offered);
  assert.ok(command.type === "disruption");
  assert.deepEqual(command.expedited, { delayMinutes: 0, expenseCents: 14000 });
});

test("a delay survives a long planning inquiry and concurrent Board redelivery", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const start = now;
  let sends = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    if (init.method === "GET")
      return Response.json(
        now - start < 10000
          ? { version: 1, status: "running" }
          : { ...offered, version: 3, status: "awaiting_response" },
      );
    sends++;
    assert.equal(JSON.parse(String(init.body)).event.sourceEventId, "evt-driver.delayed");
    return Response.json({ status: "running" });
  });
  const delay = event("driver.delayed", await applyToTms(row, "driver.delayed", {}));
  assert.equal((await deliver(delay)).status, "deferred");
  now += 5000;
  await retryDeferred();
  assert.equal(sends, 0);
  now += 5000;
  await Promise.all([retryDeferred(), deliver(delay)]);
  assert.equal((await deliver(delay)).status, "accepted");
  assert.equal(sends, 1);
});

for (const decision of ["keep", "replace"]) {
  test(
    "a deferred driver reply survives operator review and revalidates after " + decision,
    async (t) => {
      let stage = "investigating";
      let accepted = 0;
      const reply = {
        ...event("driver.accepted", { driverId: "drv-chen", offerId: "offer-1" }),
        id: "reply-" + decision,
      };
      t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
        if (init.method === "GET")
          return Response.json({
            ...(stage === "replace" ? replaced : offered),
            version: 1,
            status:
              stage === "investigating"
                ? "running"
                : stage === "waiting"
                  ? "awaiting_approval"
                  : "awaiting_response",
          });
        if (stage === "investigating")
          return Response.json({ error: "Factory investigation pending" }, { status: 409 });
        if (stage === "waiting")
          return Response.json(
            { error: "Decision required for current exception" },
            { status: 409 },
          );
        accepted++;
        return Response.json({ status: "running" });
      });
      assert.equal((await deliver(reply)).status, "deferred");
      stage = "waiting";
      await retryDeferred();
      assert.equal((await deliver(reply)).status, "deferred");
      stage = decision;
      await retryDeferred();
      assert.equal((await deliver(reply)).status, decision === "keep" ? "accepted" : "rejected");
      assert.equal(accepted, decision === "keep" ? 1 : 0);
    },
  );
}

test("a deferred revision with a lost acknowledgement recognizes the worker receipt", async (t) => {
  let attempts = 0;
  const revision = event("destination.changed", { destination: "San Diego" });
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    if (init.method === "GET")
      return Response.json({
        ...offered,
        version: attempts + 1,
        acceptedEventIds: attempts === 2 ? [revision.id] : [],
      });
    assert.equal(JSON.parse(String(init.body)).event.sourceEventId, revision.id);
    attempts++;
    if (attempts === 1)
      return Response.json({ error: "Factory investigation pending" }, { status: 409 });
    throw new TypeError("Lost acknowledgement");
  });
  assert.equal((await deliver(revision)).status, "deferred");
  await retryDeferred();
  await retryDeferred();
  assert.equal((await deliver(revision)).status, "accepted");
  assert.equal(attempts, 2);
});

test("a deferred acceptance cannot transfer to a revised offer for the same driver", async (t) => {
  const old = {
    ...event("driver.accepted", { driverId: "drv-chen", offerId: "offer-1" }),
    id: "same-driver",
  };
  let revised = false;
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    if (init.method !== "GET") throw new Error("Unexpected submission");
    return Response.json(
      revised
        ? {
            status: "awaiting_response",
            offer: { id: "drv-chen", offerId: "offer-2", payCents: 55000 },
          }
        : { ...offered, status: "awaiting_approval" },
    );
  });
  assert.equal((await deliver(old)).status, "deferred");
  revised = true;
  await retryDeferred();
  const result = await deliver(old);
  assert.equal(result.status, "rejected");
  assert.match(result.detail, /stale driver reply/);
  await assert.rejects(
    async () =>
      await applyToTms(row, "driver.accepted", { driverId: "drv-chen", offerId: "older" }),
    /stale/,
  );
});

test("delivery proof before dispatch cannot queue or close a subsequent trip", async (t) => {
  const pending = { ...row, platform: JSON.stringify({ status: "awaiting_approval" }) };
  await assert.rejects(
    async () => await applyToTms(pending, "shipment.delivered", {}),
    /stale dispatch/,
  );
  let dispatched = false;
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    if (init.method !== "GET") writes++;
    return Response.json(
      dispatched
        ? { status: "in_transit", dispatch: { id: "trip-1" } }
        : { status: "awaiting_approval" },
    );
  });
  const early = { ...event("shipment.delivered", { proof: "POD", damaged: 0 }), id: "early" };
  assert.equal((await deliver(early)).status, "rejected");
  dispatched = true;
  await retryDeferred();
  assert.equal((await deliver(early)).status, "rejected");
  assert.equal(writes, 0);
});

for (const changed of [false, true]) {
  test("deferred delivery rechecks dispatch identity, changed=" + changed, async (t) => {
    const active = {
      ...row,
      platform: JSON.stringify({ status: "in_transit", dispatch: { id: "trip-1" } }),
    };
    await assert.rejects(
      async () => await applyToTms(active, "shipment.delivered", { dispatchId: "trip-0" }),
      /stale dispatch/,
    );
    const proof = {
      ...event(
        "shipment.delivered",
        await applyToTms(active, "shipment.delivered", { dispatchId: "trip-1" }),
      ),
      id: "held-proof-" + changed,
    };
    let pending = true;
    let writes = 0;
    t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
      if (init.method === "GET")
        return Response.json({
          status: pending ? "awaiting_approval" : "in_transit",
          manifest: { items: [] },
          dispatch: { id: !pending && changed ? "trip-2" : "trip-1" },
        });
      writes++;
      assert.equal(JSON.parse(String(init.body)).event.dispatchId, "trip-1");
      return Response.json({ status: "running" });
    });
    assert.equal((await deliver(proof)).status, "deferred");
    pending = false;
    await retryDeferred();
    assert.equal((await deliver(proof)).status, changed ? "rejected" : "accepted");
    assert.equal(writes, changed ? 0 : 1);
  });
}

test("a legacy snapshot accepts newly bound events but never unbound Board messages", async () => {
  const { platform } = await import("../src/events.ts");
  const old = {
    ...row,
    platform: JSON.stringify({ status: "awaiting_response", offer: { id: "drv-chen" } }),
  };
  const current = platform(old)!;
  const data = await applyToTms(old, "driver.accepted", {
    driverId: "drv-chen",
    offerId: current.offer!.offerId,
  });
  assert.ok(data.offerId);
  await assert.rejects(
    async () =>
      await toCommand(event("driver.accepted", { driverId: "drv-chen" }), {
        ...offered,
        offer: current.offer,
      }),
    /stale/,
  );
  const trip = {
    ...row,
    platform: JSON.stringify({ status: "in_transit", dispatch: { at: 100 } }),
  };
  const proof = await applyToTms(trip, "shipment.delivered", {
    dispatchId: platform(trip)!.dispatch!.id,
  });
  assert.ok(proof.dispatchId);
  await assert.rejects(
    async () =>
      await toCommand(event("shipment.delivered", { proof: "POD" }), {
        ...offered,
        offer: undefined,
        dispatch: platform(trip)!.dispatch,
      }),
    /stale/,
  );
});

for (const type of ["driver.accepted", "driver.declined", "shipment.delivered"] as const) {
  test(type + " survives a gateway commit before worker acknowledgement", async (t) => {
    const original = (await shipment(row.id))!.platform;
    t.after(async () => {
      await run("UPDATE shipments SET platform=? WHERE id=?", original, row.id);
    });
    const proof = type === "shipment.delivered";
    const update = proof
      ? { status: "in_transit", dispatch: { id: "trip-published" } }
      : { ...offered, status: "awaiting_response" };
    await run("UPDATE shipments SET platform=? WHERE id=?", JSON.stringify(update), row.id);
    const data = await applyToTms(
      (await shipment(row.id))!,
      type,
      proof ? { dispatchId: "trip-published" } : { driverId: "drv-chen", offerId: "offer-1" },
    );
    const reply = { ...event(type, data), id: "published-" + type };
    let snapshot: unknown = { status: "running", version: 3 };
    let writes = 0;
    t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
      if (init.method === "GET") return Response.json(snapshot);
      writes++;
      const command = JSON.parse(String(init.body)).event;
      assert.equal(command.sourceEventId, reply.id);
      assert.equal(command.dispatchId ?? command.offerId, proof ? "trip-published" : "offer-1");
      snapshot = { status: "running", acceptedEventIds: [reply.id] };
      throw new TypeError("Lost response after command was accepted");
    });
    const stale = {
      ...reply,
      id: "stale-" + type,
      data: { ...data, offerId: "old", dispatchId: "old" },
    };
    assert.equal((await deliver(stale)).status, "rejected");
    assert.equal((await deliver(reply)).status, "deferred");
    snapshot = { status: "failed", version: 4 };
    await retryDeferred();
    assert.equal((await deliver(reply)).status, "deferred");
    assert.equal(writes, 0);
    snapshot = { ...update, manifest: { items: [] }, version: 6 };
    await retryDeferred();
    await retryDeferred();
    assert.equal((await deliver(reply)).status, "accepted");
    assert.equal(writes, 1);
  });
}

for (const outcome of ["commit", "recover", "supersede", "dispatch"]) {
  test("replacement delay during acknowledgement gap: " + outcome, async (t) => {
    const original = (await shipment(row.id))!.platform;
    t.after(async () => {
      await run("UPDATE shipments SET platform=? WHERE id=?", original, row.id);
    });
    const driver = replaced.offer!;
    const published =
      outcome === "dispatch"
        ? { status: "in_transit", assignment: driver, dispatch: { id: "trip-b" } }
        : { status: "awaiting_response", offer: driver };
    const publish = async (update: unknown) =>
      await run("UPDATE shipments SET platform=? WHERE id=?", JSON.stringify(update), row.id);
    await publish(published);
    const data = await applyToTms((await shipment(row.id))!, "driver.delayed", {
      driverId: driver.id,
      delayMinutes: 120,
    });
    assert.equal(
      data.dispatchId ?? data.offerId,
      outcome === "dispatch" ? "trip-b" : driver.offerId,
    );
    const delay = { ...event("driver.delayed", data), id: "replacement-" + outcome };
    let snapshot: unknown =
      outcome === "dispatch"
        ? { assignment: driver, status: "running" }
        : { ...offered, status: "running" };
    let sends = 0;
    t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
      if (init.method === "GET") return Response.json(snapshot);
      sends++;
      const command = JSON.parse(String(init.body)).event;
      assert.equal(command.sourceEventId, delay.id);
      assert.equal(command.delayMinutes, 120);
      snapshot = { status: "running", acceptedEventIds: [delay.id] };
      throw new TypeError("Lost command response");
    });
    assert.equal((await deliver(delay)).status, "deferred");
    if (outcome === "recover") {
      snapshot = { ...offered, status: "failed" };
      await retryDeferred();
      assert.equal((await deliver(delay)).status, "deferred");
    }
    assert.equal(sends, 0);
    snapshot =
      outcome === "supersede"
        ? { status: "awaiting_response", offer: { ...driver, offerId: "new" } }
        : published;
    await publish(snapshot);
    await retryDeferred();
    await retryDeferred();
    assert.equal((await deliver(delay)).status, outcome === "supersede" ? "rejected" : "accepted");
    assert.equal(sends, outcome === "supersede" ? 0 : 1);
  });
}
