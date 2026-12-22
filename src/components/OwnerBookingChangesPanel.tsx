"use client";

/**
 * Owner Dashboard → Booking Change Requests (owner brief, 21 Dec 2026).
 * Every change a customer asks for waits here. Nothing on the booking moves until the owner approves it,
 * and the server checks the fare, the diary and the request again at that moment.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import BookingChangeFieldsEditor, { changeFormFrom, changeFormPayload, type ChangeForm } from "@/components/BookingChangeFieldsEditor";
import { ownerChanges, type ChangeDiff, type OwnerChangeReply, type OwnerChangeRequest, type OwnerFareChoice } from "@/lib/booking-change-api";
import { money, type BookingChangeConflicts, type BookingChangeFields, type BookingChangePricing } from "../../shared/booking-change";
import { formatUkInstant } from "../../shared/uk-time";

const primary = "min-h-12 w-full rounded-xl bg-emerald px-4 py-3 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto";
const secondary = "inline-flex min-h-12 w-full items-center justify-center rounded-xl border border-white/25 px-4 py-3 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";
const danger = "min-h-12 w-full rounded-xl px-4 py-3 text-sm font-bold disabled:opacity-60 sm:w-auto";
// Set inline: the dashboard is dark on desktop and light on phones, and these must be readable on both.
const dangerColours = { background: "#B42318", color: "#FFFFFF" };
const errorBox = "rounded-xl px-4 py-3 text-sm font-semibold";
const errorColours = { background: "#FEF3F2", color: "#7A271A" };
const field = "min-h-12 w-full rounded-xl border border-white/20 bg-navy px-3 py-2.5 text-base text-white [color-scheme:dark]";
const box = "rounded-xl border border-white/10 bg-white/[0.04] p-4";
const heading = "text-sm font-bold text-white";

const REFRESH_MS = 60_000;

/** Loads the list now, every minute while the page is open, and when the owner comes back to it. */
export function useOwnerBookingChanges(ownerKey: string) {
  const [requests, setRequests] = useState<OwnerChangeRequest[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      const data = await ownerChanges.list(ownerKey);
      setRequests(data.requests);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t load change requests.");
    }
  }, [ownerKey]);
  useEffect(() => {
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const timer = window.setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);
  return { requests, error, load };
}

/** Always on Home and Jobs, so a request can't be missed; louder when one is waiting. */
export function BookingChangesCard({ ownerKey, onOpen }: { ownerKey: string; onOpen: () => void }) {
  const { requests, error } = useOwnerBookingChanges(ownerKey);
  const waiting = requests?.filter((r) => r.status === "pending").length ?? 0;
  const others = requests?.filter((r) => r.active && r.status !== "pending").length ?? 0;
  const line = error
    ? "Couldn’t check just now. Tap to try again."
    : requests === null
      ? "Checking…"
      : waiting
        ? `${waiting === 1 ? "1 request needs" : `${waiting} requests need`} your decision`
        : others
          ? `${others} waiting for the customer`
          : "No requests waiting";
  return (
    <button
      type="button"
      onClick={onOpen}
      data-booking-changes-card
      style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "14px 16px", minHeight: 64, marginBottom: 12, borderRadius: 18, border: waiting ? "2px solid #B54708" : "1px solid #D5DCE6", background: waiting ? "#FFF6E5" : "#fff", color: "#071C38", cursor: "pointer" }}
    >
      <span style={{ display: "grid", gap: 2 }}>
        <span style={{ fontSize: 16, fontWeight: 800 }}>Booking Change Requests</span>
        <span style={{ fontSize: 14, color: "#33445C", fontWeight: waiting ? 700 : 500 }}>{line}</span>
      </span>
      {waiting ? (
        <span aria-hidden style={{ minWidth: 28, height: 28, borderRadius: 999, background: "#B54708", color: "#fff", display: "grid", placeItems: "center", fontSize: 14, fontWeight: 800 }}>{waiting}</span>
      ) : (
        <span aria-hidden style={{ fontSize: 22, color: "#5B6B80" }}>›</span>
      )}
    </button>
  );
}

