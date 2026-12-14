import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { bodyLimit } from "hono/body-limit";
import type { Workstream } from "@sleigh/workstreams";
import {
  addHistory,
  get,
  lines,
  reservedElsewhere,
  run,
  saveMessage,
  shipment,
  transaction,
} from "./db.ts";
import type { Stock } from "./db.ts";
import { shipmentInput } from "./manifest.ts";
import { money } from "./format.ts";

// The body the worker posts after each state change (see apps/worker/src/tms.ts).
export interface PlatformUpdate {
  sequence: number;
  status: Workstream["status"];
  dispatching: boolean;
  plan?: Workstream["plan"];
  offer?: Workstream["offer"];
  assignment?: Workstream["assignment"];
  financials?: Workstream["financials"];
  dispatch?: Workstream["dispatch"];
  delivery?: Workstream["delivery"];
  exception?: Workstream["exceptions"][number];
  // Texts the platform wants delivered to a driver, the warehouse or the customer.
  messages?: NonNullable<Workstream["messages"]>;
}

interface Receipt {
  status: string;
  key: string;
  applied_at: number | null;
  expired: number;
}

const statusLabel: Record<Workstream["status"], string> = {
  running: "Planning",
  needs_input: "On hold",
  awaiting_response: "Awaiting driver",
  awaiting_approval: "Awaiting approval",
  in_transit: "In transit",
  closed: "Delivered",
  failed: "Platform error",
};

function describe(update: PlatformUpdate) {
  const parts = [statusLabel[update.status]];
  if (update.plan)
    parts.push(
      `plan ${update.plan.pallets} pallets, ${Math.round(update.plan.weightLb).toLocaleString()} lb`,
    );
  if (update.financials)
    parts.push(
      `cost ${money(update.financials.totalCostCents)}, margin ${update.financials.marginPct.toFixed(1)}%`,
    );
  if (update.status === "awaiting_response" && update.offer)
    parts.push(`offer sent to ${update.offer.name}`);
  if (update.exception && ["needs_input", "awaiting_approval"].includes(update.exception.status))
    parts.push(update.exception.reason);
  if (update.dispatching) parts.push("dispatch requested");
  return parts.join(" · ");
}

// Called inside BEGIN IMMEDIATE. A status update that carries an existing
// reservation is not a new claim, even if inventory has since been adjusted.
async function canReserve(id: string, update: PlatformUpdate) {
  const requested = update.plan?.reserved;
  if (update.delivery || !requested || JSON.stringify(requested) === (await shipment(id))!.reserved)
    return true;
  const seen = new Set<string>();
  for (const { sku, quantity } of requested) {
    if (seen.has(sku) || !Number.isSafeInteger(quantity) || quantity < 1) return false;
    seen.add(sku);
    const stock = await get<Stock>("SELECT * FROM inventory WHERE sku = ?", sku);
    if (!stock || quantity > stock.on_hand - (await reservedElsewhere(sku, id))) return false;
  }
  return true;
}

// Applies one platform update to the shipment record. Runs inside a
// transaction together with the idempotency-key insert.
async function apply(id: string, { messages, ...update }: PlatformUpdate) {
  const s = (await shipment(id))!;
  // Every update repeats the recent texts. Only the new ones are stored.
  for (const m of Array.isArray(messages) ? messages : []) {
    if (typeof m?.id !== "string" || typeof m.text !== "string" || m.direction !== "outbound")
      continue;
    if (!["driver", "warehouse", "customer"].includes(m.party)) continue;
    await saveMessage({
      id: m.id,
      shipment_id: id,
      party: m.party,
      contact_id: typeof m.contactId === "string" ? m.contactId : null,
      direction: "outbound",
      purpose: String(m.purpose),
      text: m.text.slice(0, 1000),
      at: Number.isSafeInteger(m.at) ? m.at : Date.now(),
    });
  }
  await run(
    "UPDATE shipments SET status = ?, platform = ?, reserved = ?, updated_at = ? WHERE id = ?",
    statusLabel[update.status] ?? update.status,
    JSON.stringify(update),
    update.delivery || !update.plan?.reserved ? null : JSON.stringify(update.plan.reserved),
    Date.now(),
    id,
  );
  await addHistory(id, "operations platform", describe(update));
  const driver = update.assignment;
  if (driver && driver.id !== s.driver_id) {
    await run("UPDATE shipments SET driver_id = ? WHERE id = ?", driver.id, id);
    const previous = await get<{ name: string }>(
      "SELECT name FROM drivers WHERE id = ?",
      s.driver_id,
    );
    await addHistory(
      id,
      "operations platform",
      previous
        ? `Driver reassigned from ${previous.name} to ${driver.name}`
        : `Driver assigned: ${driver.name}`,
    );
  }
  if (update.delivery && !JSON.parse(s.platform ?? "{}").delivery) {
    for (const line of lines(s)) {
      const stock = await get<Stock>("SELECT * FROM inventory WHERE sku = ?", line.sku);
      if (stock)
        await run(
          "UPDATE inventory SET on_hand = ? WHERE sku = ?",
          Math.max(0, stock.on_hand - line.quantity),
          line.sku,
        );
    }
    await addHistory(
      id,
      "operations platform",
      `Delivery reconciled · invoice ${money(update.delivery.invoiceCents)}`,
    );
  }
}

