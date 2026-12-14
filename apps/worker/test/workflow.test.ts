import { test } from "node:test";
import assert from "node:assert/strict";
import {
  shipmentSchema,
  type Action,
  type ShipmentInput,
  type Workstream,
} from "@sleigh/workstreams";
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
    resolutionId: approved ? w.exceptions.at(-1)?.resolutions?.[0]?.id : undefined,
    by: "operator",
  });
  return { run, w, drive, decision };
}
const confirm = (w: Workstream) =>
  ({ type: "driver", driverId: w.offer!.id, offerId: w.offer!.offerId, accepted: true }) as const;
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
  assert.throws(() => accept(run, { ...confirm(w), driverId: "d2" }), Conflict);
  await drive(confirm(w));
  assert.equal(w.dispatch!.authorizedBy, "policy");
  const eta = w.plan!.eta;
  await drive(traffic);
  assert.equal(w.status, "in_transit");
  assert.equal(w.plan!.eta, eta + 30 * 60000);
  assert.equal(w.financials!.grossProfitCents, 42200);
  const receipt = {
    type: "deliver",
    dispatchId: w.dispatch!.id,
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
  await drive({ ...confirm(w), accepted: false });
  assert.equal(w.offer!.id, "d2");
  assert.equal(w.financials!.fuelCents, 39000);
  await drive({ ...confirm(w), driverId: "d2", payCents: 95000 });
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
  await drive({ ...confirm(w), payCents: 110000 });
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
  await drive(confirm(w));
  await drive({ ...traffic, delayMinutes: 31 });
  assert.equal(w.status, "awaiting_approval");
  await drive(decision());
  assert.equal(w.status, "in_transit");
  assert.equal(w.delayMinutes, 31);
  assert.equal(w.expenseCents, 10000);
});

test("Legacy Factory adapter opens one session, correlates review and routes HOLD to a human", async () => {
  const requests: Request[] = [];
  let key = "";
  let investigation = "";
  let planning = "";
  const factory = factoryClient("fake", "computer-1", async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    assert.equal(request.headers.get("authorization"), "Bearer fake");
    if (request.url.endsWith("/workstreams"))
      return Response.json({ sessionId: "session-1" }, { status: 201 });
    assert.match(request.url, /sessions\/session-1\/messages/);
    if (request.method === "POST") {
      const body = await request.json();
      if (body.text.startsWith("Intake complete.")) planning = body.text.match(/\n([\w-]+) \{/)[1];
      if (body.text.startsWith("Investigate this exception"))
        investigation = body.text.match(/\n([\w-]+) \{/)[1];
      if (body.text.includes("Review this plan")) key = body.text.match(/"([\w-]+) PASS"/)[1];
      return Response.json({ messageId: "ack" });
    }
    return Response.json({
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text:
                planning +
                " " +
                JSON.stringify(planningReport) +
                "\nstale PASS\n" +
                key +
                " HOLD Check scheduling\n" +
                investigation +
                " " +
                JSON.stringify(report),
            },
          ],
        },
      ],
    });
  });
  delete factory.specialist;
  const { drive, w, decision } = setup(
    example(),
    new Collaboration(shipmentBoard("memory"), factory),
  );
  await drive();
  await drive(confirm(w));
  assert.equal(w.factory?.review, "HOLD Check scheduling");
  assert.deepEqual(w.exceptions.at(-1)?.investigation, report);
  assert.equal(w.status, "awaiting_approval");
  await drive(decision());
  assert.equal(w.status, "in_transit");
  assert.equal(requests.filter((r) => r.url.endsWith("/workstreams")).length, 1);
});

test("in-transit reassignment waits for approval and reuses the same workstream", async () => {
  const { w, drive, decision } = setup();
  const channel = w.channel;
  await drive();
  await drive(confirm(w));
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
  await drive({ ...confirm(w), driverId: "d2" });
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
    async review(_session, _key, investigating) {
      return investigating ? JSON.stringify(report) : undefined;
    },
  });
  const { w, run, drive, decision } = setup(input, team);
  await drive();
  accept(run, confirm(w));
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

