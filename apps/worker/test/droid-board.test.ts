import assert from "node:assert/strict";
import { test } from "node:test";
import { shipmentSchema, type ExecutionEntry } from "@sleigh/workstreams";
import { shipmentBoard } from "../src/collaboration.ts";
import { DroidBoard } from "../src/droid-board.ts";
import { example } from "../src/example.ts";
import { createRun } from "../src/workflow.ts";

function setup() {
  const team = shipmentBoard("memory");
  const droids = new DroidBoard(team);
  const run = createRun(shipmentSchema.parse(example("shipment-1")), true);
  const delegation: ExecutionEntry = {
    id: "d1",
    inquiryId: "i1",
    phase: 2,
    agent: "coordinator",
    target: "routing",
    kind: "delegation",
    status: "running",
    startedAt: Date.now(),
    summary: "Check timing",
  };
  const question: ExecutionEntry = {
    ...delegation,
    id: "q1",
    parentId: "d1",
    kind: "question",
    agent: "routing",
    target: "driver",
  };
  const answer: ExecutionEntry = {
    ...delegation,
    id: "a1",
    parentId: "q1",
    kind: "answer",
    agent: "driver",
    target: "routing",
  };
  run.w.execution = [delegation, question, answer];
  return { team, droids, run, delegation, question, answer };
}

test("recipients read the delegated task, nested specialist answer and returned finding", async () => {
  const { team, droids, run, delegation, question, answer } = setup();
  await droids.exchange(run, delegation, "Check timing");
  await droids.exchange(run, question, "When can the driver arrive?");
  assert.equal(await droids.exchange(run, answer, "15:30"), "15:30");
  const finding: ExecutionEntry = {
    ...question,
    id: "f1",
    boardId: undefined,
    kind: "finding",
    target: undefined,
  };
  await droids.exchange(run, finding, "Pickup feasible");
  const { message, replies } = await team.as("coordinator").thread(delegation.boardId!);
  assert.equal(message.labels.target, "routing");
  assert.equal(message.channel, run.w.channel);
  assert.deepEqual(
    replies.map((m) => [m.by.actor, m.labels.target, m.replyTo ?? m.re, m.text]),
    [
      ["board:client:routing", "driver", delegation.boardId, "When can the driver arrive?"],
      ["board:client:driver", "routing", question.boardId, "15:30"],
      ["board:client:routing", "coordinator", delegation.boardId, "Pickup feasible"],
    ],
  );
});

test("retries after a lost acknowledgement reuse the post and audit", async () => {
  const { droids, run, delegation } = setup();
  const retry = { ...delegation };
  await droids.exchange(run, delegation, "Check timing");
  await droids.exchange(run, retry, "Check timing");
  assert.equal(retry.boardId, delegation.boardId);
  assert.equal(run.w.activity.filter((a) => a.boardId === delegation.boardId).length, 1);
  await assert.rejects(
    droids.exchange(run, { ...retry, boardId: undefined }, "Changed"),
    /evidence/,
  );
});

test("a foreign inquiry, misdirected answer or altered parent cannot extend a thread", async () => {
  const { team, droids, run, delegation, question, answer } = setup();
  await droids.exchange(run, delegation, "Check timing");
  await assert.rejects(droids.exchange(run, { ...question, inquiryId: "i2" }, "Ask"), /reply/);
  await droids.exchange(run, question, "Ask");
  await assert.rejects(droids.exchange(run, { ...answer, target: "finance" }, "Yes"), /reply/);
  await team.as("routing").label(question.boardId!, { set: { target: "finance" } });
  await assert.rejects(droids.exchange(run, answer, "Yes"), /evidence/);
  assert.equal(answer.boardId, undefined);
  assert.equal((await team.thread(delegation.boardId!)).replies.length, 1);
});

test("same text and labels from another author or shipment cannot substitute for a receipt", async () => {
  const { team, droids, run, delegation } = setup();
  await droids.exchange(run, delegation, "Check timing");
  const { message } = await team.thread(delegation.boardId!);
  const fake = await team
    .as("driver")
    .post(run.w.channel, { text: message.text, labels: message.labels, noSync: true });
  await assert.rejects(
    droids.exchange(run, { ...delegation, boardId: fake.id }, message.text),
    /evidence/,
  );
  run.w.shipmentId = "shipment-2";
  await assert.rejects(droids.exchange(run, delegation, message.text), /evidence/);
});
