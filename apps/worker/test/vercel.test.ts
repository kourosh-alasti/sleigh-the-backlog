import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { send } from "@vercel/queue";

// Use a disposable database: this test applies the real migration and seeds the mock TMS.
test(
  "Vercel state survives instances, queues deduplicate, and TMS preserves prefixed routes",
  {
    skip: !process.env.SLEIGH_TEST_DATABASE_URL,
  },
  async (t) => {
    process.env.DATABASE_URL = process.env.SLEIGH_TEST_DATABASE_URL;
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "development";
    process.env.TMS_TOKEN = "vercel-integration-token";
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    t.after(() => pool.end());
    await pool.query(
      await readFile(new URL("../../../migrations/001-services.sql", import.meta.url), "utf8"),
    );
    const { Worker } = await import("../src/worker.ts");
    const { example } = await import("../src/example.ts");
    const { Collaboration, shipmentBoard } = await import("../src/collaboration.ts");
    const { shipmentSchema } = await import("@sleigh/workstreams");
    const jobs: { id: string; job: number }[] = [];
    let rejectQueue = false;
    const publish = (async (_topic: string, payload: unknown) => {
      if (rejectQueue) throw new Error("Queue unavailable");
      jobs.push(payload as { id: string; job: number });
      return { messageId: randomUUID() };
    }) as typeof send;
    const first = new Worker(
      ":memory:",
      new Collaboration(shipmentBoard("memory")),
      0,
      undefined,
      publish,
    );
    const second = new Worker(
      ":memory:",
      new Collaboration(shipmentBoard("memory")),
      0,
      undefined,
      publish,
    );
    t.after(() => first.close());
    t.after(() => second.close());
    const id = "vercel-" + randomUUID();
    const initial = await first.create(shipmentSchema.parse(example(id)));
    assert.equal((await second.get(id))?.version, initial.version);
    const message = jobs.shift()!;
    await second.process(message.id, message.job);
    const advanced = await first.get(id);
    assert.ok(advanced!.version > initial.version);
    await first.process(message.id, message.job);
    assert.equal(
      (await second.get(id))!.version,
      advanced!.version,
      "a duplicate job cannot advance twice",
    );
    for (let count = 0; jobs.length && count < 20; count++) {
      const next = jobs.shift()!;
      await second.process(next.id, next.job);
    }
    assert.equal((await first.get(id))?.status, "awaiting_response");
    assert.ok((await first.list()).some((row) => row.shipmentId === id));
    rejectQueue = true;
    const refusedId = "refused-" + randomUUID();
    await assert.rejects(
      () => first.create(shipmentSchema.parse(example(refusedId))),
      /Queue unavailable/,
    );
    assert.equal(
      await second.get(refusedId),
      undefined,
      "failed queue publication rolls back new work",
    );

    const db = await import("../../tms/src/db.ts");
    t.after(() => db.closeDb());
    await db.initialize();
    await db.resetData();
    const shipmentIds = await Promise.all(
      Array.from({ length: 4 }, () => db.createShipment(db.demoShipment(), "test")),
    );
    assert.equal(
      new Set(shipmentIds).size,
      4,
      "concurrent creation allocates distinct shipment IDs",
    );
    const { gateway } = await import("../../tms/src/gateway.ts");
    const gatewayApp = gateway(process.env.TMS_TOKEN!);
    const update = {
      sequence: 1,
      status: "awaiting_response",
      dispatching: false,
      plan: { ...(await first.get(id))!.plan!, reserved: [{ sku: "ELEC-TAB-10", quantity: 2000 }] },
    };
    const responses = await Promise.all(
      shipmentIds.slice(0, 2).map((shipmentId) =>
        gatewayApp.request(`/shipments/${shipmentId}/events`, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + process.env.TMS_TOKEN,
            "Content-Type": "application/json",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify(update),
        }),
      ),
    );
    assert.deepEqual(
      responses.map((response) => response.status).sort(),
      [200, 409],
      "stock is reserved once across concurrent requests",
    );
    const app = (await import("../../tms/src/app.ts")).default;
    assert.equal((await app.request("http://example.test/tms")).status, 401);
    const authorization = "Basic " + Buffer.from("tms:" + process.env.TMS_TOKEN).toString("base64");
    for (const path of [
      "/tms",
      "/tms/shipments",
      "/tms/shipments/new",
      "/tms/shipments/" + shipmentIds[0],
      "/tms/simulator",
      "/tms/drivers",
      "/tms/vehicles",
      "/tms/inventory",
      "/tms/customers",
    ]) {
      const response = await app.request("http://example.test" + path, {
        headers: { authorization },
      });
      assert.equal(response.status, 200, path);
      const html = await response.text();
      assert.match(html, /href="\/tms\/shipments"/);
      assert.doesNotMatch(html, /(?:href|action|src)="\/(?!tms\/)/);
    }
  },
);
