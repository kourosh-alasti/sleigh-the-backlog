import { randomUUID } from "node:crypto";
import type {
  Action,
  ContactRequest,
  Driver,
  Interpretation,
  Message,
  Party,
  PhaseId,
  Workstream,
} from "@sleigh/workstreams";
import type { Collaboration, Operation } from "./collaboration.ts";
import { isStatusQuestion } from "./interpret.ts";

// Messages the worker exchanges with drivers, warehouses and customers.
// Outbound text always comes from the templates below. Inbound text is
// interpreted into one of a fixed list of intents, and the worker then runs
// the same driver or disruption event a dispatcher would have submitted.

const historyLimit = 200;
const confident = 0.6;

const money = (cents: number) => "$" + (cents / 100).toFixed(2);
const time = (ms: number) =>
  new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  }) + " UTC";

function currentPhase(w: Workstream): PhaseId {
  return (
    w.phases.find(
      (p) => p.status !== "completed" && p.status !== "pending" && p.status !== "blocked",
    )?.id ?? 6
  );
}

function followUpDelay(w: Workstream) {
  // Snapshots saved before follow-ups existed have no value in their policy.
  return (w.policy.followUpMinutes ?? 15) * 60_000;
}

// The earliest reminder that is waiting to be sent for this shipment.
export function nextFollowUp(w: Workstream) {
  let next: ContactRequest | undefined;
  for (const request of w.requests ?? []) {
    if (request.status !== "open" || request.nextFollowUpAt === undefined) continue;
    if (!next || request.nextFollowUpAt < next.nextFollowUpAt!) next = request;
  }
  return next;
}

// Closes every open request that matches, for example when the driver answers
// through the TMS instead of by message, or when the offer is withdrawn.
export function settle(
  w: Workstream,
  status: Exclude<ContactRequest["status"], "open">,
  match: { party?: Party; purpose?: ContactRequest["purpose"] } = {},
) {
  for (const request of w.requests ?? []) {
    if (request.status !== "open") continue;
    if (match.party && request.party !== match.party) continue;
    if (match.purpose && request.purpose !== match.purpose) continue;
    request.status = status;
    delete request.nextFollowUpAt;
  }
}

interface Outbound {
  party: Party;
  contactId?: string;
  purpose: Message["purpose"];
  text: string;
  // Opens a request of this kind, so the worker chases a missing reply.
  expectsReply?: ContactRequest["purpose"];
  // Ties a reminder or clarification to the request it belongs to.
  requestId?: string;
  clarifyingIntent?: Interpretation["intent"];
}

export async function say(op: Operation, team: Collaboration, phase: PhaseId, out: Outbound) {
  const { w } = op;
  const now = Date.now();
  let requestId = out.requestId;
  if (out.expectsReply) {
    requestId = randomUUID();
    (w.requests ??= []).push({
      id: requestId,
      party: out.party,
      contactId: out.contactId,
      purpose: out.expectsReply,
      askedAt: now,
      followUps: 0,
      nextFollowUpAt: now + followUpDelay(w),
      status: "open",
    });
  }
  const messages = (w.messages ??= []);
  messages.push({
    id: randomUUID(),
    party: out.party,
    contactId: out.contactId,
    direction: "outbound",
    purpose: out.purpose,
    text: out.text,
    at: now,
    requestId,
    ...(out.clarifyingIntent !== undefined ? { clarifyingIntent: out.clarifyingIntent } : {}),
  });
  if (messages.length > historyLimit) messages.splice(0, messages.length - historyLimit);
  await team.publish(op, phase, "communications", `To ${out.party}: ${out.text}`);
}

function offerText(w: Workstream, driver: Driver, reminder = false) {
  const m = w.manifest;
  return (
    `${reminder ? "Reminder: load" : "Load"} offer ${w.shipmentId}: ${m.pickup.address} to ${m.destination.address}, ` +
    `pickup ${time(w.plan!.pickupAt)}, pay ${money(driver.payCents)}. Reply YES to accept or NO to decline.`
  );
}

function dockText(w: Workstream, reminder = false) {
  return (
    `${reminder ? "Reminder: shipment" : "Shipment"} ${w.shipmentId} is scheduled to load ${w.plan!.pallets} pallets at ` +
    `${time(w.plan!.pickupAt)}. Please confirm the dock will be ready, or tell us about any delay.`
  );
}

