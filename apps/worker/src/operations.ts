import type { Driver, Financials, Manifest, Workstream } from "@sleigh/workstreams";
import type { Collaboration, Operation } from "./collaboration.ts";
import { finish, record } from "./timeline.ts";

const minute = 60_000;
const timestamp = (value?: string) => Date.parse(value ?? "");
export const travel = (miles: number, mph: number) => Math.ceil((60 * miles) / mph);

export function intake(w: Workstream) {
  const m = w.manifest;
  const stops = [m.pickup, m.destination];
  const missing = m.requiredDocuments.filter((doc) => !m.documents.includes(doc));
  const issues: string[] = [];
  function check(index: number, ok: boolean, problem: string) {
    record(w, 1, index, ok ? "Verified" : problem, ok ? "completed" : "blocked");
    if (!ok) issues.push(problem);
  }
  record(w, 1, 0, w.shipmentId);
  check(
    1,
    stops.every((stop) => stop.verified && stop.address.length > 0) &&
      m.pickup.address !== m.destination.address,
    "Verify distinct pickup and destination addresses",
  );
  check(
    2,
    Boolean(m.customer && m.requirementsVerified && m.items.length),
    "Provide customer, freight and verified requirements",
  );
  check(3, !missing.length, "Missing documentation: " + missing.join(", "));
  check(
    4,
    stops.every(
      (stop) => timestamp(stop.from) < timestamp(stop.to) && timestamp(stop.to) > Date.now(),
    ) && timestamp(m.pickup.from) < timestamp(m.destination.to),
    "Correct expired or invalid appointment windows",
  );
  record(w, 1, 5, "Unique TMS shipment ID");
  record(w, 1, 6, issues.join(". ") || "No missing information");
  return issues;
}

export function freight(m: Manifest) {
  let pallets = 0,
    weightLb = 0,
    volumeFt3 = 0;
  for (const item of m.items) {
    const count = Math.ceil(item.quantity / item.unitsPerPallet);
    pallets += count;
    weightLb += item.unitWeightLb * item.quantity + count * item.palletWeightLb;
    volumeFt3 += (count * item.lengthIn * item.widthIn * item.heightIn) / 1728;
  }
  return { pallets, weightLb, volumeFt3 };
}

export function fits(
  driver: Driver,
  load: ReturnType<typeof freight>,
  trailer: Manifest["trailer"],
) {
  return (
    driver.trailer === trailer &&
    driver.capacityLb >= load.weightLb &&
    driver.capacityFt3 >= load.volumeFt3 &&
    driver.palletSlots >= load.pallets
  );
}

export function schedule(m: Manifest, distanceMiles: number, delayMinutes: number, now: number) {
  const travelMinutes = travel(m.routeMiles, m.averageMph);
  const pickupAt = Math.max(
    timestamp(m.pickup.from),
    now + travel(distanceMiles, m.averageMph) * minute,
  );
  const eta = Math.max(
    timestamp(m.destination.from),
    pickupAt + (m.loadingMinutes + travelMinutes + delayMinutes) * minute,
  );
  const feasible = pickupAt <= timestamp(m.pickup.to) && eta <= timestamp(m.destination.to);
  const dutyMinutes = Math.ceil((eta - now) / minute) + m.unloadingMinutes;
  return { pickupAt, eta, travelMinutes, feasible, dutyMinutes };
}

export function eligible(w: Workstream, now: number) {
  const m = w.manifest;
  const load = freight(m);
  return m.drivers
    .filter((d) => {
      const s = schedule(m, d.distanceMiles, w.delayMinutes, now);
      return (
        d.available &&
        !w.declined.includes(d.id) &&
        fits(d, load, m.trailer) &&
        s.feasible &&
        d.remainingMinutes >= s.dutyMinutes
      );
    })
    .sort((a, b) => a.distanceMiles - b.distanceMiles || a.payCents - b.payCents);
}

// Even if no driver currently qualifies, include the approach to pickup when
// testing physical feasibility. Phase 4 handles availability and duty holds.
function planningDistance(w: Workstream, preferred?: Driver) {
  if (preferred) return preferred.distanceMiles;
  const load = freight(w.manifest);
  const compatible = w.manifest.drivers.filter((d) => fits(d, load, w.manifest.trailer));
  return compatible.length ? Math.min(...compatible.map((d) => d.distanceMiles)) : 0;
}

export function reservationFeasible(w: Workstream) {
  const preferred = w.manifest.drivers.find((d) => d.id === w.plan?.candidates[0]);
  return schedule(w.manifest, planningDistance(w, preferred), w.delayMinutes, Date.now()).feasible;
}

