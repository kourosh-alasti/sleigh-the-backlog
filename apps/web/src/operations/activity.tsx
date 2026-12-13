import { useState } from "react";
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
import type { Activity as Entry, Workstream } from "@sleigh/workstreams";
import { toolResult, Disclosure, date, Empty, money, percent, Switcher, words } from "./shared.tsx";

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
function category(entry: Entry) {
  if (entry.tool.startsWith("factory.")) return "Factory";
  if (entry.boardId) return "Board";
  if (entry.agent === "exceptions") return "Exceptions";
  return "Tools";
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
export function Activity({ w, online }: { w: Workstream; online: boolean }) {
  const [phase, filter] = useState("all");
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
  events.reverse().sort((a, b) => b.at - a.at);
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
        }}
      >
        {(key) => {
          const visible = events.filter(
            (e) =>
              (phase === "all" || String(e.phase) === phase) &&
              (key === "All" ||
                category(e) === key ||
                (key === "Exceptions" && e.agent === "exceptions")),
          );
          if (!visible.length)
            return (
              <Empty>
                {key === "Factory" && !w.factory
                  ? "Factory is disabled for this shipment."
                  : "No activity for this filter."}
              </Empty>
            );
          return (
            <div className="feed">
              {visible.map((e, i) => (
                <Event key={e.boardId ?? [e.at, e.tool, visible.length - i].join("-")} entry={e} />
              ))}
            </div>
          );
        }}
      </Switcher>
    </section>
  );
}
