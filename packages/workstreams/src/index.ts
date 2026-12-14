export * from "./input.ts";
import { shipmentSchema } from "./input.ts";
import type {
  Action,
  InboundMessage,
  Interpretation,
  Party,
  Investigation,
  Driver,
  Manifest,
  Shipment,
  ShipmentEvent,
  ShipmentInput,
} from "./input.ts";

export type PhaseId = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export interface Phase {
  id: PhaseId;
  name: string;
  dependsOn: PhaseId[];
  status:
    | "pending"
    | "blocked"
    | "running"
    | "completed"
    | "awaiting_response"
    | "awaiting_approval"
    | "needs_input";
  startedAt?: number;
  completedAt?: number;
  tasks: {
    name: string;
    agent: string;
    status: "pending" | "completed" | "blocked" | "waiting";
    result?: string;
  }[];
  artifact?: keyof Workstream;
}
export interface Plan {
  pallets: number;
  weightLb: number;
  volumeFt3: number;
  reserved: { sku: string; quantity: number }[];
  trailer: Manifest["trailer"];
  routeMiles: number;
  travelMinutes: number;
  pickupAt: number;
  eta: number;
  candidates: string[];
}
export interface Financials {
  revenueCents: number;
  fuelCents: number;
  driverCents: number;
  tollsCents: number;
  handlingCents: number;
  accessorialCents: number;
  extraCents: number;
  deadheadMiles: number;
  totalCostCents: number;
  grossProfitCents: number;
  marginPct: number;
}
export type Proposal =
  | Extract<Action, { type: "disruption" | "revise" }>
  | { type: "dispatch" }
  | { type: "correction" };
export interface Resolution {
  id: string;
  label: string;
  replacementId?: string;
  expenseCents: number;
  delayMinutes: number;
  additionalCostCents: number;
  eta: number;
  marginPct: number;
  rules: string[];
}
export interface Exception {
  resolutions?: Resolution[];
  investigation?: Investigation;
  investigationError?: string;
  id: string;
  phase: PhaseId;
  reason: string;
  alternatives: string[];
  proposal: Proposal;
  expenseCents: number;
  delayMinutes: number;
  projectedEta?: number;
  rules: string[];
  status: "needs_input" | "awaiting_approval" | "resolved" | "rejected" | "superseded";
  decision?: Extract<Action, { type: "decision" }>;
  createdAt: number;
  resolvedAt?: number;
}
export interface Activity {
  phase: PhaseId;
  at: number;
  agent: string;
  tool: string;
  result: string;
  boardId?: string;
}
export interface ExecutionEntry {
  id: string;
  inquiryId: string;
  phase: PhaseId;
  agent: string;
  kind: "delegation" | "question" | "answer" | "tool" | "finding" | "proposal" | "recommendation";
  status: "running" | "completed" | "failed";
  startedAt: number;
  endedAt?: number;
  target?: string;
  parentId?: string;
  tool?: string;
  input?: unknown;
  output?: unknown;
  summary: string;
  boardId?: string;
  error?: string;
}
// One message exchanged with a driver, warehouse or customer.
export interface Message {
  id: string;
  party: Party;
  contactId?: string;
  direction: "outbound" | "inbound";
  purpose:
    | "offer"
    | "instructions"
    | "pickup_confirmation"
    | "status"
    | "eta_update"
    | "released"
    | "delivered"
    | "reminder"
    | "clarification"
    | "acknowledgement"
    | "reply";
  text: string;
  at: number;
  // The request this message asks, reminds about or answers.
  requestId?: string;
  // Outbound clarification: the missing value requested from this participant.
  clarifyingIntent?: Interpretation["intent"];
  // Inbound only: what the worker understood, and which interpreter produced it.
  interpretation?: Interpretation;
  interpretedBy?: "model" | "rules";
  // Inbound only: the worker could not act on it and a dispatcher should read it.
  needsAttention?: boolean;
}
// An outbound message that expects a reply. The worker sends reminders until
// it is answered or the reminders run out.
export interface ContactRequest {
  id: string;
  party: Party;
  contactId?: string;
  purpose: "offer" | "pickup_confirmation";
  askedAt: number;
  followUps: number;
  nextFollowUpAt?: number;
  status: "open" | "answered" | "expired" | "escalated" | "cancelled";
}
export interface Workstream extends Shipment {
  messages?: Message[];
  requests?: ContactRequest[];
  execution?: ExecutionEntry[];
  acceptedEventIds?: string[];
  source: "snapshot" | "tms";
  version: number;
  createdAt: number;
  updatedAt: number;
  channel: string;
  factory?: {
    requiresApproval?: boolean;
    sessionId?: string;
    review?: string;
    requestedAt?: number;
    requestId?: string;
  };
  status:
    | "running"
    | "needs_input"
    | "awaiting_response"
    | "awaiting_approval"
    | "in_transit"
    | "closed"
    | "failed";
  error?: string;
  phases: Phase[];
  activity: Activity[];
  exceptions: Exception[];
  plan?: Plan;
  financials?: Financials;
  offer?: Driver & { offerId: string };
  assignment?: Driver & { offerId?: string };
  declined: string[];
  dispatch?: {
    id: string;
    at: number;
    appliedAt?: number;
    receivedAt?: number;
    scheduleStartAt?: number;
    reconciliation?: Extract<Action, { type: "reconcile_dispatch" }>;
    authorizedBy: string;
    dutyEndsAt: number;
    validUntil: number;
  };
  delayMinutes: number;
  expenseCents: number;
  delivery?: Extract<Action, { type: "deliver" }> & {
    discrepancies: { sku: string; missing: number; damaged: number }[];
    invoiceCents: number;
    settlementCents: number;
    costCents: number;
    varianceCents: number;
    profitCents: number;
    deliveredAt: number;
  };
}
// A pre-upgrade shipment can have one outstanding offer or trip. Both
// databases must derive the same ID when reading that snapshot. All newly
// issued offers and trips use UUIDs, so the fallback cannot match a reissue.
export function restoreTripIds<T extends Pick<Workstream, "offer" | "dispatch" | "delivery">>(
  snapshot: T,
): T {
  if (snapshot.offer) snapshot.offer.offerId ??= "legacy-offer";
  if (snapshot.dispatch) {
    snapshot.dispatch.id ??= "legacy-dispatch-" + snapshot.dispatch.at;
    if (snapshot.delivery) snapshot.delivery.dispatchId ??= snapshot.dispatch.id;
  }
  return snapshot;
}

