import { useEffect, useState } from "react";
import { Building2, TriangleAlert, Truck, UserRound } from "lucide-react";
import type { Workstream } from "@sleigh/workstreams";
import { date, Empty } from "./shared.tsx";
import { conversations, requestState, understood } from "./conversations.ts";

const icons = { driver: Truck, warehouse: Building2, customer: UserRound };

// Read-only view of the texts the platform exchanged with the driver, the
// warehouse and the customer, and what it understood from each reply.
export function Messages({ w }: { w: Workstream }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const threads = conversations(w);
  if (!threads.length) return <Empty>No messages exchanged for this shipment yet.</Empty>;
  return (
    <div className="conversations">
      {threads.map((t) => {
        const Icon = icons[t.party];
        return (
          <section key={t.key} className="conversation">
            <header>
              <Icon />
              <strong>{t.title}</strong>
            </header>
            {t.messages.map((m) => (
              <div key={m.id} className={"message " + m.direction}>
                <p>{m.text}</p>
                <small>
                  {m.direction === "outbound" ? "Sent" : "Received"} {date(m.at)}
                  {m.direction === "inbound" && understood(m) && <> · {understood(m)}</>}
                </small>
                {m.needsAttention && (
                  <small className="attention">
                    <TriangleAlert /> Needs a dispatcher
                  </small>
                )}
              </div>
            ))}
            {t.requests.map((r) => (
              <small key={r.id} className={"request " + r.status}>
                {requestState(r, now)}
              </small>
            ))}
          </section>
        );
      })}
    </div>
  );
}
