"use client";

/**
 * Owner Dashboard → Golf enquiries → "Record manual payment" (bank transfer or cash).
 *
 * Two steps: fill in → review and confirm. The server re-checks everything:
 * the agreed amount, the outstanding balance, duplicates of the same payment, and
 * (when this payment completes the agreed amount) existing jobs for the same
 * customer, date and time. Only the full agreed amount marks the booking paid;
 * then the master booking, one job + calendar entry per journey and the customer
 * confirmation are created once. No Google Ads conversion is ever sent for these.
 */
import { useState } from "react";
import {
  BespokeApiError,
  checkGolfManualPayment,
  newIdempotencyKey,
  postOwnerBespokeAction,
  type BespokeNotification,
  type BespokeOwnerView,
  type GolfManualPaymentCheck,
  type GolfPossibleDuplicate,
} from "@/lib/bespoke-quote-api";
import { MANUAL_PAYMENT_METHOD_LABELS, type ManualPaymentMethod } from "../../../shared/bespoke-quote";
import { formatUkInstant } from "../../../shared/uk-time";

const field =
  "box-border mt-1 block min-h-11 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white outline-none focus:border-emerald [color-scheme:dark]";
const primary =
  "min-h-11 w-full min-w-0 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto";
const secondary =
  "min-h-11 w-full min-w-0 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";
const card = "w-full min-w-0 max-w-full rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const title = "text-xs font-semibold uppercase tracking-wider text-white/50";

const RECORDABLE = ["NEW", "REVIEWING", "QUOTED", "EXPIRED", "CUSTOMER_DECLINED"];

