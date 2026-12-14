import { randomUUID } from "node:crypto";
import { addHistory, run, saveMessage, shipment } from "./db.ts";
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
) {
  const s = shipment(shipmentId);
  if (!s) throw new Error("Unknown shipment " + shipmentId);
  const event: TmsEvent = {
    id: "evt-" + randomUUID(),
    type,
    shipmentId,
    occurredAt: new Date().toISOString(),
    source,
    data: applyToTms(s, type, input),
  };
  run(
    "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, 'posting', NULL, 'waiting', NULL)",
    event.id,
    Date.now(),
    shipmentId,
    type,
    source,
    JSON.stringify(event.data),
  );
  if (type === "message.received")
    saveMessage({
      id: event.id,
      shipment_id: shipmentId,
      party: event.data.party as "driver" | "warehouse" | "customer",
      contact_id: typeof event.data.contactId === "string" ? event.data.contactId : null,
      direction: "inbound",
      purpose: "reply",
      text: String(event.data.text),
      at: Date.now(),
    });
  addHistory(shipmentId, source, "Event emitted: " + describeEvent(event));
  try {
    const boardId = await postEvent(event);
    run(
      "UPDATE events SET board_status = 'posted', board_detail = ? WHERE id = ?",
      boardId,
      event.id,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
    run(
      "UPDATE events SET board_status = 'failed', board_detail = ?, worker_status = 'not sent' WHERE id = ?",
      detail,
      event.id,
    );
  }
  return event;
}
