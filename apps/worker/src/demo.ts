import { workerClient, type ShipmentEvent, type Workstream } from "@sleigh/workstreams";
import { example } from "./example.ts";

const client = workerClient(
  process.env.WORKER_URL ?? "http://127.0.0.1:" + (process.env.WORKER_PORT ?? 3100),
  process.env.WORKER_TOKEN,
);
const { shipmentId } = await client.create(example());
console.log("Tracking", shipmentId);
const stream = await client.live(shipmentId);
let buffer = "";
let simulated = false;
for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
  buffer += chunk;
  const frames = buffer.split("\n\n");
  buffer = frames.pop()!;
  for (const frame of frames) {
    const line = frame.split("\n").find((l) => l.startsWith("data:"));
    if (!line) continue;
    const w: Workstream = JSON.parse(line.slice(5));
    console.log(w.version, w.status, w.activity.at(-1)?.result ?? "");
    let event: ShipmentEvent | undefined;
    if (w.status === "awaiting_response")
      event = { type: "driver", offerId: w.offer!.offerId, driverId: w.offer!.id, accepted: true };
    if (w.status === "in_transit") {
      event = simulated
        ? {
            type: "deliver",
            dispatchId: w.dispatch!.id,
            proof: "demo-POD",
            received: [{ sku: "BOX", quantity: 120, damaged: 0 }],
          }
        : { type: "disruption", reason: "Traffic detour", delayMinutes: 20, expenseCents: 2500 };
      simulated = true;
    }
    if (w.status === "failed" || w.status === "needs_input" || w.status === "awaiting_approval") {
      throw new Error(w.error ?? "Manual intervention required for " + w.exceptions.at(-1)?.id);
    }
    if (event) await client.send(shipmentId, w.version, event);
    if (w.status === "closed") console.log(w.delivery);
  }
}
