import { randomUUID } from "node:crypto";
import type { Action, Exception, Phase, PhaseId, Shipment, Workstream } from "@sleigh/workstreams";
import { Collaboration, reviewPrompt, type Operation } from "./collaboration.ts";
import {
  followUp,
  receive,
  sendConfirmed,
  sendDelivered,
  sendDispatched,
  sendEta,
  sendOffer,
  sendReleased,
  settle,
  type Waiting,
} from "./communication.ts";
import { applyDisruption, assess, notify, resolutions } from "./exceptions.ts";
import {
  intake,
  plan,
  eligible,
  analyze,
  dispatchChecks,
  schedule,
  scheduleDispatch,
} from "./operations.ts";
import { cancelExecution, type Orchestration } from "./orchestration.ts";
import { investigate, investigatePlans, collectInvestigation } from "./investigation.ts";
import { enter, finish, record, timeline } from "./timeline.ts";

type Step =
  | "launch"
  | "intake"
  | "plan"
  | "offer"
  | "review"
  | "dispatch"
  | "expired"
  | "notify_timing_hold"
  | "authorize"
  | "close"
  | "idle";
export interface Run extends Operation {
  pendingTms?: Run;
  inquiry?: { key: string; deadline: number; orchestration?: Orchestration } & (
    | { kind: "exception" }
    | { kind: "planning"; options: { id: string; driverId: string; label: string }[] }
  );
  preferred?: string;
  step: Step;
  event?: Action;
  // The request whose reminder is due. Set by the worker's timer, never by an API caller.
  followUp?: string;
  resume?: { status: Workstream["status"]; phaseStatus: Phase["status"] };
  authorization?: string;
  launchAttempted?: boolean;
}
export function createRun(shipment: Shipment, remote: boolean): Run {
  const now = Date.now();
  const w: Workstream = {
    ...shipment,
    source: "snapshot",
    version: 1,
    createdAt: now,
    updatedAt: now,
    channel: "shipments/" + randomUUID(),
    factory: remote ? {} : undefined,
    status: "running",
    phases: timeline(),
    activity: [],
    exceptions: [],
    declined: [],
    expenseCents: 0,
    delayMinutes: 0,
  };
  enter(w, 1);
  return { w, operationId: randomUUID(), step: remote ? "launch" : "intake" };
}

export class Conflict extends Error {}

// A new delay or expense cannot be recorded while the shipment is on hold or
// while one of these steps is in progress.
function canDisrupt(run: Run, status: Workstream["status"]) {
  return (
    status !== "needs_input" &&
    !["launch", "close", "expired", "notify_timing_hold", "authorize"].includes(run.step)
  );
}

// Starts the transition that sends a due reminder. Returns false when the
// shipment is busy with something else, so the caller can try again later.
export function acceptFollowUp(run: Run, requestId: string) {
  const { w } = run;
  if (run.inquiry || run.event || run.followUp || run.pendingTms) return false;
  if (!["awaiting_response", "in_transit", "needs_input"].includes(w.status)) return false;
  run.resume = { status: w.status, phaseStatus: w.phases[active(w) - 1].status };
  run.followUp = requestId;
  w.status = "running";
  return true;
}

function transitHold(w: Workstream) {
  return w.exceptions.findLast((item) => item.phase === 6 && item.status === "needs_input");
}

