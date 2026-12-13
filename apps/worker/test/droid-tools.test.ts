import assert from "node:assert/strict";
import { test } from "node:test";
import { shipmentSchema } from "@sleigh/workstreams";
import { Collaboration, shipmentBoard } from "../src/collaboration.ts";
import { invokeDroidTool } from "../src/droid-tools.ts";
import { example } from "../src/example.ts";
import { accept, advance, Conflict, createRun } from "../src/workflow.ts";

async function planned() {
  const shipment = shipmentSchema.parse(example("private-shipment"));
  const m = shipment.manifest;
  m.drivers = Array.from({ length: 12 }, (_, i) => ({
    ...m.drivers[0],
    id: "private-driver-" + i,
    name: "private-name-" + i,
    vehicle: "private-truck-" + i,
    distanceMiles: 10 + i,
  }));
  const team = new Collaboration(shipmentBoard("memory"));
  const run = createRun(shipment, false);
  const step = () => advance(run, team);
  await step();
  await step();
  return { run, w: run.w, step };
}

async function delayed() {
  const state = await planned();
  const { run, step, w } = state;
  await step();
  accept(run, {
    type: "disruption",
    reason: "private-delay",
    driverDelay: true,
    delayMinutes: 100,
    expenseCents: 1000,
    expedited: { delayMinutes: 15, expenseCents: 14000 },
  });
  await step();
  const item = w.exceptions.at(-1)!;
  assert.equal(item.status, "awaiting_approval");
  const decide = () =>
    accept(run, {
      type: "decision",
      approved: true,
      by: "operator",
      exceptionId: item.id,
      resolutionId: "replace_11",
    });
  return { ...state, item, decide };
}

test("Droids inspect anonymized operations and originate a first offer outside the shortlist", async () => {
  const { w } = await planned();
  const before = structuredClone(w);
  const inspect = (input: unknown) => {
    const response = invokeDroidTool(w, undefined, input);
    assert.doesNotMatch(
      JSON.stringify(response.result),
      /private-|Evergreen|Warehouse Ave|Market St|BOX/,
    );
    return response;
  };
  assert.deepEqual(inspect({ tool: "inventory" }).result, {
    warehouseAvailable: true,
    total: 1,
    nextOffset: null,
    rows: [{ line: 0, quantity: 120, available: 150, shortage: 0 }],
  });
  assert.deepEqual(inspect({ tool: "freight" }).result, {
    pallets: 6,
    weightLb: 2640,
    volumeFt3: 400,
  });
  assert.partialDeepStrictEqual(inspect({ tool: "drivers" }).result, { total: 12, nextOffset: 10 });
  assert.partialDeepStrictEqual(inspect({ tool: "drivers", offset: 10 }).result, {
    nextOffset: null,
    rows: [{ slot: 10 }, { slot: 11, eligible: true }],
  });
  assert.partialDeepStrictEqual(inspect({ tool: "equipment", driver: 11 }).result, { fits: true });
  assert.partialDeepStrictEqual(inspect({ tool: "routing" }).result, { travelMinutes: 444 });
  assert.partialDeepStrictEqual(inspect({ tool: "cost" }).result, { totalCostCents: 132800 });
  assert.partialDeepStrictEqual(inspect({ tool: "schedule" }).result, {
    feasible: true,
    dutyExceeded: false,
  });
  assert.partialDeepStrictEqual(
    inspect({ tool: "what_if", delayMinutes: 300, expenseCents: 500 }).result,
    {
      hypothetical: true,
      timing: { feasible: false, dutyExceeded: true },
      financials: { totalCostCents: 133300 },
    },
  );
  const option = inspect({ tool: "propose", driver: 11 });
  assert.equal(option.offer?.driverId, "private-driver-11");
  assert.partialDeepStrictEqual(option.result, {
    id: "offer_11",
    financials: { totalCostCents: 133900 },
  });
  assert.deepEqual(w, before);
});

test("Droid proposals require real quotes and become executable only after registration and approval", async () => {
  const { w, item, step, decide } = await delayed();
  const before = structuredClone(w);
  const option = invokeDroidTool(w, item, { tool: "propose", driver: 11 });
  assert.equal(option.resolution?.replacementId, "private-driver-11");
  assert.doesNotMatch(JSON.stringify(option.result), /private-/);
  assert.partialDeepStrictEqual(option.result, {
    id: "replace_11",
    additionalCostCents: 1100,
    delayMinutes: 0,
  });
  assert.partialDeepStrictEqual(
    invokeDroidTool(w, item, { tool: "propose", strategy: "expedite" }).result,
    { delayMinutes: 15, additionalCostCents: 14000 },
  );
  assert.partialDeepStrictEqual(invokeDroidTool(w, item, { tool: "cost" }).result, {
    extraCents: 1000,
  });
  assert.partialDeepStrictEqual(invokeDroidTool(w, item, { tool: "cost", driver: 11 }).result, {
    extraCents: 0,
  });
  assert.deepEqual(w, before);
  assert.throws(decide, Conflict);
  item.resolutions!.push(option.resolution!);
  decide();
  await step();
  assert.equal(w.offer?.id, "private-driver-11");
  assert.equal(w.dispatch, undefined);
  assert.throws(
    () => invokeDroidTool(w, item, { tool: "propose", driver: 1 }),
    /No open resolution/,
  );
});

test("eligibility is checked again when an off-shortlist proposal is approved", async (t) => {
  const { w, item, step, decide } = await delayed();
  item.resolutions!.push(invokeDroidTool(w, item, { tool: "propose", driver: 11 }).resolution!);
  t.mock.method(Date, "now", () => Date.parse(w.manifest.pickup.to!));
  assert.throws(
    () => invokeDroidTool(w, item, { tool: "propose", driver: 11 }),
    /No feasible resolution/,
  );
  decide();
  await step();
  assert.equal(w.status, "needs_input");
  assert.equal(item.decision, undefined);
  assert.equal(w.dispatch, undefined);
});

