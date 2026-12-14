import { DatabaseBusy, postgres } from "@sleigh/workstreams/database";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { bearerAuth } from "hono/bearer-auth";
import { streamSSE } from "hono/streaming";
import { HTTPException } from "hono/http-exception";
import { commandSchema, inboundMessageSchema, shipmentSchema } from "@sleigh/workstreams";
import type { Worker } from "./worker.ts";
import { Conflict } from "./workflow.ts";

export function api(worker: Worker, token?: string) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  if (token) app.use("*", bearerAuth({ token }));
  else
    app.use("*", async (c, next) => {
      // A loopback listener can still receive browser requests addressed to another host.
      const host = c.req.header("host") ?? new URL(c.req.url).host;
      if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host))
        return c.json({ error: "Local host required" }, 403);
      await next();
    });
  app.use("*", bodyLimit({ maxSize: 256 * 1024 }));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    if (
      c.req.method === "POST" &&
      c.req.header("content-type")?.split(";")[0] !== "application/json"
    )
      return c.json({ error: "Expected application/json" }, 415);
    await next();
  });
  app.get("/workstreams", async (c) => c.json(await worker.list()));
  app.get("/workstreams/:id", async (c) => {
    const w = await worker.get(c.req.param("id"));
    return w ? c.json(w) : c.notFound();
  });
  app.post("/imports/:id", async (c) => {
    const id = c.req.param("id");
    if (!shipmentSchema.shape.shipmentId.safeParse(id).success)
      return c.json({ error: "Invalid shipment ID" }, 400);
    return c.json(await worker.importShipment(id), 202);
  });
  app.post("/workstreams", async (c) => {
    const parsed = shipmentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    return c.json(await worker.create(parsed.data), 202);
  });
  app.post("/workstreams/:id/events", async (c) => {
    const parsed = commandSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const w = await worker.send(c.req.param("id"), parsed.data.version, parsed.data.event);
    return w ? c.json(w, 202) : c.notFound();
  });
  // Entry point for a message from a driver, warehouse or customer. The caller
  // does not need the shipment's version, and may leave out the shipment.
  app.post("/messages", async (c) => {
    const parsed = inboundMessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const w = await worker.message(parsed.data);
    return w ? c.json(w, 202) : c.json({ error: "No open shipment for this sender" }, 404);
  });
  async function live(c: Context, id?: string) {
    if (id && !(await worker.get(id))) return c.notFound();
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      // One latest snapshot per connection bounds memory for slow readers.
      let pending = true;
      let previous = "";
      let wake: () => void = () => {};
      const stop = worker.subscribe(id ?? "*", () => {
        pending = true;
        wake();
      });
      stream.onAbort(() => wake());
      try {
        while (!stream.aborted) {
          if (pending || postgres) {
            pending = false;
            const snapshot = id ? await worker.get(id) : undefined;
            const data = JSON.stringify(snapshot ?? (await worker.list()));
            if (data !== previous)
              await stream.writeSSE({
                event: snapshot ? "workstream" : "workstreams",
                id: snapshot ? String(snapshot.version) : undefined,
                data,
              });
            previous = data;
            if (snapshot?.status === "closed") return;
          }
          {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, postgres ? 1000 : 15000);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            if (!pending && !stream.aborted) await stream.write(": ping\n\n");
          }
        }
      } finally {
        stop();
      }
    });
  }
  app.get("/live", (c) => live(c));
  app.get("/workstreams/:id/live", (c) => live(c, c.req.param("id")));
  app.onError((error, c) => {
    if (error instanceof Conflict || error instanceof DatabaseBusy)
      return c.json({ error: error.message }, 409);
    if (error instanceof HTTPException) return error.getResponse();
    console.error("Worker API error", error.name);
    return c.json({ error: "Worker unavailable" }, 500);
  });
  return app;
}
