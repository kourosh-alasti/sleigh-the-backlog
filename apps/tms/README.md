# Mock TMS

A stand-in for the freight company's transportation management system. It holds shipments, drivers, vehicles, inventory and customers, emits mock operational events to Vercel Board, and accepts the worker's updates.

Use Node 22.18 or later. From the repository root:

```bash
WORKER_TOKEN=local-worker-token TMS_URL=http://127.0.0.1:3200/api TMS_TOKEN=local-tms-token pnpm --filter @sleigh/worker dev
```

```bash
WORKER_URL=http://127.0.0.1:3100 WORKER_TOKEN=local-worker-token pnpm --filter @sleigh/tms dev
```

Open `http://127.0.0.1:3200/simulator` and press **Create demo shipment**. Data is kept in `apps/tms/.data/tms.sqlite`.

## How an event travels

1. The TMS changes its own records (for example lowers stock) and posts the event to the `tms-events` channel on Vercel Board. The message carries a `tms-event@1` data block and `type` and `shipment` labels.
2. A Board watcher on that channel ([src/board.ts](src/board.ts)) passes the event to the worker: `shipment.created` starts a workstream with `POST /imports/:id`, every other event becomes a worker command ([src/events.ts](src/events.ts)).
3. The watcher replies in the event's thread with the worker's answer. The simulator's event log shows both steps.
4. The worker writes results back through the gateway below, and the shipment page updates on its own.

```json
{
  "id": "evt-…",
  "type": "driver.delayed",
  "shipmentId": "SHP-10482",
  "occurredAt": "2026-12-13T21:21:50.810Z",
  "source": "simulator",
  "data": {
    "driverId": "drv-chen",
    "delayMinutes": 120,
    "expenseCents": 0,
    "reason": "Previous delivery running late"
  }
}
```

| Event                                | TMS change          | Worker command                 |
| ------------------------------------ | ------------------- | ------------------------------ |
| `shipment.created`                   | —                   | import the shipment            |
| `driver.accepted`, `driver.declined` | —                   | `driver` for the current offer |
| `driver.delayed`                     | driver status       | `disruption`                   |
| `inventory.shortage`                 | stock on hand       | `revise` with a fresh manifest |
| `pallet.updated`                     | units per pallet    | `revise`                       |
| `destination.changed`                | destination         | `revise`                       |
| `shipment.delivered`                 | —                   | `deliver`                      |
| `message.received`                   | stored in the inbox | `message`                      |

Driver replies require the displayed offer’s `driverId` and `offerId`. Delivery reports require the current trip’s `dispatchId`. The simulator fills in these IDs. Queued replies and proof are rejected if the offer or trip changes. Delays capture the driver and the current dispatch ID or offer ID when available. A published delay waits for the worker to acknowledge the replacement. Retries recheck the original identity, including when a new offer goes to the same driver. An expedited quote requires both `expediteDollars` and `expediteMinutes` as nonnegative whole numbers. Omit either to send a delay without a quote.

The bridge saves events blocked by Factory polling as `deferred` and retries them against fresh worker state, including after a restart. Check the event log for the final outcome.

## Messages

Open `http://127.0.0.1:3200/messages` for the simulated phones and inboxes. Pick a shipment to see one conversation each for the driver, the warehouse and the customer. The worker’s texts arrive through the gateway. Type a reply or use a quick reply, and the worker reads it and acts on it without any simulator event button. The same conversations appear on the shipment page.

A reply is a `message.received` event with `data: {party, text}`. It is posted to Board in a separate `tms-message@1` data block, because the event types of `tms-event@1` cannot be extended on an existing board. The watcher reads both. A driver reply is tied to the driver currently offered or assigned, and is refused before any driver has been offered the load. A reply that arrives while the worker is busy or waiting for an approval is saved as `deferred` and retried.

**Reminder interval** on the page sets how long the worker waits before chasing an unanswered request on shipments created afterwards. Set it to 1 minute to watch two reminders and then the offer moving to the next driver.

Scripts can emit an event without the page:

```bash
curl -X POST http://127.0.0.1:3200/simulate -H "Authorization: Bearer local-tms-token" -H "Content-Type: application/json" -d '{"shipmentId":"SHP-10482","type":"driver.delayed","data":{"delayMinutes":120}}'
```

```bash
curl -X POST http://127.0.0.1:3200/simulate -H "Authorization: Bearer local-tms-token" -H "Content-Type: application/json" -d '{"shipmentId":"SHP-10482","type":"message.received","data":{"party":"driver","text":"Stuck at my previous delivery, probably another two hours."}}'
```

## Which board

By default the TMS keeps a board inside its own process (`apps/tms/.board`), which no other process can read. To share one board with the worker and the operations app, either set `BOARD_URL` (for example after `npx vb serve`) or set `TMS_BOARD=hosted` to use the team's board on Vercel with your `vercel login`. Give the worker the same `BOARD_URL` and `WORKER_BOARD=hosted`. `TMS_BOARD_CHANNEL` changes the channel name.

## Gateway for the worker

Bearer-authenticated with `TMS_TOKEN`, at the base URL `http://127.0.0.1:3200/api`. It implements the contract in the [worker guide](../worker/README.md): `GET shipments/:id` returns a `ShipmentInput`, `POST shipments/:id/events` applies an update once per `Idempotency-Key`, stores each outbound message once and returns dispatch receipts, and `GET shipments/:id/events/:key` returns a stored receipt.

Updates carry a `sequence`; a different update at or below the highest one already applied for the shipment gets 409.

The pages need no sign-in. Anyone who can reach the server can create shipments, emit events and reset the data, so only expose it where that is acceptable. `TMS_TOKEN` protects only the worker gateway and `POST /simulate`.

Settings: `TMS_PORT` (3200), `TMS_HOST` (127.0.0.1), `TMS_TOKEN` (required beyond loopback), `TMS_DB`, `WORKER_URL`, `WORKER_TOKEN`.

Human approvals and rejections are handled in the web operations inbox at `/operations#/approvals`.
