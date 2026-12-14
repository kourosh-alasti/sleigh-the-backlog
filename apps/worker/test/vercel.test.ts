import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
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
    await t.test("eight independent shipment locks retain query capacity", () => {
      const databaseUrl = new URL("../../../packages/workstreams/src/database.ts", import.meta.url)
        .href;
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
        import assert from "node:assert/strict";
        const { Database } = await import(${JSON.stringify(databaseUrl)});
        const db = new Database("worker", ":memory:", "");
        let entered = 0, release;
        const gate = new Promise(resolve => { release = resolve; });
        try {
          const values = await Promise.all(Array.from({ length: 8 }, (_, n) => db.lock("capacity-" + n, async () => {
            if (++entered === 6) release();
            await gate;
            const value = await db.get("SELECT ?::integer AS n", n);
            await db.transaction(async () => {
              assert.equal((await db.get("SELECT ?::integer AS n", n)).n, n);
            });
            return value.n;
          })));
          assert.deepEqual(values, [0, 1, 2, 3, 4, 5, 6, 7]);
          console.log("completed eight operations");
        } finally { await db.close(); }
      `,
        ],
        { encoding: "utf8", timeout: 6000 },
      );
      assert.equal(child.error, undefined, "concurrent operations must finish within six seconds");
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /completed eight operations/);
    });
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

    await t.test("queued reminders survive another instance and duplicate delivery", async (t) => {
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const queued: { id: string; job: number; delay: number }[] = [];
      const publishReminder = (async (
        _topic: string,
        payload: unknown,
        options: { delaySeconds?: number },
      ) => {
        queued.push({
          ...(payload as { id: string; job: number }),
          delay: options.delaySeconds ?? 0,
        });
        return { messageId: randomUUID() };
      }) as typeof send;
      const team = new Collaboration(shipmentBoard("memory"));
      const producer = new Worker(":memory:", team, 0, undefined, publishReminder);
      const consumer = new Worker(":memory:", team, 0, undefined, publishReminder);
      try {
        const reminderId = "queued-reminder-" + randomUUID();
        const input = example(reminderId);
        input.policy = { followUpMinutes: 0.01, maxFollowUps: 1 };
        await producer.create(shipmentSchema.parse(input));
        for (let step = 0; (await producer.get(reminderId))!.status === "running"; step++) {
          assert.ok(step < 20);
          const job = queued.shift()!;
          assert.equal(job.delay, 0);
          await consumer.process(job.id, job.job);
        }
        assert.equal((await producer.get(reminderId))!.offer!.id, "d1");
        const due = queued.shift()!;
        assert.ok(due.delay > 0, "the reminder must be queued for its saved due time");
        now += 1000;
        await consumer.process(due.id, due.job);
        await consumer.process(due.id, due.job);
        const transition = queued.shift()!;
        await consumer.process(transition.id, transition.job);
        await consumer.process(transition.id, transition.job);
        const reminded = (await producer.get(reminderId))!;
        assert.equal(reminded.requests![0].followUps, 1);
        assert.equal(reminded.messages!.filter((m) => m.purpose === "reminder").length, 1);
        const expiry = queued.shift()!;
        now += 1000;
        await consumer.process(expiry.id, expiry.job);
        const expireTransition = queued.shift()!;
        await consumer.process(expireTransition.id, expireTransition.job);
        for (let step = 0; (await producer.get(reminderId))!.status === "running"; step++) {
          assert.ok(step < 20);
          const next = queued.shift()!;
          assert.equal(next.delay, 0);
          await consumer.process(next.id, next.job);
        }
        const advanced = (await producer.get(reminderId))!;
        assert.equal(advanced.offer!.id, "d2");
        assert.deepEqual(advanced.declined, ["d1"]);
      } finally {
        await producer.close();
        await consumer.close();
      }
    });

    await t.test(
      "queue redelivery blocks duplicate Factory launches but reconciled retries can proceed",
      async () => {
        let launches = 0;
        let rejectLaunch = true;
        const queued: { id: string; job: number }[] = [];
        const publishFactory = (async (_topic: string, payload: unknown) => {
          queued.push(payload as { id: string; job: number });
          return { messageId: randomUUID() };
        }) as typeof send;
        const factory = {
          async start() {
            launches++;
            if (rejectLaunch) throw new Error("Factory unavailable");
            return "fresh-session";
          },
          async send() {},
          async review() {
            return undefined;
          },
        };
        const remote = new Worker(
          ":memory:",
          new Collaboration(shipmentBoard("memory"), factory),
          0,
          undefined,
          publishFactory,
        );
        try {
          const retryId = "launch-retry-" + randomUUID();
          await remote.create(shipmentSchema.parse(example(retryId)));
          const initialJob = queued.shift()!;
          await assert.rejects(
            () => remote.process(initialJob.id, initialJob.job),
            /Factory unavailable/,
          );
          await remote.process(initialJob.id, initialJob.job);
          const failed = (await remote.get(retryId))!;
          assert.equal(failed.status, "failed");
          assert.equal(launches, 1, "automatic redelivery cannot launch again");
          rejectLaunch = false;
          await remote.send(retryId, failed.version, { type: "retry" });
          const retryJob = queued.shift()!;
          await remote.process(retryJob.id, retryJob.job);
          assert.equal(launches, 2, "an explicit reconciled retry can start a fresh session");
          assert.equal((await remote.get(retryId))?.factory?.sessionId, "fresh-session");
          await remote.process(initialJob.id, initialJob.job);
          assert.equal(launches, 2, "stale launch jobs remain harmless");

          queued.length = 0;
          rejectLaunch = true;
          const attachId = "launch-attach-" + randomUUID();
          await remote.create(shipmentSchema.parse(example(attachId)));
          const attachJob = queued.shift()!;
          await assert.rejects(
            () => remote.process(attachJob.id, attachJob.job),
            /Factory unavailable/,
          );
          await remote.process(attachJob.id, attachJob.job);
          const attachFailed = (await remote.get(attachId))!;
          await remote.send(attachId, attachFailed.version, {
            type: "retry",
            factorySessionId: "verified-existing-session",
          });
          const resumeJob = queued.shift()!;
          await remote.process(resumeJob.id, resumeJob.job);
          assert.equal(launches, 3, "attaching an existing session must bypass session creation");
          assert.equal(
            (await remote.get(attachId))?.factory?.sessionId,
            "verified-existing-session",
          );
        } finally {
          await remote.close();
        }
      },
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
    await t.test("failed TMS queue publication rolls back shipment creation", async () => {
      const { createAndNotify } = await import("../../tms/src/simulate.ts");
      const counts = async () => ({
        shipments: (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM shipments"))!.n,
        history: (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM history"))!.n,
        events: (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events"))!.n,
      });
      const before = await counts();
      const unavailable = (async () => {
        throw new Error("Queue unavailable");
      }) as typeof send;
      await assert.rejects(
        () => createAndNotify(db.demoShipment(), "test", true, unavailable),
        /Queue unavailable/,
      );
      assert.deepEqual(await counts(), before);
      let published = 0;
      const available = (async () => {
        published++;
        return { messageId: randomUUID() };
      }) as typeof send;
      const created = await createAndNotify(db.demoShipment(), "test", true, available);
      assert.ok(await db.shipment(created));
      assert.equal(published, 1);
      assert.equal((await counts()).shipments, before.shipments + 1);
      assert.equal((await counts()).events, before.events + 1);
      const quiet = await createAndNotify(db.demoShipment(), "test", false, unavailable);
      assert.ok(await db.shipment(quiet));
      assert.equal((await counts()).events, before.events + 1);
    });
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
      "/tms/messages",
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
      assert.match(html, /href="\/tms"/);
      assert.doesNotMatch(html, /(?:href|action|src)="\/(?!tms(?:\/|"))/);
    }
  },
);
