// Isolated loopback demo. No environment credentials, TMS writes or hosted integrations.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { workerClient, shipmentSchema, type Action } from "@sleigh/workstreams";
import { api } from "../worker/src/api.ts";
import { Collaboration, shipmentBoard } from "../worker/src/collaboration.ts";
import { example } from "../worker/src/example.ts";
import { Worker } from "../worker/src/worker.ts";
import { operations } from "./src/operations.ts";

class DemoTeam extends Collaboration {
  private interrupt = true;
  override async publish(...args: Parameters<Collaboration["publish"]>) {
    if (this.interrupt && args[0].w.shipmentId === "SHP-10485") {
      this.interrupt = false;
      throw new Error("Simulated Board interruption");
    }
    return super.publish(...args);
  }
}
const worker = new Worker(":memory:", new DemoTeam(shipmentBoard("memory")), 25);
const token = randomUUID();
const hostname = "127.0.0.1";
const service = serve({ hostname, port: 0, fetch: api(worker, token).fetch });
await new Promise<void>((resolve) => service.once("listening", resolve));
const address = service.address();
if (!address || typeof address === "string") throw new Error("Local worker unavailable");
const client = workerClient("http://127.0.0.1:" + address.port, token);
const user = { id: "demo-operator", name: "Demo Operator", canAct: true, demo: true };
const app = new Hono();
app.use("*", async (c, next) => {
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(c.req.header("host") ?? "")) return c.notFound();
  await next();
});
app.get("/", (c) => c.redirect("/operations"));
app.route(
  "/operations",
  operations(
    client,
    async () => user,
    () => user,
  ),
);
serve({ hostname, port: Number(process.env.PORT ?? 3000), fetch: app.fetch }, (info) =>
  console.log("Operations demo at http://127.0.0.1:" + info.port),
);

const loads = [
  ["Oakland", "Reno", "Evergreen Outfitters", "Priya Nair", 215, 1640, "closed"],
  ["Los Angeles", "San Diego", "Pacific Medical Supply", "Luis Ramirez", 120, 1520, "transit"],
  ["Fresno", "Sacramento", "Sierra Home Goods", "Dana Whitfield", 170, 1460, "closed"],
  ["San Jose", "Oakland", "Evergreen Outfitters", "Priya Nair", 42, 1310, "shortage"],
  ["Fresno", "Los Angeles", "Sierra Home Goods", "Dana Whitfield", 220, 1590, "failed"],
  ["Sacramento", "Reno", "Pacific Medical Supply", "Luis Ramirez", 132, 1610, "offer"],
  ["San Jose", "San Diego", "Sierra Home Goods", "Dana Whitfield", 450, 1650, "margin"],
  ["Oakland", "Los Angeles", "Evergreen Outfitters", "Priya Nair", 370, 1850, "delay"],
  ["Sacramento", "Los Angeles", "Pacific Medical Supply", "Luis Ramirez", 385, 1900, "late-text"],
] as const;
for (const [index, [from, to, customer, name, miles, rate, scenario]] of loads.entries()) {
  const id = "SHP-" + (10481 + index);
  const input = shipmentSchema.parse(example(id));
  const m = input.manifest;
  m.customer = customer;
  m.pickup.address = "100 Warehouse Ave, " + from + ", CA";
  m.destination.address = "12 Market St, " + to + ", " + (to === "Reno" ? "NV" : "CA");
  m.routeMiles = miles;
  m.drivers[0].name = name;
  m.revenueCents = rate * 100;
  if (scenario === "shortage") m.items[0].available = 50;
  await worker.create(input);
  async function settle(event?: Action) {
    const snapshot = (await worker.get(id))!;
    if (event) await worker.send(id, snapshot.version, event);
    while ((await worker.get(id))?.status === "running") await delay(20);
    return (await worker.get(id))!;
  }
  const offer = await settle();
  if (scenario === "offer" || !offer.offer) continue;
  const assigned = await settle({
    type: "driver",
    offerId: offer.offer.offerId,
    driverId: offer.offer.id,
    accepted: true,
  });
  if (assigned.status !== "in_transit") continue;
  if (scenario === "closed")
    await settle({
      type: "deliver",
      dispatchId: assigned.dispatch!.id,
      proof: "POD-" + id,
      received: [{ sku: "BOX", quantity: 120, damaged: 0 }],
      detentionCents: 0,
      additionalCents: 0,
    });
  // The driver writes in plain words. The worker reads the delay out of the
  // text and handles it like a reported disruption.
  if (scenario === "transit")
    await settle({
      type: "message",
      from: "driver",
      contactId: assigned.assignment!.id,
      dispatchId: assigned.dispatch!.id,
      text: "Running about 20 minutes behind, traffic on the 5.",
    });
  if (scenario === "late-text")
    await settle({
      type: "message",
      from: "driver",
      contactId: assigned.assignment!.id,
      dispatchId: assigned.dispatch!.id,
      text: "Hey, I'm stuck at my previous delivery. Probably another two hours before I can leave.",
    });
  if (scenario === "delay")
    await settle({
      type: "disruption",
      reason: "Traffic detour on I-5",
      delayMinutes: 65,
      expenseCents: 12500,
    });
}
