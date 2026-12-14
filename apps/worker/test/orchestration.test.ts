import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shipmentSchema, type Workstream } from "@sleigh/workstreams";
import { Collaboration, factoryClient, shipmentBoard } from "../src/collaboration.ts";
import { example } from "../src/example.ts";
import { Worker } from "../src/worker.ts";
import { advance, createRun } from "../src/workflow.ts";

const roles = ["inventory", "freight", "equipment", "routing", "scheduling"];
function mockFactory() {
  const sessions = new Map<string, string>();
  const replies = new Map<string, string>();
  const received: string[] = [];
  let planning = true;
  const factory = factoryClient("fake", "test", async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/workstreams")) return Response.json({ sessionId: "main" }, { status: 201 });
    if (path.endsWith("/sessions")) {
      const { sessionSettings } = await request.json();
      assert.deepEqual(sessionSettings.restrictToolIds, []);
      assert.equal(sessionSettings.autonomyLevel, "off");
      const sessionId = "session-" + sessions.size;
      sessions.set(sessionId, sessionSettings.systemPrompt.match(/shipment (\w+) specialist/)[1]);
      return Response.json({ sessionId }, { status: 201 });
    }
    const session = path.match(/sessions\/([^/]+)\/messages/)![1];
    if (request.method === "GET")
      return Response.json({
        messages: [{ role: "assistant", content: [{ type: "text", text: replies.get(session) }] }],
      });
    const { text } = (await request.json()) as { text: string };
    received.push(text);
    const key = text.match(/\n([\w-]+) \{/)?.[1];
    let reply: unknown;
    if (text.includes('{"delegate":')) {
      planning = text.startsWith("Intake complete.");
      reply = {
        delegate: (planning ? roles : ["driver"]).map((specialist) => ({
          specialist,
          task: "Check " + specialist,
        })),
      };
    } else if (text.startsWith("Evaluate the verified")) {
      const id = planning ? "offer_0" : "replace_1";
      reply = {
        proposals: [{ id, reasoning: "Meets pickup" }],
        recommendedId: id,
        reasoning: "Best ETA",
      };
    } else if (session !== "main") {
      const role = sessions.get(session)!;
      const data = text.split("\n").at(-1)!;
      if (data.startsWith("Evidence") && !data.includes('"answer"'))
        reply = { finding: "Checked " + role };
      else if (role === "routing" && !data.includes('"answer"'))
        reply = { ask: "finance", question: "Is this affordable?" };
      else
        reply = {
          call:
            role === "driver"
              ? { tool: "propose", driver: 1 }
              : { tool: role === "finance" ? "cost" : role === "scheduling" ? "schedule" : role },
        };
    }
    if (key) replies.set(session, key + " " + JSON.stringify(reply));
    return Response.json({ messageId: "ack" });
  });
  return { factory, sessions, received };
}

test("SDK Droids resume across SQLite restart, ask on Board and recommend a worker-priced replacement", async (t) => {
  const { factory, sessions, received } = mockFactory();
  const team = new Collaboration(shipmentBoard("memory"), factory);
  const dir = mkdtempSync(join(tmpdir(), "sleigh-droids-"));
  const path = join(dir, "test.db");
  let worker = new Worker(path, team, 1);
  t.after(async () => {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = "droid-test";
  function until(predicate: (w: Workstream) => boolean) {
    return new Promise<Workstream>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker stalled")), 3000);
      const off = worker.subscribe(id, (w) => {
        if (predicate(w)) {
          clearTimeout(timeout);
          off();
          resolve(w);
        }
      });
    });
  }
  await worker.create(shipmentSchema.parse(example(id)));
  const started = await until(
    (w) => !!w.execution?.some((e) => e.kind === "tool") || w.status !== "running",
  );
  assert.equal(started.status, "running");
  await worker.close();
  worker = new Worker(path, team, 1);
  const settled = (w: Workstream) => w.status !== "running";
  const plan = await until(settled);
  assert.equal(sessions.size, 6);
  assert.equal(plan.offer?.id, "d1");
  assert.ok(
    plan.execution?.every((e) => e.status === "completed" && (e.kind === "tool" || e.boardId)),
  );
  assert.ok(received.some((text) => text.includes('"answer":"Checked finance"')));
  await worker.send(id, plan.version, {
    type: "disruption",
    driverDelay: true,
    reason: "Delay",
    delayMinutes: 100,
    expenseCents: 0,
  });
  const pending = await until(settled);
  const issue = pending.exceptions.at(-1)!;
  assert.deepEqual(issue.investigation?.findings, [
    { specialist: "driver", finding: "Checked driver" },
  ]);
  assert.equal(issue.investigation?.recommendedId, "replace_1");
  assert.equal(pending.offer?.id, "d1");
  assert.ok(
    received.some((text) => text.includes('"specialist":"driver","result":{"id":"replace_1"')),
  );
  await worker.send(id, pending.version, {
    type: "decision",
    by: "ops",
    approved: true,
    exceptionId: issue.id,
    resolutionId: "replace_1",
  });
  assert.equal((await until(settled)).offer?.id, "d2");
});