export default function OwnerBookingChangesPanel({ ownerKey }: { ownerKey: string }) {
  const { requests, error, load } = useOwnerBookingChanges(ownerKey);
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const active = requests?.filter((r) => r.active) ?? [];
  const pending = active.filter((r) => r.status === "pending");
  const waiting = active.filter((r) => r.status !== "pending");
  const closed = requests?.filter((r) => !r.active).slice(0, 20) ?? [];

  const list = (items: OwnerChangeRequest[]) => (
    <ul className="space-y-4">
      {items.map((r) => (
        <li key={r.id}>
          <ChangeCard
            ownerKey={ownerKey}
            request={r}
            open={openId === r.id || (openId === null && r.status === "pending" && pending.length === 1)}
            onToggle={(open) => setOpenId(open ? r.id : "none")}
            onDone={(message) => {
              setNotice(message);
              void load();
            }}
            onStale={() => void load()}
          />
        </li>
      ))}
    </ul>
  );

  return (
    <div className="w-full min-w-0 space-y-6" data-booking-changes-panel>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-xl">
          <h2 className="text-xl font-bold text-white">Booking Change Requests</h2>
          <p className="mt-1 text-sm text-white/75">Customers can only ask. Their booking stays exactly as it is until you approve it.</p>
        </div>
        <button type="button" onClick={() => void load()} className="min-h-11 rounded-xl border border-white/25 px-4 text-sm font-semibold text-white">Refresh</button>
      </div>
      {notice ? <p role="status" className="rounded-xl border border-emerald/50 bg-emerald/10 px-4 py-3 text-sm text-white">{notice}</p> : null}
      {error ? <p role="alert" className={errorBox} style={errorColours}>{error}</p> : null}
      {requests === null && !error ? <p className="text-sm text-white/75">Loading…</p> : null}
      {requests ? (
        <>
          <section className="space-y-3">
            <h3 className={heading}>Needs your decision ({pending.length})</h3>
            {pending.length ? list(pending) : <p className="text-sm text-white/75">Nothing waiting. We’ll send you a notification and an email when a customer asks for a change.</p>}
          </section>
          {waiting.length ? <section className="space-y-3"><h3 className={heading}>Waiting for the customer ({waiting.length})</h3>{list(waiting)}</section> : null}
          {closed.length ? <section className="space-y-3"><h3 className={heading}>Finished</h3>{list(closed)}</section> : null}
        </>
      ) : null}
    </div>
  );
}

