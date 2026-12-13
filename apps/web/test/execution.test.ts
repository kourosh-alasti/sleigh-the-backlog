import assert from "node:assert/strict";
import { test } from "node:test";
import type { Activity, ExecutionEntry } from "@sleigh/workstreams";
import { activityFeed, inquiries } from "../src/operations/execution.ts";

const delegation: ExecutionEntry = {
  id: "assign",
  inquiryId: "plan",
  phase: 2,
  agent: "coordinator",
  target: "routing",
  kind: "delegation",
  status: "running",
  startedAt: 1,
  summary: "Check routes",
};
const question: ExecutionEntry = {
  ...delegation,
  id: "ask",
  parentId: "assign",
  agent: "routing",
  target: "finance",
  kind: "question",
  startedAt: 2,
  summary: "Can we expedite?",
};
const answer: ExecutionEntry = {
  ...question,
  id: "reply",
  parentId: "ask",
  agent: "finance",
  target: "routing",
  kind: "answer",
  status: "completed",
  startedAt: 3,
  endedAt: 4,
  summary: "Within budget",
  boardId: "m1",
};
const tool: ExecutionEntry = {
  id: "cost",
  inquiryId: "delay",
  phase: 4,
  agent: "finance",
  parentId: "assign",
  kind: "tool",
  status: "failed",
  tool: "quote",
  startedAt: 5,
  endedAt: 6,
  summary: "Check quote",
  input: { driver: "new" },
  error: "No quote",
};

test("Factory orders concurrent inquiries and connects answers only to steps from the same inquiry", () => {
  const entries = [answer, delegation, tool, question];
  const [delay, plan] = inquiries(entries);
  assert.equal(delay.id, "delay");
  assert.equal(delay.failed, 1);
  assert.equal(delay.steps[0].parent, undefined);
  assert.equal(plan.running, 2);
  assert.deepEqual(
    plan.steps.map(({ entry, number, parent }) => [entry.id, number, parent]),
    [
      ["assign", 1, undefined],
      ["ask", 2, 1],
      ["reply", 3, 2],
    ],
  );
  assert.deepEqual(inquiries(entries, "2"), [plan]);
  assert.deepEqual(inquiries(), []);
});

test("All merges live execution with Board posts in time order and preserves tool failures", () => {
  const post: Activity = {
    phase: 2,
    at: 4,
    agent: "finance",
    tool: "board",
    boardId: "m1",
    result: answer.summary,
  };
  const entries = [answer, question, tool];
  assert.deepEqual(activityFeed([post], entries, "All", "all"), [tool, answer, question]);
  assert.deepEqual(activityFeed([], entries, "All", "2"), [answer, question]);
  assert.deepEqual(activityFeed([post], entries, "Tools", "4"), [tool]);
  assert.deepEqual(activityFeed([], entries, "Tools", "2"), []);
  assert.deepEqual(activityFeed([post], entries, "Board", "all"), [post]);
  assert.deepEqual(activityFeed([post], undefined, "All", "all"), [post]);
});
