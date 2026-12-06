"use client";

/**
 * Owner Dashboard → Golf enquiries → "Cancel / refund golf booking".
 * One cancellation for the whole golf booking: the master booking and every journey
 * job, calendar entry and booking record together. Never moves money: a refund is
 * recorded only after the owner confirms it has already been returned. Card refunds
 * are never offered for bank transfer or cash payments.
 */
import { useState } from "react";
import { newIdempotencyKey, postOwnerBespokeAction, type BespokeNotification, type BespokeOwnerView } from "@/lib/bespoke-quote-api";
import { MANUAL_PAYMENT_METHOD_LABELS, type ManualPaymentMethod } from "../../../shared/bespoke-quote";
import { formatUkInstant } from "../../../shared/uk-time";

const field =
  "box-border mt-1 block min-h-11 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white outline-none focus:border-emerald [color-scheme:dark]";
const secondary =
  "min-h-11 w-full min-w-0 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";
/** Solid red with white text: readable in the dark dashboard and the light mobile theme. */
const danger =
  "min-h-11 w-full min-w-0 rounded-xl border-0 bg-[#b42318] px-4 py-2.5 text-sm font-bold disabled:opacity-60 sm:w-auto";
const dangerText = { color: "#ffffff", WebkitTextFillColor: "#ffffff" } as const;
const card = "w-full min-w-0 max-w-full rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const title = "text-xs font-semibold uppercase tracking-wider text-white/50";

function gbp(n: number): string {
  return `£${n.toFixed(2)}`;
}

function londonNow(): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

type Done = (view: BespokeOwnerView, notifications: BespokeNotification[], message: { tone: "ok" | "error"; text: string }) => void;

