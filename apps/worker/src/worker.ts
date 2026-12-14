import { cancelExecution } from "./orchestration.ts";
import { randomUUID } from "node:crypto";
import { reservationFeasible, scheduleDispatch } from "./operations.ts";
import { assess } from "./exceptions.ts";
import type { Tms } from "./tms.ts";
import { Database, DatabaseBusy, postgres, serverless } from "@sleigh/workstreams/database";
import { send as enqueue } from "@vercel/queue";
import {
  restoreTripIds,
  type Action,
  type InboundMessage,
  type Shipment,
  type Summary,
  type Workstream,
} from "@sleigh/workstreams";
import { Collaboration } from "./collaboration.ts";
import { nextFollowUp } from "./communication.ts";
import { accept, acceptFollowUp, advance, Conflict, createRun, type Run } from "./workflow.ts";

const clockToleranceMs = 5_000;

function confirmDispatch(w: Workstream, appliedAt: number) {
  const dispatch = w.dispatch!;
  const receivedAt = Date.now();
  dispatch.appliedAt = appliedAt;
  dispatch.receivedAt = receivedAt;
  if (
    appliedAt < dispatch.at - clockToleranceMs ||
    appliedAt > receivedAt + clockToleranceMs ||
    receivedAt < dispatch.at ||
    appliedAt > dispatch.validUntil
  ) {
    // The dispatch is confirmed. Do not retry it, even if its time needs review.
    const issue = assess(
      w,
      6,
      { type: "correction" },
      "Verify TMS dispatch time against the original authorization and deadline",
    );
    issue.alternatives = ["Reconcile dispatch time", "Record proof of delivery"];
    return;
  }
  scheduleDispatch(w, Math.max(dispatch.at, Math.min(receivedAt, appliedAt)));
}

// Keep list snapshots compact even when Board history and manifests grow.
function summarize(w: Workstream): Summary {
  const phase =
    w.phases.find((p) => p.status === w.status) ??
    w.phases.find((p) => p.status === "running") ??
    w.phases.find((p) => p.status !== "completed") ??
    w.phases.at(-1)!;
  const tasks = w.phases.flatMap((p) => p.tasks);
  return {
    shipmentId: w.shipmentId,
    version: w.version,
    updatedAt: w.updatedAt,
    status: w.status,
    customer: w.manifest.customer,
    origin: w.manifest.pickup.address,
    destination: w.manifest.destination.address,
    driver: w.assignment?.name,
    phase: { id: phase.id, name: phase.name },
    completedTasks: tasks.filter((t) => t.status === "completed").length,
    totalTasks: tasks.length,
    profitCents: w.financials?.grossProfitCents,
    marginPct: w.financials?.marginPct,
    outstanding: w.exceptions
      .filter((e) => e.status === "awaiting_approval" || e.status === "needs_input")
      .map(({ id, reason, status, createdAt }) => ({ id, reason, status, createdAt })),
  };
}

