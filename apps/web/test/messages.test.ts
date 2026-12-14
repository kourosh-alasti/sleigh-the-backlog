import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContactRequest, Message, Workstream } from "@sleigh/workstreams";
import { conversations, requestState, understood } from "../src/operations/conversations.ts";

const message = (m: Partial<Message> & Pick<Message, "id" | "party">): Message => ({
  direction: "outbound",
  purpose: "status",
  text: "text",
  at: 1,
  ...m,
});
const base = {
  manifest: {
    customer: "Evergreen Outfitters",
    drivers: [
      { id: "d1", name: "Alex" },
      { id: "d2", name: "Sam" },
    ],
  },
} as unknown as Workstream;

test("a snapshot from a worker without messaging shows no conversations", () => {
  assert.deepEqual(conversations(base), []);
});

test("messages are grouped by participant, with one thread per driver", () => {
  const request: ContactRequest = {
    id: "r1",
    party: "driver",
    contactId: "d2",
    purpose: "offer",
    askedAt: 1,
    followUps: 1,
    nextFollowUpAt: 5 * 60_000,
    status: "open",
  };
  const threads = conversations({
    ...base,
    messages: [
      message({ id: "c1", party: "customer" }),
      message({ id: "a1", party: "driver", contactId: "d1", purpose: "offer" }),
      message({ id: "b1", party: "driver", contactId: "d2", purpose: "offer", requestId: "r1" }),
      message({ id: "a2", party: "driver", contactId: "d1", direction: "inbound" }),
    ],
    requests: [request],
  });
  assert.deepEqual(
    threads.map((t) => [t.title, t.messages.map((m) => m.id), t.requests.length]),
    [
      ["Driver · Alex", ["a1", "a2"], 0],
      ["Driver · Sam", ["b1"], 1],
      ["Customer · Evergreen Outfitters", ["c1"], 0],
    ],
  );
  assert.equal(
    requestState(request, 0),
    "Load offer: waiting for a reply · 1 reminder sent · next reminder in 5 min",
  );
  assert.equal(
    requestState({ ...request, status: "expired", followUps: 2 }, 0),
    "Load offer: no reply, moved to the next driver · 2 reminders sent",
  );
});

test("an incoming message shows what the platform understood", () => {
  assert.equal(understood(message({ id: "o", party: "driver" })), undefined);
  assert.equal(
    understood(
      message({
        id: "i",
        party: "driver",
        direction: "inbound",
        interpretation: { intent: "delay", delayMinutes: 120, confidence: 0.9 },
        interpretedBy: "model",
      }),
    ),
    "Delay · 120 min · read by model",
  );
});
