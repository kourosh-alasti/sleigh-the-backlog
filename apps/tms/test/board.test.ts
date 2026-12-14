import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a Board with the original tms-event@1 schema still accepts supported events", async (t) => {
  // The local backend uses .board under cwd. Never use a developer's Board or worker.
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "sleigh-board-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.TMS_DB = ":memory:";
  delete process.env.WORKER_URL;
  delete process.env.BOARD_URL;
  delete process.env.TMS_BOARD;
  const { team, postEvent, startBoard } = await import("../src/board.ts");
  const { eventTypes, eventSchema, isEventType } = await import("../src/events.ts");
  const retired = ["approval.granted", "approval.rejected"];
  await team.createSchema({
    name: "tms-event",
    version: 1,
    description: "An operational event emitted by the mock TMS",
    schema: {
      ...eventSchema,
      properties: {
        ...eventSchema.properties,
        // message.received was added later and is posted with its own schema.
        type: {
          enum: [...Object.keys(eventTypes).filter((t) => t !== "message.received"), ...retired],
        },
      },
    },
  });
  await startBoard();
  for (const type of retired) assert.equal(isEventType(type), false);
  assert.ok(
    await postEvent({
      id: "evt-upgrade",
      shipmentId: "SHP-10481",
      type: "driver.accepted",
      source: "simulator",
      occurredAt: new Date().toISOString(),
      data: {},
    }),
  );
  // The old schema cannot gain a type, so a participant's message uses tms-message@1.
  assert.ok(
    await postEvent({
      id: "evt-message",
      shipmentId: "SHP-10481",
      type: "message.received",
      source: "inbox",
      occurredAt: new Date().toISOString(),
      data: { party: "customer", text: "Where is my shipment?" },
    }),
  );
});
