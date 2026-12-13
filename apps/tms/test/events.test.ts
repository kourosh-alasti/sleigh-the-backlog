import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workstream } from "@sleigh/workstreams";
import type { TmsEvent } from "../src/events.ts";

process.env.TMS_DB = ":memory:";
process.env.WORKER_URL = "http://worker.invalid";
const { shipment, get } = await import("../src/db.ts");
const { applyToTms, toCommand } = await import("../src/events.ts");
const { deliver, retryDeferred } = await import("../src/bridge.ts");
const row = {
  ...shipment("SHP-10481")!,
  platform: JSON.stringify({ status: "awaiting_response", offer: { id: "drv-chen" } }),
};
const event = (type: TmsEvent["type"], data: TmsEvent["data"]): TmsEvent => ({
  id: "evt-" + type,
  shipmentId: row.id,
  type,
  source: "test",
  occurredAt: new Date().toISOString(),
  data,
});
const offered = { offer: { id: "drv-chen" } } as Workstream;
const replaced = { offer: { id: "drv-nair" } } as Workstream;

test("driver replies retain the displayed offer across Board delivery", () => {
  for (const type of ["driver.accepted", "driver.declined"] as const) {
    assert.throws(() => applyToTms(row, type, { driverId: "drv-nair" }), /stale/);
    const reply = event(type, applyToTms(row, type, { driverId: "drv-chen" }));
    assert.deepEqual(toCommand(reply, offered), {
      type: "driver",
      sourceEventId: reply.id,
      driverId: "drv-chen",
      accepted: type === "driver.accepted",
    });
    assert.throws(() => toCommand(reply, replaced), /stale/);
    assert.throws(() => toCommand(event(type, {}), replaced), /stale/);
  }
});

test("delay affects the offered driver and requires a complete explicit quote", () => {
  assert.equal(row.driver_id, "drv-nair");
  const driverStatus = (id: string) =>
    get<{ status: string }>("SELECT status FROM drivers WHERE id=?", id)!.status;
  const before = driverStatus(row.driver_id);
  for (const input of [
    {},
    { expediteDollars: "", expediteMinutes: "" },
    { expediteDollars: 140, expediteMinutes: " " },
    { expediteDollars: -1, expediteMinutes: 10 },
  ]) {
    const data = applyToTms(row, "driver.delayed", input);
    assert.equal(data.driverId, "drv-chen");
    assert.equal(data.expediteCents, undefined);
    const delay = event("driver.delayed", data);
    assert.throws(() => toCommand(delay, replaced), /stale/);
    const command = toCommand(delay, offered);
    assert.ok(command.type === "disruption" && !command.expedited);
  }
  assert.equal(driverStatus("drv-chen"), "Delayed 120 min");
  assert.equal(driverStatus(row.driver_id), before);
  const data = applyToTms(row, "driver.delayed", { expediteDollars: "140", expediteMinutes: "0" });
  const command = toCommand(event("driver.delayed", data), offered);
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
  const delay = event("driver.delayed", applyToTms(row, "driver.delayed", {}));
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
        ...event("driver.accepted", { driverId: "drv-chen" }),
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
