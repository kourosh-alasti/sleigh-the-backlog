import { useEffect, useState, type ReactNode } from "react";
import {
  Accordion,
  AccordionItem,
  AccordionHeader,
  AccordionPanel,
  AccordionTrigger,
} from "@ui-sdk/react/accordion";
import { Resizable, ResizablePanel, ResizableHandle } from "@ui-sdk/react/resizable";
import {
  ArrowLeft,
  ArrowRight,
  Boxes,
  ChevronDown,
  Circle,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Clock3,
  GitBranch,
  GripVertical,
  Package,
  ReceiptText,
  Route,
  Truck,
  TriangleAlert,
} from "lucide-react";
import type { Summary, Workstream } from "@sleigh/workstreams";
import {
  toolResult,
  canAct,
  city,
  date,
  Empty,
  money,
  Notice,
  pending,
  percent,
  Status,
  Switcher,
  useFeed,
  words,
} from "./shared.tsx";
import { Activity } from "./activity.tsx";

function Marker({ state }: { state: string }) {
  if (state === "completed") return <CircleCheck className="complete" />;
  if (state === "pending") return <Circle className="muted" />;
  if (state === "failed") return <CircleX className="danger" />;
  if (state === "running" || state === "awaiting_response")
    return <CircleDashed className="running" />;
  return <CirclePause className="warning" />;
}
function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 1) return ms + " ms";
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return Math.floor(seconds / 3600) + "h " + (Math.floor(seconds / 60) % 60) + "m";
}
function Timeline({ w }: { w: Workstream }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (w.status === "closed" || w.status === "failed") return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [w.status]);
  const current =
    w.phases.find((p) => p.status === w.status) ??
    w.phases.find((p) => p.status === "running") ??
    w.phases.find((p) => p.status !== "completed") ??
    w.phases.at(-1)!;
  const complete = w.phases.filter((p) => p.status === "completed").length;
  return (
    <section className="timeline">
      <h2>
        <GitBranch />
        Execution timeline <span>{complete}/7</span>
      </h2>
      <Accordion multiple defaultValue={[String(current.id)]} key={current.id}>
        {w.phases.map((p) => {
          const failed = w.status === "failed" && current.id === p.id;
          const state = failed ? "failed" : p.status;
          const end = p.completedAt ?? (failed ? w.updatedAt : now);
          return (
            <AccordionItem key={p.id} value={String(p.id)}>
              <AccordionHeader>
                <AccordionTrigger>
                  <Marker state={state} />
                  <span>
                    <strong>
                      {p.id}. {p.name}
                    </strong>
                    <small>
                      {words(state)}
                      {p.startedAt !== undefined && (
                        <> · {duration(Math.max(0, end - p.startedAt))}</>
                      )}
                    </small>
                  </span>
                  <ChevronDown className="chevron" />
                </AccordionTrigger>
              </AccordionHeader>
              <AccordionPanel>
                <small>
                  {p.tasks.filter((t) => t.status === "completed").length}/{p.tasks.length} tasks ·{" "}
                  {p.dependsOn.length
                    ? "Depends on " + p.dependsOn.join(" and ")
                    : "No dependencies"}
                </small>
                {p.tasks.map((task) => {
                  const taskState =
                    p.id === 6 && state === "running" && task.status === "pending"
                      ? "running"
                      : task.status;
                  return (
                    <div className="task" key={task.name}>
                      <Marker state={taskState} />
                      <span>
                        {task.name}
                        <small>
                          {words(task.agent)} · {words(taskState)}
                        </small>
                        {task.result && <small>{toolResult(task.name, task.result)}</small>}
                      </span>
                    </div>
                  );
                })}
              </AccordionPanel>
            </AccordionItem>
          );
        })}
      </Accordion>
    </section>
  );
}

