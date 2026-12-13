import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Dialog, DialogContent, DialogBackdrop, DialogTitle } from "@ui-sdk/react/dialog";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@ui-sdk/react/command";
import {
  ArrowRight,
  ChevronRight,
  Inbox,
  Layers3,
  PackageOpen,
  Search,
  TriangleAlert,
  X,
} from "lucide-react";
import type { Summary } from "@sleigh/workstreams";
import {
  mount,
  canAct,
  demo,
  useFeed,
  Notice,
  Empty,
  Switcher,
  group,
  money,
  percent,
  initials,
  Status,
  city,
  shipmentLink,
  date,
} from "./shared.tsx";
import { Detail } from "./detail.tsx";
import { Review } from "./review.tsx";

const home = "#/workstreams";
const inbox = "#/approvals";
function Lane({ row }: { row: Summary }) {
  return (
    <span className="lane" title={row.origin + " → " + row.destination}>
      {city(row.origin)} <ArrowRight /> {city(row.destination)}
    </span>
  );
}

function Dashboard({ rows }: { rows: Summary[] }) {
  const [query, set] = useState("");
  const matches = rows.filter((row) =>
    [row.shipmentId, row.customer, row.origin, row.destination, row.driver]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase().trim()),
  );
  const filters = Object.fromEntries(
    ["All", "Active", "Blocked", "Failed", "Completed"].map((key) => [
      key,
      <>
        {key}
        <span className="count">
          {matches.filter((row) => key === "All" || group(row.status) === key).length}
        </span>
      </>,
    ]),
  );
  return (
    <main className="page">
      <h1>Workstreams</h1>
      <Switcher
        label="Workstream status"
        items={filters}
        extra={
          <label className="search">
            <Search />
            <input
              aria-label="Filter shipments"
              placeholder="Filter shipments…"
              value={query}
              onChange={(e) => set(e.target.value)}
            />
            {query && (
              <button aria-label="Clear filter" onClick={() => set("")}>
                <X />
              </button>
            )}
          </label>
        }
      >
        {(key) => {
          const visible = matches.filter((row) => key === "All" || group(row.status) === key);
          if (!visible.length)
            return (
              <Empty>
                {!rows.length
                  ? "No shipments yet. Start a shipment in the TMS or worker."
                  : "No shipments match this view."}
              </Empty>
            );
          return (
            <div className="tablewrap">
              <table>
                <thead>
                  <tr>
                    {[
                      "Shipment",
                      "Route",
                      "Status",
                      "Execution",
                      "Driver",
                      "Est. profit",
                      "Exceptions",
                      "",
                    ].map((name) => (
                      <th key={name}>{name}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((row) => (
                    <tr
                      key={row.shipmentId}
                      onClick={(event) => {
                        if (
                          event.defaultPrevented ||
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey ||
                          (event.target instanceof Element && event.target.closest("a"))
                        )
                          return;
                        location.hash = shipmentLink(row.shipmentId);
                      }}
                    >
                      <td>
                        <a href={shipmentLink(row.shipmentId)}>{row.shipmentId}</a>
                        <small>{row.customer || "Unknown customer"}</small>
                      </td>
                      <td>
                        <Lane row={row} />
                      </td>
                      <td>
                        <Status status={row.status} />
                      </td>
                      <td>
                        <div
                          className="progress"
                          title={row.completedTasks + " of " + row.totalTasks + " tasks completed"}
                        >
                          <div>
                            {row.phase.name} <small>{row.phase.id}/7</small>
                          </div>
                          <progress
                            aria-label="Tasks completed"
                            max={row.totalTasks}
                            value={row.completedTasks}
                          />
                        </div>
                      </td>
                      <td>
                        {row.driver ? (
                          <span className="driver">
                            <i>{initials(row.driver)}</i>
                            {row.driver}
                          </span>
                        ) : (
                          <small>Unassigned</small>
                        )}
                      </td>
                      <td>
                        {row.profitCents !== undefined && row.marginPct !== undefined ? (
                          <>
                            <strong>{money(row.profitCents)}</strong>
                            <small>{percent(row.marginPct)} margin</small>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        {row.outstanding.length ? (
                          <span
                            className="warning"
                            title={row.outstanding.map((e) => e.reason).join("\n")}
                          >
                            <TriangleAlert />
                            {row.outstanding.length} open
                          </span>
                        ) : (
                          <small>—</small>
                        )}
                      </td>
                      <td>
                        <ChevronRight />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }}
      </Switcher>
    </main>
  );
}
function Approvals({ rows, review }: { rows: Summary[]; review: (row: Summary) => void }) {
  return (
    <main className="page inbox">
      <h1>
        Approval inbox <span className="count">{rows.length}</span>
      </h1>
      {rows.length === 0 ? (
        <Empty>No pending approvals</Empty>
      ) : (
        <div className="queue">
          {rows.map((row) => {
            const item = row.outstanding.at(-1)!;
            return (
              <article key={item.id}>
                <div className="symbol amber">
                  <TriangleAlert />
                </div>
                <div>
                  <small>
                    {row.shipmentId} · {row.customer} · {date(item.createdAt)}
                  </small>
                  <h2>{item.reason}</h2>
                  <Lane row={row} />
                </div>
                <div className="actions">
                  <a className="btn" href={shipmentLink(row.shipmentId)}>
                    View shipment
                  </a>
                  {canAct && (
                    <button className="btn primary" onClick={() => review(row)}>
                      Review
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </main>
  );
}
function Palette({ rows, close }: { rows: Summary[]; close: () => void }) {
  const pages = [
    { url: home, label: "Workstreams" },
    { url: inbox, label: "Approval inbox" },
    ...rows.map((row) => ({
      url: shipmentLink(row.shipmentId),
      label:
        row.shipmentId +
        " · " +
        row.customer +
        " · " +
        city(row.origin) +
        " → " +
        city(row.destination),
    })),
  ];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogBackdrop className="shade" />
      <DialogContent className="modal palette" initialFocus="input">
        <DialogTitle className="sr">Command palette</DialogTitle>
        <Command>
          <div className="commandbar">
            <Search />
            <CommandInput aria-label="Search commands" placeholder="Find a shipment or page…" />
            <kbd>Esc</kbd>
          </div>
          <CommandList>
            <CommandEmpty>No matches</CommandEmpty>
            {pages.map((page) => (
              <CommandItem
                key={page.url}
                value={page.url}
                keywords={[page.label]}
                onSelect={() => {
                  location.hash = page.url;
                  close();
                }}
              >
                {page.label}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
function App() {
  const [route, navigate] = useState(location.hash);
  const [search, open] = useState(false);
  const [review, show] = useState<Summary>();
  const { data, error, online, retry } = useFeed<Summary[]>();
  const rows = data ?? [];
  const approvals = rows.filter(
    (r) => r.status === "awaiting_approval" && r.outstanding.at(-1)?.status === "awaiting_approval",
  );
  useEffect(() => {
    const change = () => {
      navigate(location.hash);
      show(undefined);
      open(false);
      window.scrollTo(0, 0);
    };
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!review) open((v) => !v);
      }
    };
    window.addEventListener("hashchange", change);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("hashchange", change);
      window.removeEventListener("keydown", key);
    };
  }, [review]);
  const id = route.match(/^#\/workstreams\/([\w-]{1,64})$/)?.[1];
  return (
    <>
      <header className="top">
        <a href={home} className="brand">
          <PackageOpen />
          Sleigh
        </a>
        <nav>
          <a href={home} aria-current={route !== inbox ? "page" : undefined}>
            <Layers3 />
            Workstreams
          </a>
          <a href={inbox} aria-current={route === inbox ? "page" : undefined}>
            <Inbox />
            Approvals{approvals.length > 0 && <b>{approvals.length}</b>}
          </a>
        </nav>
        <button className="find" aria-label="Command palette" onClick={() => open(true)}>
          <Search />
          <span>Search</span>
          <kbd>⌘ K</kbd>
        </button>
        <span className={"connection " + (online ? "online" : "")}>
          <i />
          {online ? "Live" : error ? "Offline" : "Connecting"}
        </span>
        {demo ? (
          <span className="demo">Demo</span>
        ) : (
          <a className="avatar" title="Your account" href="/account">
            {initials(mount.dataset.name!)}
          </a>
        )}
      </header>
      <Notice error={error} retry={retry} />
      {id ? (
        <Detail
          key={id}
          id={id}
          review={() => show(rows.find((r) => r.shipmentId === id))}
          summary={rows.find((r) => r.shipmentId === id)}
        />
      ) : !data ? (
        !error && <Empty>Loading shipments…</Empty>
      ) : route === inbox ? (
        <Approvals rows={approvals} review={show} />
      ) : (
        <Dashboard rows={rows} />
      )}
      {search && <Palette rows={rows} close={() => open(false)} />}
      {review && (
        <Review
          row={review}
          latest={rows.find((r) => r.shipmentId === review.shipmentId)}
          close={() => show(undefined)}
        />
      )}
    </>
  );
}
createRoot(mount).render(<App />);
