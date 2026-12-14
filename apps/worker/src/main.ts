import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { api } from "./api.ts";
import { Collaboration, factoryClient, shipmentBoard } from "./collaboration.ts";
import { gatewayInterpreter } from "./interpret-model.ts";
import { httpTms } from "./tms.ts";
import { Worker } from "./worker.ts";

const env = process.env;
const hostname = env.WORKER_HOST ?? "127.0.0.1";
const port = Number(env.WORKER_PORT ?? 3100);
const token = env.WORKER_TOKEN;
const computerId = env.FACTORY_COMPUTER_ID;
const hosted = env.WORKER_BOARD === "hosted";
// With a gateway key, a model reads replies from drivers, warehouses and
// customers. Without one, the built-in rules do, and nothing leaves the process.
const messageModel = env.AI_GATEWAY_API_KEY
  ? (env.COMMS_MODEL ?? "anthropic/claude-haiku-5.5")
  : undefined;
if ((hostname !== "127.0.0.1" || computerId || hosted || env.TMS_URL || messageModel) && !token)
  throw new Error("Set WORKER_TOKEN for hosted integrations or non-loopback access");
if (computerId && !env.FACTORY_API_KEY)
  throw new Error("Set FACTORY_API_KEY for Factory workstreams");
if (env.TMS_URL && !env.TMS_TOKEN) throw new Error("Set TMS_TOKEN for the TMS bridge");
const tms = env.TMS_URL ? httpTms(env.TMS_URL, env.TMS_TOKEN!) : undefined;
const team = new Collaboration(
  shipmentBoard(hosted ? "hosted" : "local"),
  computerId ? factoryClient(env.FACTORY_API_KEY!, computerId) : undefined,
  messageModel ? gatewayInterpreter(messageModel) : undefined,
);
mkdirSync(".data", { recursive: true });
const worker = new Worker(env.WORKER_DB ?? ".data/shipments.sqlite", team, 150, tms);
const app = api(worker, token);
const server = serve({ hostname, port, fetch: app.fetch }, () =>
  console.log(`Sleigh worker listening on ${hostname}:${port}`),
);

function shutdown() {
  server.close();
  if ("closeAllConnections" in server) server.closeAllConnections();
  worker.close();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
