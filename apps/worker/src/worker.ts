import { cancelExecution } from "./orchestration.ts";
import { randomUUID } from "node:crypto";
import { reservationFeasible, scheduleDispatch } from "./operations.ts";
import { assess } from "./exceptions.ts";
import type { Tms } from "./tms.ts";
import { DatabaseSync } from "node:sqlite";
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
  private db: DatabaseSync;
  private team: Collaboration;
  private timers = new Map<string, NodeJS.Timeout>();
  private busy = new Set<string>();
  private listeners = new Map<string, Set<(w: Workstream) => void>>();
  private stopped = false;
  private interval: number;
  private tms?: Tms;
  constructor(path: string, team: Collaboration, interval = 150, tms?: Tms) {
    this.tms = tms;
    this.team = team;
    this.interval = interval;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS shipments(
      id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL
    )`);
    for (const row of this.db.prepare("SELECT data FROM shipments").iterate()) {
      const run: Run = JSON.parse(String(row.data));
      this.summaries.set(run.w.shipmentId, summarize(run.w));
      if (run.w.status !== "running") {
        // A waiting shipment may still owe someone a reminder.
        this.schedule(run);
        continue;
      }
      if (run.step === "launch" && run.launchAttempted) {
        this.fail(
          run,
          "Factory start interrupted. Check Factory and attach the existing session or retry.",
        );
      } else this.schedule(run);
    }
  }
  private read(id: string): Run | undefined {
    const row = this.db.prepare("SELECT data FROM shipments WHERE id=?").get(id);
    if (!row) return;
    const run: Run = JSON.parse(String(row.data));
    restoreTripIds(run.w);
    return run;
  }
  get(id: string) {
    return this.read(id)?.w;
  }
  list(): Summary[] {
    return Array.from(this.summaries.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async importShipment(id: string) {
    if (!this.tms) throw new Conflict("TMS is not configured");
    if (this.get(id)) throw new Conflict("Duplicate shipment ID");
    return this.create(await this.tms.load(id), "tms");
  }
  create(input: Shipment, source: Workstream["source"] = "snapshot") {
    const run = createRun(input, Boolean(this.team.factory));
    const { w } = run;
    w.source = source;
    const { changes } = this.db
      .prepare("INSERT OR IGNORE INTO shipments VALUES(?,?,?)")
      .run(w.shipmentId, JSON.stringify(run), w.updatedAt);
    if (!changes) throw new Conflict("Duplicate shipment ID");
    this.summaries.set(w.shipmentId, summarize(w));
    this.schedule(run);
    this.listeners.get("*")?.forEach((listener) => listener(w));
    return w;
  }
  send(id: string, version: number, event: Action) {
    const run = this.read(id);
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
    this.commit(run);
    return run.w;
  }
  // Delivers a message from a driver, warehouse or customer. When the caller
  // does not name a shipment, the message goes to the open workstream the
  // sender belongs to: first one that is waiting for their reply, then the
  // one that changed most recently.
  message(input: InboundMessage) {
    const { shipmentId, ...rest } = input;
    const id = shipmentId ?? this.route(input);
    if (!id) return;
    const run = this.read(id);
    if (!run) return;
    return this.send(id, run.w.version, { type: "message", ...rest });
  }
  private route({ from, contactId }: InboundMessage) {
    if (!contactId) return;
    let best: { id: string; waiting: boolean; updatedAt: number } | undefined;
    for (const { shipmentId, status } of this.summaries.values()) {
      if (status === "closed" || status === "failed") continue;
      const w = this.get(shipmentId);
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
  private commit(run: Run) {
    const { w } = run;
    w.updatedAt = Date.now();
    w.version++;
    this.db
      .prepare("UPDATE shipments SET data=?,updated=? WHERE id=?")
      .run(JSON.stringify(run), w.updatedAt, w.shipmentId);
    this.summaries.set(w.shipmentId, summarize(w));
    this.schedule(run);
    this.listeners.get(w.shipmentId)?.forEach((listener) => listener(w));
    this.listeners.get("*")?.forEach((listener) => listener(w));
  }
  private schedule(run: Run, polling = false) {
    const id = run.w.shipmentId;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    if (this.stopped) return;
    if (run.w.status !== "running") {
      // Nothing to do until an event arrives, except send a reminder when one is due.
      const due = nextFollowUp(run.w);
      if (!due || run.w.status === "closed" || run.w.status === "failed") return;
      const wait = Math.min(Math.max(0, due.nextFollowUpAt! - Date.now()), 2 ** 31 - 1);
      const timer = setTimeout(() => this.remind(id), wait);
      // A reminder that is hours away must not keep the process alive.
      timer.unref();
      this.timers.set(id, timer);
      return;
    }
    const delay =
      (polling || (run.step === "review" && !run.inquiry)) && !run.event ? 5000 : this.interval;
    this.timers.set(
      id,
      setTimeout(() => void this.tick(id), delay),
    );
  }
  private remind(id: string) {
    this.timers.delete(id);
    if (this.stopped) return;
    const run = this.read(id);
    const due = run && nextFollowUp(run.w);
    if (!run || !due) return;
    if (due.nextFollowUpAt! > Date.now()) return this.schedule(run);
    if (!this.busy.has(id) && acceptFollowUp(run, due.id)) return this.commit(run);
    // Busy or waiting for an operator. Check again shortly.
    const timer = setTimeout(() => this.remind(id), 60_000);
    timer.unref();
    this.timers.set(id, timer);
  }
  private fail(run: Run, error: string) {
    run.w.status = "failed";
    run.w.error = error;
    this.commit(run);
  }
  private expireDispatch(run: Run) {
    delete run.pendingTms;
    delete run.authorization;
    run.operationId = randomUUID();
    run.step = "expired";
    this.commit(run);
  }
  private async tick(id: string) {
    this.timers.delete(id);
    this.busy.add(id);
    const run = this.read(id)!;
    try {
      if (run.step === "launch") {
        // Factory creation has no general idempotency key. Never auto-create twice after a crash.
        run.launchAttempted = true;
        this.db.prepare("UPDATE shipments SET data=? WHERE id=?").run(JSON.stringify(run), id);
      }
      if (run.w.source === "tms" && !this.tms) throw new Error("Missing TMS integration");
      const next = run.pendingTms ?? structuredClone(run);
      const state = run.inquiry?.orchestration;
      if (!run.pendingTms && state?.jobs.some((job) => !job.session) && !state.launching) {
        // Mark the pre-transition snapshot only. An interrupted session creation
        // has no safe automatic retry, so recovery falls back to manual review.
        state.launching = true;
        this.db.prepare("UPDATE shipments SET data=? WHERE id=?").run(JSON.stringify(run), id);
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
        this.commit(run);
        return;
      }
      if (
        run.inquiry
          ? next.inquiry && state?.revision === next.inquiry.orchestration?.revision
          : run.step === "review" && !run.event && next.step === "review"
      )
        this.schedule(run, true);
      else {
        if (
          next.w.source === "tms" &&
          !next.inquiry &&
          (next.w.status !== "running" || run.step === "plan" || run.event)
        ) {
          const recovering = !!run.pendingTms;
          const dispatching = !run.w.dispatch && !!next.w.dispatch;
          if (dispatching && !recovering && Date.now() > next.w.dispatch!.validUntil)
            return this.expireDispatch(run);
          // The persisted snapshot version orders TMS writes. Keep it frozen on
          // retries even as failures and retry commands advance run.w.version.
          // A superseding hold is planned from a later committed version.
          run.pendingTms = next;
          this.db.prepare("UPDATE shipments SET data=? WHERE id=?").run(JSON.stringify(run), id);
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
            this.commit(run);
            return;
          }
          const publishedStatus = next.w.status;
          if (dispatching) {
            if (outcome === "expired") return this.expireDispatch(run);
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
        this.commit(next);
      }
    } catch (error) {
      if (this.stopped) return;
      const context = run.event?.type ?? (run.followUp ? "follow-up" : run.step);
      console.error(
        "Shipment step failed",
        id,
        context,
        error instanceof Error ? error.name : "unknown error",
      );
      this.fail(
        run,
        context === "launch"
          ? "Factory launch failed. Check for an existing session before retrying."
          : `Failed during ${context}. Check worker integrations and retry.`,
      );
    } finally {
      this.busy.delete(id);
    }
  }
  close() {
    this.stopped = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    this.db.close();
  }
}