export default function GolfCancelCard({ ownerKey, r, onDone }: { ownerKey: string; r: BespokeOwnerView; onDone: Done }) {
  const payment = [...r.payments].reverse().find((p) => p.outcome === "accepted");
  const c = r.golfCancellation;
  const [open, setOpen] = useState(false);
  const [requestId, setRequestId] = useState(newIdempotencyKey);
  const [mode, setMode] = useState<"no_refund" | "external_refund">("no_refund");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<ManualPaymentMethod>("bank_transfer");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [returned, setReturned] = useState(false);
  const [notify, setNotify] = useState(true);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!r.golf || (!payment && !c)) return null;
  const journeys = r.golf.journeys.length;
  const manual = Boolean(payment?.manual);

  const post = async (action: Record<string, unknown>, okText: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await postOwnerBespokeAction(ownerKey, {
        reference: r.reference,
        expectedVersion: r.version,
        idempotencyKey: action.type === "owner_cancel_golf_booking" ? requestId : newIdempotencyKey(),
        action: action as never,
      });
      setOpen(false);
      setReview(false);
      onDone(result.request, result.notifications, { tone: "ok", text: result.replayed ? "Already recorded." : okText });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Not done.");
    } finally {
      setBusy(false);
    }
  };

  if (c) {
    return (
      <div className={card} id="golf-cancellation">
        <p className={title}>Cancellation</p>
        <p className="mt-2 text-sm text-white">
          Cancelled {formatUkInstant(c.recordedAt, { includeYear: true })} ·{" "}
          {c.mode === "external_refund" && c.refundMethod
            ? `${gbp(c.refundAmountGbp)} returned by ${MANUAL_PAYMENT_METHOD_LABELS[c.refundMethod].toLowerCase()}${c.refundedAt ? ` on ${formatUkInstant(c.refundedAt, { includeYear: true })}` : ""}${c.refundReference ? ` (ref ${c.refundReference})` : ""}`
            : "no refund"}
        </p>
        <p className="mt-1 break-words text-xs text-white/60">Reason: {c.note} · Customer email: {c.notifyCustomer ? "yes" : "not sent"}</p>
        {c.completedAt ? (
          <p className="mt-1 text-xs text-white/60">
            {c.journeysCancelled ?? 0} of {journeys} journey jobs closed · {c.calendarEventsCancelled ?? 0} calendar entries cancelled
            {c.warnings?.length ? ` · ${c.warnings.join("; ")}` : ""}
          </p>
        ) : (
          <>
            <p className="mt-2 text-sm text-amber-200">The jobs and calendar entries are not all closed yet.</p>
            <button type="button" className={`${secondary} mt-2`} disabled={busy} onClick={() => void post({ type: "retry_golf_cancellation" }, "Cancellation finished.")}>
              Finish cancellation
            </button>
          </>
        )}
        {error ? <p role="alert" className="mt-2 text-sm text-red-200">{error}</p> : null}
      </div>
    );
  }

  if (!["PAID", "CONFIRMED"].includes(r.status) || !payment) return null;
  const amountGbp = Math.round(Number(amount.replace(/[£,\s]/g, "")) * 100) / 100;

  const start = () => {
    const now = londonNow();
    setRequestId(newIdempotencyKey());
    setMode("no_refund");
    setAmount(payment.amountGbp.toFixed(2));
    setMethod("bank_transfer");
    setDate(now.date);
    setTime(now.time);
    setReference("");
    setNote("");
    setReturned(false);
    setNotify(true);
    setReview(false);
    setError(null);
    setOpen(true);
  };

  const toReview = () => {
    setError(null);
    if (!note.trim()) return setError("Add the reason for the cancellation.");
    if (mode === "external_refund") {
      if (!(amountGbp > 0) || amountGbp > payment.amountGbp) return setError(`Enter the amount returned (up to ${gbp(payment.amountGbp)}).`);
      if (!date || !time) return setError("Enter when the money was returned.");
      if (!returned) return setError("Tick to confirm the money has already been returned to the customer.");
    }
    setReview(true);
  };

  return (
    <div className={card} id="golf-cancel">
      <p className={title}>Cancel / refund golf booking</p>
      <p className="mt-1 text-xs text-white/55">
        Cancels the whole booking: all {journeys} journey jobs, calendar entries and booking records together. Paid {gbp(payment.amountGbp)}{" "}
        {manual ? "by bank transfer / cash — no card refund is possible." : "online by card."}
      </p>
      {!open ? (
        <button type="button" className={`${danger} mt-3`} style={dangerText} onClick={start}>
          Cancel / refund golf booking
        </button>
      ) : !review ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <fieldset className="text-xs text-white/60 sm:col-span-2">
            <legend>What happens to the money?</legend>
            <div className="mt-1 flex flex-col gap-2 sm:flex-row">
              {(
                [
                  ["no_refund", "Cancel — no refund"],
                  ...(manual ? ([["external_refund", "Cancel — I have refunded"]] as const) : []),
                ] as Array<[typeof mode, string]>
              ).map(([m, label]) => (
                <label key={m} className={`flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-xl border px-3 text-sm font-semibold ${mode === m ? "border-emerald bg-emerald/15 text-white" : "border-white/15 text-white/75"}`}>
                  <input type="radio" name="golf-cancel-mode" className="sr-only" checked={mode === m} onChange={() => setMode(m)} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          {mode === "external_refund" ? (
            <>
              <label className="text-xs text-white/60">
                Amount returned (£)
                <input className={field} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              <label className="text-xs text-white/60">
                Returned by
                <select className={field} value={method} onChange={(e) => setMethod(e.target.value as ManualPaymentMethod)}>
                  <option value="bank_transfer">Bank transfer</option>
                  <option value="cash">Cash</option>
                </select>
              </label>
              <label className="text-xs text-white/60">
                Date returned
                <input type="date" className={field} value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
              <label className="text-xs text-white/60">
                Time returned
                <input type="time" className={field} value={time} onChange={(e) => setTime(e.target.value)} />
              </label>
              <label className="text-xs text-white/60 sm:col-span-2">
                Refund reference (optional)
                <input className={field} value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} />
              </label>
              <label className="flex min-h-11 items-start gap-2 text-sm text-white sm:col-span-2">
                <input type="checkbox" className="mt-1 h-5 w-5" checked={returned} onChange={(e) => setReturned(e.target.checked)} />
                <span>I confirm this money has already been returned to the customer.</span>
              </label>
            </>
          ) : null}
          <label className="text-xs text-white/60 sm:col-span-2">
            Reason (private)
            <textarea className={`${field} min-h-20`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
          </label>
          <label className="flex min-h-11 items-start gap-2 text-sm text-white sm:col-span-2">
            <input type="checkbox" className="mt-1 h-5 w-5" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            <span>Email the customer a cancellation confirmation</span>
          </label>
          {error ? <p role="alert" className="text-sm text-red-200 sm:col-span-2">{error}</p> : null}
          <div className="flex flex-col gap-2 sm:col-span-2 sm:flex-row">
            <button type="button" className={danger} style={dangerText} disabled={busy} onClick={toReview}>
              Review cancellation
            </button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setOpen(false)}>
              Keep the booking
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 space-y-3 rounded-xl border border-red-300/40 bg-red-500/5 p-3" role="region" aria-label="Confirm golf cancellation">
          <p className="text-sm font-bold text-white">Confirm cancellation of {r.bookingReference ?? r.reference}</p>
          <p className="text-sm text-white/85">
            All {journeys} journey jobs will be closed, removed from driver schedules and the calendar, and the booking marked cancelled
            {mode === "external_refund" ? ` with ${gbp(amountGbp)} recorded as returned by ${MANUAL_PAYMENT_METHOD_LABELS[method].toLowerCase()}` : " with no refund"}.
            {notify ? ` ${r.customer.email} will get one cancellation email.` : " No email will be sent."} This cannot be undone.
          </p>
          {error ? <p role="alert" className="text-sm text-red-200">{error}</p> : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              className={danger}
              style={dangerText}
              disabled={busy}
              onClick={() =>
                void post(
                  {
                    type: "owner_cancel_golf_booking",
                    requestId,
                    mode,
                    ...(mode === "external_refund"
                      ? { refundAmountGbp: amountGbp, refundMethod: method, refundedDate: date, refundedTime: time, moneyReturnedConfirmed: returned }
                      : { moneyReturnedConfirmed: false }),
                    ...(reference.trim() ? { refundReference: reference.trim() } : {}),
                    note: note.trim(),
                    notifyCustomer: notify,
                    confirmed: true,
                  },
                  "Golf booking cancelled. Every journey job and calendar entry has been closed.",
                )
              }
            >
              {busy ? "Cancelling…" : "Confirm cancellation"}
            </button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setReview(false)}>
              Back
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
