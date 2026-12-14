// Provision with the developer's Vercel login, without opening a local TMS database.
process.env.TMS_DB = ":memory:";
const { board } = await import("@vercel/board");
const { eventSchema, messageSchema } = await import("./events.ts");
const { closeDb } = await import("./db.ts");
const team = board();
try {
  await team.createSchema({
    name: "tms-event",
    version: 1,
    description: "An operational event emitted by the mock TMS",
    schema: eventSchema,
  });
  await team.createSchema({
    name: "tms-message",
    version: 1,
    description: "A message a driver, warehouse or customer sent through the mock TMS",
    schema: messageSchema,
  });
  console.log("Hosted Board and TMS event schemas are ready.");
} finally {
  await closeDb();
}