test("a detour that exceeds duty through unloading requires replanning, even within policy", async () => {
  const input = example();
  input.manifest.drivers![0].remainingMinutes = 520;
  const { w, run, drive, decision } = setup(input);
  await drive();
  await drive(confirm(w));
  assert.equal(w.dispatch!.dutyEndsAt, w.dispatch!.at + 520 * 60000);
  const eta = w.plan!.eta;
  await drive({ ...traffic, delayMinutes: 20, expenseCents: 0 });
  assert.equal(w.status, "needs_input");
  assert.match(w.exceptions.at(-1)!.rules.join(), /duty exceeded/);
  assert.equal(w.plan!.eta, eta);
  assert.throws(() => accept(run, decision()), Conflict);
});

test("before dispatch a detour can consume the destination wait without missing the appointment", async () => {
  const input = example();
  const window = Date.now() + 520 * 60000;
  input.manifest.destination!.from = new Date(window).toISOString();
  input.manifest.destination!.to = new Date(window + 5 * 60000).toISOString();
  const { w, drive } = setup(input);
  await drive();
  await drive({ ...traffic, delayMinutes: 10, expenseCents: 0 });
  assert.equal(w.status, "awaiting_response");
  assert.equal(w.plan!.eta, window);
  assert.equal(w.exceptions.at(-1)!.projectedEta, window);
  await drive(confirm(w));
  assert.equal(w.plan!.eta, window);
});

test("an overdue trip escalates even when the old ETA plus delay is still inside the window", async (t) => {
  const { w, drive, decision } = setup();
  await drive();
  await drive(confirm(w));
  const now = Date.parse(w.manifest.destination.to!) + 60000;
  t.mock.method(Date, "now", () => now);
  await drive({ ...traffic, delayMinutes: 5, expenseCents: 0 });
  assert.equal(w.status, "awaiting_approval");
  assert.deepEqual(w.exceptions.at(-1)!.rules, ["Delivery window at risk"]);
  await drive(decision());
  assert.equal(w.plan!.eta, now + 5 * 60000);
});

test("a Factory PASS returned after the persisted deadline cannot authorize dispatch", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "session";
    },
    async send() {},
    async review() {
      now += 301000;
      return "PASS late";
    },
  });
  const { w, drive } = setup(example(), team);
  await drive();
  await drive(confirm(w));
  assert.equal(w.status, "awaiting_approval");
  assert.equal(w.dispatch, undefined);
  assert.match(w.factory!.review!, /timed out/);
});

test("a pre-dispatch change retires the old Factory PASS and sends updated figures", async () => {
  const prompts: string[] = [];
  let passKey = "";
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "session";
    },
    async send(_session, text) {
      if (text.startsWith("Review this plan")) prompts.push(text);
    },
    async review(_session, key) {
      if (!passKey) return JSON.stringify(planningReport);
      return key === passKey ? "PASS valid" : undefined;
    },
  });
  const { run, w, drive } = setup(example(), team);
  await drive();
  accept(run, confirm(w));
  await advance(run, team);
  passKey = w.factory!.requestId!;
  await advance(run, team);
  assert.equal(w.factory!.review, "PASS valid");
  accept(run, { ...traffic, delayMinutes: 20, expenseCents: 5000 });
  await advance(run, team);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /"totalCostCents":137800/);
  assert.notEqual(w.factory!.requestId, passKey);
  assert.equal(w.factory!.review, undefined);
  await advance(run, team);
  assert.equal(run.step, "review");
  assert.equal(w.dispatch, undefined);
  passKey = w.factory!.requestId!;
  await drive();
  assert.equal(w.status, "in_transit");
});