test("reject unknown commands, invented terms, invalid slots and unquoted routes without reflecting inputs", async () => {
  const { w, item } = await delayed();
  for (const input of [
    null,
    { tool: "dispatch" },
    { tool: "inventory", shipmentId: "private-id" },
    { tool: "drivers", offset: -1 },
    { tool: "what_if", delayMinutes: Infinity, expenseCents: 0 },
    { tool: "what_if", delayMinutes: 0, expenseCents: -1 },
    { tool: "propose", driver: "private-driver-1" },
    { tool: "propose", driver: 1.5 },
    { tool: "propose", driver: 1, strategy: "keep" },
    { tool: "propose", strategy: "expedite", expenseCents: 0 },
  ])
    assert.throws(() => invokeDroidTool(w, item, input), { message: "Invalid Droid tool request" });
  assert.equal(item.proposal.type, "disruption");
  delete item.proposal.expedited;
  w.manifest.drivers[11].available = false;
  for (const input of [{ strategy: "expedite" }, { driver: 11 }, { driver: 12 }, { driver: 0 }])
    assert.throws(
      () => invokeDroidTool(w, item, { tool: "propose", ...input }),
      /No feasible resolution/,
    );
});

test("in-transit projections preserve pickup, use confirmed pay and exclude reassignment", async () => {
  const { run, w, step } = await planned();
  await step();
  accept(run, {
    type: "driver",
    driverId: w.offer!.id,
    offerId: w.offer!.offerId,
    accepted: true,
    payCents: 66000,
  });
  await step();
  await step();
  assert.equal(w.status, "in_transit");
  accept(run, {
    type: "disruption",
    reason: "private-delay",
    driverDelay: true,
    delayMinutes: 75,
    expenseCents: 100,
  });
  await step();
  const item = w.exceptions.at(-1)!;
  const { result } = invokeDroidTool(w, item, { tool: "schedule" });
  assert.partialDeepStrictEqual(result, {
    pickupAt: w.plan!.pickupAt,
    eta: w.plan!.eta + 75 * 60000,
    dutyExceeded: false,
  });
  assert.partialDeepStrictEqual(invokeDroidTool(w, item, { tool: "cost", driver: 0 }).result, {
    driverCents: 66000,
    extraCents: 100,
  });
  assert.throws(
    () => invokeDroidTool(w, item, { tool: "propose", driver: 1 }),
    /No feasible resolution/,
  );
  assert.throws(
    () => invokeDroidTool(w, item, { tool: "schedule", driver: 1 }),
    /Reassignment in transit/,
  );
});

test("pending revisions use proposed stock and lane without modifying the active manifest", async () => {
  const { run, w, step } = await planned();
  await step();
  const manifest = structuredClone(w.manifest);
  manifest.revenueCents += 100;
  manifest.items[0].available = 10;
  manifest.routeMiles = 200;
  accept(run, { type: "revise", manifest });
  await step();
  const item = w.exceptions.at(-1)!;
  assert.equal(item.status, "awaiting_approval");
  assert.partialDeepStrictEqual(invokeDroidTool(w, item, { tool: "inventory" }).result, {
    rows: [{ shortage: 110 }],
  });
  assert.partialDeepStrictEqual(invokeDroidTool(w, item, { tool: "routing" }).result, {
    travelMinutes: 240,
  });
  assert.throws(
    () => invokeDroidTool(w, item, { tool: "propose", driver: 1 }),
    /No feasible resolution/,
  );
  assert.equal(w.manifest.routeMiles, 370);
  assert.equal(w.manifest.items[0].available, 150);
});

test("drivers who qualify as appointment wait shrinks can be proposed without aliasing the shortlist", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const input = shipmentSchema.parse(example());
  input.manifest.pickup.from = new Date(now + 60 * 60000).toISOString();
  input.manifest.drivers[0].remainingMinutes = 562;
  const run = createRun(input, false);
  const team = new Collaboration(shipmentBoard("memory"));
  await advance(run, team);
  await advance(run, team);
  const { w } = run;
  assert.deepEqual(w.plan!.candidates, ["d2"]);
  const request = { tool: "propose", driver: 0 };
  assert.throws(() => invokeDroidTool(w, undefined, request));
  now += 3 * 60000;
  assert.partialDeepStrictEqual(invokeDroidTool(w, undefined, { tool: "drivers" }).result, {
    rows: [{ slot: 0, eligible: true }],
  });
  const offer = invokeDroidTool(w, undefined, request).offer!;
  assert.equal(offer.driverId, "d1");
  assert.notEqual(
    offer.id,
    invokeDroidTool(w, undefined, { tool: "propose", driver: 1 }).offer!.id,
  );
  run.preferred = offer.driverId;
  await advance(run, team);
  assert.equal(w.offer?.id, "d1");
});

test("dispatch keep is unavailable after the pickup cutoff", async (t) => {
  const { w, step, run } = await planned();
  w.policy.minimumMarginPct = 99;
  await step();
  accept(run, { type: "driver", driverId: w.offer!.id, offerId: w.offer!.offerId, accepted: true });
  await step();
  await step();
  const item = w.exceptions.at(-1)!;
  assert.equal(item.proposal.type, "dispatch");
  const keep = { tool: "propose", strategy: "keep" };
  assert.equal(invokeDroidTool(w, item, keep).resolution?.id, "keep");
  t.mock.method(Date, "now", () => Date.parse(w.manifest.pickup.to!));
  assert.throws(() => invokeDroidTool(w, item, keep), /feasible/);
});