export function accept(run: Run, event: Action) {
  const { w } = run;
  if (event.type === "retry") {
    if (w.status !== "failed") throw new Conflict("Only failed steps can be retried");
    if (event.factorySessionId) {
      if (run.step !== "launch") throw new Conflict("Cannot replace an active Factory session");
      w.factory = { sessionId: event.factorySessionId };
      run.step = "intake";
    } else if (run.step === "launch") {
      // An explicit operator retry follows reconciliation of the uncertain
      // launch. Automatic queue redelivery must keep the original flag.
      delete run.launchAttempted;
    }
    delete w.error;
    w.status = "running";
    return;
  }
  const deliveryDuringHold =
    event.type === "deliver" && run.inquiry?.kind === "exception" && transitHold(w);
  if (run.inquiry && !deliveryDuringHold) throw new Conflict("Factory investigation pending");
  if (w.status === "closed" || w.status === "failed" || run.event || run.followUp || run.pendingTms)
    throw new Conflict("Workstream unavailable");
  if (w.status === "awaiting_approval") {
    if (event.type !== "decision" || w.exceptions.at(-1)?.id !== event.exceptionId)
      throw new Conflict("Decision required for current exception");
    const options = w.exceptions.at(-1)!.resolutions;
    if (
      event.resolutionId !== undefined &&
      (!event.approved || !options?.some((o) => o.id === event.resolutionId))
    )
      throw new Conflict("Invalid resolution for this exception");
    if (
      event.approved &&
      options &&
      (options.length > 1 || options[0].id !== "keep") &&
      !event.resolutionId
    )
      throw new Conflict("Select a resolution");
  } else if (event.type === "reconcile_dispatch") {
    const dispatch = w.dispatch;
    if (
      w.status !== "needs_input" ||
      !dispatch ||
      dispatch.receivedAt === undefined ||
      dispatch.scheduleStartAt !== undefined ||
      transitHold(w)?.proposal.type !== "correction" ||
      event.appliedAt < dispatch.at ||
      // A rollback makes receivedAt unusable as an upper bound. Wait for
      // the worker clock to recover and keep the original expiry binding.
      event.appliedAt >
        Math.min(
          dispatch.validUntil,
          dispatch.receivedAt < dispatch.at ? Date.now() : dispatch.receivedAt,
        )
    )
      throw new Conflict("Expected a verified time inside the original dispatch window");
  } else if (event.type === "message") {
    // A driver's message only counts while that driver holds the offer or the load.
    const driver = w.offer ?? w.assignment;
    if (event.from === "driver" && (!driver || (event.contactId ?? driver.id) !== driver.id))
      throw new Conflict("Message sender does not match the current driver");
    if (event.from === "driver") {
      const matches = w.dispatch
        ? event.dispatchId === w.dispatch.id && event.offerId === undefined
        : !!driver?.offerId && event.offerId === driver.offerId && event.dispatchId === undefined;
      if (!matches) throw new Conflict("Message does not match the original offer or dispatch");
    }
  } else if (event.type === "disruption") {
    if (!canDisrupt(run, w.status)) throw new Conflict("Resolve the active step first");
  } else if (event.type === "driver") {
    if (
      w.status !== "awaiting_response" ||
      !w.offer ||
      event.driverId !== w.offer.id ||
      event.offerId !== w.offer.offerId
    )
      throw new Conflict("No matching offer");
  } else if (event.type === "deliver") {
    const held = deliveryDuringHold || (w.status === "needs_input" && transitHold(w));
    if (
      !w.dispatch ||
      event.dispatchId !== w.dispatch.id ||
      w.delivery ||
      (w.status !== "in_transit" && !held)
    )
      throw new Conflict("No active dispatch for delivery");
    const seen = new Set<string>();
    for (const line of event.received) {
      const item = w.manifest.items.find((i) => i.sku === line.sku);
      if (
        !item ||
        seen.has(line.sku) ||
        line.damaged > line.quantity ||
        line.quantity > item.quantity
      )
        throw new Conflict("Invalid delivery quantities");
      seen.add(line.sku);
    }
  } else if (
    event.type !== "revise" ||
    (w.dispatch?.receivedAt !== undefined && w.dispatch.scheduleStartAt === undefined) ||
    !["needs_input", "awaiting_response", "in_transit"].includes(w.status)
  ) {
    throw new Conflict("Event does not match current step");
  }
  if (event.type !== "decision") {
    const phase = active(w);
    run.resume = { status: w.status, phaseStatus: w.phases[phase - 1].status };
  }
  if (deliveryDuringHold) {
    cancelExecution(run, "Superseded by proof of delivery");
    delete run.inquiry;
  }
  run.event = event;
  w.status = "running";
}

function active(w: Workstream): PhaseId {
  return (
    w.phases.find(
      (p) => p.status !== "completed" && p.status !== "pending" && p.status !== "blocked",
    )?.id ?? 6
  );
}

async function hold(run: Run, team: Collaboration, id: PhaseId, errors: string[]) {
  const item = assess(run.w, id, { type: "correction" }, errors.join(". "));
  await notify(run, team, item);
  run.step = "idle";
  await investigate(run, team, item);
}

