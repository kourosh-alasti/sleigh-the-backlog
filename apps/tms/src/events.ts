import { restoreTripIds, type ShipmentEvent, type Workstream } from "@sleigh/workstreams";
import { get, lane, lines, run, shipment } from "./db.ts";
import type { PlatformUpdate } from "./gateway.ts";
import type { ShipmentRow } from "./db.ts";
import { shipmentInput } from "./manifest.ts";

// Every mock event the TMS can emit. Each one is posted to Vercel Board as a
// message carrying this envelope in a "tms-event@1" data block.
export interface TmsEvent {
  id: string;
  type: EventType;
  shipmentId: string;
  occurredAt: string;
  source: string;
  data: Record<string, string | number>;
}

export interface Field {
  name: string;
  label: string;
  kind: "number" | "text" | "destination";
  value: string | number;
}

export const eventTypes = {
  "shipment.created": { summary: "Start dispatch preparation", fields: [] },
  "driver.accepted": { summary: "The offered driver accepts the load", fields: [] },
  "driver.declined": {
    summary: "The offered driver declines; a replacement is needed",
    fields: [],
  },
  "driver.delayed": {
    summary: "The driver reports a delay; ETA and cost are rechecked",
    fields: [
      { name: "delayMinutes", label: "Delay (min)", kind: "number", value: 120 },
      { name: "expenseDollars", label: "Extra cost ($)", kind: "number", value: 0 },
      {
        name: "expediteDollars",
        label: "Expedited total extra cost ($)",
        kind: "number",
        value: 140,
      },
      { name: "expediteMinutes", label: "Delay with expedite (min)", kind: "number", value: 35 },
      { name: "reason", label: "Reason", kind: "text", value: "Previous delivery running late" },
    ],
  },
  "inventory.shortage": {
    summary: "Warehouse stock drops below the ordered quantity",
    fields: [{ name: "onHand", label: "Units on hand", kind: "number", value: 400 }],
  },
  "pallet.updated": {
    summary: "The pallet configuration changes; capacity and cost are rechecked",
    fields: [{ name: "unitsPerPallet", label: "Units per pallet", kind: "number", value: 30 }],
  },
  "destination.changed": {
    summary: "The customer changes the delivery city",
    fields: [{ name: "destination", label: "New destination", kind: "destination", value: "" }],
  },
  "shipment.delivered": {
    summary: "Proof of delivery arrives; completion and invoicing follow",
    fields: [{ name: "damaged", label: "Damaged units", kind: "number", value: 0 }],
  },
  // Sent from the Messages page, not from the event table.
  "message.received": {
    summary: "A driver, the warehouse or the customer replies in their own words",
    fields: [],
  },
} satisfies Record<string, { summary: string; fields: Field[] }>;

export type EventType = keyof typeof eventTypes;
export const isEventType = (value: unknown): value is EventType =>
  typeof value === "string" && Object.hasOwn(eventTypes, value);

// JSON Schema registered on the board for the "tms-event@1" data block.
export const eventSchema = {
  type: "object",
  required: ["id", "type", "shipmentId", "occurredAt", "source", "data"],
  properties: {
    id: { type: "string" },
    // Board schema versions are immutable. Retired approvals remain part of
    // the v1 wire format, but isEventType excludes them from the simulator and watcher.
    type: {
      enum: [
        "shipment.created",
        "driver.accepted",
        "driver.declined",
        "driver.delayed",
        "inventory.shortage",
        "pallet.updated",
        "destination.changed",
        "shipment.delivered",
        "approval.granted",
        "approval.rejected",
      ],
    },
    shipmentId: { type: "string" },
    occurredAt: { type: "string" },
    source: { type: "string" },
    data: { type: "object" },
  },
};

// JSON Schema for the "tms-message@1" data block. The "tms-event@1" schema
// above cannot gain a new type, so a participant's message has its own schema.
export const messageSchema = {
  ...eventSchema,
  properties: { ...eventSchema.properties, type: { enum: ["message.received"] } },
};
export const parties = ["driver", "warehouse", "customer"] as const;
export type Party = (typeof parties)[number];
export const isParty = (value: unknown): value is Party =>
  typeof value === "string" && (parties as readonly string[]).includes(value);

