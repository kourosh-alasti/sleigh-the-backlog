import { randomUUID } from "node:crypto";
import type { Exception, PhaseId, Proposal, Workstream } from "@sleigh/workstreams";
import type { Collaboration, Operation } from "./collaboration.ts";
import { estimate, schedule } from "./operations.ts";

function projection(w: Workstream, delayMinutes: number, now: number) {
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

function exceedsDuty(w: Workstream, eta?: number) {
  if (!w.dispatch || eta === undefined) return false;
  const deadline = w.dispatch.dutyEndsAt ?? w.dispatch.at + w.assignment!.remainingMinutes * 60_000;
  return eta + w.manifest.unloadingMinutes * 60_000 > deadline;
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
  if (proposal.type === "disruption") {
    if (delayMinutes > p.maxDelayMinutes) rules.push("Delay above policy");
    if (expenseCents > p.maxExpenseCents) rules.push("Additional expense above policy");
    if (needsDriver) rules.push("Driver duty exceeded. Replan or reassign");
    if (projectedEta !== undefined && projectedEta > Date.parse(w.manifest.destination.to!))
      rules.push("Delivery window at risk");
    const driver = w.assignment ?? w.offer;
    if (driver && estimate(w, driver, w.expenseCents + expenseCents).marginPct < p.minimumMarginPct)
      rules.push("Margin below policy");
  }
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
  w.exceptions.push(item);
  if (status !== "resolved") {
    w.status = status;
    w.phases[phase - 1].status = status;
  } else item.resolvedAt = Date.now();
  return item;
}

export async function notify(operation: Operation, team: Collaboration, item: Exception) {
  const { w } = operation;
  const text = [
    item.reason,
    item.status,
    ...item.rules,
    `Change: ${item.expenseCents} cents, ${item.delayMinutes} min`,
  ].join(" · ");
  await team.publish(operation, item.phase, "exceptions", text);
  await team.update(
    w,
    item.phase,
    JSON.stringify({
      exception: item.proposal.type,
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