async function offer(run: Run, team: Collaboration, replacement?: string) {
  const { w } = run;
  const now = Date.now();
  const candidates = eligible(w, now);
  const recommended = candidates.find((d) => d.id === run.preferred);
  if (run.preferred && !recommended) {
    w.factory!.requiresApproval = true;
    await team.publish(
      run,
      4,
      "coordinator",
      "Factory recommendation expired. Rechecking available drivers. Manual dispatch review required.",
    );
  }
  delete run.preferred;
  // An operator approved one specific replacement, never silently substitute another.
  const driver = replacement
    ? candidates.find((d) => d.id === replacement)
    : (recommended ?? candidates[0]);
  w.plan!.candidates = candidates.map((d) => d.id);
  if (!driver) {
    record(
      w,
      4,
      7,
      "No available driver meets hours, appointment and equipment constraints",
      "blocked",
    );
    w.phases[2].status = "blocked";
    return hold(run, team, 4, ["Request new driver availability"]);
  }
  const s = schedule(w.manifest, driver.distanceMiles, w.delayMinutes, now);
  Object.assign(w.plan!, { pickupAt: s.pickupAt, eta: s.eta });
  w.offer = { ...driver, offerId: randomUUID() };
  await Promise.all([
    (async () => {
      analyze(w, driver);
      await team.publish(run, 3, "finance", JSON.stringify(w.financials));
    })(),
    (async () => {
      [
        candidates.length + " qualified",
        driver.distanceMiles + " mi",
        driver.remainingMinutes + " min remaining",
        driver.trailer,
        driver.id,
      ].forEach((value, i) => record(w, 4, i, value));
      record(w, 4, 5, "Offered " + driver.payCents + " cents", "waiting");
      await team.publish(
        run,
        4,
        "driver",
        `Request confirmation from ${driver.id} for ${driver.payCents} cents`,
      );
    })(),
  ]);
  await sendOffer(run, team);
  w.status = w.phases[3].status = "awaiting_response";
  run.step = "idle";
}

async function respond(run: Run, team: Collaboration, event: Extract<Action, { type: "driver" }>) {
  const { w } = run;
  const d = w.offer!;
  delete w.offer;
  enter(w, 4);
  if (!event.accepted) {
    // A decline that arrived as a TMS event also ends the message request.
    settle(w, "answered", { party: "driver", purpose: "offer" });
    w.declined.push(d.id);
    record(w, 4, 7, d.id + " declined, checking alternatives", "waiting");
    await team.publish(run, 4, "driver", d.id + " declined");
    w.phases[2] = timeline()[2];
    delete w.financials;
    enter(w, 3);
    run.step = "offer";
    return;
  }
  w.assignment = { ...d, payCents: event.payCents ?? d.payCents };
  if (w.assignment.payCents !== d.payCents) {
    analyze(w, w.assignment);
    await team.publish(run, 3, "finance", JSON.stringify(w.financials));
  }
  record(w, 4, 5, w.assignment.payCents + " cents confirmed");
  record(w, 4, 6, d.id + " accepted");
  record(w, 4, 7, w.declined.length + " prior declines");
  const m = w.manifest;
  record(
    w,
    4,
    8,
    JSON.stringify({
      driver: d.id,
      pickup: m.pickup,
      destination: m.destination,
      requirements: m.requirements,
    }),
  );
  await team.publish(
    run,
    4,
    "driver",
    d.id + " accepted. Pickup and delivery instructions issued.",
  );
  await sendConfirmed(run, team);
  finish(w, 4, "assignment");
  enter(w, 5);
  if (w.factory) await requestReview(run, team);
  else run.step = "dispatch";
}

const reviewTimeout = 300_000;

async function requestReview(run: Run, team: Collaboration) {
  const { w } = run;
  const key = randomUUID();
  const prior = w.factory!;
  // New evidence needs a new verdict, but it cannot waive an earlier human gate.
  w.factory = {
    sessionId: prior.sessionId,
    requiresApproval:
      prior.requiresApproval ||
      prior.review?.startsWith("HOLD") ||
      (!prior.review &&
        prior.requestedAt !== undefined &&
        Date.now() >= prior.requestedAt + reviewTimeout),
    requestId: key,
    requestedAt: Date.now(),
  };
  await team.update(w, 5, reviewPrompt(w, key));
  run.step = "review";
}