for (const failure of ["spoofed findings", "interrupted launch", "unauthorized tool", "timeout"]) {
  test(failure + " requires manual review without inventing Board evidence", async () => {
    const { factory, sessions } = mockFactory();
    const team = new Collaboration(shipmentBoard("memory"), factory);
    const run = createRun(shipmentSchema.parse(example()), true);
    for (let i = 0; i < 3; i++) await advance(run, team);
    if (failure === "spoofed findings")
      factory.review = async () =>
        JSON.stringify({ findings: [{ specialist: "finance", finding: "invented" }] });
    await advance(run, team);
    if (failure === "interrupted launch") run.inquiry!.orchestration!.launching = true;
    if (failure === "timeout") run.inquiry!.deadline = 0;
    if (failure === "unauthorized tool")
      factory.review = async () => JSON.stringify({ call: { tool: "dispatch" } });
    for (let i = 0; i < 6 && run.inquiry; i++) await advance(run, team);
    assert.equal(run.inquiry, undefined);
    assert.equal(run.w.factory?.requiresApproval, true);
    assert.equal(run.w.dispatch, undefined);
    assert.ok(!run.w.execution?.some((e) => e.kind === "finding" || e.status === "running"));
    if (failure !== "unauthorized tool") assert.equal(sessions.size, 0);
  });
}

async function readyForDecision() {
  const { factory } = mockFactory();
  const team = new Collaboration(shipmentBoard("memory"), factory);
  const shipment = shipmentSchema.parse(example());
  shipment.manifest.drivers[1].name = shipment.manifest.drivers[0].name;
  const run = createRun(shipment, true);
  for (let i = 0; i < 35 && !run.inquiry?.orchestration?.synthesis; i++) await advance(run, team);
  assert.ok(run.inquiry?.orchestration?.synthesis);
  factory.review = async () =>
    JSON.stringify({
      proposals: ["offer_0", "offer_1"].map((id) => ({ id, reasoning: "Meets pickup" })),
      recommendedId: "offer_1",
      reasoning: "More duty available",
    });
  return { team, run };
}

test("same-name proposals have distinct Board receipts and replay independently", async () => {
  const { team, run } = await readyForDecision();
  const retry = structuredClone(run);
  await advance(run, team);
  await advance(retry, team);
  const proposals = run.w.execution!.filter((e) => e.kind === "proposal");
  assert.equal(proposals.length, 2);
  assert.notEqual(proposals[0].id, proposals[1].id);
  assert.notEqual(proposals[0].boardId, proposals[1].boardId);
  for (const [i, p] of proposals.entries()) {
    assert.ok(p.boardId);
    assert.ok(run.w.activity.find((a) => a.boardId === p.boardId)?.result.includes("offer_" + i));
    assert.equal(retry.w.execution!.find((e) => e.id === p.id)?.boardId, p.boardId);
  }
  assert.equal(retry.preferred, "d2");
});

for (const during of ["proposal", "recommendation"]) {
  test("expiry during Board " + during + " produces a single manual outcome", async (t) => {
    const { team, run } = await readyForDecision();
    const deadline = run.inquiry!.deadline;
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const exchange = team.droids.exchange.bind(team.droids);
    const sent: string[] = [];
    team.droids.exchange = async (...args) => {
      sent.push(args[1].kind);
      const result = await exchange(...args);
      if (args[1].kind === during) now = deadline;
      return result;
    };
    await advance(run, team);
    assert.equal(run.preferred, undefined);
    assert.equal(run.w.factory?.requiresApproval, true);
    assert.deepEqual(
      sent,
      during === "proposal" ? ["proposal"] : ["proposal", "proposal", "recommendation"],
    );
    const outcomes = run.w.execution!.filter((e) => e.kind === "recommendation");
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "failed");
    assert.equal(outcomes[0].output, undefined);
    assert.match(outcomes[0].error!, /timed out/);
    const [outcome] = outcomes;
    if (during === "recommendation") {
      assert.ok(outcome.boardId);
      const post = run.w.activity.find((a) => a.boardId === outcome.boardId);
      assert.equal(outcome.summary, post?.result);
      assert.match(outcome.summary, /offer_1/);
      assert.match(outcome.error!, /Manual review required/);
    } else {
      assert.equal(outcome.boardId, undefined);
      assert.equal(outcome.summary, "Manual review required");
    }
    assert.ok(!run.w.execution!.some((e) => e.kind === during && e.status === "completed"));
  });
}