function DiffTable({ rows }: { rows: ChangeDiff[] }) {
  return (
    <ul className="divide-y divide-white/10">
      {rows.map((d) => (
        <li key={d.field} className="grid gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0 sm:grid-cols-[9rem_1fr_1fr]">
          <span className="text-sm font-semibold text-white/75">{d.label}</span>
          {d.field === "otherRequirements" ? (
            <span className="break-words text-sm font-semibold text-white sm:col-span-2">{d.newValue}</span>
          ) : (
            <>
              <span className="break-words text-sm text-white/75"><span className="sr-only">Now: </span>{d.oldValue}</span>
              <span className="break-words text-sm font-bold text-white"><mark className="rounded bg-amber-300 box-decoration-clone px-1.5 py-0.5 text-navy">{d.newValue}</mark></span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 text-sm">
      <dt className="text-white/75">{name}</dt>
      <dd className="text-right font-semibold text-white">{children}</dd>
    </div>
  );
}

const chip = (r: OwnerChangeRequest) =>
  r.status === "pending" ? "bg-amber-300 text-navy" : r.status === "finalised" ? "bg-emerald text-navy" : "bg-white/15 text-white";

function ChangeCard({ ownerKey, request: initial, open, onToggle, onDone, onStale }: {
  ownerKey: string;
  request: OwnerChangeRequest;
  open: boolean;
  onToggle: (open: boolean) => void;
  onDone: (message: string) => void;
  onStale: () => void;
}) {
  const [request, setRequest] = useState(initial);
  useEffect(() => setRequest(initial), [initial]);
  const [mode, setMode] = useState<"view" | "approve" | "propose" | "reject">("view");
  const o = request.original;
  const ref = request.customerReference || request.paymentReference;
  const canDecide = request.status === "pending" || request.status === "alternative_proposed";
  const canReject = canDecide || request.status === "awaiting_payment";

  const finished = (reply: OwnerChangeReply, message: string) => {
    setRequest(reply.request);
    setMode("view");
    onDone(reply.customerEmailSent === false ? `${message} The email to the customer didn’t send, so please message them.` : message);
  };

  return (
    <article className="overflow-hidden rounded-2xl border border-white/15 bg-white/[0.04]" data-change-status={request.status}>
      <button type="button" aria-expanded={open} onClick={() => onToggle(!open)} className="block w-full p-4 text-left">
        <span className="flex flex-wrap items-center gap-2">
          <span className={`rounded-full px-3 py-1 text-xs font-bold ${chip(request)}`}>{request.statusLabel}</span>
          <span className="text-sm font-semibold tracking-wide text-emerald">{ref}</span>
        </span>
        <span className="mt-2 block text-base font-bold text-white">{request.customerName}</span>
        <span className="mt-0.5 block text-sm text-white/75">{request.requestedDiffs.map((d) => d.label).join(", ")} · asked {formatUkInstant(request.submittedAt, { withZoneLabel: false })}</span>
      </button>

      {open ? (
        <div className="space-y-4 border-t border-white/10 p-4">
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <a className="inline-flex min-h-11 items-center break-all text-emerald underline" href={`mailto:${request.customerEmail}`}>{request.customerEmail}</a>
            {request.customerMobile ? <a className="inline-flex min-h-11 items-center text-emerald underline" href={`tel:${request.customerMobile.replace(/[^\d+]/g, "")}`}>{request.customerMobile}</a> : null}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className={box}>
              <h4 className={`${heading} mb-3`}>Original booking</h4>
              <dl className="space-y-2.5 text-sm">
                {[
                  ["Pickup", request.pickupWhen],
                  ["From", o.pickupLabel],
                  ["To", o.dropoffLabel],
                  ...(request.returnWhen ? [["Return", request.returnWhen]] : []),
                  ["Party", `${o.passengers} passenger${o.passengers === 1 ? "" : "s"}, ${o.suitcases} suitcase${o.suitcases === 1 ? "" : "s"}${o.childSeats ? `, ${o.childSeats} child seat${o.childSeats === 1 ? "" : "s"}` : ""}`],
                  ["Vehicle", o.vehicle || "Not given"],
                  ...(o.flightNumber ? [["Flight", o.flightNumber]] : []),
                  ...(o.returnFlightNumber ? [["Return flight", o.returnFlightNumber]] : []),
                ].map(([name, value]) => (
                  <div key={name} className="grid grid-cols-[5rem_1fr] gap-3">
                    <dt className="text-white/75">{name}</dt>
                    <dd className="break-words font-semibold text-white">{value}</dd>
                  </div>
                ))}
              </dl>
            </section>
            <section className={box}>
              <h4 className={`${heading} mb-3`}>What they want to change</h4>
              <DiffTable rows={request.requestedDiffs} />
            </section>
          </div>

          {request.offer && request.offerDiffs.length ? (
            <section className={box}>
              <h4 className={`${heading} mb-3`}>{request.status === "alternative_proposed" || request.status === "declined" ? "Your alternative" : "What you agreed"}</h4>
              <DiffTable rows={request.offerDiffs} />
              <dl className="mt-3 space-y-1.5 border-t border-white/10 pt-3">
                <Row name="Agreed fare">{money(request.offer.newFare)}</Row>
                {request.offer.additionalPayment > 0 ? <Row name={request.payment?.paidAt ? "Extra paid" : "Extra to pay"}>{money(request.offer.additionalPayment)}</Row> : null}
                {request.offer.balanceReduction ? <Row name="Off their unpaid balance">{money(request.offer.balanceReduction)}</Row> : null}
                {request.offer.refundAuthorised > 0 ? <Row name="Refund authorised">{money(request.offer.refundAuthorised)}</Row> : null}
              </dl>
              {request.status === "finalised" && request.offer.refundAuthorised > 0 ? <p className="mt-2 text-sm font-semibold text-white">The refund isn’t sent automatically. Send it from this booking’s refund button.</p> : null}
            </section>
          ) : null}

          {request.bookingChangedSince.length && request.active ? (
            <p className="rounded-xl border border-amber-300/50 bg-amber-500/10 px-4 py-3 text-sm text-white">
              This booking has been edited since they asked ({request.bookingChangedSince.map((d) => d.label.toLowerCase()).join(", ")}). Their change will go on top of the booking as it is now.
            </p>
          ) : null}

          {request.active && request.cancellation ? (
            <p className="rounded-xl border border-amber-300/50 bg-amber-500/10 px-4 py-3 text-sm text-white" data-cancellation-standing>
              {request.cancellation.nonRefundable
                ? `This booking is non-refundable. Its cancellation deadline was ${request.cancellation.deadlineLabel}. Approving a change won’t make it refundable again.`
                : request.cancellation.needsReview
                  ? "If they cancel, the refund needs your decision: this booking was moved before the current terms, or its history is incomplete. Approving a change won’t settle that."
                  : `Their cancellation deadline is ${request.cancellation.deadlineLabel}. Approving a change won’t extend it.`}
            </p>
          ) : null}

          {mode === "view" ? (
            <>
              {request.active ? <Assessment pricing={request.pricing} conflicts={request.conflicts} /> : null}
              {request.rejectionReason ? <p className="text-sm text-white/85">You told them: {request.rejectionReason}</p> : null}
              {request.active ? <p className="text-sm text-white/85">{request.status === "pending" ? "Expires at their pickup time" : "Expires"}: {formatUkInstant(request.expiresAt)}. The original booking stands until then.</p> : null}
              <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                {canDecide ? <button type="button" className={primary} onClick={() => setMode("approve")}>Approve Request</button> : null}
                {canDecide ? <button type="button" className={secondary} onClick={() => setMode("propose")}>Amend and Propose Alternative</button> : null}
                {canReject ? <button type="button" className={danger} style={dangerColours} onClick={() => setMode("reject")}>Reject Request</button> : null}
                {request.whatsAppUrl ? <a className={secondary} href={request.whatsAppUrl} target="_blank" rel="noopener noreferrer">Contact Customer via WhatsApp</a> : null}
              </div>
            </>
          ) : mode === "reject" ? (
            <RejectForm ownerKey={ownerKey} request={request} onCancel={() => setMode("view")} onDone={(reply) => finished(reply, `${ref}: request rejected. The original booking is unchanged.`)} onStale={onStale} />
          ) : (
            <DecisionForm
              key={mode}
              ownerKey={ownerKey}
              request={request}
              mode={mode}
              onCancel={() => setMode("view")}
              onDone={(reply) =>
                finished(
                  reply,
                  mode === "propose"
                    ? `${ref}: alternative sent. Nothing changes unless they accept.`
                    : reply.request.status === "awaiting_payment"
                      ? `${ref}: approved. The customer has been asked to pay ${money(reply.request.offer?.additionalPayment ?? 0)}; the booking changes once it’s paid.`
                      : `${ref}: approved. The booking is updated and the customer’s updated confirmation is on its way.`,
                )
              }
              onStale={onStale}
            />
          )}

          <details className="text-sm">
            <summary className="min-h-11 cursor-pointer py-2.5 font-semibold text-white/85">History ({request.audit.length})</summary>
            <ol className="space-y-3 pt-2">
              {request.audit.map((a, i) => (
                <li key={`${a.at}-${i}`}>
                  <p className="font-semibold text-white">{a.action}</p>
                  {a.detail ? <p className="break-words text-white/75">{a.detail}</p> : null}
                  <p className="text-xs text-white/65">{a.by === "Owner" ? "You" : a.by} · {formatUkInstant(a.at)}</p>
                </li>
              ))}
            </ol>
          </details>
        </div>
      ) : null}
    </article>
  );
}

/** Fare and diary, as last worked out. */
function Assessment({ pricing, conflicts }: { pricing: BookingChangePricing | null; conflicts: BookingChangeConflicts }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section className={box}>
        <h4 className={`${heading} mb-3`}>Fare</h4>
        {pricing ? (
          <dl className="space-y-1.5">
            <Row name="Original fare">{money(pricing.previousFare)}</Row>
            <Row name="Recalculated fare">{pricing.ok ? money(pricing.recalculatedFare) : "Set it yourself"}</Row>
            {pricing.ok && pricing.difference > 0 ? <Row name="Additional payment"><span className="rounded bg-amber-300 px-1.5 py-0.5 text-navy">{money(pricing.difference)}</span></Row> : null}
            {pricing.ok && pricing.balanceReduction ? <Row name="Off their unpaid balance"><span className="rounded bg-amber-300 px-1.5 py-0.5 text-navy">{money(pricing.balanceReduction)}</span></Row> : null}
            {pricing.ok && pricing.difference < 0 && (pricing.potentialRefund > 0 || !pricing.balanceReduction) ? <Row name="Potential refund"><span className="rounded bg-amber-300 px-1.5 py-0.5 text-navy">{money(pricing.potentialRefund)}</span></Row> : null}
            {pricing.ok && pricing.difference === 0 ? <Row name="Difference">None</Row> : null}
          </dl>
        ) : <p className="text-sm text-white/75">Not worked out yet.</p>}
        {pricing?.message ? <p className="mt-2 text-sm font-semibold text-white">{pricing.message}</p> : null}
        {pricing?.note ? <p className="mt-2 text-sm text-white/75">{pricing.note}</p> : null}
      </section>
      <section className={`rounded-xl border p-4 ${conflicts.items.length || !conflicts.checked ? "border-amber-300/60 bg-amber-500/10" : "border-white/10 bg-white/[0.04]"}`}>
        <h4 className={`${heading} mb-3`}>Your diary at the new time</h4>
        {!conflicts.checked ? (
          <p className="text-sm text-white">This couldn’t be checked. Look at your calendar before you approve.</p>
        ) : conflicts.items.length ? (
          <ul className="space-y-2 text-sm text-white">
            {conflicts.items.map((c, i) => (
              <li key={i}><span className="font-bold">Clashes with {c.reference}</span><br />{formatUkInstant(c.from, { withZoneLabel: false })} to {formatUkInstant(c.to, { withZoneLabel: false })}{c.leg === "return" ? " (their return journey)" : ""}</li>
            ))}
          </ul>
        ) : <p className="text-sm text-white">Free. No clashes found.</p>}
      </section>
    </div>
  );
}

function RejectForm({ ownerKey, request, onCancel, onDone, onStale }: { ownerKey: string; request: OwnerChangeRequest; onCancel: () => void; onDone: (r: OwnerChangeReply) => void; onStale: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className={`${box} space-y-4`}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          const reply = await ownerChanges.reject(ownerKey, request.id, request.version, reason);
          if (reply.error) {
            setError(reply.error);
            onStale();
          } else onDone(reply);
        } catch (err) {
          setError(err instanceof Error ? err.message : "That didn’t go through.");
        } finally {
          setBusy(false);
        }
      }}
    >
      <div>
        <h4 className={heading}>Reject this request</h4>
        <p className="mt-1 text-sm text-white/75">We’ll email the customer that their original booking stays confirmed.</p>
      </div>
      <label className="block text-sm text-white/85">
        Reason for the customer (optional)
        <textarea className={`${field} mt-1.5`} rows={3} maxLength={400} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {error ? <p role="alert" className={errorBox} style={errorColours}>{error}</p> : null}
      <div className="flex flex-col gap-3 sm:flex-row">
        <button type="submit" disabled={busy} className={danger} style={dangerColours}>{busy ? "Rejecting…" : "Reject and tell the customer"}</button>
        <button type="button" disabled={busy} onClick={onCancel} className={secondary}>Back</button>
      </div>
    </form>
  );
}

/** Approve as asked, or offer something else. Both end with a fare the owner has chosen himself. */
function DecisionForm({ ownerKey, request, mode, onCancel, onDone, onStale }: {
  ownerKey: string;
  request: OwnerChangeRequest;
  mode: "approve" | "propose";
  onCancel: () => void;
  onDone: (r: OwnerChangeReply) => void;
  onStale: () => void;
}) {
  const journey = request.currentJourney;
  const [form, setForm] = useState<ChangeForm>(() => changeFormFrom(journey, request.offer?.changes ?? request.requested));
  const [checked, setChecked] = useState<{ pricing: BookingChangePricing; conflicts: BookingChangeConflicts; diffs: ChangeDiff[]; changes?: BookingChangeFields } | null>(null);
  const [fare, setFare] = useState<OwnerFareChoice["mode"]>("recalculated");
  const [custom, setCustom] = useState("");
  const [refund, setRefund] = useState(false);
  const [clashOk, setClashOk] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const take = useCallback((pricing: BookingChangePricing) => {
    // A cheaper journey keeps the agreed fare unless the owner decides otherwise.
    setFare(!pricing.ok || pricing.difference <= 0 ? "keep" : "recalculated");
    setRefund(false);
    setClashOk(false);
  }, []);

  const check = useCallback(async (changes?: BookingChangeFields) => {
    setBusy(true);
    setError("");
    try {
      const result = await ownerChanges.preview(ownerKey, request.id, changes);
      if (result.error) throw new Error(result.error);
      setChecked({ ...result, changes });
      take(result.pricing);
    } catch (err) {
      setChecked(null);
      setError(err instanceof Error ? err.message : "Couldn’t check this just now.");
    } finally {
      setBusy(false);
    }
  }, [ownerKey, request.id, take]);

  // Approving: the fare and diary are worked out afresh, not taken from when the customer asked.
  useEffect(() => {
    if (mode === "approve") void check();
  }, [mode, check]);

  const pricing = checked?.pricing;
  const chosen = !pricing ? null : fare === "keep" ? pricing.previousFare : fare === "custom" ? Number(custom) || 0 : pricing.recalculatedFare;
  const difference = pricing && chosen !== null ? Math.round((chosen - pricing.previousFare) * 100) / 100 : 0;
  // A deposit booking still owes a balance: a lower fare comes off that first (the server works out the same).
  const offBalance = Math.min(Math.max(0, -difference), pricing?.outstandingBalance ?? 0);
  const refundDue = Math.round((Math.max(0, -difference) - offBalance) * 100) / 100;
  const clash = Boolean(checked && (checked.conflicts.items.length || !checked.conflicts.checked));
  const readyToSend = Boolean(checked) && !busy && (!clash || clashOk) && (difference >= 0 || refund) && (fare !== "custom" || Number(custom) > 0);

  async function send() {
    if (!checked) return;
    setBusy(true);
    setError("");
    const decision = {
      id: request.id,
      version: request.version,
      fare: fare === "custom" ? { mode: fare, amount: Number(custom) } : { mode: fare },
      authoriseRefund: refund,
      acceptConflict: clashOk,
      seenFare: checked.pricing.ok ? checked.pricing.recalculatedFare : null,
      ...(mode === "propose" ? { note, changes: checked.changes } : {}),
    };
    try {
      const reply = await (mode === "propose" ? ownerChanges.propose : ownerChanges.approve)(ownerKey, decision);
      if (!reply.error) return onDone(reply);
      setError(reply.error);
      if (reply.pricing && reply.conflicts) {
        setChecked({ ...checked, pricing: reply.pricing, conflicts: reply.conflicts });
        take(reply.pricing);
      } else onStale();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That didn’t go through.");
    } finally {
      setBusy(false);
    }
  }

  const option = (value: OwnerFareChoice["mode"], text: string, detail: string) => (
    <label className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 ${fare === value ? "border-emerald bg-emerald/10" : "border-white/20"}`}>
      <input type="radio" name={`fare-${request.id}`} checked={fare === value} onChange={() => { setFare(value); setRefund(false); }} className="h-5 w-5 accent-emerald" />
      <span className="min-w-0 flex-1 text-sm font-semibold text-white">{text}</span>
      <span className="text-sm font-bold text-white">{detail}</span>
    </label>
  );
  const tick = (value: boolean, set: (v: boolean) => void, text: string) => (
    <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-xl border border-amber-300/60 bg-amber-500/10 px-4 py-3 text-sm font-semibold text-white">
      <input type="checkbox" checked={value} onChange={(e) => set(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-emerald" />
      {text}
    </label>
  );

  return (
    <div className="space-y-4 rounded-xl border border-emerald/40 p-4">
      <div>
        <h4 className={heading}>{mode === "approve" ? "Approve this request" : "Offer an alternative"}</h4>
        <p className="mt-1 text-sm text-white/75">
          {mode === "approve" ? "The fare and your diary are checked again now." : "Set what you can do, then check the fare. The customer must accept before anything changes."}
        </p>
      </div>

      {mode === "propose" ? (
        <div className="space-y-4">
          <BookingChangeFieldsEditor
            idPrefix={`propose-${request.id}`}
            form={form}
            onChange={(update) => {
              setForm(update);
              setChecked(null);
            }}
            returnJourney={journey.returnJourney}
            showFlight
            showMobile={false}
            dark
            notesLabel="Other arrangements to add to the booking"
          />
          {!checked ? (
            <button
              type="button"
              disabled={busy}
              className={secondary}
              onClick={() => {
                if (!form.pickupChosen || !form.dropoffChosen) return setError("Choose the addresses from the suggestions.");
                void check(changeFormPayload(form, journey.returnJourney));
              }}
            >
              {busy ? "Checking…" : "Check fare and diary"}
            </button>
          ) : null}
        </div>
      ) : null}
      {mode === "approve" && busy && !checked ? <p className="text-sm text-white/75">Checking the fare and your diary…</p> : null}

      {checked && pricing ? (
        <>
          <Assessment pricing={pricing} conflicts={checked.conflicts} />
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-bold text-white">Fare to agree</legend>
            {pricing.ok && pricing.difference !== 0 ? option("recalculated", "Recalculated fare", money(pricing.recalculatedFare)) : null}
            {option("keep", "Keep the original fare", money(pricing.previousFare))}
            {option("custom", "Set my own fare", fare === "custom" && Number(custom) > 0 ? money(Number(custom)) : "")}
            {fare === "custom" ? (
              <label className="block text-sm text-white/85">
                New total fare (£)
                <input className={`${field} mt-1.5`} inputMode="decimal" value={custom} onChange={(e) => { setCustom(e.target.value.replace(/[^\d.]/g, "")); setRefund(false); }} />
              </label>
            ) : null}
          </fieldset>
          <p className="text-sm font-semibold text-white" role="status">
            {fare === "custom" && !(Number(custom) > 0)
              ? "Enter the new total fare."
              : difference > 0
                ? `The customer will be asked to pay ${money(difference)} extra. The booking changes only once it’s paid.`
                : difference < 0
                  ? `This is ${money(-difference)} less than the original fare.`
                  : "Nothing extra to pay and no refund."}
          </p>
          {difference < 0
            ? tick(
                refund,
                setRefund,
                [
                  offBalance > 0 ? `I agree to take ${money(offBalance)} off their unpaid balance.` : "",
                  refundDue > 0 ? `I authorise a refund of ${money(refundDue)}. I’ll send it from the booking’s refund button.` : "",
                ].filter(Boolean).join(" "),
              )
            : null}
          {clash ? tick(clashOk, setClashOk, checked.conflicts.checked ? "I’ve seen the clash in my diary and want to go ahead." : "I’ve checked my calendar myself and want to go ahead.") : null}
          {mode === "propose" ? (
            <label className="block text-sm text-white/85">
              Message to the customer (optional)
              <textarea className={`${field} mt-1.5`} rows={3} maxLength={600} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
          ) : null}
        </>
      ) : null}

      {error ? <p role="alert" className={errorBox} style={errorColours}>{error}</p> : null}
      <div className="flex flex-col gap-3 sm:flex-row">
        {checked ? (
          <button type="button" disabled={!readyToSend} onClick={() => void send()} className={primary}>
            {busy ? "One moment…" : mode === "propose" ? "Send alternative to the customer" : difference > 0 ? `Approve and request ${money(difference)}` : "Approve and update the booking"}
          </button>
        ) : null}
        <button type="button" disabled={busy} onClick={onCancel} className={secondary}>Back</button>
      </div>
    </div>
  );
}
