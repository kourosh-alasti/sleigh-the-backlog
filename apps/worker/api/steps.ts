import { QueueClient } from "@vercel/queue";
import { worker } from "../src/main.ts";

const queue = new QueueClient();
export default queue.handleNodeCallback<{ id: string; job: number }>(
  async ({ id, job }) => {
    await worker.process(id, job);
  },
  { retry: () => ({ afterSeconds: 5 }) },
);
