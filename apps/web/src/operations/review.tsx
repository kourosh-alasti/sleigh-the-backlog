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

function Proposal({
  w,
  selected,
  select,
  busy,
}: {
  w: Workstream;
  selected?: string;
  select: (id: string) => void;
  busy: boolean;
}) {
  const item = pending(w);
  if (!item) return null;
  const proposal = item.proposal;
  const f = w.financials;
  return (
    <>
      <h2>{item.reason}</h2>
      <p>{item.rules.join(" · ")}</p>
      {item.investigation && (
        <>
          <p>
            <strong>Factory assessment</strong> · {item.investigation.reasoning}
          </p>
          <Disclosure title="Specialist findings">
            {item.investigation.findings.map(({ specialist, finding }, i) => (
              <p key={i}>
                <strong>{words(specialist)}</strong> · {finding}
              </p>
            ))}
          </Disclosure>
        </>
      )}
      {item.investigationError && <p>{item.investigationError}. Review manually.</p>}
      {item.resolutions ? (
        <fieldset className="resolutions" disabled={busy}>
          <legend>Choose a resolution</legend>
          {item.resolutions.map((o) => (
            <label key={o.id}>
              <input
                type="radio"
                name="resolution"
                checked={selected === o.id}
                onChange={() => select(o.id)}
              />
              <span>
                <strong>{o.label}</strong>
                {item.investigation?.recommendedId === o.id && <b>Recommended</b>}
                <span>
                  Cost change {money(o.additionalCostCents)} · ETA {date(o.eta)} · Margin{" "}
                  {percent(o.marginPct)}
                </span>
                <small>
                  {[
                    proposal.type === "disruption" ? o.delayMinutes + " min delay" : undefined,
                    ...o.rules,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
                {item.investigation?.proposals.find((p) => p.id === o.id)?.reasoning}
              </span>
            </label>
          ))}
          <small>
            Policy limits · {money(w.policy.maxExpenseCents)} extra · {w.policy.maxDelayMinutes} min
            delay · {percent(w.policy.minimumMarginPct)} minimum margin
          </small>
        </fieldset>
      ) : (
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
      )}
      {proposal.type === "revise" && (
        <Disclosure title="Full proposed manifest">
          <pre>{JSON.stringify(proposal.manifest, null, 2)}</pre>
        </Disclosure>
      )}
      {proposal.type === "dispatch" && w.factory?.review && <p>Factory · {w.factory.review}</p>}
      <p>
        {item.resolutions?.some((o) => o.replacementId)
          ? "Replacement offers require driver acceptance and new dispatch checks. Reject declines the proposed change."
          : proposal.type === "dispatch"
            ? "Approval requests dispatch after the worker rechecks readiness. Rejection puts the shipment on hold."
            : item.resolutions
              ? "Reject keeps the current plan."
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
  const [choice, select] = useState<string>();
  const issue = snapshot && pending(snapshot);
  const selected =
    choice ??
    issue?.investigation?.recommendedId ??
    (issue?.resolutions?.length === 1 ? issue.resolutions[0].id : undefined);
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
          resolutionId: approved ? selected : undefined,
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
                    <Proposal w={snapshot} selected={selected} select={select} busy={busy} />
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
                      <button
                        disabled={busy || (!!issue?.resolutions && !selected)}
                        className="btn primary"
                        onClick={() => submit(true)}
                      >
                        <Check />
                        {selected && selected === issue?.investigation?.recommendedId
                          ? "Approve recommendation"
                          : issue?.resolutions
                            ? "Approve selection"
                            : "Approve"}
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
