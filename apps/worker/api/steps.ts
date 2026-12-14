import { QueueClient } from "@vercel/queue";
import { Hono } from "hono";
import { worker } from "../src/main.ts";

const queue = new QueueClient();
const consume = queue.handleCallback<{ id: string; job: number }>(
  async ({ id, job }) => {
    await worker.process(id, job);
  },
  {
    // The queue library reschedules a failed delivery without logging it, so
    // log it here. Retries run every 5 seconds, so only the first 3 attempts
    // and every 100th one after that are logged.
    retry: (error, { messageId, deliveryCount }) => {
      if (deliveryCount <= 3 || deliveryCount % 100 === 0)
        console.error(`shipment-steps: delivery ${deliveryCount} of ${messageId} failed`, error);
      return { afterSeconds: 5 };
    },
  },
);

// Deploy this consumer as its own private Hono service entrypoint.
export default new Hono().post("/*", (c) => consume(c.req.raw));
