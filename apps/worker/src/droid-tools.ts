import { z } from "zod";
import type { Driver, Exception, Resolution, Workstream } from "@sleigh/workstreams";
import { exceedsDuty, projection, resolutions } from "./exceptions.ts";
import { eligible, estimate, fits, freight, schedule, travel } from "./operations.ts";

export const toolInstructions = [
  'Use {"tool":"inventory"} or {"tool":"drivers"} to list anonymized rows. Pass "offset" equal to nextOffset for another page.',
  'Use {"tool":"freight"} or {"tool":"routing"} for the load and lane.',
  'Use {"tool":"equipment"}, {"tool":"schedule"} or {"tool":"cost"} with optional "driver" (zero-based slot from drivers, not a proposal ID). Defaults to the active driver or first candidate.',
  'Use {"tool":"what_if","driver":0,"delayMinutes":15,"expenseCents":500} for a hypothetical incident. These numbers replace the pending incident for simulation only.',
  'Use {"tool":"propose","driver":0} to propose any eligible first offer or replacement, including drivers outside the shortlist. For a pending exception you can also propose {"tool":"propose","strategy":"keep"} or {"tool":"propose","strategy":"expedite"} if quoted.',
  "Only propose returns an actionable ID. Never supply prices, times or other terms to propose. Tools do not authorize or execute actions. Time in epoch milliseconds, money in cents.",
].join("\n");

const slot = z.int().min(0).max(99);
export const toolRequest = z.union([
  z.strictObject({ tool: z.enum(["inventory", "drivers"]), offset: slot.optional() }),
  z.strictObject({ tool: z.enum(["freight", "routing"]) }),
  z.strictObject({ tool: z.enum(["equipment", "schedule", "cost"]), driver: slot.optional() }),
  z.strictObject({
    tool: z.literal("what_if"),
    driver: slot.optional(),
    delayMinutes: z.int().min(0).max(100_000),
    expenseCents: z.int().min(0).max(100_000_000),
  }),
  z.strictObject({ tool: z.literal("propose"), driver: slot }),
  z.strictObject({ tool: z.literal("propose"), strategy: z.enum(["keep", "expedite"]) }),
]);

// Only result can be sent to a Droid. Private names and IDs stay in the
// worker-owned action alongside it, and are never accepted as tool arguments.
interface ToolOutput {
  result: unknown;
  offer?: { id: string; driverId: string; label: string };
  resolution?: Resolution;
}

function propose(
  w: Workstream,
  item: Exception | undefined,
  request: Extract<z.infer<typeof toolRequest>, { tool: "propose" }>,
  now: number,
): ToolOutput {
  const driver = "driver" in request ? w.manifest.drivers[request.driver] : undefined;
  if (!item) {
    if (
      !driver ||
      !w.plan ||
      w.offer ||
      w.assignment ||
      w.dispatch ||
      w.delivery ||
      !eligible(w, now).includes(driver)
    )
      throw new Error("No eligible first offer for this slot");
    const index = w.plan.candidates.indexOf(driver.id);
    // Waiting for an appointment can shrink the remaining duty requirement.
    // Keep initial shortlist IDs stable and use a distinct namespace for late arrivals.
    const id = index < 0 ? "eligible_" + w.manifest.drivers.indexOf(driver) : "offer_" + index;
    return {
      offer: { id, driverId: driver.id, label: "Offer to " + driver.name },
      result: {
        id,
        timing: schedule(w.manifest, driver.distanceMiles, w.delayMinutes, now),
        financials: estimate(w, driver),
      },
    };
  }
  if (item.status !== "awaiting_approval" || item.id !== w.exceptions.at(-1)?.id || w.delivery)
    throw new Error("No open resolution for this inquiry");
  const option = resolutions(w, item, now).find((o) =>
    "driver" in request ? !!driver && o.replacementId === driver.id : o.id === request.strategy,
  );
  if (!option) throw new Error("No feasible resolution for this request");
  const { label: _label, replacementId: _private, ...result } = option;
  return { result, resolution: option };
}