function gbp(n: number | null | undefined): string {
  return typeof n === "number" ? `£${n.toFixed(2)}` : "—";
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

/** "2026-12-06" → "Sun 6 Dec 2026". */
function niceDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

function parseGbp(value: string): number {
  const n = Number(value.replace(/[£,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : Number.NaN;
}

type Done = (view: BespokeOwnerView, notifications: BespokeNotification[], message: { tone: "ok" | "error"; text: string }) => void;

export default function GolfManualPaymentCard({ ownerKey, r, onDone }: { ownerKey: string; r: BespokeOwnerView; onDone: Done }) {
  const active = (r.manualPayments ?? []).filter((p) => !p.voidedAt);
  const lockedAgreed = active[0]?.agreedAmountGbp ?? null;
  const receivedSoFar = active.reduce((s, p) => s + Math.round(p.amountGbp * 100), 0) / 100;
  const paidInFull = r.payments.some((p) => p.manual && p.outcome === "accepted");
  const canRecord = RECORDABLE.includes(r.status) && !paidInFull && !r.payments.some((p) => p.outcome === "accepted");

  const [open, setOpen] = useState(false);
  const [requestId, setRequestId] = useState(newIdempotencyKey);
  const [agreed, setAgreed] = useState("");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<ManualPaymentMethod>("bank_transfer");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [review, setReview] = useState<GolfManualPaymentCheck | null>(null);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = () => {
    const now = londonNow();
    const agreedDefault = lockedAgreed ?? r.quote?.amountGbp ?? null;
    setRequestId(newIdempotencyKey());
    setAgreed(agreedDefault !== null ? agreedDefault.toFixed(2) : "");
    setAmount(agreedDefault !== null ? (agreedDefault - receivedSoFar).toFixed(2) : "");
    setMethod("bank_transfer");
    setDate(now.date);
    setTime(now.time);
    setReference("");
    setNote("");
    setReview(null);
    setAcknowledged([]);
    setError(null);
    setOpen(true);
  };

  const agreedGbp = parseGbp(agreed);
  const amountGbp = parseGbp(amount);

  const toReview = async () => {
    setError(null);
    if (!(agreedGbp >= 1)) return setError("Enter the agreed quotation amount.");
    if (!(amountGbp > 0)) return setError("Enter the amount received.");
    const outstanding = Math.round(((lockedAgreed ?? agreedGbp) - receivedSoFar) * 100) / 100;
    if (amountGbp > outstanding) return setError(`Only ${gbp(outstanding)} is outstanding.`);
    if (!date || !time) return setError("Enter the date and time the payment was received.");
    setBusy(true);
    try {
      const check = await checkGolfManualPayment(ownerKey, { reference: r.reference, expectedVersion: r.version, amountGbp, agreedAmountGbp: agreedGbp });
      setReview(check);
      setAcknowledged([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not check this payment.");
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!review) return;
    setBusy(true);
    setError(null);
    try {
      const result = await postOwnerBespokeAction(ownerKey, {
        reference: r.reference,
        expectedVersion: r.version,
        idempotencyKey: requestId,
        action: {
          type: "owner_record_manual_payment",
          requestId,
          agreedAmountGbp: agreedGbp,
          amountGbp,
          method,
          receivedDate: date,
          receivedTime: time,
          ...(reference.trim() ? { reference: reference.trim() } : {}),
          ...(note.trim() ? { internalNote: note.trim() } : {}),
          confirmed: true,
          acknowledgedDuplicates: acknowledged,
        },
      });
      setOpen(false);
      setReview(null);
      const view = result.request;
      const text = result.replayed
        ? "This payment was already recorded."
        : view.status === "CONFIRMED"
          ? `Paid in full — booking ${view.bookingReference ?? ""} confirmed, one job per journey created and the customer emailed.`
          : view.status === "PAID"
            ? "Paid in full. The booking and jobs are still being created — use “Create booking now” if this stays."
            : `Part payment recorded. ${gbp(Math.round(((lockedAgreed ?? agreedGbp) - receivedSoFar - amountGbp) * 100) / 100)} still outstanding.`;
      onDone(view, result.notifications, { tone: "ok", text });
    } catch (e) {
      if (e instanceof BespokeApiError && e.code === "possible_duplicates" && Array.isArray(e.data?.duplicates)) {
        setReview(review ? { ...review, completes: true, duplicates: e.data!.duplicates as GolfPossibleDuplicate[] } : review);
        setError("Possible duplicate jobs were found. Cancel them in Jobs, or tick each one that is a different job.");
      } else if (e instanceof BespokeApiError && e.code === "version_conflict") {
        setError("This enquiry changed elsewhere. Go back and open it again.");
      } else {
        setError(e instanceof Error ? e.message : "The payment was not recorded.");
      }
    } finally {
      setBusy(false);
    }
  };

  const voidEntry = async (id: string) => {
    const why = window.prompt(`Void ${id}? This keeps it in the audit trail but stops it counting. Reason:`);
    if (!why || !why.trim()) return;
    setBusy(true);
    try {
      const result = await postOwnerBespokeAction(ownerKey, {
        reference: r.reference,
        expectedVersion: r.version,
        idempotencyKey: newIdempotencyKey(),
        action: { type: "owner_void_manual_payment", entryId: id, note: why.trim() },
      });
      onDone(result.request, result.notifications, { tone: "ok", text: `${id} voided.` });
    } catch (e) {
      onDone(r, [], { tone: "error", text: e instanceof Error ? e.message : "Could not void this entry." });
    } finally {
      setBusy(false);
    }
  };

  const retryBooking = async () => {
    setBusy(true);
    try {
      const result = await postOwnerBespokeAction(ownerKey, {
        reference: r.reference,
        expectedVersion: r.version,
        idempotencyKey: newIdempotencyKey(),
        action: { type: "retry_booking" },
      });
      onDone(result.request, result.notifications, { tone: "ok", text: "Booking created and confirmed." });
    } catch (e) {
      onDone(r, [], { tone: "error", text: e instanceof Error ? e.message : "Booking not created yet." });
    } finally {
      setBusy(false);
    }
  };

  const ledger = r.manualPayments ?? [];
  const allAcknowledged = !review || review.duplicates.every((d) => acknowledged.includes(d.key));
  const outstandingAfter = review
    ? Math.round(((lockedAgreed ?? agreedGbp) - receivedSoFar - amountGbp) * 100) / 100
    : null;

  return (
    <div className={card} id="golf-manual-payment">
      <p className={title}>Bank transfer and cash payments</p>
      {lockedAgreed !== null ? (
        <p className="mt-2 text-sm text-white">
          Agreed {gbp(lockedAgreed)} · received {gbp(paidInFull ? lockedAgreed : receivedSoFar)} ·{" "}
          {paidInFull ? <strong className="text-emerald">paid in full</strong> : <strong className="text-amber-200">{gbp(lockedAgreed - receivedSoFar)} outstanding</strong>}
        </p>
      ) : (
        <p className="mt-1 text-xs text-white/55">Record money received by bank transfer or cash. Online card payment for golf is switched off.</p>
      )}

      {ledger.length ? (
        <ul className="mt-3 space-y-2" aria-label="Manual payment audit trail">
          {ledger.map((p) => (
            <li key={p.id} className={`rounded-xl border border-white/10 p-3 text-sm ${p.voidedAt ? "text-white/45 line-through" : "text-white/85"}`}>
              <span className="font-semibold">{p.id}</span> · {gbp(p.amountGbp)} · {MANUAL_PAYMENT_METHOD_LABELS[p.method]} · received{" "}
              {formatUkInstant(p.receivedAt, { includeYear: true })}
              {p.reference ? ` · ref ${p.reference}` : ""}
              <span className="block text-xs text-white/50 no-underline">
                Recorded {formatUkInstant(p.recordedAt, { includeYear: true })} by the owner
                {p.internalNote ? ` · note: ${p.internalNote}` : ""}
                {p.voidedAt ? ` · VOIDED ${formatUkInstant(p.voidedAt, { includeYear: true })}: ${p.voidNote ?? ""}` : ""}
              </span>
              {!p.voidedAt && !paidInFull ? (
                <button type="button" className="mt-1 min-h-11 text-xs font-semibold text-white underline" disabled={busy} onClick={() => void voidEntry(p.id)}>
                  Void this entry
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {r.status === "PAID" ? (
        <button type="button" className={`${primary} mt-3`} disabled={busy} onClick={() => void retryBooking()}>
          Create booking now
        </button>
      ) : null}

      {canRecord && !open ? (
        <button type="button" className={`${primary} mt-3`} onClick={start}>
          Record manual payment
        </button>
      ) : null}

      {open && !review ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <label className="text-xs text-white/60">
            Agreed quotation amount (£)
            <input className={field} inputMode="decimal" value={agreed} readOnly={lockedAgreed !== null} onChange={(e) => setAgreed(e.target.value)} />
          </label>
          <label className="text-xs text-white/60">
            Amount received (£)
            <input className={field} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <fieldset className="text-xs text-white/60 sm:col-span-2">
            <legend>Payment method</legend>
            <div className="mt-1 flex gap-2">
              {(["bank_transfer", "cash"] as const).map((m) => (
                <label key={m} className={`flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-xl border px-3 text-sm font-semibold ${method === m ? "border-emerald bg-emerald/15 text-white" : "border-white/15 text-white/75"}`}>
                  <input type="radio" name="golf-manual-method" className="sr-only" checked={method === m} onChange={() => setMethod(m)} />
                  {MANUAL_PAYMENT_METHOD_LABELS[m]}
                </label>
              ))}
            </div>
          </fieldset>
          <label className="text-xs text-white/60">
            Date received
            <input type="date" className={field} value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="text-xs text-white/60">
            Time received
            <input type="time" className={field} value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
          <label className="text-xs text-white/60 sm:col-span-2">
            Payment reference (optional)
            <input className={field} value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} placeholder="e.g. bank transfer reference" />
          </label>
          <label className="text-xs text-white/60 sm:col-span-2">
            Internal notes (private — never shown to the customer)
            <textarea className={`${field} min-h-20`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
          </label>
          {error ? <p role="alert" className="text-sm text-red-200 sm:col-span-2">{error}</p> : null}
          <div className="flex flex-col gap-2 sm:col-span-2 sm:flex-row">
            <button type="button" className={primary} disabled={busy} onClick={() => void toReview()}>
              Review payment
            </button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {open && review ? (
        <div className="mt-3 space-y-3 rounded-xl border border-emerald/40 bg-emerald/5 p-3" role="region" aria-label="Confirm manual payment">
          <p className="text-sm font-bold text-white">Confirm this payment</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm text-white/85">
            <dt className="text-white/55">Customer</dt>
            <dd>{r.customer.name}</dd>
            <dt className="text-white/55">Agreed amount</dt>
            <dd>{gbp(lockedAgreed ?? agreedGbp)}</dd>
            <dt className="text-white/55">Received now</dt>
            <dd>{gbp(amountGbp)} by {MANUAL_PAYMENT_METHOD_LABELS[method].toLowerCase()}</dd>
            <dt className="text-white/55">Received on</dt>
            <dd>
              {niceDate(date)} at {time}
            </dd>
            {reference.trim() ? (
              <>
                <dt className="text-white/55">Reference</dt>
                <dd className="break-all">{reference.trim()}</dd>
              </>
            ) : null}
          </dl>
          {review.completes ? (
            <p className="text-sm text-white">
              This completes the agreed amount. Confirming will mark the booking <strong>paid</strong>, create one booking reference,{" "}
              <strong>
                {review.journeys} driver job{review.journeys === 1 ? "" : "s"} and calendar entr{review.journeys === 1 ? "y" : "ies"}
              </strong>
              , and email {r.customer.email} the booking confirmation with the full itinerary and payment details.
            </p>
          ) : (
            <p className="text-sm text-amber-100">
              Part payment: {gbp(outstandingAfter)} will still be outstanding. The booking is not confirmed and no jobs are created until the full amount is received.
            </p>
          )}
          {review.duplicates.length ? (
            <div className="rounded-xl border border-amber-300/40 bg-amber-500/10 p-3">
              <p className="text-sm font-semibold text-amber-100">Possible existing jobs for this customer</p>
              <p className="mt-1 text-xs text-amber-100/80">
                Cancel any that this booking replaces (in Jobs), then review again — or tick each one that is a different job.
              </p>
              <ul className="mt-2 space-y-2">
                {review.duplicates.map((d) => (
                  <li key={d.key}>
                    <label className="flex min-h-11 items-start gap-2 text-sm text-white">
                      <input
                        type="checkbox"
                        className="mt-1 h-5 w-5"
                        checked={acknowledged.includes(d.key)}
                        onChange={(e) => setAcknowledged(e.target.checked ? [...acknowledged, d.key] : acknowledged.filter((k) => k !== d.key))}
                      />
                      <span>
                        Journey {d.journeyNumber} vs {d.candidate.source === "job" ? "job" : "owner job awaiting payment"} {d.candidate.label}:{" "}
                        {niceDate(d.candidate.date)} {d.candidate.time}, {d.candidate.pickup} → {d.candidate.dropoff}.{" "}
                        <strong>This is a different job — create a new one.</strong>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? <p role="alert" className="text-sm text-red-200">{error}</p> : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" className={primary} disabled={busy || !allAcknowledged} onClick={() => void confirm()}>
              {busy ? "Recording…" : "Confirm and record payment"}
            </button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setReview(null)}>
              Back
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
