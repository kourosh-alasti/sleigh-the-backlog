import { serverless } from "@sleigh/workstreams/database";
import { serve } from "@hono/node-server";
import { api } from "./api.ts";
import { Collaboration, factoryClient, shipmentBoard } from "./collaboration.ts";
import { httpTms } from "./tms.ts";
import { Worker } from "./worker.ts";

const env = process.env;
const hostname = env.WORKER_HOST ?? "127.0.0.1";
const port = Number(env.WORKER_PORT ?? 3100);
const token = env.WORKER_TOKEN;
const computerId = env.FACTORY_COMPUTER_ID;
const hosted = serverless || env.WORKER_BOARD === "hosted";
if ((hostname !== "127.0.0.1" || computerId || hosted || env.TMS_URL) && !token)
  throw new Error("Set WORKER_TOKEN for hosted integrations or non-loopback access");
if (computerId && !env.FACTORY_API_KEY)
  throw new Error("Set FACTORY_API_KEY for Factory workstreams");
if (env.TMS_URL && !env.TMS_TOKEN) throw new Error("Set TMS_TOKEN for the TMS bridge");
// TMS_URL is a service base URL; its gateway lives at /api. Legacy TMS_URL
// values ending in /api remain supported for standalone development.
const tmsUrl = env.TMS_URL && new URL(env.TMS_URL);
if (tmsUrl && !tmsUrl.pathname.replace(/\/$/, "").endsWith("/api"))
  tmsUrl.pathname = tmsUrl.pathname.replace(/\/$/, "") + (serverless ? "/tms/api/" : "/api/");
const tms = tmsUrl ? httpTms(tmsUrl.href, env.TMS_TOKEN!) : undefined;
const team = new Collaboration(
  shipmentBoard(
    serverless &&
      env.VERCEL_ENV === "development" &&
      !env.BOARD_URL &&
      env.WORKER_BOARD !== "hosted"
      ? "memory"
      : hosted
        ? "hosted"
        : "local",
  ),
  computerId ? factoryClient(env.FACTORY_API_KEY!, computerId) : undefined,
);
export const worker = new Worker(env.WORKER_DB ?? ".data/shipments.sqlite", team, 150, tms);
export const app = api(worker, token);
export default app;

if (!serverless) {
  const server = serve({ hostname, port, fetch: app.fetch }, () =>
    console.log(`Sleigh worker listening on ${hostname}:${port}`),
  );

  async function shutdown() {
    server.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await worker.close();
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
