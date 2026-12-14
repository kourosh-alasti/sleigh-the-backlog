import { useEffect, useId, useState } from "react";
import {
  Activity as Pulse,
  Bot,
  Box,
  Calculator,
  ClipboardCheck,
  Factory,
  MapPin,
  MessagesSquare,
  Truck,
  Wrench,
  TriangleAlert,
} from "lucide-react";
import type { Activity as Entry, ExecutionEntry, Workstream } from "@sleigh/workstreams";
import {
  toolResult,
  Disclosure,
  date,
  duration,
  Empty,
  money,
  percent,
  Switcher,
  words,
} from "./shared.tsx";
import { activityFeed, category, inquiries, type Step } from "./execution.ts";
import { Messages } from "./messages.tsx";

function finding(raw: string) {
  try {
    const data = JSON.parse(raw);
    if (
      Array.isArray(data) &&
      data.length &&
      data.every((item) => typeof item?.result === "string")
    )
      return data.map((item) => item.result).join(" · ");
    if (typeof data?.grossProfitCents === "number" && typeof data.marginPct === "number")
      return (
        money(data.grossProfitCents) + " estimated profit · " + percent(data.marginPct) + " margin"
      );
    if (typeof data?.authorizedBy === "string")
      return "Dispatch authorized by " + data.authorizedBy;
    if (typeof data === "object" && data !== null)
      return <pre>{JSON.stringify(data, null, 2)}</pre>;
  } catch {
    /* Plain text is a normal Board message. */
  }
  return raw
    .replace(/\b(\d+) cents\b/g, (_, amount) => money(Number(amount)))
    .replaceAll("awaiting_approval", "awaiting approval")
    .replaceAll("needs_input", "needs input");
}
const icons: Record<string, typeof Bot> = {
  finance: Calculator,
  driver: Truck,
  freight: Box,
  inventory: Box,
  coordinator: ClipboardCheck,
  routing: MapPin,
  monitor: Truck,
  exceptions: TriangleAlert,
};
function Event({ entry: e }: { entry: Entry }) {
  const kind = category(e);
  const Icon =
    kind === "Factory" ? Factory : (icons[e.agent] ?? (e.boardId ? MessagesSquare : Wrench));
  return (
    <article className="event">
      <span className={"symbol " + (e.agent === "exceptions" ? "amber" : kind)}>
        <Icon />
      </span>
      <div>
        <div className="eventmeta">
          <strong>{kind === "Exceptions" ? e.tool : words(e.agent)}</strong>
          <span>{e.boardId ? "Vercel Board" : kind === "Exceptions" ? "Exception" : e.tool}</span>
          <time title={date(e.at)} dateTime={new Date(e.at).toISOString()}>
            {new Date(e.at).toLocaleTimeString()}
          </time>
        </div>
        <div className="finding">{finding(toolResult(e.tool, e.result))}</div>
        {e.boardId && (
          <Disclosure title={"Phase " + e.phase + " · Message details"}>
            <small>{e.boardId}</small>
            <pre>{e.result}</pre>
          </Disclosure>
        )}
        {!e.boardId && kind === "Exceptions" && <small>Phase {e.phase}</small>}
      </div>
    </article>
  );
}
function Elapsed({ entry, online }: { entry: ExecutionEntry; online: boolean }) {
  const [now, tick] = useState(Date.now);
  const live = online && entry.status === "running";
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const end = entry.endedAt ?? (live ? now : undefined);
  return end === undefined ? null : <> · {duration(Math.max(0, end - entry.startedAt))}</>;
}

