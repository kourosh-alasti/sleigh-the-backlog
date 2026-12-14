# Shipment worker

Use Node 24.18+ and the workspace's pnpm version. From the repository root, run
`pnpm install --frozen-lockfile`, then `pnpm --filter @sleigh/worker dev`. In a second terminal run
`pnpm --filter @sleigh/worker demo`. For compiled mode, run `pnpm exec turbo run build --filter=@sleigh/worker` and `pnpm --filter @sleigh/worker start`. Run `pnpm test` for the offline suite.

The demo posts [a sample manifest](src/example.ts), follows the live stream, confirms the preferred driver, simulates a 20-minute detour costing $25 and submits proof of delivery. The original estimate earns $522 on $1,850 of revenue. The detour brings profit to $497. The script stops for any human decision.

Run **one worker process per SQLite file** on persistent disk. The default path is `apps/worker/.data/shipments.sqlite`. The worker saves each transition, resumes running shipments after a restart and sleeps between external events. Local Vercel Board stores its own data under `apps/worker/.board`. Keep both directories private. The worker defaults to loopback on port 3100. Use `WORKER_HOST`, `WORKER_PORT` and `WORKER_DB` to override these settings. Root `.env` and `.env.local` are loaded by the package scripts.

## Connecting a web server

The workspace package [@sleigh/workstreams](../../packages/workstreams/src/index.ts) exports a fetch client, request schemas and snapshot types. A server can depend on it via `workspace:*`. Keep the worker private. Authenticate users and check shipment access and approval privileges before proxying requests. Derive the decision's `by` value from the authenticated session. The worker trusts the calling service and has no per-user access control. Set `WORKER_TOKEN` for bearer authentication. A token is required for non-loopback binding and hosted integrations. Tokenless demo requests must use a loopback address or localhost as the Host. Use TLS outside loopback.

```ts
import { workerClient } from "@sleigh/workstreams";

const client = workerClient("http://127.0.0.1:3100", process.env.WORKER_TOKEN);
const snapshot = await client.get(shipmentId);
if (snapshot.status === "awaiting_response" && snapshot.offer) {
  await client.send(shipmentId, snapshot.version, {
    type: "driver",
    driverId: snapshot.offer.id,
    offerId: snapshot.offer.offerId,
    accepted: true,
  });
}

// Return this streaming Response from an authorized same-origin route.
const response = await client.live(shipmentId, request.signal);
```

| Endpoint                     | Client                   | Result                                       |
| ---------------------------- | ------------------------ | -------------------------------------------- |
| GET /health                  | —                        | Public liveness check                        |
| POST /workstreams            | create(input)            | Start from a supplied snapshot               |
| POST /imports/:id            | importShipment(id)       | Retrieve from the configured TMS bridge      |
| GET /workstreams             | list()                   | Summaries, newest change first               |
| GET /live                    | liveList(signal)         | SSE `workstreams` carrying the current list  |
| GET /workstreams/:id         | get(id)                  | Full workstream                              |
| GET /workstreams/:id/live    | live(id, signal)         | SSE `workstream` carrying the full snapshot  |
| POST /workstreams/:id/events | send(id, version, event) | Queue a validated event                      |
| POST /messages               | message(input)           | Deliver a text to the sender's open shipment |

Use JSON for POST requests. Accepted work returns HTTP 202 and the saved snapshot. Send `{version, event}` with the **latest** version. A duplicate shipment ID, stale version, busy worker or invalid transition returns 409. Refresh before retrying. Invalid payloads return 400. Both streams send the latest state immediately on connect and coalesce changes for slow readers. Close the browser EventSource when the shipment closes.

For a timeline, render `phases` in order, count completed tasks and subtract `startedAt` from `completedAt` or the current time. Timestamps are epoch milliseconds except for ISO appointment windows. Expand each phase with its tasks, agents, `dependsOn`, matching `activity` and `exceptions`. The phase's `artifact` names the corresponding snapshot field. Board posts include their message IDs. Display all external text as plain text.

## Factory planning and exception resolution

The Factory workstream coordinator delegates planning to inventory, freight, equipment, routing and scheduling Droids. It selects relevant specialists for exceptions and can also involve driver and finance Droids. The worker launches separate Factory SDK sessions for these assignments. Each specialist can ask one other role a follow-up question in a fresh session. The worker posts the delegation, question, answer and finding on the shipment’s Vercel Board channel and reads them as the recipient. It checks sender, thread, shipment, inquiry and message contents before forwarding the evidence.