export function gateway(token: string) {
  const app = new Hono();
  app.use("*", bearerAuth({ token }));
  app.use("*", bodyLimit({ maxSize: 512 * 1024 }));

  app.get("/shipments/:id", async (c) => {
    const s = await shipment(c.req.param("id"));
    return s ? c.json(await shipmentInput(s)) : c.json({ error: "Unknown shipment" }, 404);
  });

  app.post("/shipments/:id/events", async (c) => {
    const id = c.req.param("id");
    const key = c.req.header("Idempotency-Key");
    const update = (await c.req.json().catch(() => null)) as PlatformUpdate | null;
    if (!key || !update || typeof update.status !== "string")
      return c.json({ error: "Invalid update" }, 400);
    const { sequence } = update;
    if (!Number.isSafeInteger(sequence) || sequence < 1)
      return c.json({ error: "Expected a positive integer sequence" }, 400);
    if (!(await shipment(id))) return c.json({ error: "Unknown shipment" }, 404);
    // The key lookup, the ordering check, the dispatch deadline check and the
    // write happen in one transaction. A retried request is answered from its
    // stored receipt, and a late request with a new key cannot undo a newer update.
    const receipt = await transaction(async () => {
      const seen = await get<Receipt>("SELECT * FROM gateway WHERE key = ?", key);
      if (seen) return seen.status === "stock_conflict" ? ("stock_conflict" as const) : seen;
      const highest =
        (
          await get<{ highest: number }>(
            "SELECT highest FROM gateway_sequence WHERE shipment_id = ?",
            id,
          )
        )?.highest ?? 0;
      if (sequence <= highest) return "stale" as const;
      const now = Date.now();
      if (!(await canReserve(id, update))) {
        // Preserve the refusal for lost responses, even after a restock.
        await run(
          "INSERT INTO gateway VALUES (?, ?, ?, 'stock_conflict', 0, NULL, 0)",
          key,
          id,
          now,
        );
        return "stock_conflict" as const;
      }
      const expired = update.dispatching && now > (update.dispatch?.validUntil ?? 0);
      await run(
        "INSERT INTO gateway VALUES (?, ?, ?, ?, ?, ?, ?)",
        key,
        id,
        now,
        update.status,
        update.dispatching ? 1 : 0,
        expired ? null : now,
        expired ? 1 : 0,
      );
      if (expired)
        await addHistory(
          id,
          "operations platform",
          "Dispatch request arrived after its deadline and was refused",
        );
      else {
        await apply(id, update);
        await run(
          "INSERT INTO gateway_sequence VALUES (?, ?) ON CONFLICT (shipment_id) DO UPDATE SET highest = excluded.highest",
          id,
          sequence,
        );
      }
      return { key, applied_at: expired ? null : now, expired: expired ? 1 : 0 };
    });
    if (receipt === "stock_conflict") return c.json({ code: "insufficient_stock" }, 409);
    if (receipt === "stale") return c.json({ error: "A newer update was already applied" }, 409);
    if (receipt.expired) return c.json({ error: "Dispatch deadline passed" }, 410);
    return c.json({ applied: true, appliedAt: receipt.applied_at });
  });

  // Lets the worker find out what happened to a dispatch whose response it lost.
  app.get("/shipments/:id/events/:key", async (c) => {
    const receipt = await get<Receipt>(
      "SELECT * FROM gateway WHERE key = ? AND shipment_id = ?",
      c.req.param("key"),
      c.req.param("id"),
    );
    if (!receipt) return c.json({ error: "Unknown key" }, 404);
    if (receipt.status === "stock_conflict") return c.json({ code: "insufficient_stock" }, 409);
    if (receipt.expired) return c.json({ error: "Dispatch deadline passed" }, 410);
    return c.json({ applied: true, appliedAt: receipt.applied_at });
  });

  return app;
}
