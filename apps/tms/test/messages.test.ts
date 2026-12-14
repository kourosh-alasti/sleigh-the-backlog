import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workstream } from "@sleigh/workstreams";
import type { TmsEvent } from "../src/events.ts";

process.env.TMS_DB = ":memory:";
const { all, shipment } = await import("../src/db.ts");
const { applyToTms, toCommand } = await import("../src/events.ts");
const { gateway } = await import("../src/gateway.ts");
const { shipmentInput } = await import("../src/manifest.ts");
const { threads } = await import("../src/views.ts");

const id = "SHP-10481";
const rows = () =>
  all<{ id: string; direction: string; party: string; text: string }>(
    "SELECT id, direction, party, text FROM messages WHERE shipment_id = ? ORDER BY at, rowid",
    id,
  );

test("the gateway stores each outbound text once across repeated platform updates", async () => {
  const app = gateway("token");
  const offer = { id: "m-offer", party: "driver", contactId: "drv-chen", direction: "outbound" };
  const send = (key: string, sequence: number, messages: unknown[]) =>
    app.request(`/shipments/${id}/events`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token",
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({ sequence, status: "awaiting_response", dispatching: false, messages }),
    });
  const first = [{ ...offer, purpose: "offer", text: "Load offer. Reply YES or NO.", at: 1 }];
  assert.equal((await send("k1", 1, first)).status, 200);
  // The same request again, then a later update that repeats the earlier text.
  assert.equal((await send("k1", 1, first)).status, 200);
  const second = [
    ...first,
    { ...offer, id: "m-reminder", purpose: "reminder", text: "Reminder: load offer.", at: 2 },
    // Only texts the platform sent are stored. Anything else is ignored.
    { id: "m-in", party: "driver", direction: "inbound", purpose: "reply", text: "yes", at: 3 },
    { id: "m-bad", party: "stranger", direction: "outbound", purpose: "offer", text: "x", at: 4 },
  ];
  assert.equal((await send("k2", 2, second)).status, 200);
  assert.deepEqual(
    (await rows()).map((m) => m.id),
    ["m-offer", "m-reminder"],
  );
  // The stored platform state does not carry the message list.
  assert.equal(JSON.parse((await shipment(id))!.platform!).messages, undefined);
});

test("a reply becomes a message command bound to the driver who holds the offer", async () => {
  const row = {
    ...(await shipment(id))!,
    platform: JSON.stringify({
      status: "awaiting_response",
      offer: { id: "drv-chen", offerId: "offer-1" },
    }),
  };
  await assert.rejects(() => applyToTms(row, "message.received", { party: "driver", text: " " }));
  await assert.rejects(() => applyToTms(row, "message.received", { party: "nobody", text: "hi" }));
  await assert.rejects(
    () =>
      applyToTms({ ...row, platform: null }, "message.received", { party: "driver", text: "hi" }),
    /No driver/,
  );
  const data = await applyToTms(row, "message.received", {
    party: "driver",
    text: " Running late ",
  });
  assert.deepEqual(data, {
    party: "driver",
    contactId: "drv-chen",
    offerId: "offer-1",
    text: "Running late",
  });
  const event: TmsEvent = {
    id: "evt-1",
    shipmentId: id,
    type: "message.received",
    source: "inbox",
    occurredAt: new Date().toISOString(),
    data,
  };
  assert.deepEqual(await toCommand(event, {} as Workstream), {
    type: "message",
    sourceEventId: "evt-1",
    from: "driver",
    contactId: "drv-chen",
    offerId: "offer-1",
    dispatchId: undefined,
    text: "Running late",
  });
  const customer = await applyToTms(row, "message.received", {
    party: "customer",
    text: "Where is it?",
  });
  assert.deepEqual(customer, { party: "customer", text: "Where is it?" });
});

test("new shipments carry the reminder interval from TMS settings", async () => {
  const { setSetting } = await import("../src/db.ts");
  assert.equal((await shipmentInput((await shipment(id))!)).policy!.followUpMinutes, 15);
  await setSetting("follow_up_minutes", "1");
  assert.equal((await shipmentInput((await shipment(id))!)).policy!.followUpMinutes, 1);
});

test("queued driver messages keep their original offer or dispatch instead of rebinding on delivery", async () => {
  for (const binding of [{ offerId: "offer-old" }, { dispatchId: "trip-old" }]) {
    const update = {
      status: "dispatchId" in binding ? "in_transit" : "awaiting_response",
      ...(binding.dispatchId
        ? { assignment: { id: "drv-chen" }, dispatch: { id: binding.dispatchId } }
        : { offer: { id: "drv-chen", offerId: binding.offerId } }),
    };
    const row = { ...(await shipment(id))!, platform: JSON.stringify(update) };
    const rendered = String(await threads(row, "/messages"));
    assert.match(
      rendered,
      binding.dispatchId
        ? /name="dispatchId"\s+value="trip-old"/
        : /name="offerId"\s+value="offer-old"/,
    );
    const data = await applyToTms(row, "message.received", { party: "driver", text: "Yes" });
    const command = await toCommand(
      {
        id: "queued-1",
        shipmentId: id,
        type: "message.received",
        source: "inbox",
        occurredAt: new Date().toISOString(),
        data,
      },
      {
        offer: { id: "drv-chen", offerId: "offer-new" },
        dispatch: { id: "trip-new" },
      } as Workstream,
    );
    assert.equal(command.type, "message");
    if (command.type !== "message") throw new Error("Expected message");
    assert.equal(command.offerId, binding.offerId);
    assert.equal(command.dispatchId, binding.dispatchId);
    // A form rendered for an old conversation must also fail at submission.
    await assert.rejects(
      () => applyToTms(row, "message.received", { party: "driver", text: "Yes", offerId: "stale" }),
      /stale driver message identity/,
    );
  }
});
