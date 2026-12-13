import type { ShipmentInput } from "@sleigh/workstreams";

export function example(shipmentId = "demo-" + Date.now()): ShipmentInput {
  const now = Date.now();
  const appointment = (address: string, start: number, end: number) => ({
    address,
    verified: true,
    available: true,
    from: new Date(now + start * 60000).toISOString(),
    to: new Date(now + end * 60000).toISOString(),
  });
  const vehicle = {
    trailer: "dry-van" as const,
    available: true,
    remainingMinutes: 720,
    capacityLb: 42000,
    capacityFt3: 3500,
    palletSlots: 26,
  };
  return {
    shipmentId,
    manifest: {
      customer: "Evergreen Outfitters",
      requirements: ["Keep dry"],
      requirementsVerified: true,
      requiredDocuments: ["BOL"],
      documents: ["BOL"],
      pickup: appointment("100 Warehouse Ave, Oakland, CA", 10, 90),
      destination: appointment("12 Market St, Los Angeles, CA", 400, 660),
      warehouseAvailable: true,
      items: [
        {
          sku: "BOX",
          quantity: 120,
          available: 150,
          unitsPerPallet: 20,
          lengthIn: 48,
          widthIn: 40,
          heightIn: 60,
          unitWeightLb: 20,
          palletWeightLb: 40,
        },
      ],
      trailer: "dry-van",
      routeMiles: 370,
      averageMph: 50,
      loadingMinutes: 30,
      unloadingMinutes: 30,
      revenueCents: 185000,
      mpg: 5,
      fuelCentsPerGallon: 500,
      tollsCents: 4800,
      loadingCents: 7500,
      unloadingCents: 7500,
      accessorialCents: 10000,
      drivers: [
        { ...vehicle, id: "d1", name: "Alex", vehicle: "V1", distanceMiles: 10, payCents: 65000 },
        { ...vehicle, id: "d2", name: "Sam", vehicle: "V2", distanceMiles: 20, payCents: 70000 },
      ],
    },
  };
}
