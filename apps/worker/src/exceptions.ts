import { randomUUID } from "node:crypto";
import type { Exception, PhaseId, Proposal, Resolution, Workstream } from "@sleigh/workstreams";
import type { Collaboration, Operation } from "./collaboration.ts";
import { eligible, estimate, schedule } from "./operations.ts";

export function projection(w: Workstream, delayMinutes: number, now: number) {
  if (!w.plan) return;
  const m = w.manifest;
  if (!w.dispatch) {
    const driver = w.assignment ?? w.offer ?? m.drivers.find((d) => d.id === w.plan!.candidates[0]);
    return schedule(m, driver?.distanceMiles ?? 0, w.delayMinutes + delayMinutes, now);
  }
  // Pickup is fixed after dispatch. Preserve any remaining wait before the
  // destination opens, and never project an arrival before the report.
  const physicalArrival =
    w.plan.pickupAt + (m.loadingMinutes + w.plan.travelMinutes + w.delayMinutes) * 60_000;
  const arrival = Math.max(
    physicalArrival,
    now,
    w.plan.eta > Date.parse(m.destination.from!) ? w.plan.eta : 0,
  );
  return {
    pickupAt: w.plan.pickupAt,
    eta: Math.max(Date.parse(m.destination.from!), arrival + delayMinutes * 60_000),
  };
}

export function exceedsDuty(w: Workstream, eta?: number) {
  if (!w.dispatch || eta === undefined) return false;
  const deadline = w.dispatch.dutyEndsAt ?? w.dispatch.at + w.assignment!.remainingMinutes * 60_000;
  return eta + w.manifest.unloadingMinutes * 60_000 > deadline;
}

function disruptionRules(
  w: Workstream,
  delayMinutes: number,
  expenseCents: number,
  projectedEta?: number,
) {
  const rules = [];
  const p = w.policy;
  const needsDriver = exceedsDuty(w, projectedEta);
  if (delayMinutes > p.maxDelayMinutes) rules.push("Delay above policy");
  if (expenseCents > p.maxExpenseCents) rules.push("Additional expense above policy");
  if (needsDriver) rules.push("Driver duty exceeded. Replan or reassign");
  if (projectedEta !== undefined && projectedEta > Date.parse(w.manifest.destination.to!))
    rules.push("Delivery window at risk");
  const driver = w.assignment ?? w.offer;
  if (driver && estimate(w, driver, w.expenseCents + expenseCents).marginPct < p.minimumMarginPct)
    rules.push("Margin below policy");
  return rules;
}

// A replacement avoids only a driver-specific incident. A route quote is
// the complete incremental expense and residual delay for this incident.
// Limit the initial shortlist, but evaluate the full fleet when a Droid
// proposes a driver or the worker rechecks an operator's selection.
export function resolutions(
  w: Workstream,
  item: Exception,
  now: number,
  replacementLimit = Infinity,
): Resolution[] {
  const driver = w.assignment ?? w.offer;
  const event = item.proposal;
  if (
    !driver ||
    !w.plan ||
    !w.financials ||
    (event.type !== "disruption" && event.type !== "dispatch")
  )
    return [];
  const options: Resolution[] = [];
  function current(id: string, label: string, delayMinutes: number, expenseCents: number) {
    if (!w.dispatch && event.type === "disruption") {
      const timing = schedule(
        w.manifest,
        driver!.distanceMiles,
        w.delayMinutes + delayMinutes,
        now,
      );
      if (!timing.feasible || timing.dutyMinutes > driver!.remainingMinutes) return;
    }
    const eta = Math.max(now, projection(w, delayMinutes, w.dispatch ? item.createdAt : now)!.eta);
    if (exceedsDuty(w, eta)) return;
    const f = estimate(w, driver!, w.expenseCents + expenseCents);
    options.push({
      id,
      label,
      delayMinutes,
      expenseCents,
      eta,
      additionalCostCents: expenseCents,
      marginPct: f.marginPct,
      rules:
        event.type === "dispatch"
          ? item.rules
          : disruptionRules(w, delayMinutes, expenseCents, eta),
    });
  }
  current(
    "keep",
    event.type === "dispatch" ? "Dispatch as planned" : "Keep current driver",
    item.delayMinutes,
    item.expenseCents,
  );
  if (
    event.type === "disruption" &&
    event.expedited &&
    event.expedited.delayMinutes < event.delayMinutes
  )
    current(
      "expedite",
      "Expedite alternative route",
      event.expedited.delayMinutes,
      event.expedited.expenseCents,
    );
  if (!w.dispatch && (event.type === "dispatch" || event.driverDelay)) {
    for (const d of eligible(w, now)
      .filter((d) => d.id !== driver.id)
      .slice(0, replacementLimit)) {
      const f = estimate(w, d);
      const additionalCostCents = f.totalCostCents - w.financials.totalCostCents;
      const rules = ["Requires driver confirmation"];
      if (w.assignment && w.policy.approveReassignment) rules.push("Release confirmed assignment");
      if (additionalCostCents > w.policy.maxExpenseCents)
        rules.push("Additional expense above policy");
      if (f.marginPct < w.policy.minimumMarginPct) rules.push("Margin below policy");
      options.push({
        id: "replace_" + w.manifest.drivers.indexOf(d),
        label: "Offer to " + d.name,
        replacementId: d.id,
        delayMinutes: 0,
        expenseCents: 0,
        additionalCostCents,
        eta: schedule(w.manifest, d.distanceMiles, w.delayMinutes, now).eta,
        marginPct: f.marginPct,
        rules,
      });
    }
  }
  return options;
}