async function dispatch(run: Run, team: Collaboration) {
  const { w } = run;
  const at = Date.now();
  const { checks, dutyEndsAt, validUntil } = dispatchChecks(w, at);
  const hard = checks.flatMap((ok, i) => (!ok && i !== 5 ? [w.phases[4].tasks[i].name] : []));
  if (hard.length) return hold(run, team, 5, ["Replan required", ...hard]);
  const rules = [];
  if (!checks[5]) rules.push("Margin below policy");
  if (w.factory?.requiresApproval || w.factory?.review?.startsWith("HOLD"))
    rules.push("Factory review requested");
  if (rules.length && !run.authorization) {
    record(w, 5, 7, "Awaiting dispatch decision", "waiting");
    const item = assess(w, 5, { type: "dispatch" }, "Dispatch outside policy", rules);
    await notify(run, team, item);
    run.step = "idle";
    await investigate(run, team, item);
    return;
  }
  if (!checks[5]) record(w, 5, 5, "Margin exception approved by " + run.authorization);
  const authorizedBy = run.authorization ?? "policy";
  record(w, 5, 7, authorizedBy);
  w.dispatch = { id: randomUUID(), at, authorizedBy, dutyEndsAt, validUntil };
  await team.publish(run, 5, "coordinator", "Dispatch authorized");
  await team.update(w, 5, "Dispatch authorized. Monitor for reported exceptions.");
  await sendDispatched(run, team);
  w.activity.push({
    phase: 5,
    agent: "coordinator",
    tool: "tms.dispatch",
    result: JSON.stringify(w.dispatch),
    at: w.dispatch.at,
  });
  finish(w, 5, "dispatch");
  enter(w, 6);
  w.status = "in_transit";
  run.step = "idle";
}

function deliver(w: Workstream, event: Extract<Action, { type: "deliver" }>) {
  const estimated = w.financials!.totalCostCents;
  const costCents = event.actualCostCents ?? estimated;
  const discrepancies = w.manifest.items
    .map((item) => {
      const line = event.received.find((l) => l.sku === item.sku);
      return {
        sku: item.sku,
        missing: item.quantity - (line?.quantity ?? 0),
        damaged: line?.damaged ?? 0,
      };
    })
    .filter((d) => d.missing || d.damaged);
  const invoiceCents = w.manifest.revenueCents + event.detentionCents + event.additionalCents;
  w.delivery = {
    ...event,
    discrepancies,
    invoiceCents,
    settlementCents: w.assignment!.payCents,
    costCents,
    varianceCents: costCents - estimated,
    profitCents: invoiceCents - costCents,
    deliveredAt: Date.now(),
  };
  // Proof closes the original trip. A proposed revision of a held leg
  // also becomes obsolete, even if Factory was still investigating it.
  for (const issue of w.exceptions) {
    if (issue.status === "needs_input" || issue.status === "awaiting_approval") {
      issue.status = "superseded";
      issue.resolvedAt = w.delivery.deliveredAt;
    }
  }
  record(w, 6, 0, "Delivery reported");
  finish(w, 6, "activity");
  enter(w, 7);
}

async function close(run: Run, team: Collaboration) {
  const { w } = run;
  const d = w.delivery!;
  [
    d.deliveredAt,
    d.proof,
    d.received,
    d.discrepancies,
    d.varianceCents,
    d.additionalCents + d.detentionCents,
    d.invoiceCents,
    d.settlementCents,
    "Closed",
    { profitCents: d.profitCents, costCents: d.costCents },
  ].forEach((value, i) => record(w, 7, i, JSON.stringify(value)));
  await team.publish(
    run,
    7,
    "reconciliation",
    `Closed with ${d.profitCents} cents gross profit and ${d.discrepancies.length} discrepancies`,
  );
  await team.update(
    w,
    7,
    `Shipment closed. Summarize the workstream. Profit: ${d.profitCents} cents, discrepancies: ${d.discrepancies.length}.`,
  );
  await sendDelivered(run, team);
  finish(w, 7, "delivery");
  w.status = "closed";
}