export type Summary = Pick<Workstream, "shipmentId" | "version" | "status" | "updatedAt"> & {
  customer: string;
  origin: string;
  destination: string;
  driver?: string;
  phase: Pick<Phase, "id" | "name">;
  completedTasks: number;
  totalTasks: number;
  profitCents?: number;
  marginPct?: number;
  outstanding: Pick<Exception, "id" | "reason" | "status" | "createdAt">[];
};

export class WorkerError extends Error {
  status: number;
  constructor(status: number, detail: string) {
    super(`Worker ${status}: ${detail}`);
    this.status = status;
  }
}

// Server-side client. Forward the stream from an authenticated same-origin route.
export function workerClient(origin: string, token?: string) {
  const segment = (id: string) => encodeURIComponent(shipmentSchema.shape.shipmentId.parse(id));
  const url = (id: string) => "/workstreams/" + segment(id);
  async function request(path: string, body?: unknown, signal?: AbortSignal) {
    const response = await fetch(new URL(path, origin), {
      signal,
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new WorkerError(response.status, await response.text());
    return response;
  }
  async function json<T>(path: string, body?: unknown): Promise<T> {
    return (await request(path, body)).json();
  }
  return {
    list: () => json<Summary[]>("/workstreams"),
    get: (id: string) => json<Workstream>(url(id)),
    create: (input: ShipmentInput) => json<Workstream>("/workstreams", input),
    importShipment: (id: string) => json<Workstream>("/imports/" + segment(id), {}),
    // Delivers a participant's message. The worker picks the workstream when
    // no shipmentId is given.
    message: (input: InboundMessage) => json<Workstream>("/messages", input),
    send: (id: string, version: number, event: ShipmentEvent) =>
      json<Workstream>(url(id) + "/events", { version, event }),
    liveList: (signal?: AbortSignal) => request("/live", undefined, signal),
    live: (id: string, signal?: AbortSignal) => request(url(id) + "/live", undefined, signal),
  };
}
