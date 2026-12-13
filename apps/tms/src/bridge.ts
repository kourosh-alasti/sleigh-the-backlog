import { workerClient } from "@sleigh/workstreams";
import { get, run } from "./db.ts";
import { toCommand } from "./events.ts";
import type { TmsEvent } from "./events.ts";

const url = process.env.WORKER_URL;
const client = url ? workerClient(url, process.env.WORKER_TOKEN) : undefined;
export const workerConfigured = Boolean(client);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(event: TmsEvent) {
  if (!client) throw new Error("WORKER_URL is not set");
  if (event.type === "shipment.created") {
    const w = await client.importShipment(event.shipmentId);
    return "Workstream started (" + w.status + ")";
  }
  // The worker refuses commands while it is in the middle of a step, which
  // only lasts a moment, so retry briefly before reporting the refusal.
  for (let attempt = 0; ; attempt++) {
    const w = await client.get(event.shipmentId);
    try {
      const next = await client.send(event.shipmentId, w.version, toCommand(event, w));
      return "Accepted (" + next.status + ")";
    } catch (error) {
      const busy = error instanceof Error && /busy|unavailable/i.test(error.message);
      if (!busy || attempt >= 10) throw error;
      await sleep(300);
    }
  }
}

// Hands one event that arrived on the board to the worker and records the
// outcome next to the event in the TMS event log. Never throws: a refusal by
// the worker is a result to show, not something to retry.
//
// The board runs the watcher again if a later step (such as posting the
// reply) fails. A recorded outcome is returned as is in that case, so the
// same event is never sent to the worker twice.
export async function deliver(event: TmsEvent) {
  const known = get<{ worker_status: string; worker_detail: string | null }>(
    "SELECT worker_status, worker_detail FROM events WHERE id = ?",
    event.id,
  );
  if (known && ["accepted", "rejected"].includes(known.worker_status))
    return { status: known.worker_status, detail: known.worker_detail ?? "" };
  // An event posted to a shared board by another process has no row yet.
  if (!known)
    run(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, 'posted', NULL, 'waiting', NULL)",
      event.id,
      Date.now(),
      event.shipmentId,
      event.type,
      event.source,
      JSON.stringify(event.data),
    );
  let status = "accepted";
  let detail: string;
  try {
    detail = await send(event);
  } catch (error) {
    status = "rejected";
    detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
  }
  run(
    "UPDATE events SET worker_status = ?, worker_detail = ? WHERE id = ?",
    status,
    detail,
    event.id,
  );
  return { status, detail };
}
