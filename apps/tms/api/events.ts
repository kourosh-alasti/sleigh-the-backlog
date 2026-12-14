import { QueueClient } from "@vercel/queue";
import { Hono } from "hono";
import { deliver } from "../src/bridge.ts";
import { get, run, transaction, type EventRow } from "../src/db.ts";
import { postEvent, team } from "../src/board.ts";
import type { TmsEvent } from "../src/events.ts";

const queue = new QueueClient();
const consume = queue.handleCallback<{ id: string }>(
  async ({ id }, { deliveryCount }) => {
    // One line per first delivery shows in the Vercel logs that the queue
    // reached this function at all.
    if (deliveryCount === 1) console.log("tms-events: received " + id);
    const row = await transaction(() => get<EventRow>("SELECT * FROM events WHERE id=?", id));
    if (!row) return;
    const event: TmsEvent = {
      id,
      type: row.type as TmsEvent["type"],
      shipmentId: row.shipment_id,
      occurredAt: new Date(row.at).toISOString(),
      source: row.source,
      data: JSON.parse(row.data),
    };
    let boardId: string;
    try {
      boardId = await postEvent(event);
    } catch (error) {
      // Save the reason on the event so the TMS event log shows it. The queue
      // retries, and a later successful post replaces this status.
      const detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
      await run("UPDATE events SET board_status='failed', board_detail=? WHERE id=?", detail, id);
      throw error;
    }
    await run("UPDATE events SET board_status='posted', board_detail=? WHERE id=?", boardId, id);
    const result = await deliver(event);
    if (result.status === "deferred") throw new Error(result.detail);
    await team.as("tms").reply(boardId, `Worker ${result.status}: ${result.detail}`);
  },
  {
    // The queue library reschedules a failed delivery without logging it, so
    // log it here. An event can wait a long time for an operator decision and
    // is retried every 5 seconds, so only the first 3 attempts and every
    // 100th one after that are logged.
    retry: (error, { messageId, deliveryCount }) => {
      if (deliveryCount <= 3 || deliveryCount % 100 === 0)
        console.error(`tms-events: delivery ${deliveryCount} of ${messageId} failed`, error);
      return { afterSeconds: 5 };
    },
  },
);

// Deploy this consumer as its own private Hono service entrypoint.
export default new Hono().post("/*", (c) => consume(c.req.raw));
