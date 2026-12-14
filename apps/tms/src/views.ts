import { tmsPath, prefix } from "./paths.ts";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { all, followUpMinutes, get, lane, lines, shipment } from "./db.ts";
import type {
  Customer,
  Driver,
  EventRow,
  HistoryRow,
  Lane,
  MessageRow,
  ShipmentRow,
  Stock,
  Vehicle,
} from "./db.ts";
import { eventDriver, eventTypes, parties, platform } from "./events.ts";
import type { Field, Party } from "./events.ts";
import { clock, dateTime, money } from "./format.ts";

type Markup = HtmlEscapedString | Promise<HtmlEscapedString> | string;

const nav = [
  ["/", "Dashboard"],
  ["/shipments", "Shipments"],
  ["/drivers", "Drivers"],
  ["/vehicles", "Vehicles"],
  ["/inventory", "Inventory"],
  ["/customers", "Customers"],
  ["/simulator", "Event simulator"],
  ["/messages", "Messages"],
];

const styles = `
:root { font: 13px/1.4 "Segoe UI", Tahoma, Arial, sans-serif; color: #1c2733; background: #e9edf1; }
* { box-sizing: border-box; }
body { margin: 0; display: grid; grid-template-columns: 190px 1fr; min-height: 100vh; }
aside { background: #1f3550; color: #cfd9e4; }
aside h1 { margin: 0; padding: 14px 16px; font-size: 15px; color: #fff; background: #172a40; letter-spacing: .02em; }
aside h1 small { display: block; font-weight: 400; font-size: 11px; color: #8fa5bd; }
aside a { display: block; padding: 8px 16px; color: inherit; text-decoration: none; border-left: 3px solid transparent; }
aside a:hover { background: #29425f; }
aside a.on { background: #29425f; border-left-color: #f0a43a; color: #fff; }
header { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 16px; background: #fff; border-bottom: 1px solid #c5ced8; }
header h2 { margin: 0; font-size: 16px; }
header .meta { color: #5b6b7c; font-size: 12px; }
main { padding: 12px 16px 32px; min-width: 0; }
section { background: #fff; border: 1px solid #c5ced8; margin-bottom: 12px; }
section > h3 { margin: 0; padding: 6px 10px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: #3c4d5f; background: #f3f5f8; border-bottom: 1px solid #c5ced8; }
section > .body { padding: 10px; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 5px 10px; text-align: left; border-bottom: 1px solid #e3e8ee; vertical-align: top; }
th { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #5b6b7c; background: #f8f9fb; white-space: nowrap; }
tr:last-child td { border-bottom: 0; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
a { color: #1a5fb4; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px 16px; }
.grid dt, label span { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #5b6b7c; }
.grid dd { margin: 0; font-weight: 600; }
.cols { display: grid; grid-template-columns: 3fr 2fr; gap: 12px; align-items: start; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 12px; }
.tile { background: #fff; border: 1px solid #c5ced8; padding: 10px 12px; }
.tile b { display: block; font-size: 22px; }
.tag { display: inline-block; padding: 1px 7px; border-radius: 2px; font-size: 11px; font-weight: 600; background: #e3e8ee; color: #3c4d5f; white-space: nowrap; }
.tag.ok { background: #d9efdd; color: #1d6b31; }
.tag.warn { background: #fdebc8; color: #8a5a00; }
.tag.bad { background: #f9d7d7; color: #9b1c1c; }
.tag.info { background: #d8e7fa; color: #174f93; }
input, select, button { font: inherit; padding: 4px 6px; border: 1px solid #a9b6c4; border-radius: 2px; background: #fff; min-width: 0; }
input[type=number] { width: 90px; }
button { background: #1f3550; color: #fff; border-color: #1f3550; cursor: pointer; white-space: nowrap; }
button.light { background: #fff; color: #1f3550; }
button:hover { filter: brightness(1.15); }
form.inline { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: end; }
form.stack { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 16px; }
form.stack label input, form.stack label select { width: 100%; }
.note { color: #5b6b7c; font-size: 12px; }
.warnbox { padding: 8px 10px; background: #fdebc8; border: 1px solid #e5c37a; margin-bottom: 12px; }
code { font: 12px ui-monospace, Menlo, monospace; }
.threads { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; align-items: start; }
.thread { border: 1px solid #c5ced8; background: #f8f9fb; display: flex; flex-direction: column; }
.thread > h4 { margin: 0; padding: 6px 10px; font-size: 12px; background: #fff; border-bottom: 1px solid #c5ced8; }
.thread > h4 small { font-weight: 400; color: #5b6b7c; }
.bubbles { display: flex; flex-direction: column; gap: 6px; padding: 10px; max-height: 420px; overflow-y: auto; }
.bubble { max-width: 88%; padding: 6px 9px; border-radius: 10px; background: #fff; border: 1px solid #d5dde6; align-self: flex-start; white-space: pre-wrap; overflow-wrap: anywhere; }
.bubble.mine { align-self: flex-end; background: #d8e7fa; border-color: #b6cfee; }
.bubble small { display: block; margin-top: 2px; color: #5b6b7c; font-size: 10px; }
.thread form { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 10px; border-top: 1px solid #c5ced8; background: #fff; }
.thread form input[name=text] { flex: 1; }
.thread form.quick button { background: #fff; color: #1f3550; white-space: normal; text-align: left; font-size: 12px; }
.diff { color: #9b1c1c; font-weight: 600; }
@media (max-width: 900px) { body { grid-template-columns: 1fr; } .cols { grid-template-columns: 1fr; } }
`;

