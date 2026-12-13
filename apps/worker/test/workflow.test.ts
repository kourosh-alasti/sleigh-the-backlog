import { test } from "node:test";
import assert from "node:assert/strict";
import { shipmentSchema, type Action, type ShipmentInput } from "@sleigh/workstreams";
import { Collaboration, shipmentBoard, factoryClient } from "../src/collaboration.ts";
import { example } from "../src/example.ts";
import { accept, advance, Conflict, createRun } from "../src/workflow.ts";

function setup(
  input: ShipmentInput = example(),
  team = new Collaboration(shipmentBoard("memory")),
) {
  const run = createRun(shipmentSchema.parse(input), !!team.factory);
  const { w } = run;
  async function drive(event?: Action) {
    if (event) accept(run, event);
    for (let i = 0; w.status === "running"; i++) {
      assert.ok(i < 12, "Did not settle");
      await advance(run, team);
      w.version++;
    }
  }
  const decision = (approved = true): Action => ({
    type: "decision",
    exceptionId: w.exceptions.at(-1)!.id,
    approved,
    by: "operator",
  });
  return { run, w, drive, decision };
}
const confirm = { type: "driver", driverId: "d1", accepted: true } as const;
const traffic = {
  type: "disruption",
  reason: "Detour",
  expenseCents: 10000,
  delayMinutes: 30,
} as const;

test("parallel planning, finance, driver, dispatch, disruption and reconciliation", async () => {
  const { w, drive, run } = setup();
  await drive();
  assert.deepEqual(
    w.phases.map((p) => p.tasks.length),
    [7, 12, 8, 9, 8, 1, 10],
  );
  assert.deepEqual(
    w.phases.map((p) => p.status),
    ["completed", "completed", "completed", "awaiting_response", "blocked", "pending", "pending"],
  );
  assert.equal(w.phases[3].tasks.filter((t) => t.status === "completed").length, 5);
  assert.deepEqual(
    w.activity
      .filter((a) => a.phase === 2 && a.boardId)
      .map((a) => a.agent)
      .sort(),
    ["equipment", "freight", "inventory", "routing", "scheduling"],
  );
  assert.equal(w.plan!.pallets, 6);
  assert.equal(w.plan!.weightLb, 2640);
  assert.equal(w.plan!.volumeFt3, 400);
  assert.equal(w.financials!.fuelCents, 38000);
  assert.equal(w.financials!.totalCostCents, 132800);
  assert.equal(w.financials!.grossProfitCents, 52200);
  assert.equal(w.financials!.marginPct.toFixed(1), "28.2");
  assert.throws(() => accept(run, { ...confirm, driverId: "d2" }), Conflict);
  await drive(confirm);
  assert.equal(w.dispatch!.authorizedBy, "policy");
  const eta = w.plan!.eta;
  await drive(traffic);
  assert.equal(w.status, "in_transit");
  assert.equal(w.plan!.eta, eta + 30 * 60000);
  assert.equal(w.financials!.grossProfitCents, 42200);
  const receipt = {
    type: "deliver",
    proof: "POD",
    received: [{ sku: "BOX", quantity: 118, damaged: 1 }],
    actualCostCents: 144000,
    detentionCents: 5000,
    additionalCents: 1000,
  } as const;
  assert.throws(
    () => accept(run, { ...receipt, received: [...receipt.received, ...receipt.received] }),
    Conflict,
  );
  await drive({ ...receipt, received: [...receipt.received] });
  assert.deepEqual(w.delivery!.discrepancies, [{ sku: "BOX", missing: 2, damaged: 1 }]);
  assert.equal(w.delivery!.invoiceCents, 191000);
  assert.equal(w.delivery!.profitCents, 47000);
  assert.equal(w.delivery!.varianceCents, 1200);
  assert.equal(w.delivery!.settlementCents, 65000);
  assert.ok(w.phases.every((p) => p.status === "completed" && p.artifact && p.completedAt));
  assert.throws(() => accept(run, traffic), Conflict);
});

test("missing information and physical constraints require correction, never a policy override", async () => {
  const input = example();
  input.manifest.documents = [];
  const { w, run, drive, decision } = setup(input);
  await drive();
  assert.equal(w.status, "needs_input");
  assert.match(w.exceptions[0].reason, /BOL/);
  assert.throws(() => accept(run, decision()), Conflict);
  const m = shipmentSchema.parse(example()).manifest;
  m.items[0].available = 1;
  await drive({ type: "revise", manifest: m });
  assert.equal(w.exceptions.at(-1)?.phase, 2);
  assert.equal(w.plan, undefined);
  const fixed = shipmentSchema.parse(example()).manifest;
  fixed.drivers[0].remainingMinutes = 10;
  fixed.drivers[1].capacityLb = 100;
  await drive({ type: "revise", manifest: fixed });
  assert.equal(w.status, "needs_input");
  assert.equal(w.exceptions.at(-1)?.phase, 4);
  assert.equal(w.dispatch, undefined);
});

