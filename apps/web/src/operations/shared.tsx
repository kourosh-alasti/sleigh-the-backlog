import { useEffect, useState, type ReactNode } from "react";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { ChevronDown } from "lucide-react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { Summary, Workstream } from "@sleigh/workstreams";

export const mount = document.getElementById("operations")!;
export const canAct = mount.dataset.actions === "true";
export const demo = mount.dataset.demo === "true";
export const money = (cents: number) =>
  (cents / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: cents % 100 ? 2 : 0,
  });
export const percent = (value: number) => value.toFixed(1) + "%";
export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 1) return ms + " ms";
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return Math.floor(seconds / 3600) + "h " + (Math.floor(seconds / 60) % 60) + "m";
}
export const date = (at?: number | string) =>
  at === undefined
    ? "Pending"
    : new Date(at).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
export const city = (address: string) =>
  address
    .split(", ")
    .slice(-2)
    .join(", ")
    .replace(/ \d{5}(-\d{4})?$/, "") || "Unknown";
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
export const words = (value: string) =>
  value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
export const shipmentLink = (id: string) => "#/workstreams/" + id;

const states = {
  running: "Running",
  in_transit: "In transit",
  awaiting_response: "Driver pending",
  awaiting_approval: "Awaiting approval",
  needs_input: "Needs input",
  closed: "Completed",
  failed: "Failed",
};
export function group(status: Summary["status"]) {
  if (status === "closed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "needs_input" || status === "awaiting_approval") return "Blocked";
  return "Active";
}
export function Status({ status }: { status: Summary["status"] }) {
  return (
    <span className={"badge " + group(status)}>
      <i />
      {states[status]}
    </span>
  );
}
export function pending(w: Workstream) {
  const last = w.exceptions.at(-1);
  if (w.status === "awaiting_approval" && last?.status === "awaiting_approval") return last;
}
export function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger>
        <ChevronDown className="chevron" />
        {title}
      </CollapsibleTrigger>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}

// The worker records some tool results as unlabelled cents or epoch milliseconds.
export function toolResult(tool: string, result: string) {
  if (/^-?\d+$/.test(result)) {
    if (
      [
        "Estimate fuel",
        "Calculate driver compensation",
        "Estimate tolls",
        "Estimate handling",
        "Add accessorial charges",
        "Calculate gross profit",
        "Reconcile expenses",
        "Calculate additional charges",
        "Prepare invoice",
        "Prepare settlement",
      ].includes(tool)
    )
      return money(Number(result));
    if (tool === "Calculate deadhead") return result + " mi";
    if (tool === "Confirm delivery") return date(Number(result));
  }
  return result;
}

export function Switcher({
  label,
  items,
  children,
  defaultValue,
  extra,
}: {
  label: string;
  items: Record<string, ReactNode>;
  children: (key: string) => ReactNode;
  defaultValue?: string;
  extra?: ReactNode;
}) {
  const keys = Object.keys(items);
  const [value, set] = useState(defaultValue ?? keys[0]);
  return (
    <Tabs className="tabs" value={value} onValueChange={(next) => next && set(next)}>
      <div className="tabline">
        <TabsList aria-label={label}>
          {keys.map((key) => (
            <TabsTab key={key} value={key}>
              {items[key]}
            </TabsTab>
          ))}
        </TabsList>
        {extra}
      </div>
      {keys.map((key) => (
        <TabsPanel key={key} value={key}>
          {key === value && children(key)}
        </TabsPanel>
      ))}
    </Tabs>
  );
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch("/operations/api/" + path, init);
  if (!res.ok)
    throw new Error(
      (await res.json().catch(() => null))?.error ?? "Service unavailable. Try again.",
    );
  return res.json();
}

type Feed<T> = { data?: T; error?: string; online: boolean };
export function useFeed<T extends Workstream | Summary[]>(id?: string) {
  const [state, set] = useState<Feed<T>>({ online: false });
  const [attempt, restart] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const path = id ? "workstreams/" + id : "workstreams";
    const stream = new EventSource("/operations/api/" + (id ? path + "/live" : "live"));
    let received = false;
    let disconnected = false;
    const publish = (data: T, online: boolean) => {
      const closed = !Array.isArray(data) && data.status === "closed";
      if (closed) stream.close();
      set((previous) => ({
        data,
        online: online || closed,
        error: disconnected && !online && !closed ? previous.error : undefined,
      }));
    };
    request<T>(path, { signal: controller.signal })
      .then((data) => {
        if (!received && !controller.signal.aborted) publish(data, false);
      })
      .catch((error) => {
        if (!received && !controller.signal.aborted) set({ error: error.message, online: false });
      });
    stream.addEventListener(id ? "workstream" : "workstreams", (event) => {
      received = true;
      publish(JSON.parse(event.data), true);
    });
    stream.onerror = () => {
      disconnected = true;
      set((prev) => ({
        ...prev,
        online: false,
        error:
          prev.error ??
          (stream.readyState === EventSource.CLOSED
            ? "Live updates ended. Reload to reconnect."
            : "Reconnecting to live updates…"),
      }));
    };
    return () => {
      controller.abort();
      stream.close();
    };
  }, [id, attempt]);
  return { ...state, retry: () => restart((n) => n + 1) };
}
export function Notice({ error, retry }: { error?: string; retry: () => void }) {
  return error ? (
    <div className="notice" role="alert">
      {error}{" "}
      <button className="btn" onClick={retry}>
        Reconnect
      </button>
    </div>
  ) : null;
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
