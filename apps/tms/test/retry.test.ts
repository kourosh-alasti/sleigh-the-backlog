import assert from "node:assert/strict";
import test from "node:test";
import type { send } from "@vercel/queue";

process.env.TMS_DB = ":memory:";
const { closeDb, run, all } = await import("../src/db.ts");
const { retryPendingEvents } = await import("../src/simulate.ts");

test("recovery republishes pending event IDs and leaves terminal receipts intact", async (t) => {
  t.after(closeDb);
  const statuses = ["waiting", "deferred", "accepted", "rejected"];
  for (const [at, status] of statuses.entries())
    await run(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, 'posting', NULL, ?, NULL)",
      "evt-" + status,
      at,
      "SHP-10481",
      "shipment.created",
      "test",
      "{}",
      status,
    );
  const before = await all("SELECT * FROM events ORDER BY at, id");
  const published: string[] = [];
  const publish = (async (topic, payload, options) => {
    assert.equal(topic, "tms-events");
    assert.deepEqual(options, { retentionSeconds: 604800 });
    published.push((payload as { id: string }).id);
    return { messageId: "queued-" + published.length };
  }) as typeof send;
  assert.equal(await retryPendingEvents(publish), 2);
  assert.deepEqual(published, ["evt-waiting", "evt-deferred"]);
  assert.deepEqual(await all("SELECT * FROM events ORDER BY at, id"), before);

  const unavailable = (async () => {
    throw new Error("Queue unavailable");
  }) as typeof send;
  await assert.rejects(() => retryPendingEvents(unavailable), /Queue unavailable/);
  assert.deepEqual(await all("SELECT * FROM events ORDER BY at, id"), before);
});