function statusText(w: Workstream) {
  const id = w.shipmentId;
  if (w.delivery) return `Shipment ${id} was delivered on ${time(w.delivery.deliveredAt)}.`;
  if (w.dispatch && w.plan)
    return `Shipment ${id} is on its way. Estimated delivery ${time(w.plan.eta)}.`;
  if (w.plan)
    return `Shipment ${id} is being scheduled. Current estimated delivery ${time(w.plan.eta)}.`;
  return `Shipment ${id} is being planned. We will send an estimate as soon as it is scheduled.`;
}

export async function sendOffer(op: Operation, team: Collaboration) {
  const { w } = op;
  const driver = w.offer!;
  // Only one offer is open at a time. A new one replaces any earlier request.
  settle(w, "cancelled", { party: "driver", purpose: "offer" });
  await say(op, team, 4, {
    party: "driver",
    contactId: driver.id,
    purpose: "offer",
    text: offerText(w, driver),
    expectsReply: "offer",
  });
}

// After the driver accepts: instructions to the driver, a readiness check
// with the warehouse and a first estimate for the customer.
export async function sendConfirmed(op: Operation, team: Collaboration) {
  const { w } = op;
  const m = w.manifest;
  const driver = w.assignment!;
  settle(w, "answered", { party: "driver", purpose: "offer" });
  await say(op, team, 4, {
    party: "driver",
    contactId: driver.id,
    purpose: "instructions",
    text:
      `Confirmed for ${w.shipmentId} at ${money(driver.payCents)}. Pick up at ${m.pickup.address} by ${time(w.plan!.pickupAt)} ` +
      `and deliver to ${m.destination.address}.` +
      (m.requirements.length ? ` Requirements: ${m.requirements.join(", ")}.` : ""),
  });
  settle(w, "cancelled", { party: "warehouse" });
  await say(op, team, 4, {
    party: "warehouse",
    purpose: "pickup_confirmation",
    text: dockText(w),
    expectsReply: "pickup_confirmation",
  });
  await say(op, team, 4, {
    party: "customer",
    purpose: "status",
    text: `Your shipment ${w.shipmentId} is scheduled. Estimated delivery ${time(w.plan!.eta)}.`,
  });
}

export async function sendDispatched(op: Operation, team: Collaboration) {
  const { w } = op;
  await say(op, team, 5, {
    party: "customer",
    purpose: "status",
    text: `Your shipment ${w.shipmentId} has been dispatched. Estimated delivery ${time(w.plan!.eta)}.`,
  });
}

// Tells the customer the new delivery estimate. The message gives only the
// new time: the reason on the exception can quote a driver's or warehouse's
// own words, which should not be forwarded to the customer.
export async function sendEta(op: Operation, team: Collaboration, phase: PhaseId) {
  const { w } = op;
  if (!w.plan) return;
  await say(op, team, phase, {
    party: "customer",
    purpose: "eta_update",
    text: `Update on shipment ${w.shipmentId}: delivery is now estimated for ${time(w.plan.eta)}. We are sorry for the delay.`,
  });
}

// Tells a driver that an offer or assignment no longer stands, and stops
// chasing replies that were tied to it.
export async function sendReleased(
  op: Operation,
  team: Collaboration,
  phase: PhaseId,
  driver: Driver,
) {
  settle(op.w, "cancelled", { party: "driver" });
  settle(op.w, "cancelled", { party: "warehouse" });
  await say(op, team, phase, {
    party: "driver",
    contactId: driver.id,
    purpose: "released",
    text: `Shipment ${op.w.shipmentId} is no longer assigned to you. No action is needed. Thank you.`,
  });
}

export async function sendDelivered(op: Operation, team: Collaboration) {
  const { w } = op;
  settle(w, "cancelled");
  await say(op, team, 7, {
    party: "customer",
    purpose: "delivered",
    text: `Shipment ${w.shipmentId} was delivered on ${time(w.delivery!.deliveredAt)}. Proof of delivery: ${w.delivery!.proof}.`,
  });
}

