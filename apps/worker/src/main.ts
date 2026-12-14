import { serverless } from "@sleigh/workstreams/database";
import { serve } from "@hono/node-server";
import { api } from "./api.ts";
import { Collaboration, factoryClient, shipmentBoard } from "./collaboration.ts";
import { gatewayInterpreter } from "./interpret-model.ts";
import { deploymentOrigin, httpTms, tmsGatewayUrl } from "./tms.ts";
import { Worker } from "./worker.ts";

const env = process.env;
const hostname = env.WORKER_HOST ?? "127.0.0.1";
const port = Number(env.WORKER_PORT ?? 3100);
const token = env.WORKER_TOKEN;
const computerId = env.FACTORY_COMPUTER_ID;
const hosted = serverless || env.WORKER_BOARD === "hosted";
// With a gateway key, a model reads replies from drivers, warehouses and
// customers. Without one, the built-in rules do, and nothing leaves the process.
const messageModel = env.AI_GATEWAY_API_KEY
  ? (env.COMMS_MODEL ?? "anthropic/claude-haiku-5.5")
  : undefined;
// An explicit TMS_URL always wins. On Vercel there is no worker-to-TMS binding,
// so fall back to this deployment's public address.
const tmsOrigin = env.TMS_URL ?? (serverless ? deploymentOrigin(env.VERCEL_URL) : undefined);
if ((hostname !== "127.0.0.1" || computerId || hosted || tmsOrigin || messageModel) && !token)
  throw new Error("Set WORKER_TOKEN for hosted integrations or non-loopback access");
if (computerId && !env.FACTORY_API_KEY)
  throw new Error("Set FACTORY_API_KEY for Factory workstreams");
if (tmsOrigin && !env.TMS_TOKEN) throw new Error("Set TMS_TOKEN for the TMS bridge");
// Only Vercel URLs need the hosted route prefix. Standalone URLs already
// identify their gateway and can use any path.
// Preview deployments can sit behind Vercel's deployment protection. Vercel
// sets VERCEL_AUTOMATION_BYPASS_SECRET when "Protection Bypass for Automation"
// is enabled, and this header lets the worker's own requests through.
const bypass = env.VERCEL_AUTOMATION_BYPASS_SECRET;
const tms = tmsOrigin
  ? httpTms(
      tmsGatewayUrl(tmsOrigin, serverless),
      env.TMS_TOKEN!,
      fetch,
      serverless && bypass ? { "x-vercel-protection-bypass": bypass } : {},
    )
  : undefined;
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
  messageModel ? gatewayInterpreter(messageModel) : undefined,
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