export function assess(
  w: Workstream,
  phase: PhaseId,
  proposal: Proposal,
  reason: string,
  rules: string[] = [],
): Exception {
  const delayMinutes = proposal.type === "disruption" ? proposal.delayMinutes : 0;
  const expenseCents = proposal.type === "disruption" ? proposal.expenseCents : 0;
  const p = w.policy;
  const createdAt = Date.now();
  const projectedEta =
    proposal.type === "disruption" ? projection(w, delayMinutes, createdAt)?.eta : undefined;
  const needsDriver = exceedsDuty(w, projectedEta);
  if (proposal.type === "disruption")
    rules.push(...disruptionRules(w, delayMinutes, expenseCents, projectedEta));
  if (proposal.type === "revise") {
    if (proposal.manifest.revenueCents !== w.manifest.revenueCents && p.approveRateChange)
      rules.push("Customer rate change");
    if (w.assignment && p.approveReassignment) rules.push("Release confirmed assignment");
  }
  const status =
    proposal.type === "correction" || needsDriver
      ? "needs_input"
      : rules.length
        ? "awaiting_approval"
        : "resolved";
  const item: Exception = {
    id: randomUUID(),
    phase,
    proposal,
    reason,
    expenseCents,
    delayMinutes,
    projectedEta,
    rules,
    status,
    createdAt,
    alternatives: needsDriver
      ? ["Replan remaining trip", "Request a replacement driver"]
      : proposal.type === "disruption"
        ? ["Accept revised cost and ETA", "Decline change and keep current plan"]
        : proposal.type === "correction"
          ? ["Request corrected TMS data", "Replan with updated availability"]
          : ["Authorize proposal", "Reject and revise plan"],
  };
  if (status === "awaiting_approval") {
    const options = resolutions(w, item, createdAt, 8);
    if (options.length) item.resolutions = options;
    else if (proposal.type === "disruption" && (w.assignment || w.offer)) {
      item.status = "needs_input";
      item.rules.push("No feasible resolution. Replan shipment");
      item.alternatives = ["Replan with updated availability"];
    }
  }
  w.exceptions.push(item);
  if (item.status === "needs_input" || item.status === "awaiting_approval") {
    w.status = item.status;
    w.phases[phase - 1].status = item.status;
  } else item.resolvedAt = Date.now();
  return item;
}

export async function notify(operation: Operation, team: Collaboration, item: Exception) {
  const { w } = operation;
  const selected = item.resolutions?.find((o) => o.id === item.decision?.resolutionId);
  const text = [
    item.reason,
    item.status,
    selected?.label,
    ...(selected?.rules ?? item.rules),
    `Change: ${selected?.additionalCostCents ?? item.expenseCents} cents, ${item.delayMinutes} min`,
  ]
    .filter(Boolean)
    .join(" · ");
  await team.publish(operation, item.phase, "exceptions", text);
  await team.update(
    w,
    item.phase,
    JSON.stringify({
      exception: item.proposal.type,
      selected: item.decision?.resolutionId,
      reason: item.phase === 6 && item.proposal.type === "correction" ? item.reason : undefined,
      status: item.status,
      delayMinutes: item.delayMinutes,
      expenseCents: item.expenseCents,
      rules: item.rules,
    }),
  );
}

export function applyDisruption(w: Workstream, item: Exception) {
  const revised = projection(w, item.delayMinutes, item.createdAt);
  if (revised && w.plan) {
    // A delay runs from the report. Waiting for approval must not add it twice.
    if (item.decision && w.dispatch) revised.eta = Math.max(revised.eta, Date.now());
    if (item.decision && !w.dispatch)
      Object.assign(revised, projection(w, item.delayMinutes, Date.now()));
    item.projectedEta = revised.eta;
    if (exceedsDuty(w, revised.eta)) {
      item.rules.push("Driver duty exceeded. Replan or reassign");
      item.status = "needs_input";
      item.alternatives = ["Replan remaining trip", "Request a replacement driver"];
      delete item.resolvedAt;
      w.status = w.phases[item.phase - 1].status = "needs_input";
      return;
    }
    w.plan.eta = revised.eta;
    w.plan.pickupAt = revised.pickupAt;
  }
  w.delayMinutes += item.delayMinutes;
  w.expenseCents += item.expenseCents;
  const driver = w.assignment ?? w.offer;
  if (driver) w.financials = estimate(w, driver);
  w.activity.push({
    at: Date.now(),
    phase: item.phase,
    agent: "monitor",
    tool: "tms.updateETA",
    result: JSON.stringify({ eta: w.plan?.eta, extraCents: w.expenseCents }),
  });
}