test("delivery supersedes a duty forecast without applying the detour or redispatching", async () => {
  const input = example();
  input.manifest.drivers![0].remainingMinutes = 520;
  const { w, run, drive } = setup(input);
  const proof: Action = {
    type: "deliver",
    dispatchId: "no-dispatch",
    proof: "signed-POD",
    received: [{ sku: "BOX", quantity: 120, damaged: 0 }],
    detentionCents: 0,
    additionalCents: 0,
  };
  await drive();
  assert.throws(() => accept(run, proof), Conflict);
  await drive(confirm(w));
  const dispatch = w.dispatch;
  proof.dispatchId = dispatch!.id;
  const estimate = w.financials!.totalCostCents;
  await drive({ ...traffic, delayMinutes: 20 });
  assert.equal(w.status, "needs_input");
  assert.throws(
    () => accept(run, { ...proof, received: [{ sku: "BOX", quantity: 121, damaged: 0 }] }),
    Conflict,
  );
  await drive(proof);
  assert.equal(w.status, "closed");
  assert.equal(w.dispatch, dispatch);
  assert.equal(w.activity.filter((a) => a.tool === "tms.dispatch").length, 1);
  assert.equal(w.delivery!.proof, proof.proof);
  assert.equal(w.delivery!.costCents, estimate);
  assert.equal(w.expenseCents, 0);
  assert.equal(w.delayMinutes, 0);
  assert.equal(w.exceptions.at(-1)!.status, "superseded");
  assert.equal(w.exceptions.at(-1)!.resolvedAt, w.delivery!.deliveredAt);
});

for (const timeout of [false, true]) {
  test(
    "Factory " +
      (timeout ? "timeout" : "HOLD") +
      " requires a decision even after a revised plan passes",
    async () => {
      let verdict = "HOLD Check driver";
      const team = new Collaboration(shipmentBoard("memory"), {
        async start() {
          return "session";
        },
        async send() {},
        async review() {
          return verdict;
        },
      });
      const { w, run, drive, decision } = setup(example(), team);
      await drive();
      accept(run, confirm(w));
      await advance(run, team);
      if (timeout) w.factory!.requestedAt = Date.now() - 301000;
      await advance(run, team);
      assert.equal(run.step, "dispatch");
      assert.ok(w.factory!.review!.startsWith("HOLD"));
      verdict = "PASS revised";
      await drive({ ...traffic, delayMinutes: 1, expenseCents: 0 });
      assert.equal(w.factory!.review, verdict);
      assert.equal(w.factory!.requiresApproval, true);
      assert.equal(w.status, "awaiting_approval");
      assert.equal(w.dispatch, undefined);
      assert.deepEqual(w.exceptions.at(-1)!.rules, ["Factory review requested"]);
      await drive(decision());
      assert.equal(w.dispatch!.authorizedBy, "operator");
    },
  );
}

const report = {
  findings: [{ specialist: "scheduling", finding: "The current driver can meet the window." }],
  proposals: [{ id: "keep", reasoning: "Avoid another confirmation." }],
  recommendedId: "keep",
  reasoning: "Keeps the margin above policy.",
};

const delay = {
  ...traffic,
  driverDelay: true,
  delayMinutes: 100,
  expenseCents: 0,
  expedited: { delayMinutes: 15, expenseCents: 14000 },
};

test("Factory investigates delay, posts to Board and the operator can select a different offer", async () => {
  const prompts: string[] = [];
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "s";
    },
    async send(_s, text) {
      prompts.push(text);
    },
    async review(_s, _key, investigating) {
      return investigating
        ? JSON.stringify(prompts.at(-1)?.startsWith("Intake complete.") ? planningReport : report)
        : "PASS verified";
    },
  });
  const { run, w, drive } = setup(example(), team);
  await drive();
  await drive(delay);
  const issue = w.exceptions.at(-1)!;
  assert.equal(w.status, "awaiting_approval");
  assert.equal(w.offer?.id, "d1");
  assert.equal(w.delayMinutes, 0);
  assert.deepEqual(
    issue.resolutions!.map((o) => [o.id, o.additionalCostCents]),
    [
      ["keep", 0],
      ["expedite", 14000],
      ["replace_1", 6000],
    ],
  );
  assert.ok(issue.resolutions![2].eta < issue.resolutions![0].eta);
  assert.ok(prompts.at(-1)!.includes("replace_1"));
  assert.ok(!prompts.at(-1)!.includes("Sam"));
  assert.ok(
    w.activity.some(
      (a) =>
        a.boardId && a.agent === "factory-scheduling" && a.result === report.findings[0].finding,
    ),
  );
  assert.ok(
    w.activity.some(
      (a) => a.boardId && a.agent === "factory" && a.result.includes(report.reasoning),
    ),
  );
  const approve = { type: "decision", approved: true, by: "ops", exceptionId: issue.id } as const;
  assert.throws(() => accept(run, approve), Conflict);
  assert.throws(() => accept(run, { ...approve, resolutionId: "other" }), Conflict);
  assert.throws(() => accept(run, { ...approve, approved: false, resolutionId: "keep" }), Conflict);
  await drive({ ...approve, resolutionId: "replace_1" });
  assert.equal(w.status, "awaiting_response");
  assert.equal(w.offer?.id, "d2");
  assert.equal(w.assignment, undefined);
  assert.equal(w.dispatch, undefined);
  assert.equal(w.financials?.marginPct, issue.resolutions![2].marginPct);
  assert.equal(w.expenseCents, 0);
  await drive({ ...confirm(w), driverId: "d2" });
  assert.equal(w.status, "in_transit");
});