function describe(result: Interpretation) {
  const parts: string[] = [result.intent];
  if (result.delayMinutes !== undefined) parts.push(result.delayMinutes + " min");
  if (result.payCents !== undefined) parts.push(money(result.payCents));
  return parts.join(", ");
}

// What the workflow was doing when the message arrived.
export interface Waiting {
  status: Workstream["status"];
  // False while a hold or a dispatch step is in progress and a new disruption
  // cannot be recorded. A reported delay then goes to a dispatcher instead.
  canDisrupt: boolean;
}

// Records an incoming message, works out what the sender means and returns
// the event the workflow should run because of it. Returns nothing when the
// message needs no change to the shipment (an acknowledgement, a question that
// was answered, or something handed to a dispatcher).
export async function receive(
  op: Operation,
  team: Collaboration,
  event: Extract<Action, { type: "message" }>,
  waiting: Waiting,
): Promise<Action | undefined> {
  const { w } = op;
  const phase = currentPhase(w);
  const driver = w.offer ?? w.assignment;
  const party = event.from;
  const contactId = event.contactId ?? (party === "driver" ? driver?.id : undefined);
  const request = w.requests?.findLast(
    (r) =>
      r.status === "open" && r.party === party && (party !== "driver" || r.contactId === contactId),
  );
  const previous = w.messages?.findLast(
    (m) =>
      m.direction === "outbound" &&
      m.party === party &&
      m.contactId === contactId &&
      m.purpose !== "reminder",
  );
  const clarifyingIntent =
    previous?.purpose === "clarification"
      ? (previous.clarifyingIntent ??
        w.messages?.findLast(
          (m) => m.direction === "inbound" && m.party === party && m.contactId === contactId,
        )?.interpretation?.intent)
      : undefined;
  const { result, by } = await team.interpreter.interpret({
    party,
    purpose: request?.purpose,
    text: event.text,
    context: {
      offerPayCents: w.offer?.payCents,
      eta: w.plan ? new Date(w.plan.eta).toISOString() : undefined,
      clarifyingIntent,
    },
  });
  const message: Message = {
    id: event.sourceEventId ?? randomUUID(),
    party,
    contactId,
    direction: "inbound",
    purpose: "reply",
    text: event.text,
    at: Date.now(),
    requestId: request?.id,
    interpretation: result,
    interpretedBy: by,
  };
  (w.messages ??= []).push(message);
  await team.publish(op, phase, "communications", `From ${party}: ${event.text}`);
  await team.publish(op, phase, "communications", `Understood as ${describe(result)} (${by})`);
  // Factory hears what was understood, never the sender's own words.
  await team.update(
    w,
    phase,
    JSON.stringify({
      participantMessage: {
        from: party,
        intent: result.intent,
        delayMinutes: result.delayMinutes,
        payCents: result.payCents,
      },
    }),
  );

  const reply = (
    purpose: Message["purpose"],
    text: string,
    requestId?: string,
    clarifyingIntent?: Interpretation["intent"],
  ) => say(op, team, phase, { party, contactId, purpose, text, requestId, clarifyingIntent });
  const answered = () => {
    if (!request) return;
    request.status = "answered";
    delete request.nextFollowUpAt;
  };
  // Leaves the message for a person. An open offer keeps its reminders so it
  // still moves to the next driver if nobody answers it properly.
  const escalate = async (why: string) => {
    message.needsAttention = true;
    if (request && request.purpose !== "offer") {
      request.status = "escalated";
      delete request.nextFollowUpAt;
    }
    await team.publish(op, phase, "communications", `Needs dispatcher: ${why}`);
    await reply("acknowledgement", "Thanks. A dispatcher will follow up with you shortly.");
  };

  const { intent } = result;
  const vague =
    intent === "unclear" ||
    result.confidence < confident ||
    (intent === "delay" && !result.delayMinutes) ||
    (intent === "counter" && result.payCents === undefined);
  if (vague) {
    // Ask once. If the answer to that question is still unclear, stop asking.
    if (previous?.purpose === "clarification")
      return void (await escalate(`Could not understand the ${party}'s reply`));
    const question =
      intent === "delay"
        ? "How long do you expect the delay to be? Please reply with a time, for example 45 minutes."
        : intent === "counter"
          ? "What pay would you accept for this load? Please reply with an amount, for example $700."
          : request?.purpose === "offer"
            ? "Sorry, we did not catch that. Reply YES to accept the load or NO to decline."
            : request?.purpose === "pickup_confirmation"
              ? "Sorry, we did not catch that. Reply YES if the dock will be ready, or tell us how long the delay is."
              : "Sorry, we did not catch that. Could you say it another way?";
    return void (await reply("clarification", question, request?.id, result.intent));
  }

  const delayed = async (reason: string, driverDelay: boolean): Promise<Action | undefined> => {
    if (!waiting.canDisrupt || !w.plan || w.delivery)
      return void (await escalate(`${party} reported a ${result.delayMinutes} minute delay`));
    await reply(
      "acknowledgement",
      `Thanks. Noted a delay of about ${result.delayMinutes} minutes. We are updating the schedule.`,
    );
    return {
      type: "disruption",
      driverDelay: driverDelay || undefined,
      reason: (result.reason ?? reason).slice(0, 240),
      delayMinutes: result.delayMinutes!,
      expenseCents: 0,
    };
  };

  if (party === "driver") {
    const offered =
      w.offer && waiting.status === "awaiting_response" && contactId === w.offer.id
        ? w.offer
        : undefined;
    if (offered && (intent === "accept" || intent === "decline" || intent === "counter")) {
      answered();
      if (intent === "decline")
        await reply("acknowledgement", "Understood. Thanks for letting us know.");
      return {
        type: "driver",
        driverId: offered.id,
        offerId: offered.offerId,
        accepted: intent !== "decline",
        payCents: intent === "counter" ? result.payCents : undefined,
      };
    }
    if (intent === "delay" && driver) return delayed(`Driver reported: ${event.text}`, true);
    if (intent === "confirm" || intent === "accept") return;
    return void (await escalate("Driver message needs a reply"));
  }
  if (party === "warehouse") {
    if (intent === "confirm" || intent === "accept") return void answered();
    if (intent === "delay") {
      answered();
      return delayed(`Warehouse reported: ${event.text}`, false);
    }
    return void (await escalate("Warehouse message needs a reply"));
  }
  if (intent === "question" && isStatusQuestion(event.text))
    return void (await reply("status", statusText(w)));
  if (intent === "confirm" || intent === "accept") return;
  return void (await escalate("Customer request needs a dispatcher"));
}

