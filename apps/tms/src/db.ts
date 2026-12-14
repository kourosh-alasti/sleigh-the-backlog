import { Database, postgres } from "@sleigh/workstreams/database";

const db = new Database(
  "tms",
  process.env.TMS_DB ?? ".data/tms.sqlite",
  `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, name TEXT, contact TEXT, email TEXT, city TEXT);
CREATE TABLE IF NOT EXISTS locations (city TEXT PRIMARY KEY, address TEXT);
CREATE TABLE IF NOT EXISTS lanes (origin TEXT, destination TEXT, miles REAL, avg_mph REAL, tolls_cents INTEGER, PRIMARY KEY (origin, destination));
CREATE TABLE IF NOT EXISTS vehicles (id TEXT PRIMARY KEY, trailer TEXT, capacity_lb REAL, capacity_ft3 REAL, pallet_slots INTEGER, mpg REAL);
CREATE TABLE IF NOT EXISTS drivers (id TEXT PRIMARY KEY, name TEXT, phone TEXT, vehicle_id TEXT, available INTEGER, status TEXT, location TEXT, distance_miles REAL, remaining_minutes INTEGER, pay_cents INTEGER);
CREATE TABLE IF NOT EXISTS inventory (sku TEXT PRIMARY KEY, description TEXT, warehouse TEXT, on_hand INTEGER, units_per_pallet INTEGER, length_in REAL, width_in REAL, height_in REAL, unit_weight_lb REAL, pallet_weight_lb REAL);
CREATE TABLE IF NOT EXISTS shipments (
  id TEXT PRIMARY KEY, customer_id TEXT, origin TEXT, destination TEXT, items TEXT,
  declared_pallets INTEGER, declared_weight_lb REAL, trailer TEXT, rate_cents INTEGER, accessorial_cents INTEGER,
  driver_id TEXT, pickup_from TEXT, pickup_to TEXT, deliver_from TEXT, deliver_to TEXT,
  status TEXT, platform TEXT, reserved TEXT, created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, at INTEGER, actor TEXT, summary TEXT);
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at INTEGER, shipment_id TEXT, type TEXT, source TEXT, data TEXT, board_status TEXT, board_detail TEXT, worker_status TEXT, worker_detail TEXT);
CREATE TABLE IF NOT EXISTS gateway (key TEXT PRIMARY KEY, shipment_id TEXT, at INTEGER, status TEXT, dispatching INTEGER, applied_at INTEGER, expired INTEGER);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER);
CREATE TABLE IF NOT EXISTS gateway_sequence (shipment_id TEXT PRIMARY KEY, highest INTEGER);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, shipment_id TEXT, party TEXT, contact_id TEXT, direction TEXT, purpose TEXT, text TEXT, at INTEGER);
`,
);

let revision = Date.now();
export const currentRevision = async () =>
  postgres
    ? (await db.get<{ value: number }>("SELECT value FROM revision WHERE id = 1"))!.value
    : revision;
type Param = string | number | null;
export const all = <T>(sql: string, ...params: Param[]) => db.all<T>(sql, ...params);
export const get = <T>(sql: string, ...params: Param[]) => db.get<T>(sql, ...params);
export async function run(sql: string, ...params: Param[]) {
  revision++;
  const result = await db.run(sql, ...params);
  if (postgres) await db.run("UPDATE revision SET value = value + 1 WHERE id = 1");
  return result;
}
export const transaction = <T>(work: () => Promise<T>) => db.transaction(work);
export const closeDb = () => db.close();

