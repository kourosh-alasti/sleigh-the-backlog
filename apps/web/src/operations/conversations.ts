import type { ContactRequest, Message, Workstream } from "@sleigh/workstreams";

// One conversation between the platform and a single outside participant.
export interface Thread {
  key: string;
  party: Message["party"];
  title: string;
  messages: Message[];
  requests: ContactRequest[];
}

const titles = { driver: "Driver", warehouse: "Pickup warehouse", customer: "Customer" };

// Groups a shipment's messages by who they were exchanged with. Each driver
// gets a separate thread, because an offer can move from one driver to the next.
// A snapshot from a worker without messaging has no messages and yields no threads.
export function conversations(w: Workstream): Thread[] {
  const threads = new Map<string, Thread>();
  const thread = (party: Message["party"], contactId?: string) => {
    const key = party + ":" + (contactId ?? "");
    let found = threads.get(key);
    if (!found) {
      const name =
        party === "driver"
          ? w.manifest.drivers.find((d) => d.id === contactId)?.name
          : party === "customer"
            ? w.manifest.customer
            : undefined;
      found = {
        key,
        party,
        title: titles[party] + (name ? " · " + name : ""),
        messages: [],
        requests: [],
      };
      threads.set(key, found);
    }
    return found;
  };
  for (const m of w.messages ?? []) thread(m.party, m.contactId).messages.push(m);
  for (const r of w.requests ?? []) thread(r.party, r.contactId).requests.push(r);
  const order = ["driver", "warehouse", "customer"];
  return Array.from(threads.values())
    .filter((t) => t.messages.length)
    .sort((a, b) => order.indexOf(a.party) - order.indexOf(b.party));
}

// A short line saying what the platform took an incoming message to mean.
export function understood(m: Message) {
  const read = m.interpretation;
  if (!read) return;
  const parts = [read.intent.replace(/^./, (c) => c.toUpperCase())];
  if (read.delayMinutes !== undefined) parts.push(read.delayMinutes + " min");
  if (read.payCents !== undefined) parts.push("$" + (read.payCents / 100).toFixed(2));
  parts.push(m.interpretedBy === "model" ? "read by model" : "read by rules");
  return parts.join(" · ");
}

// Where a request for a reply stands, for the line under its thread.
export function requestState(r: ContactRequest, now: number) {
  const asked = r.purpose === "offer" ? "Load offer" : "Dock confirmation";
  const reminders =
    r.followUps === 0
      ? ""
      : r.followUps === 1
        ? " · 1 reminder sent"
        : ` · ${r.followUps} reminders sent`;
  if (r.status === "open") {
    const minutes =
      r.nextFollowUpAt === undefined ? undefined : Math.ceil((r.nextFollowUpAt - now) / 60_000);
    const next =
      minutes === undefined
        ? ""
        : minutes <= 0
          ? " · next reminder due"
          : ` · next reminder in ${minutes} min`;
    return `${asked}: waiting for a reply${reminders}${next}`;
  }
  const outcome = {
    answered: "answered",
    expired: "no reply, moved to the next driver",
    escalated: "needs a dispatcher",
    cancelled: "withdrawn",
  }[r.status];
  return `${asked}: ${outcome}${reminders}`;
}