test("declines reprice next offer, negotiated pay triggers margin hold and human approval", async () => {
  const { w, drive, decision, run } = setup();
  await drive();
  await drive({ ...confirm, accepted: false });
  assert.equal(w.offer!.id, "d2");
  assert.equal(w.financials!.fuelCents, 39000);
  await drive({ ...confirm, driverId: "d2", payCents: 95000 });
  assert.equal(w.status, "awaiting_approval");
  assert.equal(w.financials!.driverCents, 95000);
  assert.equal(w.dispatch, undefined);
  assert.throws(
    () => accept(run, { type: "decision", exceptionId: "stale", approved: true, by: "operator" }),
    Conflict,
  );
  await drive(decision());
  assert.equal(w.dispatch!.authorizedBy, "operator");
});

test("rejected dispatch, rate change and release of assigned driver require explicit replan approval", async () => {
  const { w, drive, decision } = setup();
  await drive();
  await drive({ ...confirm, payCents: 110000 });
  await drive(decision(false));
  assert.equal(w.status, "needs_input");
  await drive({ type: "revise", manifest: { ...w.manifest, revenueCents: 240000 } });
  assert.deepEqual(w.exceptions.at(-1)?.rules, [
    "Customer rate change",
    "Release confirmed assignment",
  ]);
  assert.equal(w.manifest.revenueCents, 185000);
  await drive(decision());
  assert.equal(w.status, "awaiting_response");
  assert.equal(w.manifest.revenueCents, 240000);
  assert.equal(w.assignment, undefined);
});

test("approval and rejection restore the interrupted wait without applying a rejected change", async () => {
  const { w, drive, decision } = setup();
  await drive();
  await drive({ ...traffic, expenseCents: 10001 });
  assert.equal(w.status, "awaiting_approval");
  await drive(decision(false));
  assert.equal(w.status, "awaiting_response");
  assert.equal(w.expenseCents, 0);
  await drive(confirm);
  await drive({ ...traffic, delayMinutes: 31 });
  assert.equal(w.status, "awaiting_approval");
  await drive(decision());
  assert.equal(w.status, "in_transit");
  assert.equal(w.delayMinutes, 31);
  assert.equal(w.expenseCents, 10000);
});

test("Factory SDK opens one session, correlates review and routes HOLD to a human", async () => {
  const requests: Request[] = [];
  let key = "";
  const factory = factoryClient("fake", "computer-1", async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    assert.equal(request.headers.get("authorization"), "Bearer fake");
    if (request.url.endsWith("/workstreams"))
      return Response.json({ sessionId: "session-1" }, { status: 201 });
    assert.match(request.url, /sessions\/session-1\/messages/);
    if (request.method === "POST") {
      const body = await request.json();
      if (body.text.includes("Review this plan")) key = body.text.match(/"([\w-]+) PASS"/)[1];
      return Response.json({ messageId: "ack" });
    }
    return Response.json({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "stale PASS\n" + key + " HOLD Check scheduling" }],
        },
      ],
    });
  });
  const { drive, w, decision } = setup(
    example(),
    new Collaboration(shipmentBoard("memory"), factory),
  );
  await drive();
  await drive(confirm);
  assert.equal(w.factory?.review, "HOLD Check scheduling");
  assert.equal(w.status, "awaiting_approval");
  await drive(decision());
  assert.equal(w.status, "in_transit");
  assert.equal(requests.filter((r) => r.url.endsWith("/workstreams")).length, 1);
});

test("in-transit reassignment waits for approval and reuses the same workstream", async () => {
  const { w, drive, decision } = setup();
  const channel = w.channel;
  await drive();
  await drive(confirm);
  await drive({
    type: "revise",
    manifest: { ...w.manifest, drivers: w.manifest.drivers.slice(1) },
  });
  assert.equal(w.status, "awaiting_approval");
  assert.equal(w.assignment?.id, "d1");
  await drive(decision());
  assert.equal(w.status, "awaiting_response");
  assert.equal(w.offer?.id, "d2");
  assert.equal(w.dispatch, undefined);
  assert.ok(w.activity.some((a) => a.tool === "replan"));
  await drive({ ...confirm, driverId: "d2" });
  assert.equal(w.status, "in_transit");
  assert.equal(w.channel, channel);
});

test("review timeouts and shipment-specific expense thresholds fail closed", async () => {
  const input = example();
  input.policy = { maxExpenseCents: 50 };
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "session";
    },
    async send() {},
    async review() {
      return undefined;
    },
  });
  const { w, run, drive, decision } = setup(input, team);
  await drive();
  accept(run, confirm);
  await advance(run, team);
  w.factory!.requestedAt = Date.now() - 301000;
  await drive();
  assert.equal(w.status, "awaiting_approval");
  assert.match(w.factory!.review!, /timed out/);
  await drive(decision());
  await drive({ ...traffic, expenseCents: 51, delayMinutes: 0 });
  assert.equal(w.status, "awaiting_approval");
  assert.equal(w.expenseCents, 0);
});
