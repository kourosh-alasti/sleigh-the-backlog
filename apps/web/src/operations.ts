import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { html } from "hono/html";
import { bodyLimit } from "hono/body-limit";
import { commandSchema, shipmentSchema, WorkerError, type workerClient } from "@sleigh/workstreams";

type Access = { id: string; name: string; canAct: boolean; demo?: boolean };
type Session = { id: string; name: string } | undefined;

export function accessFor(user: Session): Access | undefined {
  if (!user) return;
  const has = (ids = "") =>
    ids
      .split(",")
      .map((v) => v.trim())
      .includes(user.id);
  const canAct = has(process.env.OPERATIONS_OPERATOR_IDS);
  if (canAct || has(process.env.OPERATIONS_VIEWER_IDS))
    return { id: user.id, name: user.name, canAct };
}

// Where the browser bundles are, relative to this file. It depends on how the
// server was built:
// - On Vercel the server runs from src/ and build.mjs copies the bundles to
//   public/operations/assets at the service root.
// - Run from TypeScript source (dev and tests), esbuild writes them to dist/public.
// - After a full `tsc` build this file is dist/operations.js, next to dist/public.
function assetsFolder() {
  if (process.env.VERCEL === "1") return "../public/operations/assets/";
  return import.meta.url.endsWith(".ts") ? "../dist/public/" : "./public/";
}

export function operations(
  client: ReturnType<typeof workerClient>,
  session: () => Promise<Session>,
  access = accessFor,
) {
  const app = new Hono<{ Variables: { operator: Access } }>();
  const root = fileURLToPath(new URL(assetsFolder(), import.meta.url));
  app.get(
    "/assets/*",
    serveStatic({ root, rewriteRequestPath: (path) => path.split("/assets/").at(-1)! }),
  );
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const user = await session();
    if (!user)
      return c.req.path === "/operations"
        ? c.redirect("/")
        : c.json({ error: "Sign in again." }, 401);
    const operator = access(user);
    if (!operator) return c.json({ error: "Operations access required." }, 403);
    c.set("operator", operator);
    await next();
  });
  app.get("/", (c) => {
    const user = c.get("operator");
    return c.html(
      html`<!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width,initial-scale=1" />
            <title>Sleigh · Operations</title>
            <link rel="stylesheet" href="/operations/assets/style.css" />
            <script type="module" src="/operations/assets/main.js"></script>
          </head>
          <body>
            <div
              id="operations"
              data-name="${user.name}"
              data-actions="${String(user.canAct)}"
              data-demo="${String(!!user.demo)}"
            ></div>
          </body>
        </html>`,
    );
  });

  app.get("/api/workstreams", async (c) => c.json(await client.list()));
  // Bound each connection so reconnects recheck the Neon session and permissions.
  const signal = (request: Request) =>
    AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
  // Native fetch headers are immutable. Hono adds session and security headers
  // after the handler returns, so forward the stream through a fresh response.
  async function live(upstream: Promise<Response>) {
    const response = await upstream;
    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "private, no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }
  app.get("/api/live", (c) => live(client.liveList(signal(c.req.raw))));
  app.use("/api/workstreams/:id/*", async (c, next) => {
    if (!shipmentSchema.shape.shipmentId.safeParse(c.req.param("id")).success)
      return c.json({ error: "Invalid shipment ID." }, 400);
    await next();
  });
  app.get("/api/workstreams/:id", async (c) => c.json(await client.get(c.req.param("id"))));
  app.get("/api/workstreams/:id/live", (c) =>
    live(client.live(c.req.param("id"), signal(c.req.raw))),
  );
  app.post("/api/workstreams/:id/events", bodyLimit({ maxSize: 4096 }), async (c) => {
    const user = c.get("operator");
    if (!user.canAct) return c.json({ error: "Operator access required." }, 403);
    if (c.req.header("content-type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected JSON." }, 415);
    const body = await c.req
      .json<{ version?: unknown; event?: { type?: unknown } }>()
      .catch(() => null);
    const event = body?.event?.type === "decision" ? { ...body.event, by: user.id } : body?.event;
    const input = commandSchema.safeParse({ version: body?.version, event });
    if (!input.success || !["decision", "retry"].includes(input.data.event.type))
      return c.json({ error: "Invalid decision or retry." }, 400);
    // Only the trusted worker API can attach an externally verified Factory session.
    if (input.data.event.type === "retry" && input.data.event.factorySessionId !== undefined)
      return c.json({ error: "Factory session attachment is unavailable in operations." }, 400);
    return c.json(await client.send(c.req.param("id"), input.data.version, input.data.event), 202);
  });
  app.onError((error, c) => {
    if (error instanceof WorkerError) {
      if (error.status === 404) return c.json({ error: "Shipment not found." }, 404);
      if (error.status === 409)
        return c.json(
          { error: "Shipment changed or busy. Review the latest state before trying again." },
          409,
        );
      if (error.status === 400) return c.json({ error: "Check the submitted values." }, 400);
    }
    return c.json({ error: "Operations service unavailable. Try again." }, 503);
  });
  return app;
}