function Context({ w, review }: { w: Workstream; review?: () => void }) {
  const { manifest: m, assignment, offer, plan, financials: f, delivery: d } = w;
  const driver = assignment ?? offer;
  const issue = pending(w) ?? w.exceptions.findLast((e) => e.status === "needs_input");
  const sections: Record<string, ReactNode> = {
    Manifest: (
      <>
        <div className="stop">
          <small>Pickup · {date(plan?.pickupAt ?? m.pickup.from)}</small>
          {m.pickup.address || "Missing pickup"}
        </div>
        <div className="stop">
          <small>Destination · {m.routeMiles} mi</small>
          {m.destination.address || "Missing destination"}
        </div>
        <dl>
          <dt>Delivery window</dt>
          <dd>
            {date(m.destination.from)} – {date(m.destination.to)}
          </dd>
          <dt>{d ? "Delivered" : "Delivery ETA"}</dt>
          <dd>{date(d?.deliveredAt ?? plan?.eta)}</dd>
          <dt>Equipment</dt>
          <dd>{m.trailer}</dd>
          <dt>Documents</dt>
          <dd>{m.documents.join(", ") || "None"}</dd>
          <dt>Required documents</dt>
          <dd>{m.requiredDocuments.join(", ") || "None"}</dd>
          <dt>Requirements</dt>
          <dd>{m.requirements.join(", ") || "None"}</dd>
        </dl>
      </>
    ),
    Driver: driver ? (
      <dl>
        <dt>{assignment ? "Assigned" : "Offer sent"}</dt>
        <dd>{driver.name}</dd>
        <dt>Vehicle</dt>
        <dd>
          {driver.vehicle} · {driver.trailer}
        </dd>
        <dt>Capacity</dt>
        <dd>
          {driver.palletSlots} pallets · {driver.capacityLb.toLocaleString()} lb
        </dd>
        <dt>Duty at intake</dt>
        <dd>{driver.remainingMinutes} min</dd>
        {w.dispatch && (
          <>
            <dt>Duty ends</dt>
            <dd>{date(w.dispatch.dutyEndsAt)}</dd>
          </>
        )}
        <dt>Compensation</dt>
        <dd>{money(driver.payCents)}</dd>
      </dl>
    ) : (
      <small>No driver assigned</small>
    ),
    "Inventory & pallets": (
      <>
        {m.items.map((i) => (
          <div className="cargo" key={i.sku}>
            <strong>{i.sku}</strong>
            <small>
              {i.quantity} units · {i.available} available ·{" "}
              {plan?.reserved.find((r) => r.sku === i.sku)?.quantity ?? 0} reserved
            </small>
            <small>
              {i.unitsPerPallet} per pallet · {Math.ceil(i.quantity / i.unitsPerPallet)} pallets
            </small>
            <small>
              {i.lengthIn} × {i.widthIn} × {i.heightIn} in
            </small>
          </div>
        ))}
        {plan ? (
          <dl>
            <dt>Load</dt>
            <dd>{plan.pallets} pallets</dd>
            <dt>Weight</dt>
            <dd>{plan.weightLb.toLocaleString()} lb</dd>
            <dt>Volume</dt>
            <dd>{plan.volumeFt3.toLocaleString()} ft³</dd>
          </dl>
        ) : (
          <small>Load plan pending</small>
        )}
      </>
    ),
    Financials: (
      <dl>
        <dt>Revenue</dt>
        <dd>{money(m.revenueCents)}</dd>
        {f && (
          <>
            <dt>Fuel</dt>
            <dd>{money(f.fuelCents)}</dd>
            <dt>Driver</dt>
            <dd>{money(f.driverCents)}</dd>
            <dt>Tolls</dt>
            <dd>{money(f.tollsCents)}</dd>
            <dt>Handling</dt>
            <dd>{money(f.handlingCents)}</dd>
            <dt>Accessorial</dt>
            <dd>{money(f.accessorialCents)}</dd>
            <dt>Extra expenses</dt>
            <dd>{money(f.extraCents)}</dd>
            <dt>Total cost</dt>
            <dd>{money(f.totalCostCents)}</dd>
            <dt>Est. profit</dt>
            <dd>
              {money(f.grossProfitCents)} · {percent(f.marginPct)}
            </dd>
          </>
        )}
        {d && (
          <>
            <dt>Proof</dt>
            <dd>{d.proof}</dd>
            <dt>Invoice</dt>
            <dd>{money(d.invoiceCents)}</dd>
            <dt>Settlement</dt>
            <dd>{money(d.settlementCents)}</dd>
            <dt>Actual cost</dt>
            <dd>{money(d.costCents)}</dd>
            <dt>Final profit</dt>
            <dd>{money(d.profitCents)}</dd>
          </>
        )}
      </dl>
    ),
  };
  return (
    <section className="context">
      <h2>
        <Package />
        Shipment context
      </h2>
      {(issue || w.status === "failed") && (
        <div className={"callout " + (w.status === "failed" ? "failure" : "")}>
          <strong>
            <TriangleAlert />
            {words(w.status)}
          </strong>
          <p>{w.error ?? issue?.reason}</p>
          {issue?.rules.map((rule) => (
            <small key={rule}>{rule}</small>
          ))}
          {issue?.investigation && (
            <p>
              <strong>
                {issue.resolutions?.find((o) => o.id === issue.investigation?.recommendedId)
                  ?.label ?? "Factory assessment"}
              </strong>{" "}
              · {issue.investigation.reasoning}
            </p>
          )}
          {issue?.investigationError && <p>{issue.investigationError}</p>}
          {canAct && (pending(w) || w.status === "failed") && (
            <button className="btn" disabled={!review} onClick={review}>
              {w.status === "failed" ? "Retry operation" : "Review exception"}
            </button>
          )}
        </div>
      )}
      <Accordion multiple defaultValue={Object.keys(sections)}>
        {Object.entries(sections).map(([name, body], index) => {
          const Icon = [Route, Truck, Boxes, ReceiptText][index];
          return (
            <AccordionItem key={name} value={name}>
              <AccordionHeader>
                <AccordionTrigger>
                  <Icon />
                  {name}
                  <ChevronDown className="chevron" />
                </AccordionTrigger>
              </AccordionHeader>
              <AccordionPanel>{body}</AccordionPanel>
            </AccordionItem>
          );
        })}
      </Accordion>
    </section>
  );
}

