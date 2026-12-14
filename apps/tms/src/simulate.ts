import { serverless } from "@sleigh/workstreams/database";
import { send } from "@vercel/queue";
import { randomUUID } from "node:crypto";
import { addHistory, all, createShipment, run, saveMessage, shipment, transaction } from "./db.ts";
import { postEvent } from "./board.ts";
import { applyToTms, describeEvent } from "./events.ts";
import type { EventType, TmsEvent } from "./events.ts";

// Emits one mock event: updates TMS records, logs the event and posts it to
// Vercel Board. Delivery to the worker happens later, from the board watcher.
export async function fire(
  shipmentId: string,
  type: EventType,
  input: Record<string, unknown>,
  source: string,
  publish: typeof send = send,
) {
  const event = await transaction(async () => {
    const s = await shipment(shipmentId);
    if (!s) throw new Error("Unknown shipment " + shipmentId);
    const event: TmsEvent = {
      id: "evt-" + randomUUID(),
      type,
      shipmentId,
      occurredAt: new Date().toISOString(),
      source,
      data: await applyToTms(s, type, input),
    };
    await run(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, 'posting', NULL, 'waiting', NULL)",
      event.id,
      Date.now(),
      shipmentId,
      type,
      source,
      JSON.stringify(event.data),
    );
    if (type === "message.received")
      await saveMessage({
        id: event.id,
        shipment_id: shipmentId,
        party: event.data.party as "driver" | "warehouse" | "customer",
        contact_id: typeof event.data.contactId === "string" ? event.data.contactId : null,
        direction: "inbound",
        purpose: "reply",
        text: String(event.data.text),
        at: Date.now(),
      });
    await addHistory(shipmentId, source, "Event emitted: " + describeEvent(event));
    if (serverless) await publish("tms-events", { id: event.id }, { retentionSeconds: 604800 });
    return event;
  });
  if (serverless) return event;
  try {
    const boardId = await postEvent(event);
    await run(
      "UPDATE events SET board_status = 'posted', board_detail = ? WHERE id = ?",
      boardId,
      event.id,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
    await run(
      serverless
        ? "UPDATE events SET board_status = 'failed', board_detail = ? WHERE id = ?"
        : "UPDATE events SET board_status = 'failed', board_detail = ?, worker_status = 'not sent' WHERE id = ?",
      detail,
      event.id,
    );
  }
  return event;
}

export async function createAndNotify(
  input: Parameters<typeof createShipment>[0],
  source: string,
  notify = true,
  publish: typeof send = send,
) {
  const create = async () => {
    const id = await createShipment(input, source);
    if (notify) await fire(id, "shipment.created", {}, source, publish);
    return id;
  };
  // Hosted creation and queue publication commit together. Standalone Board
  // delivery stays outside the shipment's database transaction.
  return serverless ? transaction(create) : create();
}

// Queue messages belong to the deployment that sent them. After fixing a
// missing consumer, republish saved events on the current deployment with
// their original IDs so worker receipts still deduplicate delivery.
export async function retryPendingEvents(publish: typeof send = send) {
  return transaction(async () => {
    const rows = await all<{ id: string }>(
      "SELECT id FROM events WHERE worker_status IN ('waiting', 'deferred') ORDER BY at, id",
    );
    for (const { id } of rows) await publish("tms-events", { id }, { retentionSeconds: 604800 });
    return rows.length;
  });
}