async function resolve(run: Run, team: Collaboration, item: Exception) {
  const { w } = run;
  const proposal = item.proposal;
  if (proposal.type === "disruption" && item.status === "resolved") applyDisruption(w, item);
  await notify(run, team, item);
  if (item.status === "awaiting_approval" || item.status === "needs_input")
    return investigate(run, team, item);
  if (proposal.type === "dispatch") {
    if (w.factory) w.factory.requiresApproval = false;
    if (item.status === "rejected")
      return hold(run, team, 5, ["Dispatch declined. Provide a revised manifest"]);
    run.authorization = item.decision!.by;
    run.step = "authorize";
    enter(w, 5);
    return;
  }
  if (item.status === "rejected" || proposal.type === "disruption") {
    w.status = run.resume!.status;
    w.phases[item.phase - 1].status = run.resume!.phaseStatus;
    if (item.status === "resolved") {
      await team.publish(
        run,
        item.phase,
        "monitor",
        `Revised ETA: ${w.plan?.eta ?? "pending plan"}. Total extra expense: ${w.expenseCents} cents`,
      );
      if (item.delayMinutes) await sendEta(run, team, item.phase);
      if (w.factory && w.assignment && !w.dispatch) await requestReview(run, team);
    }
  } else if (proposal.type === "revise") {
    for (const issue of w.exceptions) {
      if (issue.status === "needs_input") {
        issue.status = "resolved";
        issue.resolvedAt = Date.now();
      }
    }
    if (w.dispatch) {
      w.activity.push({
        at: Date.now(),
        phase: 6,
        agent: "coordinator",
        tool: "replan",
        result: JSON.stringify({
          dispatch: w.dispatch,
          driver: w.assignment?.id,
          eta: w.plan?.eta,
          financials: w.financials,
        }),
      });
      delete w.dispatch;
      // Revised TMS appointments cover the remaining leg from the new pickup.
      w.delayMinutes = 0;
    }
    const released = w.assignment ?? w.offer;
    if (released) await sendReleased(run, team, item.phase, released);
    w.manifest = proposal.manifest;
    w.phases = timeline();
    w.declined = [];
    delete w.assignment;
    delete w.offer;
    delete w.plan;
    delete w.financials;
    delete run.authorization;
    if (w.factory)
      w.factory = { sessionId: w.factory.sessionId, requiresApproval: w.factory.requiresApproval };
    enter(w, 1);
    run.step = "intake";
  }
}

// Puts the shipment back into the wait it was in before a message or a
// reminder that did not change anything.
function resumeWait(run: Run) {
  run.w.status = run.resume!.status;
}

async function handle(run: Run, team: Collaboration, event: Action): Promise<void> {
  const { w } = run;
  switch (event.type) {
    case "message": {
      const waiting: Waiting = {
        status: run.resume!.status,
        canDisrupt: canDisrupt(run, run.resume!.status),
      };
      // The interpreted message becomes the same driver or disruption event
      // the TMS would have sent, so every existing check still applies.
      const next = await receive(run, team, event, waiting);
      if (next) return handle(run, team, next);
      return resumeWait(run);
    }
    case "driver":
      return respond(run, team, event);
    case "reconcile_dispatch": {
      const issue = transitHold(w)!;
      issue.status = "resolved";
      issue.resolvedAt = Date.now();
      w.dispatch!.reconciliation = event;
      scheduleDispatch(w, event.appliedAt);
      w.phases[5].status = "running";
      w.status = "in_transit";
      w.activity.push({
        at: issue.resolvedAt,
        phase: 6,
        agent: "coordinator",
        tool: "tms.reconcileDispatch",
        result: JSON.stringify(event),
      });
      await notify(run, team, issue);
      return;
    }
    case "deliver":
      deliver(w, event);
      run.step = "close";
      return;
    case "revise":
    case "disruption":
      return resolve(
        run,
        team,
        assess(
          w,
          active(w),
          event,
          event.type === "revise" ? "Revalidate and replan shipment" : event.reason,
        ),
      );
    case "decision": {
      const item = w.exceptions.at(-1)!;
      if (event.approved && item.resolutions) {
        const id = event.resolutionId ?? item.resolutions[0].id;
        const choice = resolutions(w, item, Date.now()).find((o) => o.id === id);
        if (!choice) {
          item.status = "needs_input";
          item.rules.push("Resolution no longer feasible. Replan shipment");
          w.status = w.phases[item.phase - 1].status = "needs_input";
          run.step = "idle";
          return notify(run, team, item);
        }
        event.resolutionId = id;
        item.delayMinutes = choice.delayMinutes;
        item.expenseCents = choice.expenseCents;
        item.projectedEta = choice.eta;
        if (choice.replacementId) {
          item.decision = event;
          item.status = "resolved";
          item.resolvedAt = Date.now();
          await notify(run, team, item);
          await sendReleased(run, team, item.phase, (w.assignment ?? w.offer)!);
          w.declined.push((w.assignment ?? w.offer)!.id);
          delete w.assignment;
          delete w.offer;
          delete w.financials;
          delete run.authorization;
          w.phases.splice(2, 3, ...timeline().slice(2, 5));
          enter(w, 3);
          enter(w, 4);
          return offer(run, team, choice.replacementId);
        }
      }
      item.decision = event;
      item.status = event.approved ? "resolved" : "rejected";
      item.resolvedAt = Date.now();
      return resolve(run, team, item);
    }
  }
}

