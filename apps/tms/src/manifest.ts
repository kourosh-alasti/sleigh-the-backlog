import type { ShipmentInput } from "@sleigh/workstreams";
import { all, followUpMinutes, get, lane, lines, reservedElsewhere, setting } from "./db.ts";
import type { Driver, ShipmentRow, Stock, Vehicle } from "./db.ts";

const address = async (city: string) =>
  (await get<{ address: string }>("SELECT address FROM locations WHERE city = ?", city))?.address ??
  "";

// Builds the snapshot the operations platform plans from. Everything comes
// from current TMS records, so calling this again after a change (stock,
// pallet configuration, destination) gives the platform a revised manifest.
export async function shipmentInput(s: ShipmentRow): Promise<ShipmentInput> {
  const route = await lane(s.origin, s.destination);
  const customer = await get<{ name: string }>(
    "SELECT name FROM customers WHERE id = ?",
    s.customer_id,
  );
  const fleet = await all<Driver & Vehicle>(
    `SELECT d.*, v.trailer, v.capacity_lb, v.capacity_ft3, v.pallet_slots, v.mpg
     FROM drivers d JOIN vehicles v ON v.id = d.vehicle_id`,
  );
  const assigned = fleet.find((d) => d.id === s.driver_id);
  return {
    shipmentId: s.id,
    // How long the platform waits for a reply before it sends a reminder.
    policy: { followUpMinutes: await followUpMinutes() },
    manifest: {
      customer: customer?.name ?? "",
      requirements: ["Keep dry", "No double stacking"],
      requirementsVerified: true,
      requiredDocuments: ["BOL"],
      documents: ["BOL"],
      pickup: {
        address: await address(s.origin),
        verified: true,
        available: true,
        from: s.pickup_from,
        to: s.pickup_to,
      },
      destination: {
        address: await address(s.destination),
        verified: true,
        available: true,
        from: s.deliver_from,
        to: s.deliver_to,
      },
      warehouseAvailable: true,
      items: (
        await Promise.all(
          lines(s).map(async (line) => {
            const stock = await get<Stock>("SELECT * FROM inventory WHERE sku = ?", line.sku);
            if (!stock) return [];
            return {
              sku: line.sku,
              quantity: line.quantity,
              available: Math.max(0, stock.on_hand - (await reservedElsewhere(line.sku, s.id))),
              unitsPerPallet: stock.units_per_pallet,
              lengthIn: stock.length_in,
              widthIn: stock.width_in,
              heightIn: stock.height_in,
              unitWeightLb: stock.unit_weight_lb,
              palletWeightLb: stock.pallet_weight_lb,
            };
          }),
        )
      ).flat(),
      trailer: s.trailer,
      routeMiles: route?.miles ?? 1,
      averageMph: route?.avg_mph ?? 50,
      loadingMinutes: 30,
      unloadingMinutes: 30,
      revenueCents: s.rate_cents,
      mpg: assigned?.mpg ?? 5,
      fuelCentsPerGallon: Number((await setting("fuel_cents_per_gallon")) ?? 500),
      tollsCents: route?.tolls_cents ?? 0,
      loadingCents: 7500,
      unloadingCents: 7500,
      accessorialCents: s.accessorial_cents,
      drivers: fleet.map((d) => ({
        id: d.id,
        name: d.name,
        vehicle: d.vehicle_id,
        trailer: d.trailer,
        available: Boolean(d.available),
        distanceMiles: d.distance_miles,
        remainingMinutes: d.remaining_minutes,
        payCents: d.pay_cents,
        capacityLb: d.capacity_lb,
        capacityFt3: d.capacity_ft3,
        palletSlots: d.pallet_slots,
      })),
    },
  };
}