function Panels({ w, review, online }: { w: Workstream; review?: () => void; online: boolean }) {
  const [narrow, set] = useState(() => window.innerWidth < 1000);
  useEffect(() => {
    const mq = matchMedia("(max-width: 999px)");
    const update = () => set(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  const panes: Record<string, ReactNode> = {
    Timeline: <Timeline w={w} />,
    Activity: <Activity w={w} online={online} />,
    Shipment: <Context w={w} review={review} />,
  };
  if (narrow)
    return (
      <Switcher
        items={{ Timeline: "Timeline", Activity: "Activity", Shipment: "Shipment" }}
        label="Shipment panels"
        defaultValue="Activity"
      >
        {(key) => panes[key]}
      </Switcher>
    );
  return (
    <Resizable className="panes">
      <ResizablePanel defaultSize={26} minSize="260px">
        {panes.Timeline}
      </ResizablePanel>
      <ResizableHandle aria-label="Resize timeline">
        <GripVertical />
      </ResizableHandle>
      <ResizablePanel defaultSize={46} minSize="380px">
        {panes.Activity}
      </ResizablePanel>
      <ResizableHandle aria-label="Resize shipment context">
        <GripVertical />
      </ResizableHandle>
      <ResizablePanel defaultSize={28} minSize="285px">
        {panes.Shipment}
      </ResizablePanel>
    </Resizable>
  );
}
export function Detail({
  id,
  summary,
  review,
}: {
  id: string;
  summary?: Summary;
  review: () => void;
}) {
  const { data: w, error, retry, online } = useFeed<Workstream>(id);
  return (
    <main className="detail">
      <Notice error={error} retry={retry} />
      {!w ? (
        !error && <Empty>Loading shipment…</Empty>
      ) : (
        <>
          <div className="overview">
            <a href="#/workstreams" aria-label="All workstreams" className="btn">
              <ArrowLeft />
            </a>
            <div>
              <h1>
                {id}
                <Status status={w.status} />
              </h1>
              <div className="lane">
                {w.manifest.customer} · {city(w.manifest.pickup.address)} <ArrowRight />{" "}
                {city(w.manifest.destination.address)}
              </div>
            </div>
            <div className="estimate">
              <small>
                <Clock3 />
                {w.delivery ? "Delivered" : "Delivery ETA"}
              </small>
              {date(w.delivery?.deliveredAt ?? w.plan?.eta)}
            </div>
            <div className="estimate">
              <small>Est. profit</small>
              {w.financials
                ? money(w.financials.grossProfitCents) + " · " + percent(w.financials.marginPct)
                : "Pending"}
            </div>
          </div>
          <Panels
            w={w}
            online={online}
            review={summary?.version === w.version ? review : undefined}
          />
        </>
      )}
    </main>
  );
}