function finishPlanning(run: Run) {
  finish(run.w, 2, "plan");
  enter(run.w, 3);
  enter(run.w, 4);
  run.step = "offer";
}

// One durable transition at a time. An uncommitted transition can be replayed.
export async function advance(run: Run, team: Collaboration) {
  const { w } = run;
  if (run.inquiry) {
    const planning = run.inquiry.kind === "planning";
    await collectInvestigation(run, team);
    if (planning && !run.inquiry) finishPlanning(run);
    return;
  }
  if (run.followUp) {
    const requestId = run.followUp;
    delete run.followUp;
    const waiting: Waiting = {
      status: run.resume!.status,
      canDisrupt: canDisrupt(run, run.resume!.status),
    };
    const next = await followUp(run, team, requestId, waiting);
    if (next) return handle(run, team, next);
    return resumeWait(run);
  }
  if (run.event) {
    await handle(run, team, run.event);
    delete run.event;
    return;
  }
  switch (run.step) {
    case "launch": {
      w.factory!.sessionId = await team.factory!.start(w);
      w.activity.push({
        phase: 1,
        agent: "coordinator",
        at: Date.now(),
        tool: "factory.createWorkstream",
        result: w.factory!.sessionId,
      });
      run.step = "intake";
      return;
    }
    case "intake": {
      const issues = intake(w);
      if (issues.length) return hold(run, team, 1, issues);
      await team.publish(run, 1, "intake", "Manifest validated");
      finish(w, 1, "manifest");
      enter(w, 2);
      run.step = "plan";
      return;
    }
    case "plan": {
      const issues = await plan(run, team);
      if (issues.length) return hold(run, team, 2, issues);
      if (w.factory && w.plan!.candidates.length) return investigatePlans(run, team);
      return finishPlanning(run);
    }
    case "offer":
      return offer(run, team);
    case "review": {
      const factory = w.factory!;
      const deadline = factory.requestedAt! + reviewTimeout;
      const report =
        Date.now() < deadline
          ? await team.factory!.review(factory.sessionId!, factory.requestId!)
          : undefined;
      const timely = Date.now() < deadline;
      if (!report && timely) return;
      factory.review = timely && report ? report : "HOLD Review timed out";
      await team.publish(run, 5, timely ? "factory" : "coordinator", factory.review);
      if (factory.review.startsWith("HOLD")) factory.requiresApproval = true;
      w.activity.push({
        at: Date.now(),
        agent: "coordinator",
        phase: 5,
        tool: "factory.review",
        result: factory.review,
      });
      run.step = "dispatch";
      return;
    }
    case "notify_timing_hold":
      await notify(run, team, transitHold(w)!);
      w.status = "needs_input";
      run.step = "idle";
      return;
    case "expired":
      record(w, 5, 7, "TMS dispatch expired", "blocked");
      return hold(run, team, 5, [
        "Dispatch deadline passed before the TMS applied it. Replan shipment",
      ]);
    case "dispatch":
    case "authorize":
      return dispatch(run, team);
    case "close":
      await close(run, team);
      run.step = "idle";
      return;
    case "idle":
      throw new Error("No active step");
  }
}