Specialists invoke read-only worker tools through correlated JSON requests. They can inspect inventory, freight, equipment, routing and available drivers, calculate schedules and costs, simulate delays and expenses, and propose feasible offers or resolutions beyond the initial shortlist. The worker calculates the terms. A simulation cannot become an executable quote. Each specialist must use a tool before reporting. The coordinator receives the verified findings and evaluated proposals, then recommends an available option with reasons. The worker rechecks eligibility before offering a load and retains the separate dispatch PASS/HOLD review after driver acceptance.

Open **Factory** in the operations activity panel to inspect each investigation, its Board threads, tool inputs and results, timing and recommendation. Each investigation allows five minutes and eight turns per specialist session. SQLite stores pending requests and session IDs. Interrupted session creation, invalid evidence or timeout sends the shipment to manual review. A hard hold still requires corrected input. Older in-flight investigations finish using their original single-session protocol. With Factory disabled, the same deterministic checks and initial choices remain available.

For a driver-specific delay, send the following event while an offer is pending. The simulator’s **driver.delayed** event also accepts a quote.

```json
{
  "type": "disruption",
  "driverDelay": true,
  "reason": "Previous delivery running late",
  "delayMinutes": 120,
  "expenseCents": 0,
  "expedited": { "delayMinutes": 35, "expenseCents": 14000 }
}
```

The optional expedited quote gives the residual delay and total incremental cost for this incident. It replaces the original figures. Supply it only when the TMS can honor the route change. The worker records the selection in the TMS exception and updates the ETA and costs. The simulator models the timing and cost only.

Open **Review exception** in the workstream to compare cost change, ETA, margin and policy flags. Approve the recommendation, select another option or reject. A replacement avoids the reported driver-specific delay and expense. The worker initially compares up to eight other eligible drivers, accounts for changes in pay and fuel, and requests fresh acceptance. In transit, reassignment requires a revised remaining-leg manifest. Routine disruptions within policy still apply automatically.

## Messages with drivers, warehouses and customers

The worker writes to the driver, the warehouse and the customer, and reads their free-text replies. Each shipment keeps the conversation in `snapshot.messages` and the questions still waiting for an answer in `snapshot.requests`.

| When                                           | To              | Message                                      | Waits for a reply |
| ---------------------------------------------- | --------------- | -------------------------------------------- | ----------------- |
| A driver is offered the load                   | driver          | pay, pickup and destination                  | yes               |
| The driver accepts                             | driver          | pickup and delivery instructions             | no                |
| The driver accepts                             | warehouse       | confirm the dock is ready at the pickup time | yes               |
| The driver accepts, and again at dispatch      | customer        | scheduled or dispatched, with the ETA        | no                |
| An approved or automatic delay changes the ETA | customer        | revised ETA                                  | no                |
| The driver is replaced or the plan is revised  | previous driver | the offer or assignment is released          | no                |
| Delivery closes                                | customer        | delivered, with the proof reference          | no                |

All outbound text comes from fixed templates filled from the shipment. A model never writes to an external party.

An incoming text arrives as a `message` event, or through `POST /messages` when the caller does not know the shipment. The worker stores it and classifies it into one intent from a fixed list: `accept`, `decline`, `counter`, `delay`, `confirm`, `question`, `other` or `unclear`, with optional `delayMinutes`, `payCents` and `reason`. It then runs the same handler as the matching structured event:

- A driver’s explicit accept, decline or counter-offer on an open offer becomes a `driver` event. Questions and conditional replies do not accept an offer or confirm dock readiness. A counter-offer still goes through the margin check.
- A driver’s delay becomes a `disruption` with `driverDelay: true`, so a text such as “I’m stuck at my previous delivery, probably another two hours” raises a 120-minute delay, the same approval and Factory investigation as the simulator’s **driver.delayed** event, and a revised ETA for the customer once it is applied.
- A warehouse confirmation closes the pickup request. A warehouse delay becomes a `disruption`.
- A customer status question gets a reply with the current ETA. Requests to change a date, window or address go to a dispatcher, including changes phrased as questions.
- An unclear reply, or one below 0.6 confidence, gets one clarifying question. A second unclear reply marks the request `escalated` and the message `needsAttention` for the dispatcher. So does anything the sender is not allowed to change by text, such as a new delivery window.

The classification can only select an intent. It cannot approve an exception, dispatch a load or choose a resolution. Treat message text as untrusted input.