export function layout(path: string, title: string, meta: string, content: Markup | Markup[]) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · Meridian TMS</title>
        <style>
          ${raw(styles)}
        </style>
        <script src="${prefix}/client.js" defer></script>
      </head>
      <body>
        <aside>
          <h1>Meridian TMS <small>Transportation management</small></h1>
          ${nav.map(
            ([href, label]) =>
              html`<a href="${tmsPath(href)}" class="${path === href ? "on" : ""}">${label}</a>`,
          )}
        </aside>
        <div>
          <header>
            <h2>${title}</h2>
            <span class="meta">${meta}</span>
          </header>
          <main>${content}</main>
        </div>
      </body>
    </html>`;
}

function tone(status: string) {
  if (/Delivered|Accepted|posted|accepted|Available/i.test(status)) return "ok";
  if (/hold|approval|Awaiting|Delayed|waiting|posting/i.test(status)) return "warn";
  if (/error|failed|rejected|refused/i.test(status)) return "bad";
  if (/Planning|transit|New/i.test(status)) return "info";
  return "";
}
const tag = (status: string) => html`<span class="tag ${tone(status)}">${status}</span>`;
const section = (title: string, body: Markup | Markup[] | string, padded = false) =>
  html`<section>
    <h3>${title}</h3>
    ${padded ? html`<div class="body">${body}</div>` : body}
  </section>`;
const empty = (columns: number, text: string) =>
  html`<tr>
    <td colspan="${columns}" class="note">${text}</td>
  </tr>`;

const customers = async () => await all<Customer>("SELECT * FROM customers ORDER BY name");
const drivers = async () => await all<Driver>("SELECT * FROM drivers ORDER BY name");
const customerName = async (id: string) => (await customers()).find((c) => c.id === id)?.name ?? id;
const driverName = async (id: string | null) =>
  (await drivers()).find((d) => d.id === id)?.name ?? "Unassigned";
const cargo = (s: ShipmentRow) =>
  lines(s)
    .map((line) => `${line.quantity} × ${line.sku}`)
    .join(", ");

async function shipmentTable(rows: ShipmentRow[]) {
  return html`<table>
    <tr>
      <th>Shipment</th>
      <th>Customer</th>
      <th>Lane</th>
      <th>Cargo</th>
      <th class="num">Pallets</th>
      <th class="num">Rate</th>
      <th>Driver</th>
      <th>Deliver by</th>
      <th>Status</th>
    </tr>
    ${
      rows.length
        ? await Promise.all(
            rows.map(
              async (s) =>
                html`<tr>
                  <td><a href="${prefix}/shipments/${s.id}">${s.id}</a></td>
                  <td>${await customerName(s.customer_id)}</td>
                  <td>${s.origin} → ${s.destination}</td>
                  <td>${cargo(s)}</td>
                  <td class="num">${s.declared_pallets}</td>
                  <td class="num">${money(s.rate_cents)}</td>
                  <td>${await driverName(s.driver_id)}</td>
                  <td>${dateTime(s.deliver_to)}</td>
                  <td>${tag(s.status)}</td>
                </tr>`,
            ),
          )
        : empty(9, "No shipments")
    }
  </table>`;
}

function eventLog(rows: EventRow[]) {
  return html`<table>
    <tr>
      <th>Time</th>
      <th>Event</th>
      <th>Shipment</th>
      <th>Details</th>
      <th>Vercel Board</th>
      <th>Worker</th>
    </tr>
    ${
      rows.length
        ? rows.map(
            (e) =>
              html`<tr>
                <td>${clock(e.at)}</td>
                <td><code>${e.type}</code></td>
                <td><a href="${prefix}/shipments/${e.shipment_id}">${e.shipment_id}</a></td>
                <td>
                  ${
                    Object.entries(JSON.parse(e.data) as Record<string, unknown>)
                      .map(([key, value]) => `${key}: ${value}`)
                      .join(", ") || "—"
                  }
                </td>
                <td>
                  ${tag(e.board_status)}
                  ${e.board_status === "failed" ? html`<div class="note">${e.board_detail}</div>` : ""}
                </td>
                <td>
                  ${tag(e.worker_status)}
                  <div class="note">${e.worker_detail ?? ""}</div>
                </td>
              </tr>`,
          )
        : empty(6, "No events emitted yet")
    }
  </table>`;
}

const recentEvents = async (limit: number, shipmentId?: string) =>
  shipmentId
    ? await all<EventRow>(
        "SELECT * FROM events WHERE shipment_id = ? ORDER BY at DESC LIMIT ?",
        shipmentId,
        limit,
      )
    : await all<EventRow>("SELECT * FROM events ORDER BY at DESC LIMIT ?", limit);

export async function dashboard(status: string) {
  const rows = await all<ShipmentRow>("SELECT * FROM shipments ORDER BY created_at DESC");
  const count = (test: (s: ShipmentRow) => boolean) => rows.filter(test).length;
  const tiles = [
    ["Open shipments", count((s) => s.status !== "Delivered")],
    ["In transit", count((s) => s.status === "In transit")],
    ["Needs attention", count((s) => /hold|approval|error/i.test(s.status))],
    ["Delivered", count((s) => s.status === "Delivered")],
    ["Available drivers", (await drivers()).filter((d) => d.available).length],
  ];
  const history = await all<HistoryRow>("SELECT * FROM history ORDER BY id DESC LIMIT 12");
  return layout("/", "Dashboard", status, [
    html`<div class="tiles">
      ${tiles.map(([label, value]) => html`<div class="tile"><b>${value}</b>${label}</div>`)}
    </div>`,
    section("Open shipments", await shipmentTable(rows.filter((s) => s.status !== "Delivered"))),
    html`<div class="cols">
      ${section("Recent events sent to Vercel Board", eventLog(await recentEvents(8)))}
      ${section("Recent activity", historyTable(history, true))}
    </div>`,
  ]);
}

function historyTable(rows: HistoryRow[], withShipment = false) {
  return html`<table>
    <tr>
      <th>Time</th>
      ${withShipment ? html`<th>Shipment</th>` : ""}
      <th>By</th>
      <th>Change</th>
    </tr>
    ${
      rows.length
        ? rows.map(
            (h) =>
              html`<tr>
                <td style="white-space:nowrap">${dateTime(h.at)}</td>
                ${withShipment ? html`<td><a href="${prefix}/shipments/${h.shipment_id}">${h.shipment_id}</a></td>` : ""}
                <td>${tag(h.actor)}</td>
                <td>${h.summary}</td>
              </tr>`,
          )
        : empty(4, "No changes yet")
    }
  </table>`;
}

export async function shipmentsPage(status: string) {
  return layout("/shipments", "Shipments", status, [
    html`<p>
      <a href="${prefix}/shipments/new"><button>New shipment</button></a>
    </p>`,
    section(
      "All shipments",
      await shipmentTable(
        await all<ShipmentRow>("SELECT * FROM shipments ORDER BY created_at DESC"),
      ),
    ),
  ]);
}

const local = (iso: string) => {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export async function newShipmentPage(
  status: string,
  draft: Omit<
    ShipmentRow,
    "id" | "status" | "platform" | "reserved" | "created_at" | "updated_at" | "items"
  > & { items: { sku: string; quantity: number }[] },
  error?: string,
) {
  const cities = (await all<{ city: string }>("SELECT city FROM locations ORDER BY city")).map(
    (r) => r.city,
  );
  const stock = await all<Stock>("SELECT * FROM inventory ORDER BY sku");
  const select = (name: string, label: string, options: [string, string][], value: string | null) =>
    html`<label
      ><span>${label}</span>
      <select name="${name}">
        ${options.map(([id, text]) => html`<option value="${id}" ${id === value ? "selected" : ""}>${text}</option>`)}
      </select></label
    >`;
  const input = (name: string, label: string, type: string, value: string | number) =>
    html`<label
      ><span>${label}</span><input name="${name}" type="${type}" value="${value}" required
    /></label>`;
  return layout("/shipments", "New shipment", status, [
    error ? html`<div class="warnbox">${error}</div>` : "",
    section(
      "Shipment details",
      html`<form method="post" action="${prefix}/shipments" class="stack">
        ${select(
          "customer_id",
          "Customer",
          (await customers()).map((c) => [c.id, c.name]),
          draft.customer_id,
        )}
        ${select(
          "origin",
          "Origin",
          cities.map((c) => [c, c]),
          draft.origin,
        )}
        ${select(
          "destination",
          "Destination",
          cities.map((c) => [c, c]),
          draft.destination,
        )}
        ${select(
          "sku",
          "Cargo (SKU)",
          stock.map((i) => [i.sku, `${i.sku} — ${i.description}`]),
          draft.items[0].sku,
        )}
        ${input("quantity", "Quantity (units)", "number", draft.items[0].quantity)}
        ${input("declared_pallets", "Pallets (declared)", "number", draft.declared_pallets)}
        ${input("declared_weight_lb", "Weight (lb, declared)", "number", draft.declared_weight_lb)}
        ${select(
          "trailer",
          "Trailer",
          [
            ["dry-van", "Dry van"],
            ["reefer", "Reefer"],
            ["flatbed", "Flatbed"],
          ],
          draft.trailer,
        )}
        ${input("rate", "Customer rate ($)", "number", draft.rate_cents / 100)}
        ${select(
          "driver_id",
          "Assigned driver",
          (await drivers()).map((d) => [d.id, `${d.name} (${d.vehicle_id})`]),
          draft.driver_id,
        )}
        ${input("pickup_from", "Pickup from", "datetime-local", local(draft.pickup_from))}
        ${input("pickup_to", "Pickup until", "datetime-local", local(draft.pickup_to))}
        ${input("deliver_from", "Deliver from", "datetime-local", local(draft.deliver_from))}
        ${input("deliver_to", "Delivery deadline", "datetime-local", local(draft.deliver_to))}
        <label
          ><span>Operations platform</span
          ><input type="checkbox" name="notify" checked style="width:auto" /> Emit
          <code>shipment.created</code></label
        >
        <div style="align-self:end"><button>Create shipment</button></div>
      </form>`,
      true,
    ),
  ]);
}

async function fieldInput(field: Field, s: ShipmentRow) {
  if (field.kind === "destination") {
    const options = (
      await all<Lane>("SELECT * FROM lanes WHERE origin = ? OR destination = ?", s.origin, s.origin)
    )
      .map((l) => (l.origin === s.origin ? l.destination : l.origin))
      .filter((city) => city !== s.destination);
    return html`<select name="${field.name}">
      ${options.map((city) => html`<option>${city}</option>`)}
    </select>`;
  }
  return html`<input
    name="${field.name}"
    type="${field.kind}"
    value="${field.value}"
    ${field.kind === "number" ? "min=0" : ""}
    aria-label="${field.label}"
  />`;
}

// One row per event type, each with its own inputs and a button that emits it.
export async function eventPanel(s: ShipmentRow, returnTo: string) {
  const current = platform(s);
  return html`<table>
    <tr>
      <th>Event</th>
      <th>What it simulates</th>
      <th>Details</th>
      <th></th>
    </tr>
    ${await Promise.all(
      Object.entries(eventTypes)
        .filter(([type]) => type !== "message.received")
        .map(
          async ([type, definition]) =>
            html`<tr>
              <td><code>${type}</code></td>
              <td>${definition.summary}</td>
              <td colspan="2">
                <form method="post" action="${prefix}/simulator/fire" class="inline">
                  <input type="hidden" name="shipmentId" value="${s.id}" />
                  <input type="hidden" name="type" value="${type}" />
                  ${type.startsWith("driver.") ? html`<input type="hidden" name="driverId" value="${eventDriver(s) ?? ""}" />` : ""}
                  ${type.startsWith("driver.") ? html`<input type="hidden" name="offerId" value="${current?.offer?.offerId ?? current?.assignment?.offerId ?? ""}" />` : ""}
                  ${type === "shipment.delivered" || type === "driver.delayed" ? html`<input type="hidden" name="dispatchId" value="${current?.dispatch?.id ?? ""}" />` : ""}
                  <input type="hidden" name="returnTo" value="${returnTo}" />
                  ${await Promise.all(
                    (definition.fields as Field[]).map(
                      async (field) =>
                        html`<label
                          ><span>${field.label}</span>${await fieldInput(field, s)}</label
                        >`,
                    ),
                  )}
                  <button
                    style="margin-left:auto"
                    ${type === "shipment.delivered" && (!current?.dispatch?.id || current.delivery) ? "disabled" : ""}
                  >
                    Emit
                  </button>
                </form>
              </td>
            </tr>`,
        ),
    )}
  </table>`;
}

function platformSection(s: ShipmentRow) {
  const p = platform(s);
  if (!p)
    return section(
      "Operations platform",
      "No updates received from the operations platform yet.",
      true,
    );
  const pair = (label: string, value: Markup | string | number) =>
    html`<div>
      <dt>${label}</dt>
      <dd>${value}</dd>
    </div>`;
  const diff = (planned: number, declared: number, unit = "") =>
    planned === declared
      ? `${planned.toLocaleString()}${unit}`
      : html`<span class="diff">${planned.toLocaleString()}${unit}</span>
          <span class="note">(declared ${declared.toLocaleString()}${unit})</span>`;
  const f = p.financials;
  const open =
    p.exception && ["needs_input", "awaiting_approval"].includes(p.exception.status)
      ? p.exception
      : undefined;
  return section(
    "Operations platform",
    html`${
        open
          ? html`<div class="warnbox">
              <b>${open.status === "awaiting_approval" ? "Waiting for approval" : "On hold"}:</b>
              ${open.reason}
              ${open.alternatives.length ? html`<div class="note">Options: ${open.alternatives.join(" · ")}</div>` : ""}
            </div>`
          : ""
      }
      ${
        p.status === "awaiting_response" && p.offer
          ? html`<div class="warnbox">
              Load offered to <b>${p.offer.name}</b> (${money(p.offer.payCents)}). Waiting for the
              driver's reply.
              <form
                method="post"
                action="${prefix}/simulator/fire"
                class="inline"
                style="margin-top:6px"
              >
                <input type="hidden" name="shipmentId" value="${s.id}" />
                <input type="hidden" name="returnTo" value="/shipments/${s.id}" />
                <input type="hidden" name="driverId" value="${p.offer.id}" />
                <input type="hidden" name="offerId" value="${p.offer.offerId}" />
                <button name="type" value="driver.accepted">Driver accepts</button>
                <button name="type" value="driver.declined" class="light">Driver declines</button>
              </form>
            </div>`
          : ""
      }
      <dl class="grid">
        ${pair("Platform status", tag(p.status))}
        ${p.plan ? pair("Planned pallets", diff(p.plan.pallets, s.declared_pallets)) : ""}
        ${p.plan ? pair("Planned weight", diff(Math.round(p.plan.weightLb), s.declared_weight_lb, " lb")) : ""}
        ${p.plan ? pair("Route", `${p.plan.routeMiles} mi · ${Math.round(p.plan.travelMinutes / 6) / 10} h`) : ""}
        ${p.plan ? pair("Planned pickup", dateTime(p.plan.pickupAt)) : ""}
        ${p.plan ? pair("ETA", p.plan.eta > Date.parse(s.deliver_to) ? html`<span class="diff">${dateTime(p.plan.eta)}</span>` : dateTime(p.plan.eta)) : ""}
        ${p.assignment ? pair("Confirmed driver", `${p.assignment.name} (${p.assignment.vehicle})`) : ""}
        ${f ? pair("Operating cost", money(f.totalCostCents)) : ""}
        ${f ? pair("Gross profit", money(f.grossProfitCents)) : ""}
        ${f ? pair("Margin", `${f.marginPct.toFixed(1)}%`) : ""}
        ${p.dispatch ? pair("Dispatched", dateTime(p.dispatch.appliedAt ?? p.dispatch.at)) : ""}
        ${p.delivery ? pair("Invoice", money(p.delivery.invoiceCents)) : ""}
        ${p.delivery ? pair("Final profit", money(p.delivery.profitCents)) : ""}
      </dl>`,
    true,
  );
}

export async function shipmentPage(status: string, s: ShipmentRow) {
  const route = await lane(s.origin, s.destination);
  const driver = await get<Driver>("SELECT * FROM drivers WHERE id = ?", s.driver_id);
  const pair = (label: string, value: Markup | string | number) =>
    html`<div>
      <dt>${label}</dt>
      <dd>${value}</dd>
    </div>`;
  const stock = await Promise.all(
    lines(s).map(async (line) => ({
      line,
      item: await get<Stock>("SELECT * FROM inventory WHERE sku = ?", line.sku),
    })),
  );
  const history = await all<HistoryRow>(
    "SELECT * FROM history WHERE shipment_id = ? ORDER BY id DESC",
    s.id,
  );
  return layout("/shipments", `Shipment ${s.id}`, status, [
    html`<div class="cols">
      <div>
        ${section(
          "Shipment",
          html`<dl class="grid">
            ${pair("Status", tag(s.status))} ${pair("Customer", await customerName(s.customer_id))}
            ${pair("Origin", s.origin)} ${pair("Destination", s.destination)}
            ${pair("Distance", route ? `${route.miles} mi` : "No lane on file")}
            ${pair("Trailer", s.trailer)} ${pair("Pallets (declared)", s.declared_pallets)}
            ${pair("Weight (declared)", `${s.declared_weight_lb.toLocaleString()} lb`)}
            ${pair("Customer rate", money(s.rate_cents))}
            ${pair("Pickup window", `${dateTime(s.pickup_from)} – ${dateTime(s.pickup_to)}`)}
            ${pair("Delivery deadline", dateTime(s.deliver_to))}
            ${pair("Assigned driver", driver ? html`${driver.name} (${driver.vehicle_id}) ${tag(driver.status)}` : "Unassigned")}
          </dl>`,
          true,
        )}
        ${section(
          "Cargo",
          html`<table>
            <tr>
              <th>SKU</th>
              <th>Description</th>
              <th class="num">Ordered</th>
              <th class="num">On hand</th>
              <th class="num">Units / pallet</th>
              <th>Warehouse</th>
            </tr>
            ${stock.map(
              ({ line, item }) =>
                html`<tr>
                  <td>${line.sku}</td>
                  <td>${item?.description ?? ""}</td>
                  <td class="num">${line.quantity}</td>
                  <td class="num">
                    ${item && item.on_hand < line.quantity ? html`<span class="diff">${item.on_hand}</span>` : (item?.on_hand ?? "")}
                  </td>
                  <td class="num">${item?.units_per_pallet ?? ""}</td>
                  <td>${item?.warehouse ?? ""}</td>
                </tr>`,
            )}
          </table>`,
        )}
        ${platformSection(s)}
      </div>
      ${section("Change history", historyTable(history))}
    </div>`,
    section("Messages", await threads(s, `/shipments/${s.id}`), true),
    section("Mock events for this shipment", await eventPanel(s, `/shipments/${s.id}`)),
    section("Events sent to Vercel Board", eventLog(await recentEvents(20, s.id))),
  ]);
}

const partyLabel: Record<Party, string> = {
  driver: "Driver's phone",
  warehouse: "Pickup warehouse",
  customer: "Customer",
};
// Example replies in the sender's own words, to try the platform's reading of them.
const quickReplies: Record<Party, string[]> = {
  driver: [
    "Yes, I'll take it",
    "No, can't do this one",
    "Hey, I'm stuck at my previous delivery. Probably another two hours before I can leave.",
  ],
  warehouse: [
    "Confirmed, dock will be ready",
    "We're backed up. The dock won't be ready for another 45 minutes.",
  ],
  customer: ["Where is my shipment?", "Can you deliver tomorrow morning instead?"],
};

// The conversations for one shipment, seen from the outside participants'
// side: the platform's texts on the left, and a box to answer as that person.
export async function threads(s: ShipmentRow, returnTo: string) {
  const rows = await all<MessageRow>(
    "SELECT * FROM messages WHERE shipment_id = ? ORDER BY at, id",
    s.id,
  );
  const update = platform(s);
  const driver = update?.offer ?? update?.assignment;
  const currentDriver = driver?.id;
  return html`<div class="threads">
    ${await Promise.all(
      parties.map(async (party) => {
        const messages = rows.filter((m) => m.party === party);
        const who =
          party === "driver"
            ? currentDriver
              ? await driverName(currentDriver)
              : "No driver contacted yet"
            : party === "warehouse"
              ? s.origin
              : await customerName(s.customer_id);
        const canReply = party !== "driver" || (!!currentDriver && !update?.delivery);
        const hidden = html`<input type="hidden" name="shipmentId" value="${s.id}" />
          <input type="hidden" name="party" value="${party}" />
          <input type="hidden" name="returnTo" value="${returnTo}" />
          ${
            party === "driver"
              ? html`<input type="hidden" name="contactId" value="${currentDriver}" /> ${
                    update?.dispatch
                      ? html`<input
                          type="hidden"
                          name="dispatchId"
                          value="${update.dispatch.id}"
                        />`
                      : html`<input type="hidden" name="offerId" value="${driver?.offerId}" />`
                  }`
              : ""
          }`;
        return html`<div class="thread">
          <h4>${partyLabel[party]} <small>· ${who}</small></h4>
          <div class="bubbles">
            ${
              messages.length
                ? await Promise.all(
                    messages.map(
                      async (m) =>
                        html`<div class="bubble ${m.direction === "inbound" ? "mine" : ""}">
                          ${m.text}<small
                            >${m.direction === "inbound" ? "Sent" : "Operations platform"}${
                              party === "driver" && m.contact_id
                                ? " · " + (await driverName(m.contact_id))
                                : ""
                            }
                            · ${clock(m.at)}</small
                          >
                        </div>`,
                    ),
                  )
                : html`<span class="note">No messages yet.</span>`
            }
          </div>
          ${
            canReply
              ? html`<form method="post" action="${prefix}/messages/reply">
                    ${hidden}
                    <input
                      name="text"
                      maxlength="1000"
                      required
                      placeholder="Reply as the ${party}"
                      aria-label="Reply as the ${party}"
                    />
                    <button>Send</button>
                  </form>
                  <form method="post" action="${prefix}/messages/reply" class="quick">
                    ${hidden}
                    ${quickReplies[party].map(
                      (text) => html`<button name="text" value="${text}">${text}</button>`,
                    )}
                  </form>`
              : ""
          }
        </div>`;
      }),
    )}
  </div>`;
}

export async function messagesPage(status: string, selected: string | undefined) {
  const rows = await all<ShipmentRow>("SELECT * FROM shipments ORDER BY created_at DESC");
  const latest = await get<{ shipment_id: string }>(
    "SELECT shipment_id FROM messages ORDER BY at DESC LIMIT 1",
  );
  const s =
    (selected && (await shipment(selected))) ||
    (latest && (await shipment(latest.shipment_id))) ||
    rows[0];
  return layout("/messages", "Messages", status, [
    html`<p class="note">
      Texts the operations platform sends to drivers, the pickup warehouse and customers arrive
      here. Answer as that person in plain words. The platform reads the reply and acts on it.
    </p>`,
    s
      ? html`${section(
          "Conversation",
          html`<form method="get" action="${prefix}/messages" class="inline">
              <label
                ><span>Shipment</span>
                <select name="shipment" onchange="this.form.submit()">
                  ${rows.map(
                    (r) =>
                      html`<option value="${r.id}" ${r.id === s.id ? "selected" : ""}>
                        ${r.id} · ${r.origin} → ${r.destination} · ${r.status}
                      </option>`,
                  )}
                </select></label
              >
              <a href="${prefix}/shipments/${s.id}">Open shipment</a>
            </form>
            <form
              method="post"
              action="${prefix}/messages/settings"
              class="inline"
              style="margin-top:8px"
            >
              <label
                ><span>Reminder after (minutes, new shipments)</span>
                <input
                  name="followUpMinutes"
                  type="number"
                  min="0.1"
                  step="0.1"
                  value="${await followUpMinutes()}"
              /></label>
              <button class="light">Save</button>
            </form>`,
          true,
        )}
        ${section(`Messages for ${s.id}`, await threads(s, `/messages?shipment=${s.id}`), true)}`
      : section("Conversation", "Create a shipment first.", true),
  ]);
}

export async function simulatorPage(
  status: string,
  selected: string | undefined,
  boardNote: string,
) {
  const rows = await all<ShipmentRow>("SELECT * FROM shipments ORDER BY created_at DESC");
  const s = (selected && (await shipment(selected))) || rows[0];
  return layout("/simulator", "Event simulator", status, [
    html`<p class="note">${boardNote}</p>`,
    section(
      "Demo controls",
      html`<div class="inline" style="display:flex;gap:10px;flex-wrap:wrap">
        <form method="post" action="${prefix}/simulator/demo">
          <button>Create demo shipment and emit shipment.created</button>
        </form>
        ${
          prefix
            ? html`<form method="post" action="${prefix}/simulator/retry">
                <button class="light">Retry pending events</button>
              </form>`
            : ""
        }
        <form method="post" action="${prefix}/simulator/reset">
          <button class="light">Reset all TMS data</button>
        </form>
      </div>`,
      true,
    ),
    s
      ? html`${section(
          "Shipment",
          html`<form method="get" action="${prefix}/simulator" class="inline">
            <label
              ><span>Emit events for</span>
              <select name="shipment" onchange="this.form.submit()">
                ${rows.map(
                  (r) =>
                    html`<option value="${r.id}" ${r.id === s.id ? "selected" : ""}>
                      ${r.id} · ${r.origin} → ${r.destination} · ${r.status}
                    </option>`,
                )}
              </select></label
            >
            <a href="${prefix}/shipments/${s.id}">Open shipment</a>
          </form>`,
          true,
        )}
        ${section(`Mock events for ${s.id}`, await eventPanel(s, `/simulator?shipment=${s.id}`))}`
      : "",
    section("Event log", eventLog(await recentEvents(40))),
  ]);
}

export async function driversPage(status: string) {
  return layout(
    "/drivers",
    "Drivers",
    status,
    section(
      "Drivers",
      html`<table>
        <tr>
          <th>Driver</th>
          <th>Phone</th>
          <th>Vehicle</th>
          <th>Location</th>
          <th class="num">Hours left</th>
          <th class="num">Load pay</th>
          <th>Status</th>
        </tr>
        ${(await drivers()).map(
          (d) =>
            html`<tr>
              <td>${d.name}</td>
              <td>${d.phone}</td>
              <td>${d.vehicle_id}</td>
              <td>${d.location}</td>
              <td class="num">${(d.remaining_minutes / 60).toFixed(1)}</td>
              <td class="num">${money(d.pay_cents)}</td>
              <td>${tag(d.status)}</td>
            </tr>`,
        )}
      </table>`,
    ),
  );
}

export async function vehiclesPage(status: string) {
  return layout(
    "/vehicles",
    "Vehicles",
    status,
    section(
      "Vehicles",
      html`<table>
        <tr>
          <th>Unit</th>
          <th>Trailer</th>
          <th class="num">Capacity (lb)</th>
          <th class="num">Capacity (ft³)</th>
          <th class="num">Pallet positions</th>
          <th class="num">MPG</th>
          <th>Driver</th>
        </tr>
        ${await Promise.all(
          (await all<Vehicle>("SELECT * FROM vehicles ORDER BY id")).map(
            async (v) =>
              html`<tr>
                <td>${v.id}</td>
                <td>${v.trailer}</td>
                <td class="num">${v.capacity_lb.toLocaleString()}</td>
                <td class="num">${v.capacity_ft3.toLocaleString()}</td>
                <td class="num">${v.pallet_slots}</td>
                <td class="num">${v.mpg}</td>
                <td>${(await drivers()).find((d) => d.vehicle_id === v.id)?.name ?? "—"}</td>
              </tr>`,
          ),
        )}
      </table>`,
    ),
  );
}

export async function inventoryPage(status: string) {
  const reserved = new Map<string, number>();
  for (const row of await all<{ reserved: string }>(
    "SELECT reserved FROM shipments WHERE reserved IS NOT NULL",
  ))
    for (const line of JSON.parse(row.reserved) as { sku: string; quantity: number }[])
      reserved.set(line.sku, (reserved.get(line.sku) ?? 0) + line.quantity);
  return layout(
    "/inventory",
    "Inventory",
    status,
    section(
      "Stock on hand",
      html`<table>
        <tr>
          <th>SKU</th>
          <th>Description</th>
          <th>Warehouse</th>
          <th class="num">On hand</th>
          <th class="num">Reserved</th>
          <th class="num">Units / pallet</th>
          <th>Pallet (in)</th>
          <th class="num">Unit weight (lb)</th>
        </tr>
        ${(await all<Stock>("SELECT * FROM inventory ORDER BY sku")).map(
          (i) =>
            html`<tr>
              <td>${i.sku}</td>
              <td>${i.description}</td>
              <td>${i.warehouse}</td>
              <td class="num">${i.on_hand}</td>
              <td class="num">${reserved.get(i.sku) ?? 0}</td>
              <td class="num">${i.units_per_pallet}</td>
              <td>${i.length_in} × ${i.width_in} × ${i.height_in}</td>
              <td class="num">${i.unit_weight_lb}</td>
            </tr>`,
        )}
      </table>`,
    ),
  );
}

export async function customersPage(status: string) {
  return layout(
    "/customers",
    "Customers",
    status,
    section(
      "Customers",
      html`<table>
        <tr>
          <th>Customer</th>
          <th>Contact</th>
          <th>Email</th>
          <th>City</th>
          <th class="num">Shipments</th>
        </tr>
        ${await Promise.all(
          (await customers()).map(
            async (c) =>
              html`<tr>
                <td>${c.name}</td>
                <td>${c.contact}</td>
                <td>${c.email}</td>
                <td>${c.city}</td>
                <td class="num">
                  ${(await get<{ n: number }>("SELECT COUNT(*) AS n FROM shipments WHERE customer_id = ?", c.id))?.n ?? 0}
                </td>
              </tr>`,
          ),
        )}
      </table>`,
    ),
  );
}