const number = (value: unknown, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : fallback;
};
const text = (value: unknown, fallback: string) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : fallback;

export const platform = (s: ShipmentRow) =>
  s.platform ? restoreTripIds(JSON.parse(s.platform) as PlatformUpdate) : undefined;

export function eventDriver(s: ShipmentRow) {
  const update = platform(s);
  return update?.offer?.id ?? update?.assignment?.id ?? s.driver_id;
}

export function matchesDelay(
  data: TmsEvent["data"],
  snapshot: Pick<Workstream, "offer" | "assignment" | "dispatch" | "delivery">,
) {
  const driver = snapshot.offer ?? snapshot.assignment;
  return (
    !!driver &&
    !snapshot.delivery &&
    data.driverId === driver.id &&
    (data.offerId === undefined || data.offerId === driver.offerId) &&
    (data.dispatchId === undefined || data.dispatchId === snapshot.dispatch?.id)
  );
}

function quoteValue(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value.trim())))
    return;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

// Changes the TMS's own records the way the real-world event would, and
// returns the cleaned-up details that go into the event envelope.
export async function applyToTms(
  s: ShipmentRow,
  type: EventType,
  input: Record<string, unknown>,
): Promise<TmsEvent["data"]> {
  const sku = lines(s)[0]?.sku ?? "";
  const update = platform(s);
  switch (type) {
    case "driver.accepted":
    case "driver.declined": {
      const offer = update?.offer;
      if (
        update?.status !== "awaiting_response" ||
        !offer?.offerId ||
        input.driverId !== offer.id ||
        input.offerId !== offer.offerId
      )
        throw new Error("Missing or stale driver reply");
      return { driverId: offer.id, offerId: offer.offerId };
    }
    case "driver.delayed": {
      const driverId = eventDriver(s);
      const offerId = update?.offer?.offerId ?? update?.assignment?.offerId;
      const dispatchId = update?.dispatch?.id;
      if (
        !driverId ||
        update?.delivery ||
        (input.driverId !== undefined && input.driverId !== driverId) ||
        (input.offerId !== undefined && input.offerId !== (offerId ?? "")) ||
        (input.dispatchId !== undefined && input.dispatchId !== (dispatchId ?? ""))
      )
        throw new Error("Missing or stale driver for delay");
      const driver = await get<{ name: string }>("SELECT name FROM drivers WHERE id = ?", driverId);
      const dollars = quoteValue(input.expediteDollars);
      const minutes = quoteValue(input.expediteMinutes);
      const delayMinutes = number(input.delayMinutes, 120);
      await run(
        "UPDATE drivers SET status = ? WHERE id = ?",
        `Delayed ${delayMinutes} min`,
        driverId,
      );
      return {
        delayMinutes,
        driverId,
        ...(dispatchId ? { dispatchId } : offerId ? { offerId } : {}),
        ...(dollars !== undefined &&
        dollars <= 1000000 &&
        minutes !== undefined &&
        minutes <= 100000
          ? { expediteCents: dollars * 100, expediteMinutes: minutes }
          : {}),
        expenseCents: number(input.expenseDollars, 0) * 100,
        reason: text(input.reason, "Previous delivery running late"),
        driver: driver?.name ?? "",
      };
    }
    case "inventory.shortage": {
      const onHand = number(input.onHand, 400);
      await run("UPDATE inventory SET on_hand = ? WHERE sku = ?", onHand, sku);
      return { sku, onHand };
    }
    case "pallet.updated": {
      const unitsPerPallet = Math.max(1, number(input.unitsPerPallet, 30));
      await run("UPDATE inventory SET units_per_pallet = ? WHERE sku = ?", unitsPerPallet, sku);
      return { sku, unitsPerPallet };
    }
    case "destination.changed": {
      const destination = text(input.destination, "");
      if (!(await lane(s.origin, destination)))
        throw new Error("No lane from " + s.origin + " to that destination");
      await run("UPDATE shipments SET destination = ? WHERE id = ?", destination, s.id);
      return { from: s.destination, destination };
    }
    case "shipment.delivered": {
      const dispatchId = update?.dispatch?.id;
      if (!dispatchId || update?.delivery || input.dispatchId !== dispatchId)
        throw new Error("Missing or stale dispatch for delivery");
      return { dispatchId, proof: "POD-" + s.id, damaged: number(input.damaged, 0) };
    }
    case "message.received": {
      const body = typeof input.text === "string" ? input.text.trim().slice(0, 1000) : "";
      if (!isParty(input.party) || !body) throw new Error("Expected a sender and a message");
      if (input.party !== "driver") return { party: input.party, text: body };
      // A driver's text belongs to whoever holds the offer or the load right now.
      const driver = update?.offer ?? update?.assignment;
      const contactId = driver?.id;
      if (!contactId) throw new Error("No driver has been offered this shipment yet");
      const data: TmsEvent["data"] = { party: input.party, contactId, text: body };
      if (update?.dispatch) data.dispatchId = update.dispatch.id;
      else if (driver?.offerId) data.offerId = driver.offerId;
      else throw new Error("Missing driver message identity");
      if (
        update?.delivery ||
        (input.contactId !== undefined && input.contactId !== contactId) ||
        (input.offerId !== undefined && input.offerId !== data.offerId) ||
        (input.dispatchId !== undefined && input.dispatchId !== data.dispatchId)
      )
        throw new Error("Missing or stale driver message identity");
      return data;
    }
    default:
      return {};
  }
}

