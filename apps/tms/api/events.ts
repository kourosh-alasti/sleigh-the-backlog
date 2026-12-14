import { QueueClient } from "@vercel/queue";
import { Hono } from "hono";
import { deliver } from "../src/bridge.ts";
import { get, run, transaction, type EventRow } from "../src/db.ts";
import { postEvent, team } from "../src/board.ts";
import type { TmsEvent } from "../src/events.ts";

const queue = new QueueClient();
const consume = queue.handleCallback<{ id: string }>(
  async ({ id }) => {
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
      await run(
        "UPDATE events SET board_status='failed', board_detail=? WHERE id=?",
        error instanceof Error ? error.message.slice(0, 300) : "Board unavailable",
        id,
      );
      throw error;
    }
    await run("UPDATE events SET board_status='posted', board_detail=? WHERE id=?", boardId, id);
    const result = await deliver(event);
    if (result.status === "deferred") throw new Error(result.detail);
    await team.as("tms").reply(boardId, `Worker ${result.status}: ${result.detail}`);
  },
  {
    retry: (error) => {
      console.error("TMS event delivery failed:", error instanceof Error ? error.message : error);
      return { afterSeconds: 5 };
    },
  },
);

// Hono services build only their entrypoint. This consumer is its own
// private service so Vercel emits a function with the queue trigger.
export default new Hono().post("/*", (c) => consume(c.req.raw));
