"use client";

/** Where a refund from the Cancel / Refund form stands, as Stripe reports it. Never sends anything. */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import PaidAnotherWayForm from "@/components/PaidAnotherWayForm";
import { PAID_ANOTHER_WAY_LABELS } from "../../shared/paid-another-way";
import { checkRefundStatus, type RefundStatusResponse } from "@/lib/refund-api";
import type { RefundProgress } from "../../shared/refund-status";

/** Set here, not by class: the phone dashboard recolours the classic panel, which made pale text on a pale box. */
const box = (background: string, color: string, border: string): CSSProperties => ({ background, color, WebkitTextFillColor: color, border: `1px solid ${border}` });
export const REFUND_NOTE_COLOURS = { amber: box("#FFF1D6", "#7A4300", "#F3C77A"), red: box("#FDE7E7", "#A11B12", "#EFA9A4"), green: box("#E5F6E9", "#14652F", "#9ED8AE") };

const pounds = (n: number) => `£${n.toFixed(2)}`;

export default function RefundProgressNote({ paymentReference, progress, ownerKey, onUpdate }: {
  paymentReference: string;
  progress: RefundProgress | undefined;
  ownerKey: string;
  onUpdate: (result: RefundStatusResponse) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const update = useRef(onUpdate);
  update.current = onUpdate;
  const waiting = progress?.state === "pending" || progress?.state === "unconfirmed";
  // Stripe can take seconds or days: every 10 seconds for 2 minutes, then once a minute, while this is on screen.
  useEffect(() => {
    if (!waiting || !ownerKey) return;
    let asked = 0;
    const timer = setInterval(() => {
      if (++asked > 12 && asked % 6 !== 0) return;
      void checkRefundStatus(ownerKey, paymentReference).then((r) => r.ok && update.current(r)).catch(() => undefined);
    }, 10_000);
    return () => clearInterval(timer);
  }, [waiting, ownerKey, paymentReference]);

  if (!progress || progress.state === "none") return null;
  if (progress.state === "successful") return <p className="mt-3 rounded-xl px-3 py-2 text-sm font-semibold" style={REFUND_NOTE_COLOURS.green} data-refund-progress="successful">Refund successful. Confirmed by Stripe.</p>;
  const paidRows = progress.paidAnotherWay.map((p) => (
    <p key={p.id} className="mt-1" data-paid-another-way-row>{`${pounds(p.amount)} paid another way on ${p.paidOn.split("-").reverse().join("-")} (${PAID_ANOTHER_WAY_LABELS[p.method].toLowerCase()}). Recorded by ${p.recordedBy}.`}</p>
  ));
  if (progress.state === "paid_another_way") return <div className="mt-3 rounded-xl px-3 py-2 text-sm" style={REFUND_NOTE_COLOURS.green} data-refund-progress="paid_another_way"><p className="font-semibold">Refunded another way</p>{paidRows}<p className="mt-1">{`The ${pounds(progress.failed.at(-1)?.amountGbp ?? 0)} Stripe refund failed and is kept on record.`}</p></div>;
  const failed = progress.failed.at(-1);
  const owed = progress.failed.filter((f) => f.refundId && f.owedGbp > 0);
  const bad = progress.state === "failed";
  return (
    <div data-refund-progress={progress.state} className="mt-3 rounded-xl px-3 py-2 text-sm" style={bad ? REFUND_NOTE_COLOURS.red : REFUND_NOTE_COLOURS.amber}>
      <p className="font-semibold">{bad ? "Refund failed" : progress.state === "pending" ? "Refund pending" : "Refund sent, not confirmed"}</p>
      <p className="mt-0.5">
        {bad
          ? `${failed ? `${pounds(failed.amountGbp)} didn’t reach the customer${failed.reason ? ` (${failed.reason})` : ""}. It is back in your Stripe balance.` : "The refund didn’t reach the customer."} Nothing has been sent again.`
          : progress.state === "pending"
            ? `${pounds(progress.pendingGbp)} has been accepted by Stripe but isn’t finished. The customer doesn’t have it yet.`
            : "Stripe hasn’t told us how it went yet. Don’t send it again."}
      </p>
      {waiting ? (
        <button
          type="button"
          disabled={busy}
          className="mt-2 min-h-11 w-full rounded-lg px-3 py-2 text-sm font-semibold disabled:opacity-60"
          style={{ background: "#FFFFFF", color: "#071C38", WebkitTextFillColor: "#071C38", border: "1px solid #C5D0DD" }}
          onClick={async () => {
            setBusy(true);
            setNote("");
            try {
              const r = await checkRefundStatus(ownerKey, paymentReference);
              if (r.ok) onUpdate(r);
              setNote(r.ok ? (r.progress?.state === "pending" ? "Still pending" : "") : r.error || "Couldn’t check just now.");
            } catch {
              setNote("Couldn’t check just now.");
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Checking…" : "Check with Stripe now"}
        </button>
      ) : null}
      {bad ? paidRows : null}
      {bad ? owed.map((f) => <PaidAnotherWayForm key={`${f.refundId}-${f.owedGbp}`} ownerKey={ownerKey} paymentReference={paymentReference} failedRefundId={f.refundId} owedGbp={f.owedGbp} onRecorded={onUpdate} />) : null}
      {note ? <p className="mt-1 text-xs" role="status">{note}</p> : null}
    </div>
  );
}
