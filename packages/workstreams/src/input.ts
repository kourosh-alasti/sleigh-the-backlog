import { z } from "zod";

const text = z.string().trim().min(1).max(240);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const cents = z.int().min(0).max(100_000_000);
const minutes = z.int().min(0).max(100_000);
const positive = z.number().positive().max(100_000);
const quantity = z.int().min(0).max(100_000);
const trailer = z.enum(["dry-van", "reefer", "flatbed"]);
const stop = z.strictObject({
  address: z.string().trim().max(240).default(""),
  verified: z.boolean().default(false),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  available: z.boolean().default(false),
});

const driver = z.strictObject({
  id,
  name: text,
  vehicle: text,
  trailer,
  available: z.boolean(),
  distanceMiles: z.number().min(0).max(100_000),
  remainingMinutes: minutes,
  payCents: cents,
  capacityLb: positive,
  capacityFt3: positive,
  palletSlots: quantity,
});

// A TMS snapshot. Missing business data enters intake as a correctable hold.
export const manifestSchema = z
  .strictObject({
    customer: z.string().trim().max(240).default(""),
    requirements: z.array(text).max(30).default([]),
    requirementsVerified: z.boolean().default(false),
    requiredDocuments: z.array(text).max(30).default([]),
    documents: z.array(text).max(30).default([]),
    pickup: stop.prefault({}),
    destination: stop.prefault({}),
    warehouseAvailable: z.boolean().default(false),
    items: z
      .array(
        z.strictObject({
          sku: id,
          quantity: quantity.min(1),
          available: quantity,
          unitsPerPallet: quantity.min(1),
          lengthIn: positive.max(600),
          widthIn: positive.max(120),
          heightIn: positive.max(160),
          unitWeightLb: positive,
          palletWeightLb: positive,
        }),
      )
      .max(100)
      .default([]),
    trailer,
    routeMiles: positive,
    averageMph: positive.min(1).max(100),
    loadingMinutes: minutes,
    unloadingMinutes: minutes,
    revenueCents: cents.min(1),
    mpg: positive.min(1),
    fuelCentsPerGallon: cents,
    tollsCents: cents,
    loadingCents: cents,
    unloadingCents: cents,
    accessorialCents: cents,
    drivers: z.array(driver).max(100).default([]),
  })
  .refine((m) => new Set(m.items.map((i) => i.sku)).size === m.items.length, "Duplicate SKU")
  .refine((m) => new Set(m.drivers.map((d) => d.id)).size === m.drivers.length, "Duplicate driver");

export const policySchema = z.strictObject({
  minimumMarginPct: z.number().min(0).max(100).default(20),
  maxExpenseCents: cents.default(10_000),
  maxDelayMinutes: minutes.default(30),
  approveReassignment: z.boolean().default(true),
  approveRateChange: z.boolean().default(true),
});
export const shipmentSchema = z.strictObject({
  shipmentId: id,
  manifest: manifestSchema,
  policy: policySchema.prefault({}),
});

export const eventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("revise"),
    sourceEventId: text.optional(),
    manifest: manifestSchema,
  }),
  z.strictObject({
    type: z.literal("driver"),
    offerId: id,
    sourceEventId: text.optional(),
    driverId: id,
    accepted: z.boolean(),
    payCents: cents.optional(),
  }),
  z.strictObject({
    type: z.literal("decision"),
    exceptionId: id,
    resolutionId: id.optional(),
    approved: z.boolean(),
    by: text,
    note: text.optional(),
  }),
  z.strictObject({
    type: z.literal("disruption"),
    reason: text,
    driverDelay: z.boolean().optional(),
    sourceEventId: text.optional(),
    expedited: z.strictObject({ delayMinutes: minutes, expenseCents: cents }).optional(),
    delayMinutes: minutes,
    expenseCents: cents,
  }),
  z.strictObject({
    type: z.literal("deliver"),
    dispatchId: id,
    sourceEventId: text.optional(),
    proof: text,
    received: z.array(z.strictObject({ sku: id, quantity, damaged: quantity })).max(100),
    actualCostCents: cents.optional(),
    detentionCents: cents.default(0),
    additionalCents: cents.default(0),
  }),
  z.strictObject({
    type: z.literal("reconcile_dispatch"),
    appliedAt: z.int().nonnegative(),
    by: text,
    note: text,
  }),
  z.strictObject({ type: z.literal("retry"), factorySessionId: id.optional() }),
]);
export const commandSchema = z.strictObject({ version: z.int().positive(), event: eventSchema });

export type ShipmentInput = z.input<typeof shipmentSchema>;
export type Shipment = z.output<typeof shipmentSchema>;
export type Manifest = Shipment["manifest"];
export type Driver = Manifest["drivers"][number];
export type Policy = Shipment["policy"];
export type ShipmentEvent = z.input<typeof eventSchema>;
export type Action = z.output<typeof eventSchema>;

// Factory can propose and explain choices, never supply operational values.
const explanation = z.string().trim().min(1).max(500);
export const investigationSchema = z.strictObject({
  findings: z
    .array(
      z.strictObject({
        specialist: z.enum([
          "inventory",
          "freight",
          "equipment",
          "routing",
          "scheduling",
          "finance",
          "driver",
        ]),
        finding: explanation,
      }),
    )
    .min(1)
    .max(7),
  proposals: z.array(z.strictObject({ id, reasoning: explanation })).max(10),
  recommendedId: id.nullable(),
  reasoning: explanation,
});
export type Investigation = z.infer<typeof investigationSchema>;
