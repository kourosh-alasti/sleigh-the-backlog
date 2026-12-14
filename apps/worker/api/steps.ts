import { QueueClient } from "@vercel/queue";
import { Hono } from "hono";
import { worker } from "../src/main.ts";

const queue = new QueueClient();
const consume = queue.handleCallback<{ id: string; job: number }>(
  async ({ id, job }) => {
    await worker.process(id, job);
  },
  {
    retry: (error) => {
      console.error(
        "Shipment step delivery failed:",
        error instanceof Error ? error.message : error,
      );
      return { afterSeconds: 5 };
    },
  },
);

export default new Hono().post("/*", (c) => consume(c.req.raw));
