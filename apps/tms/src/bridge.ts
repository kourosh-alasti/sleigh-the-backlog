import { serverless } from "@sleigh/workstreams/database";
import { WorkerError, workerClient } from "@sleigh/workstreams";
import { all, get, run, shipment, type EventRow } from "./db.ts";
import { isEventType, matchesDelay, platform, toCommand } from "./events.ts";
import type { TmsEvent } from "./events.ts";

const url = process.env.WORKER_URL;
const client = url ? workerClient(url, process.env.WORKER_TOKEN) : undefined;
export const workerConfigured = Boolean(client);

class Deferred extends Error {}

// The gateway commits before the worker receives its acknowledgement. Only
// wait for an identity already published for this shipment. Never infer it
// from a later worker snapshot or bind an event to a future trip.
async function published(event: TmsEvent) {
  const row = await shipment(event.shipmentId);
  const update = row && platform(row);
  if (event.type === "shipment.delivered")
    return (
      !!update?.dispatch?.id && !update.delivery && update.dispatch.id === event.data.dispatchId
    );
  if (event.type === "driver.accepted" || event.type === "driver.declined")
    return (
      update?.status === "awaiting_response" &&
      !!update.offer?.offerId &&
      update.offer.offerId === event.data.offerId &&
      update.offer.id === event.data.driverId
    );
  return false;
}

async function send(event: TmsEvent) {
  if (!client) throw new Error("WORKER_URL is not set");
  if (event.type === "shipment.created") {
    let w;
    try {
      w = await client.importShipment(event.shipmentId);
    } catch (error) {
      if (!(error instanceof WorkerError) || error.status !== 409) throw error;
      w = await client.get(event.shipmentId);
      if (w.source !== "tms") throw new Error("Shipment ID already belongs to snapshot work");
    }
    return "Workstream started (" + w.status + ")";
  }
  const w = await client.get(event.shipmentId);
  if (w.acceptedEventIds?.includes(event.id)) return "Accepted (already received)";
  if (event.type === "driver.delayed") {
    const row = await shipment(event.shipmentId);
    const update = row && platform(row);
    // A fresh offer to the same driver supersedes the original delay too.
    if (update && (update.offer || update.assignment) && !matchesDelay(event.data, update))
      throw new Error("Missing or stale driver for delay");
    if (
      (w.status === "running" || w.status === "failed") &&
      update &&
      matchesDelay(event.data, update) &&
      (w.status === "failed" || !matchesDelay(event.data, w))
    )
      throw new Deferred("Waiting for worker acknowledgement of the published driver");
    // During initial planning there may be no published driver yet.
    if (
      w.status === "running" &&
      !w.offer &&
      !w.assignment &&
      !update?.offer &&
      !update?.assignment
    )
      throw new Deferred("Waiting for driver selection");
  }
  if (
    (w.status === "running" || w.status === "failed") &&
    (await published(event)) &&
    (w.status === "failed" ||
      (event.type === "shipment.delivered"
        ? event.data.dispatchId !== w.dispatch?.id
        : event.data.offerId !== w.offer?.offerId))
  )
    throw new Deferred("Waiting for worker acknowledgement of the published offer or dispatch");
  // Validate the original offer or trip before queueing and again on each retry.
  const command = await toCommand(event, w);
  if (w.status === "awaiting_approval") throw new Deferred("Waiting for an operator decision");
  try {
    const next = await client.send(event.shipmentId, w.version, command);
    return "Accepted (" + next.status + ")";
  } catch (error) {
    if (
      error instanceof WorkerError &&
      error.status === 409 &&
      (/Factory investigation pending|changed or busy|Decision required for current exception/.test(
        error.message,
      ) ||
        w.status === "running" ||
        // A message can arrive while the worker is still writing to the TMS.
        (event.type === "message.received" &&
          /Workstream unavailable/.test(error.message) &&
          w.status !== "closed" &&
          w.status !== "failed"))
    )
      throw new Deferred("Waiting for the worker to finish its current step");
    throw error;
  }
}

// A watcher replay can race the retry timer. Share one delivery per event.
const active = new Map<string, Promise<{ status: string; detail: string }>>();
export async function deliver(event: TmsEvent) {
  const existing = active.get(event.id);
  if (existing) return existing;
  const pending = recordDelivery(event).finally(() => active.delete(event.id));
  active.set(event.id, pending);
  return pending;
}

async function recordDelivery(event: TmsEvent) {
  const known = await get<{ worker_status: string; worker_detail: string | null }>(
    "SELECT worker_status, worker_detail FROM events WHERE id = ?",
    event.id,
  );
  if (known && ["accepted", "rejected"].includes(known.worker_status))
    return { status: known.worker_status, detail: known.worker_detail ?? "" };
  // An event posted to a shared board by another process has no row yet.
  if (!known)
    await run(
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
    // A temporary outage during a retry must not turn a saved event into a refusal.
    const transient =
      error instanceof TypeError || (error instanceof WorkerError && error.status >= 500);
    status =
      error instanceof Deferred ||
      ((serverless || known?.worker_status === "deferred") && transient)
        ? "deferred"
        : "rejected";
    detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
  }
  if (known?.worker_status === status && known.worker_detail === detail) return { status, detail };
  await run(
    "UPDATE events SET worker_status = ?, worker_detail = ? WHERE id = ?",
    status,
    detail,
    event.id,
  );
  return { status, detail };
}

// The event log survives a process restart. Re-read the shipment on each
// attempt so a replacement can never inherit an earlier driver's reply.
export async function retryDeferred() {
  const rows = await all<EventRow>(
    "SELECT * FROM events WHERE worker_status = 'deferred' ORDER BY at, id",
  );
  for (const row of rows) {
    if (!isEventType(row.type)) continue;
    await deliver({
      id: row.id,
      shipmentId: row.shipment_id,
      type: row.type,
      source: row.source,
      occurredAt: new Date(row.at).toISOString(),
      data: JSON.parse(row.data),
    });
  }
}
