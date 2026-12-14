import { serverless } from "@sleigh/workstreams/database";
import { prefix, tmsPath } from "./paths.ts";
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
import { createAndNotify, fire } from "./simulate.ts";
import * as views from "./views.ts";

const port = Number(process.env.TMS_PORT ?? 3200);
const hostname = process.env.TMS_HOST ?? "127.0.0.1";
// The fallback token only exists so a local demo needs no setup.
const token = process.env.TMS_TOKEN ?? "local-tms-token";
const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
if ((serverless || !loopback) && !process.env.TMS_TOKEN)
  throw new Error("Set TMS_TOKEN before listening beyond loopback");

const status = () =>
  `Board: ${boardMode} (#${channel}) · Worker: ${workerConfigured ? "connected" : "not connected"}`;
const boardNote = serverless
  ? `Events are posted to #${channel} on Vercel Board and delivered to the worker by a durable queue.`
  : boardMode === "hosted"
    ? `Each event is posted to the #${channel} channel on Vercel Board. A watcher on that channel passes it to the worker.`
    : `Each event is posted to the #${channel} channel on a Vercel Board kept inside this process. Set BOARD_URL or TMS_BOARD=hosted to post to a shared board.`;

// Reloads the page when TMS data changes, unless the user is filling a form.
const clientScript = `
let seen;
setInterval(async () => {
  try {
    const { revision } = await (await fetch("${tmsPath("/revision")}")).json();
    const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName);
    if (seen !== undefined && revision !== seen && !typing) location.reload();
    else if (seen === undefined) seen = revision;
  } catch {}
}, 1500);
`;

export const app = new Hono().basePath(prefix);
app.route("/api", gateway(token));

// Lets scripts and teammates emit a mock event without the web page.
app.post("/simulate", bearerAuth({ token }), async (c) => {
  const body: any = await c.req.json().catch(() => null);
  if (!body || typeof body.shipmentId !== "string" || !isEventType(body.type))
    return c.json({ error: "Expected {shipmentId, type, data?}" }, 400);
  if (!(await shipment(body.shipmentId))) return c.json({ error: "Unknown shipment" }, 404);
  try {
    return c.json(await fire(body.shipmentId, body.type, body.data ?? {}, "simulator"), 202);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed" }, 400);
  }
});

// The board's own routes. A hosted board calls these to wake the watcher.
if (!serverless) app.all("/board/*", (c) => team.fetch(c.req.raw));

// Pages and their forms can create shipments, emit events and reset data.
// They stay open only for a browser on this machine, for the local demo.
// Anything else must sign in with the user "tms" and TMS_TOKEN as the
// password. The Host header is checked too, because a tunnel or proxy can
// forward outside requests to a loopback listener.
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;
const signIn = basicAuth({ username: "tms", password: token });
app.use((c, next) =>
  !serverless && loopback && localHost.test(c.req.header("host") ?? "") ? next() : signIn(c, next),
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
app.get("/revision", async (c) => c.json({ revision: await currentRevision() }));

app.get("/", async (c) => c.html(await views.dashboard(status())));
app.get("/shipments", async (c) => c.html(await views.shipmentsPage(status())));
app.get("/shipments/new", async (c) =>
  c.html(await views.newShipmentPage(status(), demoShipment())),
);
app.get("/drivers", async (c) => c.html(await views.driversPage(status())));
app.get("/vehicles", async (c) => c.html(await views.vehiclesPage(status())));
app.get("/inventory", async (c) => c.html(await views.inventoryPage(status())));
app.get("/customers", async (c) => c.html(await views.customersPage(status())));
app.get("/simulator", async (c) =>
  c.html(await views.simulatorPage(status(), c.req.query("shipment"), boardNote)),
);

app.get("/shipments/:id", async (c) => {
  const s = await shipment(c.req.param("id"));
  return s ? c.html(await views.shipmentPage(status(), s)) : c.notFound();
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
    : !(await lane(draft.origin, draft.destination))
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
  if (problem) return c.html(await views.newShipmentPage(status(), draft, problem), 400);
  const id = await createAndNotify(
    {
      ...draft,
      ...Object.fromEntries(Object.entries(windows).map(([key, d]) => [key, d.toISOString()])),
    } as typeof draft,
    "dispatcher",
    Boolean(form.notify),
  );
  return c.redirect(tmsPath("/shipments/" + id), 303);
});

app.post("/simulator/fire", async (c) => {
  const form = await c.req.parseBody();
  const back =
    typeof form.returnTo === "string" &&
    form.returnTo.startsWith("/") &&
    !form.returnTo.startsWith("//")
      ? form.returnTo
      : "/simulator";
  if (
    typeof form.shipmentId !== "string" ||
    !isEventType(form.type) ||
    !(await shipment(form.shipmentId))
  )
    return c.text("Unknown shipment or event type", 400);
  try {
    await fire(form.shipmentId, form.type, form, "simulator");
  } catch (error) {
    return c.text(error instanceof Error ? error.message : "Could not emit the event", 400);
  }
  return c.redirect(tmsPath(back), 303);
});

// Only same-site paths are accepted as a place to return to after a form post.
const localPath = (value: unknown, fallback: string) =>
  typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : fallback;

app.get("/messages", async (c) =>
  c.html(await views.messagesPage(status(), c.req.query("shipment"))),
);

// A reply typed on the Messages page, as the driver, the warehouse or the customer.
app.post("/messages/reply", async (c) => {
  const form = await c.req.parseBody();
  if (typeof form.shipmentId !== "string" || !(await shipment(form.shipmentId)))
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
  return c.redirect(
    tmsPath(localPath(form.returnTo, "/messages?shipment=" + form.shipmentId)),
    303,
  );
});

app.post("/messages/settings", async (c) => {
  const form = await c.req.parseBody();
  const minutes = Number(form.followUpMinutes);
  if (!Number.isFinite(minutes) || minutes < 0.1 || minutes > 10_080)
    return c.text("Enter a number of minutes between 0.1 and 10080", 400);
  await setSetting("follow_up_minutes", String(minutes));
  return c.redirect(tmsPath("/messages"), 303);
});

app.post("/simulator/demo", async (c) => {
  const id = await createAndNotify(demoShipment(), "dispatcher");
  return c.redirect(tmsPath("/shipments/" + id), 303);
});

app.post("/simulator/reset", async (c) => {
  await resetData();
  return c.redirect(tmsPath("/simulator"), 303);
});

app.onError((error, c) => {
  // Lets the sign-in challenge (401) and similar responses through unchanged.
  if (error instanceof HTTPException) return error.getResponse();
  console.error(`${c.req.method} ${c.req.path} failed`, error);
  return c.text("TMS error. Check the server log.", 500);
});

export default app;

if (!serverless) {
  const server = serve({ fetch: app.fetch, port, hostname }, () => {
    console.log(`Mock TMS listening on http://${hostname}:${port}`);
    // Opening the board starts the watcher that passes events to the worker.
    startBoard().catch((error) =>
      console.error("Vercel Board is not reachable:", error?.message ?? error),
    );
  });

  const retries = setInterval(async () => {
    if (workerConfigured)
      void retryDeferred().catch((error) => console.error("Deferred event retry failed", error));
  }, 1000);

  async function shutdown() {
    clearInterval(retries);
    server.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await closeDb();
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
