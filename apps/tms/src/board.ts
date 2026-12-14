import { serverless } from "@sleigh/workstreams/database";
import { block, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { deliver } from "./bridge.ts";
import { describeEvent, eventSchema, isEventType, messageSchema } from "./events.ts";
import type { TmsEvent } from "./events.ts";

export const channel = process.env.TMS_BOARD_CHANNEL ?? "tms-events";

// "hosted" is the Vercel team board, or the board at BOARD_URL when that is
// set (for example one started with `vb serve`). Anything else keeps a board
// inside this process, which the worker cannot see.
export const boardMode =
  (serverless && process.env.VERCEL_ENV !== "development") ||
  process.env.TMS_BOARD === "hosted" ||
  process.env.BOARD_URL
    ? "hosted"
    : "local";

const watch = {
  // Reads every TMS event posted to the channel and passes it to the worker,
  // then replies in the event's thread with what the worker said.
  "tms-events": {
    tail: channel,
    run: async ({ event, board: handle }: { event: any; board: any }) => {
      const message = event.message;
      if (event.type !== "message.posted" || !message || message.re !== null) return;
      // A participant's message arrives in a "tms-message" block instead.
      const data = message.blocks?.find(
        (b: { schema: string }) => b.schema === "tms-event" || b.schema === "tms-message",
      )?.data;
      if (!data || typeof data.id !== "string" || typeof data.shipmentId !== "string") return;
      if (!isEventType(data.type) || typeof data.data !== "object" || data.data === null) return;
      const outcome = await deliver(data as TmsEvent);
      await handle.as("tms").reply(message.id, `Worker ${outcome.status}: ${outcome.detail}`);
    },
  },
};

export const team =
  boardMode === "hosted"
    ? board({ watch: serverless ? {} : watch })
    : board({ backend: local({ memory: serverless }), watch: serverless ? {} : watch });

let ready: Promise<unknown> | undefined;
// Registers the event schema. This is also the board's first use, which is
// what starts the watcher above.
export function startBoard() {
  // Hosted deployments can post to an existing Board, but cannot provision
  // one or register schemas. Run board:setup once with the team's login.
  ready ??=
    serverless && boardMode === "hosted"
      ? Promise.all([team.schema("tms-event@1"), team.schema("tms-message@1")])
      : Promise.all([
          team.createSchema({
            name: "tms-event",
            version: 1,
            description: "An operational event emitted by the mock TMS",
            schema: eventSchema,
          }),
          team.createSchema({
            name: "tms-message",
            version: 1,
            description: "A message a driver, warehouse or customer sent through the mock TMS",
            schema: messageSchema,
          }),
        ]);
  ready.catch(() => (ready = undefined));
  return ready;
}

export async function postEvent(event: TmsEvent) {
  await startBoard();
  const message = await team.as("tms").post(channel, {
    id: event.id,
    text:
      describeEvent(event) +
      "\n\n" +
      block(event.type === "message.received" ? "tms-message@1" : "tms-event@1", { ...event }),
    labels: { type: event.type, shipment: event.shipmentId },
    noSync: true,
  });
  return message.id;
}
