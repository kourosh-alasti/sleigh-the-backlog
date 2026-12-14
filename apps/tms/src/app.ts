import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import { bearerAuth } from "hono/bearer-auth";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { boardMode, channel, startBoard, team } from "./board.ts";
import { retryDeferred, workerConfigured } from "./bridge.ts";
import {
  closeDb,
  createShipment,
  currentRevision,
  defaultWindows,
  demoShipment,
  lane,
  resetData,
  setSetting,
  shipment,
} from "./db.ts";
import { isEventType } from "./events.ts";
import { gateway } from "./gateway.ts";
import { fire } from "./simulate.ts";
import * as views from "./views.ts";

const port = Number(process.env.TMS_PORT ?? 3200);
const hostname = process.env.TMS_HOST ?? "127.0.0.1";
// The fallback token only exists so a local demo needs no setup.
const token = process.env.TMS_TOKEN ?? "local-tms-token";
const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
if (!loopback && !process.env.TMS_TOKEN)
  throw new Error("Set TMS_TOKEN before listening beyond loopback");

const status = () =>
  `Board: ${boardMode} (#${channel}) · Worker: ${workerConfigured ? process.env.WORKER_URL : "not connected"}`;
const boardNote =
  boardMode === "hosted"
    ? `Each event is posted to the #${channel} channel on Vercel Board. A watcher on that channel passes it to the worker.`
    : `Each event is posted to the #${channel} channel on a Vercel Board kept inside this process. Set BOARD_URL or TMS_BOARD=hosted to post to a shared board.`;

// Reloads the page when TMS data changes, unless the user is filling a form.
const clientScript = `
let seen;
setInterval(async () => {
  try {
    const { revision } = await (await fetch("/revision")).json();
    const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName);
    if (seen !== undefined && revision !== seen && !typing) location.reload();
    else if (seen === undefined) seen = revision;
  } catch {}
}, 1500);
`;

const app = new Hono();
app.route("/api", gateway(token));

// Lets scripts and teammates emit a mock event without the web page.
app.post("/simulate", bearerAuth({ token }), async (c) => {
  const body: any = await c.req.json().catch(() => null);
  if (!body || typeof body.shipmentId !== "string" || !isEventType(body.type))
    return c.json({ error: "Expected {shipmentId, type, data?}" }, 400);
  if (!shipment(body.shipmentId)) return c.json({ error: "Unknown shipment" }, 404);
  try {
    return c.json(await fire(body.shipmentId, body.type, body.data ?? {}, "simulator"), 202);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed" }, 400);
  }
});

// The board's own routes. A hosted board calls these to wake the watcher.
app.all("/board/*", (c) => team.fetch(c.req.raw));

// Pages and their forms can create shipments, emit events and reset data.
// They stay open only for a browser on this machine, for the local demo.
// Anything else must sign in with the user "tms" and TMS_TOKEN as the
// password. The Host header is checked too, because a tunnel or proxy can
// forward outside requests to a loopback listener.
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;
const signIn = basicAuth({ username: "tms", password: token });
app.use((c, next) =>
  loopback && localHost.test(c.req.header("host") ?? "") ? next() : signIn(c, next),
);
app.use(secureHeaders());
app.use(csrf());
app.use(async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});

app.get("/client.js", (c) =>
  c.body(clientScript, 200, { "Content-Type": "text/javascript; charset=utf-8" }),
);
app.get("/revision", (c) => c.json({ revision: currentRevision() }));

app.get("/", (c) => c.html(views.dashboard(status())));
app.get("/shipments", (c) => c.html(views.shipmentsPage(status())));
app.get("/shipments/new", (c) => c.html(views.newShipmentPage(status(), demoShipment())));
app.get("/drivers", (c) => c.html(views.driversPage(status())));
app.get("/vehicles", (c) => c.html(views.vehiclesPage(status())));
app.get("/inventory", (c) => c.html(views.inventoryPage(status())));
app.get("/customers", (c) => c.html(views.customersPage(status())));
app.get("/simulator", (c) =>
  c.html(views.simulatorPage(status(), c.req.query("shipment"), boardNote)),
);

app.get("/shipments/:id", (c) => {
  const s = shipment(c.req.param("id"));
  return s ? c.html(views.shipmentPage(status(), s)) : c.notFound();
});