// Runs when a reminder is due. Sends the reminder, or, once the reminders are
// used up, gives up on the request. An offer nobody answered is treated as a
// decline so the next eligible driver gets it; anything else goes to a dispatcher.
export async function followUp(
  op: Operation,
  team: Collaboration,
  requestId: string,
  waiting: Waiting,
): Promise<Action | undefined> {
  const { w } = op;
  const request = w.requests?.find((r) => r.id === requestId);
  if (!request || request.status !== "open") return;
  const phase = currentPhase(w);
  if (request.followUps < (w.policy.maxFollowUps ?? 2)) {
    request.followUps++;
    request.nextFollowUpAt = Date.now() + followUpDelay(w);
    const offered = request.purpose === "offer" && w.offer?.id === request.contactId;
    if (request.purpose === "offer" && !offered) {
      // The offer this request belonged to is gone.
      request.status = "cancelled";
      delete request.nextFollowUpAt;
      return;
    }
    await say(op, team, phase, {
      party: request.party,
      contactId: request.contactId,
      purpose: "reminder",
      text: offered ? offerText(w, w.offer!, true) : dockText(w, true),
      requestId: request.id,
    });
    return;
  }
  delete request.nextFollowUpAt;
  const offer = w.offer;
  if (
    request.purpose === "offer" &&
    offer &&
    offer.id === request.contactId &&
    waiting.status === "awaiting_response"
  ) {
    request.status = "expired";
    await team.publish(
      op,
      phase,
      "communications",
      `No reply from ${offer.id} after ${request.followUps} reminders. Offering the load to the next driver.`,
    );
    return { type: "driver", driverId: offer.id, offerId: offer.offerId, accepted: false };
  }
  request.status = request.purpose === "offer" ? "cancelled" : "escalated";
  if (request.status === "escalated")
    await team.publish(
      op,
      phase,
      "communications",
      `Needs dispatcher: no reply from the ${request.party} after ${request.followUps} reminders.`,
    );
}