function ExecutionEvent({
  entry: e,
  online,
  step,
  prefix,
}: {
  entry: ExecutionEntry;
  online: boolean;
  step?: Step;
  prefix?: string;
}) {
  const Icon = e.kind === "tool" ? Wrench : e.kind === "recommendation" ? ClipboardCheck : Factory;
  return (
    <article
      className="event"
      id={step && prefix + "-" + step.number}
      tabIndex={step ? -1 : undefined}
    >
      <span className="symbol Factory">
        <Icon />
      </span>
      <div>
        <div className="eventmeta">
          <strong>
            {step && "#" + step.number + " · "}
            {words(e.agent)}
            {e.target && " → " + words(e.target)}
          </strong>
          <span>{e.tool ?? words(e.kind)}</span>
          <time title={date(e.startedAt)} dateTime={new Date(e.startedAt).toISOString()}>
            {new Date(e.startedAt).toLocaleTimeString()}
          </time>
        </div>
        <small
          className={
            e.status === "failed" ? "danger" : e.status === "running" ? "running" : "complete"
          }
        >
          {words(e.status)}
          <Elapsed entry={e} online={online} />
          {step?.parent && (
            <>
              {" "}
              ·{" "}
              <button
                className="trace-parent"
                type="button"
                onClick={() => document.getElementById(prefix + "-" + step.parent)?.focus()}
              >
                {e.kind === "answer" ? "Reply to" : "From"} #{step.parent}
              </button>
            </>
          )}
        </small>
        <div className="finding">{e.summary}</div>
        {e.error && <div className="danger">{e.error}</div>}
        {(e.input !== undefined || e.output !== undefined || e.boardId) && (
          <Disclosure title={e.kind === "tool" ? "Tool details" : "Execution details"}>
            {e.input !== undefined && (
              <>
                <small>Input</small>
                <pre>{JSON.stringify(e.input, null, 2)}</pre>
              </>
            )}
            {e.output !== undefined && (
              <>
                <small>Output</small>
                <pre>{JSON.stringify(e.output, null, 2)}</pre>
              </>
            )}
            {e.boardId && <small>Vercel Board · {e.boardId}</small>}
          </Disclosure>
        )}
      </div>
    </article>
  );
}

export function Activity({ w, online }: { w: Workstream; online: boolean }) {
  const [phase, filter] = useState("all");
  const traceId = useId();
  const events: Entry[] = [...w.activity];
  for (const e of w.exceptions) {
    events.push({
      agent: "exceptions",
      phase: e.phase,
      at: e.createdAt,
      tool: "Opened",
      result: [e.reason, ...e.rules].join(" · "),
    });
    if (e.resolvedAt) {
      const decision = e.decision;
      events.push({
        agent: "exceptions",
        phase: e.phase,
        at: e.resolvedAt,
        tool: decision?.approved ? "Approved" : words(e.status),
        result: [
          e.reason,
          e.resolutions?.find((o) => o.id === decision?.resolutionId)?.label,
          decision?.by,
          decision?.note,
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }
  }
  events.reverse();
  return (
    <section className="activity">
      <h2>
        <Pulse />
        Agent activity
        <select
          aria-label="Filter activity by phase"
          value={phase}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="all">All phases</option>
          {w.phases.map((p) => (
            <option key={p.id} value={p.id}>
              {p.id}. {p.name}
            </option>
          ))}
        </select>
      </h2>
      {w.status !== "closed" && !online && <small>Connecting to execution stream…</small>}
      <Switcher
        label="Activity type"
        items={{
          All: "All",
          Board: "Board",
          Tools: "Tools",
          Factory: "Factory",
          Exceptions: "Exceptions",
          Messages: "Messages",
        }}
      >
        {(key) => {
          if (key === "Messages") return <Messages w={w} />;
          const feed = activityFeed(events, w.execution, key, phase);
          const traces = key === "Factory" ? inquiries(w.execution, phase) : [];
          if (!feed.length && !traces.length)
            return (
              <Empty>
                {key === "Factory" && !w.factory
                  ? "Factory is disabled for this shipment."
                  : "No activity for this filter."}
              </Empty>
            );
          return (
            <div className="feed">
              {traces.map((trace) => {
                const exception = w.exceptions.find((e) => e.id === trace.id);
                return (
                  <section key={trace.id}>
                    <header className="trace-heading">
                      <strong>
                        {exception?.reason ?? "Planning"} · Phase {trace.phase}
                      </strong>
                      <small>
                        {date(trace.startedAt)} · {trace.steps.length}{" "}
                        {trace.steps.length === 1 ? "step" : "steps"}
                        {trace.running > 0 && (
                          <span className="running"> · {trace.running} running</span>
                        )}
                        {trace.failed > 0 && (
                          <span className="danger"> · {trace.failed} failed</span>
                        )}
                      </small>
                    </header>
                    {trace.steps.map((step) => (
                      <ExecutionEvent
                        key={step.entry.id}
                        entry={step.entry}
                        step={step}
                        prefix={traceId + trace.id}
                        online={online}
                      />
                    ))}
                  </section>
                );
              })}
              {feed.map((e, i) =>
                "startedAt" in e ? (
                  <ExecutionEvent key={e.id} entry={e} online={online} />
                ) : (
                  <Event key={e.boardId ?? [e.at, e.tool, feed.length - i].join("-")} entry={e} />
                ),
              )}
            </div>
          );
        }}
      </Switcher>
    </section>
  );
}