export class Worker {
  private summaries = new Map<string, Summary>();
  private db: Database;
  private ready: Promise<void>;
  private team: Collaboration;
  private timers = new Map<string, NodeJS.Timeout>();
  private busy = new Set<string>();
  private listeners = new Map<string, Set<(w: Workstream) => void>>();
  private stopped = false;
  private interval: number;
  private tms?: Tms;
  private enqueue: typeof enqueue;
  constructor(
    path: string,
    team: Collaboration,
    interval = 150,
    tms?: Tms,
    publish: typeof enqueue = enqueue,
  ) {
    this.enqueue = publish;
    this.tms = tms;
    this.team = team;
    this.interval = interval;
    this.db = new Database(
      "worker",
      path,
      `PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS shipments(
      id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL, job INTEGER NOT NULL DEFAULT 0
    )`,
    );
    this.ready = this.restore();
  }
  private async restore() {
    if (serverless) return;
    for (const row of await this.db.all<{ data: string }>("SELECT data FROM shipments")) {
      const run: Run = JSON.parse(String(row.data));
      this.summaries.set(run.w.shipmentId, summarize(run.w));
      if (run.w.status !== "running") {
        // A waiting shipment may still owe someone a reminder.
        await this.schedule(run);
        continue;
      }
      if (run.step === "launch" && run.launchAttempted) {
        await this.fail(
          run,
          "Factory start interrupted. Check Factory and attach the existing session or retry.",
        );
      } else await this.schedule(run);
    }
  }
  private async read(id: string): Promise<Run | undefined> {
    const row = await this.db.get<{ data: string }>("SELECT data FROM shipments WHERE id=?", id);
    if (!row) return;
    const run: Run = JSON.parse(String(row.data));
    restoreTripIds(run.w);
    return run;
  }
  async get(id: string) {
    await this.ready;
    return (await this.read(id))?.w;
  }
  async list(): Promise<Summary[]> {
    await this.ready;
    if (postgres)
      return (
        await this.db.all<{ data: string }>("SELECT data FROM shipments ORDER BY updated DESC")
      ).map((row) => summarize(JSON.parse(row.data).w));
    return Array.from(this.summaries.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async importShipment(id: string) {
    if (!this.tms) throw new Conflict("TMS is not configured");
    if (await this.get(id)) throw new Conflict("Duplicate shipment ID");
    return await this.create(await this.tms.load(id), "tms");
  }
  async create(input: Shipment, source: Workstream["source"] = "snapshot") {
    await this.ready;
    return this.db.lock(input.shipmentId, async () => await this.createLocked(input, source));
  }
  private async createLocked(input: Shipment, source: Workstream["source"]) {
    const run = createRun(input, Boolean(this.team.factory));
    const { w } = run;
    w.source = source;
    if (serverless) {
      await this.persist(run, true);
      return w;
    }
    const { changes } = await this.db.run(
      "INSERT OR IGNORE INTO shipments (id,data,updated) VALUES(?,?,?)",
      w.shipmentId,
      JSON.stringify(run),
      w.updatedAt,
    );
    if (!changes) throw new Conflict("Duplicate shipment ID");
    this.summaries.set(w.shipmentId, summarize(w));
    await this.schedule(run);
    this.listeners.get("*")?.forEach((listener) => listener(w));
    return w;
  }
  async send(id: string, version: number, event: Action) {
    await this.ready;
    return this.db.lock(id, async () => await this.sendLocked(id, version, event));
  }
  private async sendLocked(id: string, version: number, event: Action) {
    const run = await this.read(id);
    if (!run) return;
    const sourceId = "sourceEventId" in event ? event.sourceEventId : undefined;
    // The receipt and command are saved in the same SQLite snapshot. A lost
    // acknowledgement can replay after a different offer or a process restart.
    if (
      sourceId &&
      (run.w.acceptedEventIds?.includes(sourceId) ||
        // Older snapshots tracked only disruptions, on their proposals.
        run.w.exceptions.some(
          ({ proposal }) => proposal.type === "disruption" && proposal.sourceEventId === sourceId,
        ))
    )
      return run.w;
    if (run.w.version !== version || this.busy.has(id))
      throw new Conflict("Shipment changed or busy. Refresh before retrying");
    accept(run, event);
    if (sourceId) (run.w.acceptedEventIds ??= []).push(sourceId);
    await this.commit(run);
    return run.w;
  }
  // Delivers a message from a driver, warehouse or customer. When the caller
  // does not name a shipment, the message goes to the open workstream the
  // sender belongs to: first one that is waiting for their reply, then the
  // one that changed most recently.
  async message(input: InboundMessage) {
    await this.ready;
    const { shipmentId, ...rest } = input;
    const id = shipmentId ?? (await this.route(input));
    if (!id) return;
    return this.db.lock(id, async () => {
      const run = await this.read(id);
      if (!run) return;
      return await this.sendLocked(id, run.w.version, { type: "message", ...rest });
    });
  }
  private async route({ from, contactId }: InboundMessage) {
    if (!contactId) return;
    let best: { id: string; waiting: boolean; updatedAt: number } | undefined;
    for (const { shipmentId, status } of await this.list()) {
      if (status === "closed" || status === "failed") continue;
      const w = await this.get(shipmentId);
      if (!w) continue;
      const belongs =
        from === "driver"
          ? (w.offer ?? w.assignment)?.id === contactId
          : from === "customer" && w.manifest.customer === contactId;
      if (!belongs) continue;
      const waiting = !!w.requests?.some((r) => r.status === "open" && r.party === from);
      if (
        !best ||
        (waiting && !best.waiting) ||
        (waiting === best.waiting && w.updatedAt > best.updatedAt)
      )
        best = { id: shipmentId, waiting, updatedAt: w.updatedAt };
    }
    return best?.id;
  }
  subscribe(id: string, listener: (w: Workstream) => void) {
    const listeners = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(id);
    };
  }
  private async commit(run: Run) {
    const { w } = run;
    w.updatedAt = Date.now();
    w.version++;
    if (serverless) {
      await this.persist(run);
      return;
    }
    await this.db.run(
      "UPDATE shipments SET data=?,updated=? WHERE id=?",
      JSON.stringify(run),
      w.updatedAt,
      w.shipmentId,
    );
    this.summaries.set(w.shipmentId, summarize(w));
    await this.schedule(run);
    this.listeners.get(w.shipmentId)?.forEach((listener) => listener(w));
    this.listeners.get("*")?.forEach((listener) => listener(w));
  }
  private pendingReminder(run: Run) {
    if (run.inquiry || run.event || run.followUp || run.pendingTms) return;
    if (!["awaiting_response", "in_transit", "needs_input"].includes(run.w.status)) return;
    return nextFollowUp(run.w);
  }
  private async schedule(run: Run, polling = false) {
    const id = run.w.shipmentId;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    if (this.stopped) return;
    const running = run.w.status === "running";
    const due = this.pendingReminder(run);
    if (!running && !due) return;
    if (serverless) {
      await this.persist(run, false, polling);
      return;
    }
    const delay = running
      ? (polling || (run.step === "review" && !run.inquiry)) && !run.event
        ? 5000
        : this.interval
      : Math.min(Math.max(0, due!.nextFollowUpAt! - Date.now()), 2 ** 31 - 1);
    const timer = setTimeout(async () => {
      try {
        await this.db.lock(id, () => (running ? this.tick(id) : this.remind(id)));
      } catch (error) {
        if (!(error instanceof DatabaseBusy)) throw error;
        const latest = await this.read(id);
        if (latest) await this.schedule(latest);
      }
    }, delay);
    if (!running) timer.unref();
    this.timers.set(id, timer);
  }
  private async remind(id: string) {
    this.timers.delete(id);
    if (this.stopped) return;
    const run = await this.read(id);
    const due = run && this.pendingReminder(run);
    if (!run || !due) return;
    if (due.nextFollowUpAt! > Date.now()) return await this.schedule(run);
    if (acceptFollowUp(run, due.id)) await this.commit(run);
  }
  private async persist(run: Run, create = false, polling = false) {
    const { w } = run;
    await this.db.transaction(async () => {
      const existing = await this.db.get<{ job: number }>(
        "SELECT job FROM shipments WHERE id=?",
        w.shipmentId,
      );
      if (create && existing) throw new Conflict("Duplicate shipment ID");
      const job = (existing?.job ?? 0) + 1;
      // Publish before commit while holding the shipment lock. A callback can
      // only observe the committed generation; failed commits leave no runnable job.
      const due = this.pendingReminder(run);
      if (w.status === "running" || due)
        await this.enqueue(
          "shipment-steps",
          { id: w.shipmentId, job },
          {
            delaySeconds:
              w.status === "running"
                ? (polling || (run.step === "review" && !run.inquiry)) && !run.event
                  ? 5
                  : 0
                : Math.min(
                    604800,
                    Math.max(0, Math.ceil((due!.nextFollowUpAt! - Date.now()) / 1000)),
                  ),
            retentionSeconds: 604800,
          },
        );
      if (create)
        await this.db.run(
          "INSERT INTO shipments VALUES(?,?,?,?)",
          w.shipmentId,
          JSON.stringify(run),
          w.updatedAt,
          job,
        );
      else
        await this.db.run(
          "UPDATE shipments SET data=?,updated=?,job=? WHERE id=?",
          JSON.stringify(run),
          w.updatedAt,
          job,
          w.shipmentId,
        );
    });
  }
  private async fail(run: Run, error: string) {
    run.w.status = "failed";
    run.w.error = error;
    await this.commit(run);
  }
  private async expireDispatch(run: Run) {
    delete run.pendingTms;
    delete run.authorization;
    run.operationId = randomUUID();
    run.step = "expired";
    await this.commit(run);
  }
  async process(id: string, job: number) {
    return this.db.lock(id, async () => {
      const row = await this.db.get<{ job: number }>("SELECT job FROM shipments WHERE id=?", id);
      if (!row || row.job !== job) return;
      const run = await this.read(id);
      if (!run) return;
      if (run.w.status !== "running") return await this.remind(id);
      if (run.step === "launch" && run.launchAttempted) {
        await this.fail(
          run,
          "Factory start interrupted. Check Factory and attach the existing session or retry.",
        );
        return;
      }
      await this.tick(id);
    });
  }
  private async tick(id: string) {
    if (this.stopped) return;
    this.timers.delete(id);
    this.busy.add(id);
    const run = (await this.read(id))!;
    try {
      if (run.step === "launch") {
        // Factory creation has no general idempotency key. Never auto-create twice after a crash.
        run.launchAttempted = true;
        await this.db.run("UPDATE shipments SET data=? WHERE id=?", JSON.stringify(run), id);
      }
      if (run.w.source === "tms" && !this.tms) throw new Error("Missing TMS integration");
      const next = run.pendingTms ?? structuredClone(run);
      const state = run.inquiry?.orchestration;
      if (!run.pendingTms && state?.jobs.some((job) => !job.session) && !state.launching) {
        // Mark the pre-transition snapshot only. An interrupted session creation
        // has no safe automatic retry, so recovery falls back to manual review.
        state.launching = true;
        await this.db.run("UPDATE shipments SET data=? WHERE id=?", JSON.stringify(run), id);
      }
      if (!run.pendingTms) await advance(next, this.team);
      if (this.stopped) return;
      // A Factory call or a pending TMS write can outlive the pickup window.
      // Re-enter planning from the last committed state before sending any stock request.
      if (
        run.step === "plan" &&
        (next.step === "offer" || next.inquiry?.kind === "planning") &&
        !reservationFeasible(next.w)
      ) {
        cancelExecution(run, "Pickup window expired");
        delete run.inquiry;
        delete run.w.plan;
        delete run.preferred;
        if (run.pendingTms) {
          delete run.pendingTms;
          run.operationId = randomUUID();
        }
        await this.commit(run);
        return;
      }
      if (
        run.inquiry
          ? next.inquiry && state?.revision === next.inquiry.orchestration?.revision
          : run.step === "review" && !run.event && next.step === "review"
      )
        await this.schedule(run, true);
      else {
        if (
          next.w.source === "tms" &&
          !next.inquiry &&
          (next.w.status !== "running" || run.step === "plan" || run.event)
        ) {
          const recovering = !!run.pendingTms;
          const dispatching = !run.w.dispatch && !!next.w.dispatch;
          if (dispatching && !recovering && Date.now() > next.w.dispatch!.validUntil)
            return await this.expireDispatch(run);
          // The persisted snapshot version orders TMS writes. Keep it frozen on
          // retries even as failures and retry commands advance run.w.version.
          // A superseding hold is planned from a later committed version.
          run.pendingTms = next;
          await this.db.run("UPDATE shipments SET data=? WHERE id=?", JSON.stringify(run), id);
          const outcome = await this.tms!.publish(next.w, run.operationId, {
            dispatching,
            recovering,
          });
          if (this.stopped) return;
          if (outcome === "insufficient_stock") {
            if (run.step !== "plan" || next.step !== "offer")
              throw new Error("Unexpected reservation conflict");
            // Refresh stock only. Unapproved route, rate and driver changes
            // must still go through the revision flow.
            const fresh = await this.tms!.load(id);
            if (this.stopped) return;
            const available = new Map(fresh.manifest.items.map((i) => [i.sku, i.available]));
            for (const item of run.w.manifest.items) item.available = available.get(item.sku) ?? 0;
            delete run.pendingTms;
            cancelExecution(run, "Stock changed");
            delete run.inquiry;
            delete run.w.plan;
            delete run.preferred;
            run.operationId = randomUUID();
            await this.commit(run);
            return;
          }
          const publishedStatus = next.w.status;
          if (dispatching) {
            if (outcome === "expired") return await this.expireDispatch(run);
            if (!outcome) throw new Error("Missing TMS dispatch receipt");
            confirmDispatch(next.w, outcome.appliedAt);
            if (next.w.status === "needs_input") {
              // Commit the receipt and exception before notifying anyone. The
              // next transition gets a fresh operation key and cannot dispatch.
              next.step = "notify_timing_hold";
              next.w.status = "running";
            }
          }
          next.w.version = run.w.version;
          next.w.activity.push({
            at: Date.now(),
            phase: next.w.phases.find((p) => p.status !== "completed")?.id ?? 7,
            agent: "coordinator",
            tool: "tms.publish",
            result: publishedStatus,
          });
        }
        next.operationId = randomUUID();
        await this.commit(next);
      }
    } catch (error) {
      if (serverless) throw error;
      if (this.stopped) return;
      const context = run.event?.type ?? (run.followUp ? "follow-up" : run.step);
      console.error(
        "Shipment step failed",
        id,
        context,
        error instanceof Error ? error.name : "unknown error",
      );
      await this.fail(
        run,
        context === "launch"
          ? "Factory launch failed. Check for an existing session before retrying."
          : `Failed during ${context}. Check worker integrations and retry.`,
      );
    } finally {
      this.busy.delete(id);
    }
  }
  async close() {
    this.stopped = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    await this.db.close();
  }
}