function timing(w: Workstream, driver: Driver, delay: number, now: number, reportedAt: number) {
  const m = w.manifest;
  if (!m.pickup.from || !m.destination.from || !m.pickup.to || !m.destination.to)
    throw new Error("Missing appointment times");
  if (!w.dispatch) {
    const s = schedule(m, driver.distanceMiles, w.delayMinutes + delay, now);
    return { ...s, dutyExceeded: s.dutyMinutes > driver.remainingMinutes };
  }
  if (w.assignment?.id !== driver.id)
    throw new Error("Reassignment in transit requires a revised trip");
  const projected = projection(w, delay, reportedAt);
  if (!projected) throw new Error("No active plan");
  const eta = Math.max(now, projected.eta);
  return {
    pickupAt: projected.pickupAt,
    eta,
    feasible: eta <= Date.parse(m.destination.to),
    dutyEndsAt: w.dispatch.dutyEndsAt,
    dutyExceeded: exceedsDuty(w, eta),
  };
}

function page<T>(rows: T[], offset = 0) {
  const end = offset + 10;
  return {
    total: rows.length,
    nextOffset: end < rows.length ? end : null,
    rows: rows.slice(offset, end),
  };
}

export function invokeDroidTool(
  w: Workstream,
  item: Exception | undefined,
  input: unknown,
): ToolOutput {
  const parsed = toolRequest.safeParse(input);
  if (!parsed.success) throw new Error("Invalid Droid tool request");
  const request = parsed.data;
  const now = Date.now();
  if (request.tool === "propose") return propose(w, item, request, now);

  // The proposed manifest for a revision describes the remaining leg.
  // Mirror the revision reset without applying it to the live shipment.
  if (item?.proposal.type === "revise") {
    w = {
      ...w,
      manifest: item.proposal.manifest,
      declined: [],
      assignment: undefined,
      offer: undefined,
      plan: undefined,
      dispatch: undefined,
      delayMinutes: w.dispatch ? 0 : w.delayMinutes,
    };
  }
  const m = w.manifest;
  const active = w.assignment ?? w.offer;
  switch (request.tool) {
    case "inventory":
      return {
        result: {
          warehouseAvailable: m.warehouseAvailable,
          ...page(
            m.items.map(({ quantity, available }, line) => ({
              line,
              quantity,
              available,
              shortage: Math.max(0, quantity - available),
            })),
            request.offset,
          ),
        },
      };
    case "routing":
      return {
        result: {
          routeMiles: m.routeMiles,
          averageMph: m.averageMph,
          travelMinutes: travel(m.routeMiles, m.averageMph),
          tollsCents: m.tollsCents,
          loadingMinutes: m.loadingMinutes,
          unloadingMinutes: m.unloadingMinutes,
        },
      };
    case "freight":
      return { result: freight(m) };
    case "drivers": {
      const qualified = new Set(eligible(w, now));
      const load = freight(m);
      return {
        result: page(
          m.drivers.map((d, slot) => ({
            slot,
            current: d.id === active?.id,
            available: d.available,
            compatible: fits(d, load, m.trailer),
            eligible: !w.dispatch && qualified.has(d),
            distanceMiles: d.distanceMiles,
            remainingMinutes: d.remainingMinutes,
            payCents: d.id === active?.id ? active.payCents : d.payCents,
          })),
          request.offset,
        ),
      };
    }
  }
  const selected =
    request.driver === undefined ? (active ?? eligible(w, now)[0]) : m.drivers[request.driver];
  if (!selected) throw new Error("Driver slot unavailable");
  const driver = selected.id === active?.id ? active : selected;
  if (request.tool === "equipment") {
    const { trailer, capacityLb, capacityFt3, palletSlots } = driver;
    return {
      result: {
        required: m.trailer,
        trailer,
        capacityLb,
        capacityFt3,
        palletSlots,
        fits: fits(driver, freight(m), m.trailer),
      },
    };
  }
  const incident =
    item?.proposal.type === "disruption" && (!item.proposal.driverDelay || driver === active)
      ? item
      : undefined;
  const change = request.tool === "what_if" ? request : incident;
  const financials = estimate(w, driver, w.expenseCents + (change?.expenseCents ?? 0));
  if (request.tool === "cost") return { result: financials };
  const scheduleResult = timing(
    w,
    driver,
    change?.delayMinutes ?? 0,
    now,
    incident?.createdAt ?? now,
  );
  if (request.tool === "schedule") return { result: scheduleResult };
  return { result: { hypothetical: true, timing: scheduleResult, financials } };
}