export function describeEvent(event: TmsEvent) {
  const details = Object.entries(event.data)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
  return `${event.type} · ${event.shipmentId}${details ? " · " + details : ""}`;
}

// Translates a TMS event into the command the worker accepts for a running
// workstream. "shipment.created" is not handled here because it starts a
// workstream instead of updating one.
export async function toCommand(event: TmsEvent, w: Workstream): Promise<ShipmentEvent> {
  const { data } = event;
  switch (event.type) {
    case "driver.accepted":
    case "driver.declined":
      if (!w.offer?.offerId || data.offerId !== w.offer.offerId || data.driverId !== w.offer.id)
        throw new Error("Missing or stale driver reply");
      return {
        type: "driver",
        offerId: w.offer.offerId,
        sourceEventId: event.id,
        driverId: w.offer.id,
        accepted: event.type === "driver.accepted",
      };
    case "driver.delayed": {
      if (!matchesDelay(data, w)) throw new Error("Missing or stale driver for delay");
      const expenseCents = quoteValue(data.expediteCents);
      const delayMinutes = quoteValue(data.expediteMinutes);
      return {
        type: "disruption",
        reason: String(data.reason),
        driverDelay: true,
        sourceEventId: event.id,
        expedited:
          expenseCents !== undefined && delayMinutes !== undefined
            ? { expenseCents, delayMinutes }
            : undefined,
        delayMinutes: Number(data.delayMinutes),
        expenseCents: Number(data.expenseCents),
      };
    }
    case "inventory.shortage":
    case "pallet.updated":
    case "destination.changed": {
      const s = await shipment(event.shipmentId);
      if (!s) throw new Error("Unknown shipment");
      return {
        type: "revise",
        sourceEventId: event.id,
        manifest: (await shipmentInput(s)).manifest,
      };
    }
    case "shipment.delivered":
      if (!w.dispatch?.id || w.delivery || data.dispatchId !== w.dispatch.id)
        throw new Error("Missing or stale dispatch for delivery");
      return {
        type: "deliver",
        dispatchId: w.dispatch.id,
        sourceEventId: event.id,
        proof: String(data.proof),
        received: w.manifest.items.map((item, index) => ({
          sku: item.sku,
          quantity: item.quantity,
          damaged: index === 0 ? Math.min(item.quantity, Number(data.damaged)) : 0,
        })),
      };
    case "message.received":
      if (!isParty(data.party)) throw new Error("Unknown message sender");
      return {
        type: "message",
        sourceEventId: event.id,
        from: data.party,
        contactId: typeof data.contactId === "string" ? data.contactId : undefined,
        offerId: typeof data.offerId === "string" ? data.offerId : undefined,
        dispatchId: typeof data.dispatchId === "string" ? data.dispatchId : undefined,
        text: String(data.text),
      };
    default:
      throw new Error("Unsupported event " + event.type);
  }
}
