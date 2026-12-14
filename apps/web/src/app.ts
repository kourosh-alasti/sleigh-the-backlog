import { serve } from "@hono/node-server";
import { workerClient } from "@sleigh/workstreams";
import { operations } from "./operations.ts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";

const port = Number(process.env.PORT ?? 3000);
const origin = new URL(process.env.APP_ORIGIN ?? `http://localhost:${port}`).origin;

const app = new Hono();
app.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
    },
  }),
);
app.use(csrf({ origin }));
app.use(bodyLimit({ maxSize: 4096 }));
app.use(async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});

const client = workerClient(
  process.env.WORKER_URL ?? "http://127.0.0.1:" + (process.env.WORKER_PORT ?? 3100),
  process.env.WORKER_TOKEN,
);
// There is no sign-in: every visitor gets full operator access.
app.route("/operations", operations(client));
app.get("/", (c) => c.redirect("/operations"));

app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  console.error(`${c.req.method} ${c.req.path} failed (${error.name})`);
  return c.text("Service unavailable. Please try again.", 503);
});

export default app;

if (process.env.VERCEL !== "1") {
  const server = serve(
    { fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" },
    () => {
      console.log(`Sleigh the Backlog listening on ${origin}`);
    },
  );

  function shutdown() {
    server.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
  }

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