Unanswered requests are chased. After `policy.followUpMinutes` (default 15) the worker sends a reminder, up to `policy.maxFollowUps` times (default 2). An offer that is still unanswered after the last reminder counts as a decline and goes to the next eligible driver. Any other unanswered request is marked `escalated`. Reminder times are saved with the shipment, so they survive a restart.

`POST /messages` takes `{from, text, contactId?, shipmentId?, sourceEventId?, offerId?, dispatchId?}`. `from` is `driver`, `warehouse` or `customer`. For a driver, `contactId` is the driver ID. Driver messages must also carry the original `offerId` before dispatch, or the original `dispatchId` once dispatched. Capture this identity when the participant sends the message and preserve it across queues and retries; never fill it from a later snapshot. Missing or stale identities return 409, including a reply to older terms offered to the same driver. The mock TMS captures this identity in the reply form and the saved Board event. Without `shipmentId` the worker picks the open shipment whose offered or assigned driver (or customer name) matches, preferring one with an open request. It returns 404 when none matches. A driver message from anyone other than the current offered or assigned driver returns 409.

## Events and decisions

[Input schemas](../../packages/workstreams/src/input.ts) define the complete contract. Money is integer US cents. Supply the customer, verified stop data, freight, route mileage, cost inputs, and driver availability from the TMS. The worker uses the supplied mileage and speed to compute travel time. Address verification, road distances, availability, remaining duty minutes and toll estimates come from upstream. Snapshot mode simulates reservations and driver messaging within each shipment. It does not coordinate shared fleet or stock across shipments.

- `revise` supplies a full replacement manifest to fix a hold or replan while waiting for a driver or in transit. An in-transit revision describes the remaining trip from its new pickup. Supply revised base financials including any sunk cost. Prior disruption expenses carry over. Releasing an assignment or changing the rate requires approval by default.
- `message` supplies `from` (`driver`, `warehouse` or `customer`), `text` and, for a driver, `contactId` and the original `offerId` or `dispatchId`. It is accepted while waiting for a driver, in transit or on hold. See the section above.
- `driver` names the offered `driverId` and the original `offerId` from `snapshot.offer` with `accepted` and optional negotiated `payCents`. Declines trigger another eligibility search and repricing. Exhaustion requests new data.
- `decision` names the pending `exceptionId` with `approved`, `by` and optional `note`. When approving, pass the selected `resolutionId` from the exception’s `resolutions`. It is required when multiple choices exist or the only choice changes the original proposal. Omit it on rejection. Approval cannot bypass missing stock, documents, capacity, hours or infeasible appointments. Dispatch rechecks these after a wait.
- `disruption` supplies `reason`, `delayMinutes` and `expenseCents`. The default per-event limits are 30 minutes and $100. The worker also checks the delivery window and 20% minimum margin. If an in-transit delay exceeds the driver’s duty budget through unloading, submit a revised plan. Approval alone cannot release this hold. If delivery has already occurred, valid proof closes the active dispatch and supersedes the forecast without adding its delay or expense. Pending proposals leave the current plan unchanged. Set per-shipment overrides in `policy`.
- `deliver` requires `dispatchId` from the original trip’s `snapshot.dispatch.id` and supplies a proof reference and `received` lines with SKU, quantity and damaged count. Missing SKUs count as shortages. Optional `actualCostCents` is the complete final cost including disruptions. It defaults to the updated estimate. Detention and additional charges increase the invoice. Settlement uses confirmed compensation. Reconciliation records discrepancies and amounts without issuing payments.
- `retry` resumes a failed operation. For an ambiguous Factory launch, check Factory first and pass the existing `factorySessionId` to attach it. Retrying without that ID starts a new session.

## Optional integrations