export async function plan(operation: Operation, team: Collaboration) {
  const { w } = operation;
  const m = w.manifest;
  const now = Date.now();
  const load = freight(m);
  const candidates = eligible(w, now);
  const { pickupAt, eta, travelMinutes, feasible } = schedule(
    m,
    planningDistance(w, candidates[0]),
    w.delayMinutes,
    now,
  );
  const reserved = m.items.map(({ sku, quantity }) => ({ sku, quantity }));
  const check = (ok: boolean, result: string, issue: string) => ({
    ok,
    result: ok ? result : issue,
  });
  const measured = (result: string) => ({ ok: true, result });
  const jobs = {
    inventory: () => [
      check(m.warehouseAvailable, "Warehouse available", "Warehouse unavailable"),
      check(
        m.warehouseAvailable && m.items.every((i) => i.quantity <= i.available),
        reserved.length + " SKUs reserved",
        "Insufficient available stock",
      ),
    ],
    freight: () => [
      measured(load.pallets + " pallets"),
      measured(load.volumeFt3.toFixed(2) + " ft³"),
      measured(load.weightLb.toFixed(2) + " lb"),
    ],
    equipment: () => [
      measured(m.trailer),
      check(
        m.drivers.some((d) => fits(d, load, m.trailer)),
        "Load fits",
        "No compatible trailer with capacity",
      ),
    ],
    routing: () => [measured(m.routeMiles + " mi"), measured(travelMinutes + " min")],
    scheduling: () => [
      check(m.pickup.available, "Pickup confirmed", "Pickup unavailable"),
      check(m.destination.available, "Destination confirmed", "Destination unavailable"),
      check(feasible, new Date(eta).toISOString(), "Appointment windows unreachable"),
    ],
  };
  const reports = Object.entries(jobs).map(([agent, run]) => ({ agent, findings: run() }));
  const ids = await Promise.all(
    reports.map(({ agent, findings }) =>
      team.publish(operation, 2, agent, JSON.stringify(findings)),
    ),
  );
  // Verify the published evidence before acting on this attempt's calculations.
  await team.collect(w, ids);
  const findings = reports.flatMap((report) => report.findings);
  findings.forEach(({ ok, result }, i) => record(w, 2, i, result, ok ? "completed" : "blocked"));
  const errors = findings.filter((f) => !f.ok).map((f) => f.result);
  if (!errors.length)
    w.plan = {
      ...load,
      reserved,
      trailer: m.trailer,
      routeMiles: m.routeMiles,
      travelMinutes,
      pickupAt,
      eta,
      candidates: candidates.map((d) => d.id),
    };
  return errors;
}

export function estimate(w: Workstream, driver: Driver, extraCents = w.expenseCents): Financials {
  const m = w.manifest;
  const fuelCents = Math.round(
    ((m.routeMiles + driver.distanceMiles) * m.fuelCentsPerGallon) / m.mpg,
  );
  const handlingCents = m.loadingCents + m.unloadingCents;
  const totalCostCents =
    fuelCents + driver.payCents + m.tollsCents + handlingCents + m.accessorialCents + extraCents;
  const grossProfitCents = m.revenueCents - totalCostCents;
  return {
    revenueCents: m.revenueCents,
    fuelCents,
    driverCents: driver.payCents,
    tollsCents: m.tollsCents,
    handlingCents,
    accessorialCents: m.accessorialCents,
    extraCents,
    deadheadMiles: driver.distanceMiles,
    totalCostCents,
    grossProfitCents,
    marginPct: (100 * grossProfitCents) / m.revenueCents,
  };
}

export function analyze(w: Workstream, driver: Driver) {
  const f = (w.financials = estimate(w, driver));
  [
    f.fuelCents,
    f.driverCents,
    f.tollsCents,
    f.deadheadMiles,
    f.handlingCents,
    f.accessorialCents,
    f.grossProfitCents,
    f.marginPct.toFixed(2) + "% vs " + w.policy.minimumMarginPct + "%",
  ].forEach((value, i) => record(w, 3, i, String(value)));
  finish(w, 3, "financials");
}

export function dispatchChecks(w: Workstream, now: number) {
  const m = w.manifest;
  const p = w.plan!;
  const d = w.assignment!;
  const s = schedule(m, d.distanceMiles, w.delayMinutes, now);
  p.pickupAt = s.pickupAt;
  p.eta = s.eta;
  const checks = [
    m.warehouseAvailable &&
      m.items.every((i) =>
        p.reserved.some(
          (r) => r.sku === i.sku && r.quantity === i.quantity && r.quantity <= i.available,
        ),
      ),
    p.pallets > 0 && p.weightLb > 0 && p.volumeFt3 > 0,
    fits(d, p, m.trailer),
    d.available && !w.declined.includes(d.id) && d.remainingMinutes >= s.dutyMinutes,
    s.feasible && m.pickup.available && m.destination.available,
    w.financials!.marginPct >= w.policy.minimumMarginPct,
    m.requiredDocuments.every((doc) => m.documents.includes(doc)),
  ];
  checks.forEach((ok, i) =>
    record(w, 5, i, ok ? "Verified" : "Failed", ok ? "completed" : "blocked"),
  );
  const dutyEndsAt = now + d.remainingMinutes * minute;
  const latestArrival = Math.min(
    timestamp(m.destination.to),
    dutyEndsAt - m.unloadingMinutes * minute,
  );
  const latestPickup = Math.min(
    timestamp(m.pickup.to),
    latestArrival - (m.loadingMinutes + s.travelMinutes + w.delayMinutes) * minute,
  );
  const validUntil = latestPickup - travel(d.distanceMiles, m.averageMph) * minute;
  return { checks, dutyEndsAt, validUntil };
}

// The gateway's original timestamp remains available for audit. Only the
// schedule uses the normalized or operator-verified time, never a new duty budget.
export function scheduleDispatch(w: Workstream, start: number) {
  const { pickupAt, eta } = schedule(
    w.manifest,
    w.assignment!.distanceMiles,
    w.delayMinutes,
    start,
  );
  w.dispatch!.scheduleStartAt = start;
  Object.assign(w.plan!, { pickupAt, eta });
  w.phases[5].startedAt = start;
}
