import { workerClient } from "@sleigh/workstreams";
import { run } from "./db.ts";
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
export async function deliver(event: TmsEvent) {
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