- **Vercel Board** uses the SDK's local backend by default. Set `WORKER_BOARD=hosted` with Board credentials and team access to post to a hosted board. Each shipment gets a separate channel. The five planning profiles post concurrently. The coordinator reads their reports before financial analysis and driver coordination begin.
- **Factory** is enabled by `FACTORY_COMPUTER_ID` and `FACTORY_API_KEY`. Use a dedicated computer with Workstreams enabled. The worker creates one coordinator workstream per shipment and up to fourteen specialist sessions per investigation, including follow-up questions. Allow session creation and messaging on the configured computer. It polls for the matching review every five seconds. A HOLD or failure to observe a matching verdict within five minutes requires human review. A pre-dispatch disruption after driver confirmation requests a new review. A later PASS preserves any outstanding human decision required by a HOLD or timeout. The worker enforces the deterministic checks even on PASS. With Factory disabled, the same checks run locally without remote agents. Hosted integrations send shipment data outside the process and may incur costs.
- **Vercel AI Gateway** classifies incoming messages when `AI_GATEWAY_API_KEY` is set. `COMMS_MODEL` selects the model (default `anthropic/claude-haiku-5.5`). Each incoming text is one short structured-output call with a 15-second limit. The prompt holds the message text, who sent it, what was asked and the offered pay or current ETA. It holds no names or phone numbers. Without the key, or when the call fails or returns something outside the schema, a built-in keyword parser classifies the text. Each stored message records which one was used in `interpretedBy`.
- **TMS** imports use `TMS_URL` and `TMS_TOKEN`. Implement a bearer-authenticated gateway with `GET shipments/:id` returning a ShipmentInput and `POST shipments/:id/events` accepting [the update payload](src/tms.ts). Both paths are relative to the configured base URL. Apply reservations, offers, instructions, dispatch and closeout from the changes in state. Each update also carries `messages`, the latest outbound texts (up to 50) with stable IDs. Store each ID once and deliver it to the driver, warehouse or customer. Deduplicate by `Idempotency-Key` and acknowledge with 2xx. The worker persists pending writes for retry. Validate new reservations against available inventory in the same transaction that claims the units. Exclude that shipment’s existing reservation. Return HTTP 409 with `{"code":"insufficient_stock"}` on a stock conflict. The worker reloads available quantities and repeats planning before offering a driver. Return driver replies and delivery through the worker events endpoint. Use the original Board event ID as `sourceEventId` on driver, disruption, revision and delivery commands. The worker persists accepted IDs per shipment and returns the current snapshot on replay. Direct snapshot submissions never write to the TMS.

### Ordering TMS writes

Each POST includes a positive integer `sequence` from the persisted shipment version. Values increase per shipment and may skip numbers. Retries reuse the same sequence, payload and `Idempotency-Key` across restarts.

At application time the gateway must atomically check the key and sequence, apply the state change and store the outcome and highest accepted sequence for that shipment. Return the original outcome for an identical retry without repeating any effects. Reject a different write at or below the highest accepted sequence with HTTP 409. Enforce this order when queued work takes effect too.

A planning hold (`needs_input` with a phase 2 exception and no plan) releases any prior reservation for the shipment. A timed-out reservation that arrives after the hold must leave the shipment on hold with no stock reserved. Enable ordering on the gateway before connecting the worker.

### Dispatch receipts

Only a payload with `dispatching: true` requests a new dispatch. The gateway must check the idempotency key and enforce `dispatch.validUntil` (epoch milliseconds) atomically. On both initial success and duplicate acknowledgement return HTTP 200 with `{"applied":true,"appliedAt":1797195067000}`. Use the original application time in epoch milliseconds, even after the deadline. The worker recalculates pickup and ETA from that time and retains the original duty cutoff. Return HTTP 410 for a first application past the deadline and prevent later application of that key.

A dispatch that expires before its first send returns to replanning locally. If a previous write may have reached the gateway, an expired retry uses `GET shipments/:id/events/:key` to reconcile the original key without resending the dispatch. Return the same timestamped HTTP 200 receipt for a prior success or HTTP 410 for a definitively unapplied, expired key. The latter requires replanning. An unknown outcome leaves the worker in a failed state with the original operation available for retry.

The worker keeps the gateway's original `dispatch.appliedAt` and the local `receivedAt`. It tolerates up to five seconds of clock skew before authorization or after receipt. It bounds `scheduleStartAt` by authorization and receipt, and never extends `validUntil` or `dutyEndsAt`. A confirmed application outside tolerance or past expiry enters `needs_input` without another dispatch attempt. The worker saves the receipt and hold, then notifies Board and Factory and sends a separate TMS status update with `dispatching: false`. A failed update can be retried with the same status key.

An authorized operator can send `{type: "reconcile_dispatch", appliedAt, by, note}` with a verified time between authorization and the earlier of receipt and expiry. If the worker clock moved backward and receipt predates authorization, wait until it recovers. The upper bound then becomes the earlier of the current worker time and the original expiry. The worker records the correction separately from the original receipt. If delivery has already occurred, proof of delivery supersedes the timing hold.