app.post("/shipments", async (c) => {
  const form = await c.req.parseBody();
  const field = (name: string) =>
    typeof form[name] === "string" ? (form[name] as string).trim() : "";
  const time = (name: string) => new Date(field(name));
  const windows = {
    pickup_from: time("pickup_from"),
    pickup_to: time("pickup_to"),
    deliver_from: time("deliver_from"),
    deliver_to: time("deliver_to"),
  };
  const draft = {
    ...demoShipment(),
    ...defaultWindows(),
    customer_id: field("customer_id"),
    origin: field("origin"),
    destination: field("destination"),
    items: [{ sku: field("sku"), quantity: Math.round(Number(field("quantity"))) }],
    declared_pallets: Math.round(Number(field("declared_pallets"))),
    declared_weight_lb: Number(field("declared_weight_lb")),
    trailer: field("trailer") as "dry-van" | "reefer" | "flatbed",
    rate_cents: Math.round(Number(field("rate")) * 100),
    driver_id: field("driver_id"),
  };
  const problem = Object.values(windows).some((d) => Number.isNaN(d.getTime()))
    ? "Enter all four appointment times."
    : !lane(draft.origin, draft.destination)
      ? `No lane on file between ${draft.origin} and ${draft.destination}.`
      : !(
            draft.items[0].quantity > 0 &&
            draft.declared_pallets > 0 &&
            draft.rate_cents > 0 &&
            draft.declared_weight_lb > 0
          )
        ? "Quantity, pallets, weight and rate must be greater than zero."
        : !["dry-van", "reefer", "flatbed"].includes(draft.trailer)
          ? "Choose a trailer type."
          : undefined;
  if (problem) return c.html(views.newShipmentPage(status(), draft, problem), 400);
  const id = createShipment(
    {
      ...draft,
      ...Object.fromEntries(Object.entries(windows).map(([key, d]) => [key, d.toISOString()])),
    } as typeof draft,
    "dispatcher",
  );
  if (form.notify) await fire(id, "shipment.created", {}, "dispatcher");
  return c.redirect("/shipments/" + id, 303);
});

app.post("/simulator/fire", async (c) => {
  const form = await c.req.parseBody();
  const back =
    typeof form.returnTo === "string" &&
    form.returnTo.startsWith("/") &&
    !form.returnTo.startsWith("//")
      ? form.returnTo
      : "/simulator";
  if (typeof form.shipmentId !== "string" || !isEventType(form.type) || !shipment(form.shipmentId))
    return c.text("Unknown shipment or event type", 400);
  try {
    await fire(form.shipmentId, form.type, form, "simulator");
  } catch (error) {
    return c.text(error instanceof Error ? error.message : "Could not emit the event", 400);
  }
  return c.redirect(back, 303);
});

// Only same-site paths are accepted as a place to return to after a form post.
const localPath = (value: unknown, fallback: string) =>
  typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : fallback;

app.get("/messages", (c) => c.html(views.messagesPage(status(), c.req.query("shipment"))));

// A reply typed on the Messages page, as the driver, the warehouse or the customer.
app.post("/messages/reply", async (c) => {
  const form = await c.req.parseBody();
  if (typeof form.shipmentId !== "string" || !shipment(form.shipmentId))
    return c.text("Unknown shipment", 400);
  try {
    await fire(
      form.shipmentId,
      "message.received",
      {
        party: form.party,
        text: form.text,
        contactId: form.contactId,
        offerId: form.offerId,
        dispatchId: form.dispatchId,
      },
      "inbox",
    );
  } catch (error) {
    return c.text(error instanceof Error ? error.message : "Could not send the message", 400);
  }
  return c.redirect(localPath(form.returnTo, "/messages?shipment=" + form.shipmentId), 303);
});

app.post("/messages/settings", async (c) => {
  const form = await c.req.parseBody();
  const minutes = Number(form.followUpMinutes);
  if (!Number.isFinite(minutes) || minutes < 0.1 || minutes > 10_080)
    return c.text("Enter a number of minutes between 0.1 and 10080", 400);
  setSetting("follow_up_minutes", String(minutes));
  return c.redirect("/messages", 303);
});

app.post("/simulator/demo", async (c) => {
  const id = createShipment(demoShipment(), "dispatcher");
  await fire(id, "shipment.created", {}, "dispatcher");
  return c.redirect("/shipments/" + id, 303);
});

app.post("/simulator/reset", (c) => {
  resetData();
  return c.redirect("/simulator", 303);
});

app.onError((error, c) => {
  // Lets the sign-in challenge (401) and similar responses through unchanged.
  if (error instanceof HTTPException) return error.getResponse();
  console.error(`${c.req.method} ${c.req.path} failed`, error);
  return c.text("TMS error. Check the server log.", 500);
});

const server = serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`Mock TMS listening on http://${hostname}:${port}`);
  // Opening the board starts the watcher that passes events to the worker.
  startBoard().catch((error) =>
    console.error("Vercel Board is not reachable:", error?.message ?? error),
  );
});

const retries = setInterval(() => {
  if (workerConfigured)
    void retryDeferred().catch((error) => console.error("Deferred event retry failed", error));
}, 1000);

function shutdown() {
  clearInterval(retries);
  server.close();
  if ("closeAllConnections" in server) server.closeAllConnections();
  closeDb();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