export interface Customer {
  id: string;
  name: string;
  contact: string;
  email: string;
  city: string;
}
export interface Lane {
  origin: string;
  destination: string;
  miles: number;
  avg_mph: number;
  tolls_cents: number;
}
export interface Vehicle {
  id: string;
  trailer: "dry-van" | "reefer" | "flatbed";
  capacity_lb: number;
  capacity_ft3: number;
  pallet_slots: number;
  mpg: number;
}
export interface Driver {
  id: string;
  name: string;
  phone: string;
  vehicle_id: string;
  available: number;
  status: string;
  location: string;
  distance_miles: number;
  remaining_minutes: number;
  pay_cents: number;
}
export interface Stock {
  sku: string;
  description: string;
  warehouse: string;
  on_hand: number;
  units_per_pallet: number;
  length_in: number;
  width_in: number;
  height_in: number;
  unit_weight_lb: number;
  pallet_weight_lb: number;
}
export interface Line {
  sku: string;
  quantity: number;
}
export interface ShipmentRow {
  id: string;
  customer_id: string;
  origin: string;
  destination: string;
  items: string;
  declared_pallets: number;
  declared_weight_lb: number;
  trailer: Vehicle["trailer"];
  rate_cents: number;
  accessorial_cents: number;
  driver_id: string | null;
  pickup_from: string;
  pickup_to: string;
  deliver_from: string;
  deliver_to: string;
  status: string;
  platform: string | null;
  reserved: string | null;
  created_at: number;
  updated_at: number;
}
export interface HistoryRow {
  id: number;
  shipment_id: string;
  at: number;
  actor: string;
  summary: string;
}
export interface EventRow {
  id: string;
  at: number;
  shipment_id: string;
  type: string;
  source: string;
  data: string;
  board_status: string;
  board_detail: string | null;
  worker_status: string;
  worker_detail: string | null;
}

