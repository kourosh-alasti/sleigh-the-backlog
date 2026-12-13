import { useEffect, useState } from "react";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { Check, X } from "lucide-react";
import type { Summary, Workstream } from "@sleigh/workstreams";
import { Disclosure, date, money, percent, request, pending, words } from "./shared.tsx";

function Proposal({ w }: { w: Workstream }) {
  const item = pending(w);
  if (!item) return null;
  const proposal = item.proposal;
  const f = w.financials;
  return (
    <>
      <h2>{item.reason}</h2>
      <p>{item.rules.join(" · ")}</p>
      <dl>
        <dt>Proposal</dt>
        <dd>{words(proposal.type)}</dd>
        {f && (
          <>
            <dt>Estimated profit</dt>
            <dd>
              {money(f.grossProfitCents)} · {percent(f.marginPct)}
            </dd>
            <dt>Minimum margin</dt>
            <dd>{w.policy.minimumMarginPct}%</dd>
          </>
        )}
        {proposal.type === "disruption" && (
          <>
            <dt>Extra cost</dt>
            <dd>
              {money(item.expenseCents)} · limit {money(w.policy.maxExpenseCents)}
            </dd>
            <dt>Delay</dt>
            <dd>
              {item.delayMinutes} min · limit {w.policy.maxDelayMinutes} min
            </dd>
            <dt>Projected ETA</dt>
            <dd>{date(item.projectedEta)}</dd>
            {f && (
              <>
                <dt>Projected profit</dt>
                <dd>{money(f.grossProfitCents - item.expenseCents)}</dd>
              </>
            )}
          </>
        )}
        {proposal.type === "revise" && (
          <>
            <dt>Proposed pickup</dt>
            <dd>{proposal.manifest.pickup.address}</dd>
            <dt>Destination</dt>
            <dd>{proposal.manifest.destination.address}</dd>
            <dt>Customer rate</dt>
            <dd>
              {money(w.manifest.revenueCents)} → {money(proposal.manifest.revenueCents)}
            </dd>
          </>
        )}
      </dl>
      {proposal.type === "revise" && (
        <Disclosure title="Full proposed manifest">
          <pre>{JSON.stringify(proposal.manifest, null, 2)}</pre>
        </Disclosure>
      )}
      {w.factory?.review && <p>Factory · {w.factory.review}</p>}
      <p>
        {proposal.type === "dispatch"
          ? "Approval requests dispatch after the worker rechecks readiness. Rejection puts the shipment on hold."
          : item.alternatives.join(" or ")}
      </p>
    </>
  );
}

export function Review({
  row,
  latest,
  close,
}: {
  row: Summary;
  latest?: Summary;
  close: () => void;
}) {
  const [snapshot, load] = useState<Workstream>();
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, finish] = useState(false);
  const [text, change] = useState("");
  const retry = row.status === "failed";
  const path = "workstreams/" + row.shipmentId;
  useEffect(() => {
    const controller = new AbortController();
    request<Workstream>(path, { signal: controller.signal })
      .then(load)
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      });
    return () => controller.abort();
  }, [path]);
  const stale = latest?.version !== row.version || (snapshot && snapshot.version !== row.version);
  async function submit(approved?: boolean) {
    if (!snapshot || stale || busy) return;
    setBusy(true);
    fail("");
    const event = retry
      ? { type: "retry" }
      : {
          type: "decision",
          exceptionId: pending(snapshot)?.id,
          approved,
          note: text.trim() || undefined,
        };
    try {
      await request(path + "/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: snapshot.version, event }),
      });
      finish(true);
    } catch (e) {
      fail(e instanceof Error ? e.message : "Could not submit. Review the latest state.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogBackdrop className="shade" />
      <DialogContent className="modal" initialFocus="content">
        <DialogTitle>{retry ? "Retry operation" : "Review exception"}</DialogTitle>
        <DialogClose className="close" aria-label="Close" disabled={busy}>
          <X />
        </DialogClose>
        <small>
          {row.shipmentId} · {row.customer}
        </small>
        {done ? (
          <>
            <p role="status">{retry ? "Retry" : "Decision"} submitted to the worker.</p>
            <DialogClose className="btn primary">Done</DialogClose>
          </>
        ) : stale ? (
          <p role="alert">
            This shipment changed. Close and review the latest state before acting.
          </p>
        ) : (
          <>
            {snapshot ? (
              <>
                {retry ? (
                  <>
                    <p>{snapshot.error}</p>
                    {snapshot.factory && !snapshot.factory.sessionId && (
                      <p>
                        Retrying starts a new Factory session. Check Factory first. If the session
                        already exists, ask a worker administrator to verify and attach it instead.
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <Proposal w={snapshot} />
                    <label>
                      Decision note (optional)
                      <input
                        maxLength={240}
                        disabled={busy}
                        value={text}
                        onChange={(e) => change(e.target.value)}
                      />
                    </label>
                  </>
                )}
                <div className="actions">
                  {retry ? (
                    <button disabled={busy} className="btn primary" onClick={() => submit()}>
                      Retry operation
                    </button>
                  ) : (
                    <>
                      <button disabled={busy} className="btn reject" onClick={() => submit(false)}>
                        <X />
                        Reject
                      </button>
                      <button disabled={busy} className="btn primary" onClick={() => submit(true)}>
                        <Check />
                        Approve
                      </button>
                    </>
                  )}
                </div>
              </>
            ) : (
              !error && <p>Loading current shipment…</p>
            )}
            {error && (
              <p className="danger" role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