test("a quoted expedite replaces the incident totals once without changing the dispatched driver", async () => {
  const { w, drive } = setup();
  await drive();
  await drive(confirm(w));
  await drive(delay);
  const item = w.exceptions.at(-1)!;
  assert.deepEqual(
    item.resolutions?.map((o) => o.id),
    ["keep", "expedite"],
  );
  await drive({
    type: "decision",
    approved: true,
    by: "ops",
    exceptionId: item.id,
    resolutionId: "expedite",
  });
  assert.equal(w.delayMinutes, 15);
  assert.equal(w.expenseCents, 14000);
  assert.equal(w.plan?.eta, item.resolutions![1].eta);
  assert.equal(w.financials?.marginPct, item.resolutions![1].marginPct);
  assert.equal(w.assignment?.id, "d1");
});

for (const failure of ["timeout", "invented", "tampered"]) {
  test("investigation leaves manual choices on " + failure, async () => {
    const team = new Collaboration(shipmentBoard("memory"), {
      async start() {
        return "s";
      },
      async send() {},
      async review() {
        return JSON.stringify(
          failure === "invented"
            ? { ...report, recommendedId: "ghost" }
            : { ...report, expenseCents: 0 },
        );
      },
    });
    const { w, run, drive } = setup(example(), team);
    await drive();
    accept(run, delay);
    await advance(run, team);
    assert.throws(() => accept(run, delay), Conflict);
    if (failure === "timeout") run.inquiry!.deadline = Date.now() - 1;
    await drive();
    const issue = w.exceptions.at(-1)!;
    assert.ok(issue.investigationError);
    assert.equal(issue.investigation, undefined);
    assert.equal(w.status, "awaiting_approval");
    assert.equal(w.delayMinutes, 0);
    assert.equal(issue.resolutions?.length, 3);
  });
}

const planningReport = {
  ...report,
  proposals: [{ id: "offer_0", reasoning: "Shortest approach" }],
  recommendedId: "offer_0",
};
test("Factory can propose a different qualified first offer with Board evidence", async () => {
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "s";
    },
    async send() {},
    async review() {
      return JSON.stringify({
        ...report,
        proposals: [{ id: "offer_1", reasoning: "More duty slack" }],
        recommendedId: "offer_1",
      });
    },
  });
  const { w, drive } = setup(example(), team);
  await drive();
  assert.equal(w.offer?.id, "d2");
  assert.equal(w.financials?.driverCents, 70000);
  assert.equal(w.assignment, undefined);
  assert.ok(
    w.activity.some(
      (a) =>
        a.phase === 2 && a.boardId && a.agent === "factory" && a.result.includes("Offer to Sam"),
    ),
  );
});

test("approval cannot issue a replacement after the pickup window expires", async (t) => {
  const { w, drive } = setup();
  await drive();
  await drive(delay);
  const item = w.exceptions.at(-1)!;
  const expired = Date.parse(w.manifest.pickup.to!) + 1;
  t.mock.method(Date, "now", () => expired);
  await drive({
    type: "decision",
    approved: true,
    by: "ops",
    exceptionId: item.id,
    resolutionId: "replace_1",
  });
  assert.equal(w.status, "needs_input");
  assert.equal(w.offer?.id, "d1");
  assert.equal(w.expenseCents, 0);
  assert.equal(w.dispatch, undefined);
});

