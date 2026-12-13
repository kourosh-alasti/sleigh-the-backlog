import { randomUUID } from "node:crypto";
import type { Exception, PhaseId, Proposal, Workstream } from "@sleigh/workstreams";
import type { Collaboration } from "./collaboration.ts";
import { estimate } from "./operations.ts";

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
  if (proposal.type === "disruption") {
    if (delayMinutes > p.maxDelayMinutes) rules.push("Delay above policy");
    if (expenseCents > p.maxExpenseCents) rules.push("Additional expense above policy");
    if (w.plan && w.plan.eta + delayMinutes * 60000 > Date.parse(w.manifest.destination.to!))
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
    proposal.type === "correction"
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
    rules,
    status,
    createdAt: Date.now(),
    alternatives:
      proposal.type === "disruption"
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

export async function notify(w: Workstream, team: Collaboration, item: Exception) {
  const text = [
    item.reason,
    item.status,
    ...item.rules,
    `Change: ${item.expenseCents} cents, ${item.delayMinutes} min`,
  ].join(" · ");
  await team.publish(w, item.phase, "exceptions", text);
  await team.update(
    w,
    item.phase,
    JSON.stringify({
      exception: item.proposal.type,
      status: item.status,
      delayMinutes: item.delayMinutes,
      expenseCents: item.expenseCents,
      rules: item.rules,
    }),
  );
}

export function applyDisruption(w: Workstream, item: Exception) {
  w.delayMinutes += item.delayMinutes;
  w.expenseCents += item.expenseCents;
  if (w.plan) w.plan.eta += item.delayMinutes * 60_000;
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