// One text exchanged between the operations platform and a driver, the
// pickup warehouse or the customer. "outbound" means sent by the platform.
export interface MessageRow {
  id: string;
  shipment_id: string;
  party: "driver" | "warehouse" | "customer";
  contact_id: string | null;
  direction: "outbound" | "inbound";
  purpose: string;
  text: string;
  at: number;
}
// A message ID is stored once, so a repeated platform update or a replayed
// reply never shows the same text twice.
export async function saveMessage(m: MessageRow) {
  await run(
    "INSERT OR IGNORE INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    m.id,
    m.shipment_id,
    m.party,
    m.contact_id,
    m.direction,
    m.purpose,
    m.text,
    m.at,
  );
}
export const followUpMinutes = async () => {
  const value = Number(await setting("follow_up_minutes"));
  return Number.isFinite(value) && value >= 0.01 && value <= 10_080 ? value : 15;
};
export async function setSetting(key: string, value: string) {
  await run(
    "INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}

export const shipment = (id: string) =>
  get<ShipmentRow>("SELECT * FROM shipments WHERE id = ?", id);
export const lines = (s: ShipmentRow) => JSON.parse(s.items) as Line[];
export const setting = async (key: string) =>
  (await get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key))?.value;

export async function lane(origin: string, destination: string) {
  return await get<Lane>(
    "SELECT * FROM lanes WHERE (origin = ? AND destination = ?) OR (origin = ? AND destination = ?)",
    origin,
    destination,
    destination,
    origin,
  );
}

export async function addHistory(shipmentId: string, actor: string, summary: string) {
  await run(
    "INSERT INTO history (shipment_id, at, actor, summary) VALUES (?, ?, ?, ?)",
    shipmentId,
    Date.now(),
    actor,
    summary,
  );
}

// Units of a SKU held for shipments other than the given one.
export async function reservedElsewhere(sku: string, exceptShipment: string) {
  let total = 0;
  for (const row of await all<{ reserved: string }>(
    "SELECT reserved FROM shipments WHERE reserved IS NOT NULL AND id != ?",
    exceptShipment,
  ))
    for (const line of JSON.parse(row.reserved) as Line[])
      if (line.sku === sku) total += line.quantity;
  return total;
}

// Shipment numbers keep counting up across "Reset all TMS data", because the
// operations platform remembers every shipment ID it has already seen.
export async function nextShipmentId() {
  const highest =
    (
      await get<{ n: number | null }>(
        "SELECT MAX(CAST(SUBSTR(id, 5) AS INTEGER)) AS n FROM shipments",
      )
    )?.n ?? 0;
  const last =
    (await get<{ value: number }>("SELECT value FROM counters WHERE name = 'shipment'"))?.value ??
    10481;
  const next = Math.max(highest, last) + 1;
  await run(
    "INSERT INTO counters VALUES ('shipment', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
    next,
  );
  return "SHP-" + next;
}

const hour = 3_600_000;
const iso = (offsetHours: number) => new Date(Date.now() + offsetHours * hour).toISOString();

// Default appointment windows for a new shipment. They are relative to now
// because the operations platform rejects windows that have already passed.
export function defaultWindows() {
  return {
    pickup_from: iso(0.25),
    pickup_to: iso(3),
    deliver_from: iso(5),
    deliver_to: iso(8.5),
  };
}

// The shipment used in the demo: 480 units declared as 12 pallets, although
// 36 units per pallet actually needs 14.
export function demoShipment() {
  return {
    customer_id: "cust-northwind",
    origin: "San Jose",
    destination: "Los Angeles",
    items: [{ sku: "ELEC-TAB-10", quantity: 480 }] as Line[],
    declared_pallets: 12,
    declared_weight_lb: 14400,
    trailer: "dry-van" as Vehicle["trailer"],
    rate_cents: 185000,
    accessorial_cents: 13000,
    driver_id: "drv-chen",
    ...defaultWindows(),
  };
}

export async function createShipment(input: ReturnType<typeof demoShipment>, actor: string) {
  return transaction(async () => {
    const id = await nextShipmentId();
    const now = Date.now();
    await run(
      `INSERT INTO shipments (id, customer_id, origin, destination, items, declared_pallets, declared_weight_lb,
      trailer, rate_cents, accessorial_cents, driver_id, pickup_from, pickup_to, deliver_from, deliver_to,
      status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      input.customer_id,
      input.origin,
      input.destination,
      JSON.stringify(input.items),
      input.declared_pallets,
      input.declared_weight_lb,
      input.trailer,
      input.rate_cents,
      input.accessorial_cents,
      input.driver_id,
      input.pickup_from,
      input.pickup_to,
      input.deliver_from,
      input.deliver_to,
      "New",
      now,
      now,
    );
    await addHistory(id, actor, "Shipment created");
    return id;
  });
}

async function seed() {
  const rows = async (table: string, values: Param[][]) => {
    const marks = values[0].map(() => "?").join(",");
    for (const value of values) await run(`INSERT INTO ${table} VALUES (${marks})`, ...value);
  };
  await rows("customers", [
    [
      "cust-northwind",
      "Northwind Electronics",
      "Grace Tan",
      "logistics@northwind.example",
      "San Jose",
    ],
    [
      "cust-evergreen",
      "Evergreen Outfitters",
      "Marcus Hale",
      "shipping@evergreen.example",
      "Oakland",
    ],
    ["cust-sierra", "Sierra Home Goods", "Ana Flores", "dock@sierrahome.example", "Fresno"],
    [
      "cust-pacific",
      "Pacific Medical Supply",
      "Dr. Ken Ito",
      "receiving@pacmed.example",
      "Los Angeles",
    ],
  ]);
  await rows("locations", [
    ["San Jose", "1450 Technology Dr, San Jose, CA 95110"],
    ["Los Angeles", "2100 E 7th St, Los Angeles, CA 90021"],
    ["Oakland", "100 Maritime St, Oakland, CA 94607"],
    ["Reno", "500 Distribution Way, Reno, NV 89502"],
    ["Fresno", "3200 S East Ave, Fresno, CA 93725"],
    ["Phoenix", "4400 W Buckeye Rd, Phoenix, AZ 85043"],
    ["San Diego", "8800 Siempre Viva Rd, San Diego, CA 92154"],
    ["Sacramento", "1700 Richards Blvd, Sacramento, CA 95811"],
  ]);
  await rows("lanes", [
    ["San Jose", "Los Angeles", 340, 55, 4800],
    ["San Jose", "San Diego", 460, 55, 4800],
    ["San Jose", "Sacramento", 120, 55, 800],
    ["San Jose", "Reno", 250, 52, 1200],
    ["San Jose", "Phoenix", 710, 58, 4800],
    ["Oakland", "Reno", 220, 52, 1200],
    ["Fresno", "Phoenix", 590, 58, 0],
    ["Los Angeles", "San Diego", 120, 50, 0],
  ]);
  await rows("vehicles", [
    ["TRK-204", "dry-van", 42000, 3500, 26, 5],
    ["TRK-311", "dry-van", 42000, 3500, 26, 5],
    ["TRK-207", "dry-van", 40000, 3400, 24, 5],
    ["TRK-118", "reefer", 38000, 3200, 24, 4.5],
    ["TRK-402", "flatbed", 46000, 3000, 22, 5.5],
  ]);
  await rows("drivers", [
    [
      "drv-chen",
      "Michael Chen",
      "+1 408 555 0142",
      "TRK-204",
      1,
      "Available",
      "San Jose, CA",
      10,
      720,
      65000,
    ],
    [
      "drv-okafor",
      "Sarah Okafor",
      "+1 408 555 0177",
      "TRK-311",
      1,
      "Available",
      "Milpitas, CA",
      20,
      660,
      73500,
    ],
    [
      "drv-whitfield",
      "Dana Whitfield",
      "+1 209 555 0119",
      "TRK-207",
      0,
      "On delivery",
      "Stockton, CA",
      80,
      240,
      69000,
    ],
    [
      "drv-ramirez",
      "Luis Ramirez",
      "+1 408 555 0163",
      "TRK-118",
      1,
      "Available",
      "Gilroy, CA",
      35,
      600,
      70000,
    ],
    [
      "drv-nair",
      "Priya Nair",
      "+1 510 555 0108",
      "TRK-402",
      1,
      "Available",
      "Oakland, CA",
      45,
      700,
      72000,
    ],
  ]);
  await rows("inventory", [
    ["ELEC-TAB-10", "10-inch tablet, retail carton", "San Jose DC", 2400, 36, 48, 40, 60, 33.6, 48],
    ["ELEC-SPK-02", "Bluetooth speaker, 4-pack", "San Jose DC", 900, 60, 48, 40, 54, 9.5, 45],
    ["OUT-TNT-04", "4-person tent", "Oakland DC", 340, 24, 48, 40, 62, 18, 45],
    ["HOME-BLN-01", "Countertop blender", "Fresno DC", 510, 40, 48, 40, 58, 11, 45],
    [
      "MED-GLV-100",
      "Nitrile gloves, case of 1,000",
      "Los Angeles DC",
      1200,
      50,
      48,
      40,
      64,
      14,
      45,
    ],
  ]);
  const past = async (
    id: string,
    customer: string,
    origin: string,
    destination: string,
    sku: string,
    quantity: number,
    pallets: number,
    weight: number,
    rate: number,
    driver: string,
    status: string,
    ageHours: number,
  ) => {
    const at = Date.now() - ageHours * hour;
    await run(
      `INSERT INTO shipments (id, customer_id, origin, destination, items, declared_pallets, declared_weight_lb,
        trailer, rate_cents, accessorial_cents, driver_id, pickup_from, pickup_to, deliver_from, deliver_to,
        status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,'dry-van',?,10000,?,?,?,?,?,?,?,?)`,
      id,
      customer,
      origin,
      destination,
      JSON.stringify([{ sku, quantity }]),
      pallets,
      weight,
      rate,
      driver,
      new Date(at).toISOString(),
      new Date(at + 2 * hour).toISOString(),
      new Date(at + 6 * hour).toISOString(),
      new Date(at + 12 * hour).toISOString(),
      status,
      at,
      at,
    );
    await addHistory(id, "dispatcher", "Shipment created");
  };
  await past(
    "SHP-10479",
    "cust-pacific",
    "Los Angeles",
    "San Diego",
    "MED-GLV-100",
    300,
    6,
    4470,
    62000,
    "drv-ramirez",
    "Delivered",
    52,
  );
  await past(
    "SHP-10480",
    "cust-sierra",
    "Fresno",
    "Phoenix",
    "HOME-BLN-01",
    400,
    10,
    4850,
    214000,
    "drv-whitfield",
    "In transit",
    9,
  );
  await past(
    "SHP-10481",
    "cust-evergreen",
    "Oakland",
    "Reno",
    "OUT-TNT-04",
    240,
    10,
    4770,
    98000,
    "drv-nair",
    "Delivered",
    30,
  );
  await rows("settings", [
    ["fuel_cents_per_gallon", "500"],
    ["follow_up_minutes", "15"],
  ]);
}

export async function resetData() {
  return transaction(async () => {
    for (const table of [
      "customers",
      "locations",
      "lanes",
      "vehicles",
      "drivers",
      "inventory",
      "shipments",
      "history",
      "events",
      "gateway",
      "gateway_sequence",
      "messages",
      "settings",
    ])
      await run(`DELETE FROM ${table}`);
    await seed();
  });
}

export async function initialize() {
  await transaction(async () => {
    if (!(await get("SELECT 1 FROM customers LIMIT 1"))) await seed();
  });
}
if (!postgres) await initialize();