test("a stale Factory preference falls back to a qualified driver and gates dispatch", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const input = example();
  input.manifest.pickup!.to = new Date(now + 25 * 60000).toISOString();
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "s";
    },
    async send() {},
    async review(_s, _key, investigation) {
      if (!investigation) return "PASS reviewed";
      now += 2 * 60000;
      return JSON.stringify({
        ...report,
        proposals: [{ id: "offer_1", reasoning: "Preferred" }],
        recommendedId: "offer_1",
      });
    },
  });
  const { w, drive } = setup(input, team);
  await drive();
  assert.equal(w.offer?.id, "d1");
  assert.equal(w.factory?.requiresApproval, true);
  await drive(confirm(w));
  assert.equal(w.status, "awaiting_approval");
  assert.equal(w.dispatch, undefined);
});

test("proof supersedes a duty hold while the Factory investigation is still pending", async () => {
  const input = example();
  input.manifest.drivers![0].remainingMinutes = 520;
  const team = new Collaboration(shipmentBoard("memory"), {
    async start() {
      return "s";
    },
    async send() {},
    async review(_s, _key, investigation) {
      return investigation ? JSON.stringify(planningReport) : "PASS reviewed";
    },
  });
  const { w, run, drive } = setup(input, team);
  await drive();
  await drive(confirm(w));
  accept(run, { ...traffic, delayMinutes: 20 });
  await advance(run, team);
  const proof = {
    type: "deliver",
    dispatchId: w.dispatch!.id,
    proof: "POD",
    received: [{ sku: "BOX", quantity: 120, damaged: 0 }],
    detentionCents: 0,
    additionalCents: 0,
  } as const;
  assert.throws(
    () => accept(run, { ...proof, received: [{ sku: "BOX", quantity: 121, damaged: 0 }] }),
    Conflict,
  );
  assert.equal(run.inquiry?.kind, "exception");
  await drive({ ...proof, received: [...proof.received] });
  assert.equal(run.inquiry, undefined);
  assert.equal(w.status, "closed");
  assert.equal(w.exceptions.at(-1)?.status, "superseded");
  assert.equal(w.expenseCents, 0);
});

test("only a fresh confirmation can accept revised terms for the same driver", async () => {
  const { run, w, drive, decision } = setup();
  await drive();
  const old = confirm(w);
  await drive(delay);
  await drive(decision());
  assert.equal(w.offer!.offerId, old.offerId);
  const manifest = structuredClone(w.manifest);
  manifest.revenueCents += 100;
  manifest.drivers[0].payCents = 55000;
  manifest.destination.address = "New destination";
  await drive({ type: "revise", manifest });
  await drive(decision());
  assert.equal(w.offer!.id, old.driverId);
  assert.notEqual(w.offer!.offerId, old.offerId);
  assert.throws(() => accept(run, old), Conflict);
  assert.equal(w.status, "awaiting_response");
  const replacement = confirm(w);
  await drive(replacement);
  assert.equal(w.assignment!.offerId, replacement.offerId);
  assert.equal(w.assignment!.payCents, 55000);
  assert.equal(w.status, "in_transit");
});

test("old proof cannot close a redispatched trip", async () => {
  const { run, w, drive, decision } = setup();
  await drive();
  await drive(confirm(w));
  const proof = {
    type: "deliver",
    proof: "POD",
    dispatchId: w.dispatch!.id,
    received: [],
    detentionCents: 0,
    additionalCents: 0,
  } satisfies Action;
  await drive({ type: "revise", manifest: structuredClone(w.manifest) });
  await drive(decision());
  await drive(confirm(w));
  assert.notEqual(w.dispatch!.id, proof.dispatchId);
  assert.throws(() => accept(run, proof), Conflict);
  assert.equal(w.status, "in_transit");
  assert.equal(w.delivery, undefined);
});
