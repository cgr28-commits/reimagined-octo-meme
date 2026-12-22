"use client";

import { useEffect, useRef, useState } from "react";
import { SITE } from "@/lib/data";
import { teamWhatsAppChatUrl } from "@/lib/contact-card";
import BookingChangeFieldsEditor, { changeFormFrom, changeFormPayload, type ChangeForm } from "@/components/BookingChangeFieldsEditor";
import QuoteNavLink from "@/components/QuoteNavLink";
import {
  abandonPendingAmendment,
  loadBookingAfterAmendmentReturn,
  lookupBookingForAmendment,
  type ManageBookingSummary,
} from "@/lib/booking-amendment-api";
import { ChangeRequestError, customerChanges, type ChangeDiff, type CustomerChangeRequest } from "@/lib/booking-change-api";
import { bookingChangeDiffs, movesThePickup, needsDirectContactLate, parseBookingChange, type BookingChangeFields, type BookingChangeJourney } from "../../../shared/booking-change";
import { formatUkDateTime, formatUkInstant } from "../../../shared/uk-time";
import { confirmPaidBooking } from "@/lib/create-payment";

const fieldClass =
  "quote-text-input min-h-12 w-full rounded-xl border border-white/15 bg-navy px-3 text-base text-white placeholder:text-white/35";
const primary = "manage-booking-cta min-h-12 w-full rounded-xl bg-emerald px-4 py-3.5 text-sm font-bold text-navy disabled:opacity-70";
const secondary = "inline-flex min-h-12 w-full items-center justify-center rounded-xl border border-white/20 px-4 py-3 text-sm font-semibold text-white disabled:opacity-70";
const card = "space-y-3 rounded-2xl border border-white/10 bg-navy-dark/70 p-5";

const AMEND_RETURN_STORAGE_KEY = "matni.amendReturn";

type Step = "view" | "edit" | "review";

function journeyOf(b: ManageBookingSummary): BookingChangeJourney {
  return {
    tripDate: b.tripDate || "",
    tripTime: (b.tripTime || "").slice(0, 5),
    pickupLabel: b.pickupLabel || "",
    dropoffLabel: b.dropoffLabel || "",
    returnJourney: Boolean(b.returnJourney),
    returnDate: b.returnDate || "",
    returnTime: (b.returnTime || "").slice(0, 5),
    passengers: b.passengers ?? 1,
    suitcases: b.suitcases ?? 0,
    childSeats: b.childSeats ?? 0,
    childSeatNotes: b.childSeatNotes || "",
    flightNumber: b.flightNumber || "",
    returnFlightNumber: b.returnFlightNumber || "",
    mobileNumber: b.mobileNumber || "",
    vehicle: "",
    notes: "",
  };
}

function Changes({ rows, to = "Requested" }: { rows: ChangeDiff[]; to?: string }) {
  return (
    <ul className="space-y-3">
      {rows.map((d) => (
        <li key={d.field} className="border-b border-white/10 pb-3 text-sm last:border-0 last:pb-0">
          <p className="font-semibold text-white/75">{d.label}</p>
          {d.field !== "otherRequirements" ? <p className="mt-0.5 break-words text-white/60">{to === "Changed to" ? "Was" : "Now"}: {d.oldValue}</p> : null}
          <p className="mt-0.5 break-words font-semibold text-white">{d.field === "otherRequirements" ? d.newValue : `${to}: ${d.newValue}`}</p>
        </li>
      ))}
    </ul>
  );
}

export default function ManageBookingClient() {
  const [paymentReference, setPaymentReference] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [manageToken, setManageToken] = useState("");
  const [booking, setBooking] = useState<ManageBookingSummary | null>(null);
  const [request, setRequest] = useState<CustomerChangeRequest | null>(null);
  const [step, setStep] = useState<Step>("view");
  const [form, setForm] = useState<ChangeForm>(() => changeFormFrom({}));
  const [changes, setChanges] = useState<BookingChangeFields>({});
  const [busy, setBusy] = useState(false);
  const [autoLoading, setAutoLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [contactGate, setContactGate] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);

  const reference = booking?.customerReference || booking?.paymentReference || paymentReference;
  const whatsappUrl = teamWhatsAppChatUrl(`Hi, I’d like to change booking ${reference}.`);
  const key = {
    token: manageToken || undefined,
    paymentReference: booking?.paymentReference,
    customerEmail: (booking?.customerEmail || customerEmail).trim(),
  };

  function go(next: Step) {
    setStep(next);
    setError("");
    window.setTimeout(() => topRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 0);
  }

  function applyBooking(found: ManageBookingSummary) {
    setBooking(found);
    setRequest(found.changeRequest ?? null);
    setPaymentReference(found.customerReference || found.paymentReference);
    if (found.customerEmail) setCustomerEmail(found.customerEmail);
    setContactGate(false);
    setStep("view");
  }

  /** Runs one action at a time and shows what went wrong without losing what was typed. */
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      if (err instanceof ChangeRequestError) {
        if (err.changeRequest) {
          setRequest(err.changeRequest);
          setStep("view");
        }
        if (err.reason === "within_24_hours") setContactGate(true);
      }
      setError(err instanceof Error ? err.message : "Something went wrong. Your booking has not been changed.");
    } finally {
      setBusy(false);
    }
  }

  // Auto-load via secure email token.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("amendment") === "return") return;
    const token = (params.get("token") || "").trim();
    if (!token) return;
    let cancelled = false;
    (async () => {
      setAutoLoading(true);
      try {
        setManageToken(token);
        const found = await lookupBookingForAmendment({ token });
        if (cancelled) return;
        applyBooking(found);
        const url = new URL(window.location.href);
        url.searchParams.delete("token");
        window.history.replaceState({}, "", url.pathname + (url.search || ""));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "This manage booking link is invalid or has expired.");
      } finally {
        if (!cancelled) setAutoLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Back from the secure payment page: confirm the payment, then show the booking as it now stands.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("amendment") !== "return") return;
    const checkoutId = params.get("checkout_id") || params.get("id") || params.get("checkoutId") || "";
    if (!checkoutId) return;
    let cancelled = false;
    (async () => {
      setAutoLoading(true);
      try {
        const stored = (() => {
          try {
            return JSON.parse(sessionStorage.getItem(AMEND_RETURN_STORAGE_KEY) || "{}") as { paymentReference?: string; customerEmail?: string; token?: string };
          } catch {
            return {};
          }
        })();
        if (stored.token) setManageToken(stored.token);
        await confirmPaidBooking(checkoutId);
        const returned = await loadBookingAfterAmendmentReturn({ checkoutId }).catch(() => null);
        const found = returned?.booking ?? (stored.token || (stored.paymentReference && stored.customerEmail) ? await lookupBookingForAmendment(stored) : null);
        if (cancelled) return;
        if (found) applyBooking(found);
        setNotice(
          returned?.amendmentCommitted
            ? `Payment received. Your change is confirmed and we’ve sent your updated confirmation to ${found?.customerEmail || "your email address"}.`
            : "Payment received. We’re confirming your change now. Please check back in a few minutes, or contact us if it hasn’t updated.",
        );
        try {
          sessionStorage.removeItem(AMEND_RETURN_STORAGE_KEY);
        } catch {
          // Storage unavailable: nothing to clear.
        }
        const url = new URL(window.location.href);
        for (const name of ["amendment", "checkout_id", "id", "checkoutId", "ref"]) url.searchParams.delete(name);
        window.history.replaceState({}, "", url.pathname + url.search);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "We couldn’t confirm the payment yet. If you were charged, your booking will update shortly.");
      } finally {
        if (!cancelled) setAutoLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function lookup(event: React.FormEvent) {
    event.preventDefault();
    void run(async () => {
      applyBooking(await lookupBookingForAmendment({ paymentReference: paymentReference.trim(), customerEmail: customerEmail.trim() }));
    });
  }

  function startRequest() {
    if (!booking) return;
    setForm(changeFormFrom(journeyOf(booking)));
    setNotice("");
    go("edit");
  }

  function review(event: React.FormEvent) {
    event.preventDefault();
    if (!booking) return;
    if (!form.pickupChosen || !form.dropoffChosen) {
      setError("Please choose the pickup address and destination from the suggestions.");
      return;
    }
    const parsed = parseBookingChange(changeFormPayload(form, Boolean(booking.returnJourney)), journeyOf(booking));
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    if (journeyLocked && needsDirectContactLate(journeyOf(booking), parsed.changes)) {
      setError("For a flight delay, choose a later pickup time on the same day. For anything else, please message us on WhatsApp.");
      return;
    }
    setChanges(parsed.changes);
    go("review");
  }

  const submit = () =>
    run(async () => {
      const result = await customerChanges.submit(key, changes, movesThePickup(changes));
      setRequest(result.changeRequest);
      go("view");
    });
  const withdraw = () =>
    run(async () => {
      if (!request) return;
      setRequest((await customerChanges.withdraw(key, request.id)).changeRequest);
    });
  const respond = (accept: boolean) =>
    run(async () => {
      if (!request) return;
      const result = await customerChanges.respond(key, request.id, request.version, accept);
      setRequest(result.changeRequest);
      if (result.changeRequest.status === "finalised") {
        const found = await lookupBookingForAmendment(manageToken ? { token: manageToken } : key).catch(() => null);
        if (found) applyBooking({ ...found, changeRequest: result.changeRequest });
      }
    });
  const pay = () =>
    run(async () => {
      if (!request) return;
      const { paymentUrl } = await customerChanges.pay(key, request.id);
      try {
        sessionStorage.setItem(AMEND_RETURN_STORAGE_KEY, JSON.stringify(key));
      } catch {
        // Storage unavailable: the booking is found again from the payment itself.
      }
      window.location.href = paymentUrl;
    });

  const showFlight = Boolean(booking?.isAirportTrip || booking?.flightNumber || /airport/i.test(`${booking?.pickupLabel} ${booking?.dropoffLabel}`));
  const journeyLocked = Boolean(booking?.within24HoursOfPickup);
  const cancellation = booking?.cancellation;
  const legacyPayment = booking?.pendingAmendment?.status === "awaiting_payment" ? booking.pendingAmendment : null;

  return (
    <div ref={topRef} className="mx-auto w-full max-w-lg scroll-mt-4 space-y-4 pb-28 sm:pb-8">
      {!booking ? (
        <form onSubmit={lookup} className={card}>
          <p className="text-sm text-white/70">
            Enter the booking reference shown on your confirmation, along with the email address used when booking.
          </p>
          {autoLoading ? <p className="text-sm text-emerald" role="status">Opening your booking…</p> : null}
          <div>
            <label htmlFor="manage-booking-reference" className="mb-1.5 block text-sm text-white/75">Booking reference</label>
            <input
              id="manage-booking-reference"
              name="bookingReference"
              className={fieldClass}
              value={paymentReference}
              onChange={(e) => setPaymentReference(e.target.value)}
              required
              autoComplete="off"
              placeholder="e.g. MAT-0101"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "manage-booking-error" : undefined}
            />
          </div>
          <div>
            <label htmlFor="manage-booking-email" className="mb-1.5 block text-sm text-white/75">Email on the booking</label>
            <input
              id="manage-booking-email"
              name="email"
              type="email"
              className={fieldClass}
              value={customerEmail}
              onChange={(e) => setCustomerEmail(e.target.value)}
              required
              autoComplete="email"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "manage-booking-error" : undefined}
            />
          </div>
          <button type="submit" disabled={busy || autoLoading} className={primary}>{busy ? "Looking up…" : "Find booking"}</button>
        </form>
      ) : null}

      {notice ? (
        <p className="rounded-xl border border-emerald/40 bg-emerald/10 px-4 py-3 text-sm text-white" role="status">{notice}</p>
      ) : null}

      {booking && request && step === "view" ? (
        <section className={`${card} ${request.active ? "border-emerald/40" : ""}`} aria-labelledby="change-request-heading" data-change-request-status={request.status}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="change-request-heading" className="text-lg font-semibold text-white">Your change request</h2>
            <span className={`rounded-full px-3 py-1 text-xs font-bold ${request.active ? "bg-amber-300 text-navy" : request.status === "finalised" ? "bg-emerald text-navy" : "bg-white/15 text-white"}`}>
              {request.statusLabel}
            </span>
          </div>
          <p className="text-sm leading-relaxed text-white/85">{request.message}</p>
          {request.status === "pending" && request.expiresLabel ? (
            <p className="text-sm text-white/85">If it isn’t approved by your confirmed pickup time, {request.expiresLabel}, it expires and your original booking stands.</p>
          ) : null}
          {request.offer ? (
            <div className="space-y-3 rounded-xl border border-white/15 bg-navy/50 p-4">
              <p className="text-sm font-semibold text-white">{request.status === "alternative_proposed" ? "What we can offer" : "Agreed change"}</p>
              <Changes rows={request.offer.changes} to={request.status === "finalised" ? "Changed to" : "New"} />
              {request.offer.note ? <p className="text-sm text-white/85">{request.offer.note}</p> : null}
              <dl className="space-y-1.5 border-t border-white/10 pt-3 text-sm text-white/80">
                <div className="flex justify-between gap-3"><dt>New fare</dt><dd className="font-semibold text-white">{request.offer.newFareLabel}</dd></div>
                {request.offer.additionalPayment > 0 ? (
                  <div className="flex justify-between gap-3"><dt>{request.status === "finalised" ? "Extra paid" : "Extra to pay"}</dt><dd className="font-semibold text-white">{request.offer.additionalPaymentLabel}</dd></div>
                ) : request.offer.refundLabel || request.offer.balanceReductionLabel ? (
                  <>
                    {request.offer.balanceReductionLabel ? <div className="flex justify-between gap-3"><dt>Off your remaining balance</dt><dd className="font-semibold text-white">{request.offer.balanceReductionLabel}</dd></div> : null}
                    {request.offer.refundLabel ? <div className="flex justify-between gap-3"><dt>Refund</dt><dd className="font-semibold text-white">{request.offer.refundLabel}</dd></div> : null}
                  </>
                ) : (
                  <div className="flex justify-between gap-3"><dt>Extra to pay</dt><dd className="font-semibold text-white">Nothing</dd></div>
                )}
              </dl>
            </div>
          ) : (
            <Changes rows={request.requested} />
          )}
          <p className="text-xs text-white/60">Sent {formatUkInstant(request.submittedAt)}</p>

          {request.status === "alternative_proposed" ? (
            <div className="space-y-3">
              <p className="text-sm text-white/80">Please answer by {request.offer?.respondBy}.</p>
              <button type="button" disabled={busy} onClick={() => void respond(true)} className={primary}>
                {busy ? "One moment…" : request.offer && request.offer.additionalPayment > 0 ? "Accept and continue to payment" : "Accept these arrangements"}
              </button>
              <button type="button" disabled={busy} onClick={() => void respond(false)} className={secondary}>No thanks, keep my original booking</button>
            </div>
          ) : null}
          {request.status === "awaiting_payment" ? (
            <div className="space-y-3">
              <p className="text-sm text-white/80">Please pay by {request.offer?.respondBy} to confirm the change.</p>
              <button type="button" disabled={busy} onClick={() => void pay()} className={primary}>
                {busy ? "Opening secure payment…" : `Pay ${request.offer?.additionalPaymentLabel} and confirm`}
              </button>
            </div>
          ) : null}
          {request.status === "pending" || request.status === "awaiting_payment" ? (
            <button type="button" disabled={busy} onClick={() => void withdraw()} className={secondary}>Withdraw my request</button>
          ) : null}
        </section>
      ) : null}

      {booking ? (
        <section className={card} aria-labelledby="current-booking-heading">
          {step === "view" ? (
            <>
              <h2 id="current-booking-heading" className="text-lg font-semibold text-white">Your confirmed booking</h2>
              <p className="text-sm text-white/80">
                {booking.customerName} · <span className="font-semibold tracking-wide text-emerald">{reference}</span>
              </p>
              <dl className="space-y-3 text-sm">
                {(
                  [
                    ["Pickup", formatUkDateTime(booking.tripDate, booking.tripTime, { withZoneLabel: false })],
                    ["From", booking.pickupLabel],
                    ["To", booking.dropoffLabel],
                    ...(booking.returnJourney && booking.returnDate ? [["Return pickup", formatUkDateTime(booking.returnDate, booking.returnTime || "", { withZoneLabel: false })]] : []),
                    ["Passengers and luggage", `${booking.passengers ?? 1} passenger${booking.passengers === 1 ? "" : "s"}, ${booking.suitcases ?? 0} suitcase${booking.suitcases === 1 ? "" : "s"}${booking.childSeats ? `, ${booking.childSeats} child seat${booking.childSeats === 1 ? "" : "s"}` : ""}`],
                    ...(booking.flightNumber ? [["Flight", booking.flightNumber]] : []),
                    ...(booking.returnFlightNumber ? [["Return flight", booking.returnFlightNumber]] : []),
                    ["Paid", booking.amountPaidLabel],
                    ...(cancellation && !booking.changesClosedReason
                      ? [["Cancellation", cancellation.nonRefundable
                          ? "Non-refundable: the cancellation deadline has passed"
                          : cancellation.needsReview
                            ? "Please contact us. We’ll check the terms you booked under"
                            : `Full refund if you cancel before ${cancellation.deadlineLabel}`]]
                      : []),
                  ] as string[][]
                ).map(([name, value]) => (
                  <div key={name}>
                    <dt className="text-white/60">{name}</dt>
                    <dd className="mt-0.5 break-words font-semibold text-white">{value}</dd>
                  </div>
                ))}
              </dl>

              {legacyPayment ? (
                <div className="space-y-3 rounded-xl border border-amber-300/40 bg-amber-500/10 p-4">
                  <p className="text-sm text-white">
                    You started a change to this booking earlier and didn’t finish paying for it. Cancel it to send a new change request. Your booking is unchanged.
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(async () => applyBooking(await abandonPendingAmendment(key)))}
                    className={secondary}
                  >
                    Cancel the earlier change
                  </button>
                </div>
              ) : booking.changesClosedReason ? (
                <p className="rounded-xl bg-white/10 px-4 py-3 text-sm text-white">{booking.changesClosedReason}</p>
              ) : !request?.active ? (
                <button type="button" onClick={startRequest} className={primary}>Request a Booking Change</button>
              ) : null}
              <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className={secondary}>Contact us on WhatsApp</a>
            </>
          ) : step === "edit" ? (
            <form onSubmit={review} className="space-y-5" noValidate>
              <div>
                <h2 id="current-booking-heading" className="text-lg font-semibold text-white">Request a Booking Change</h2>
                <p className="mt-1 text-sm text-white/75">
                  Change only what you need to. We check every request ourselves, and your booking stays as it is until we approve it.
                </p>
              </div>
              {journeyLocked ? (
                <div className="space-y-3 rounded-xl border border-amber-300/40 bg-amber-500/10 p-4">
                  <p className="text-sm font-semibold text-white">{booking.within24hHeadline}</p>
                  <p className="text-sm text-white/85">{booking.within24hBody}</p>
                  <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className={secondary}>Contact us on WhatsApp</a>
                  <p className="text-sm text-white/85">You can still ask us about a flight number, a flight delay, passengers, luggage or pickup instructions below.</p>
                </div>
              ) : null}
              <BookingChangeFieldsEditor
                idPrefix="manage"
                form={form}
                onChange={setForm}
                returnJourney={Boolean(booking.returnJourney)}
                showFlight={showFlight}
                journeyLocked={journeyLocked}
                notesLabel={journeyLocked ? "Pickup instructions or other minor details" : undefined}
              />
              {error ? <p className="rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-sm text-red-100" role="alert">{error}</p> : null}
              <button type="submit" className={primary}>Review my request</button>
              <button type="button" onClick={() => go("view")} className={secondary}>Back to my booking</button>
            </form>
          ) : (
            <div className="space-y-4">
              <div>
                <h2 id="current-booking-heading" className="text-lg font-semibold text-white">Check your request</h2>
                <p className="mt-1 text-sm text-white/75">
                  We’ll check the fare and our diary, then let you know. If there is anything extra to pay, we’ll ask you before anything changes.
                </p>
              </div>
              <Changes rows={bookingChangeDiffs(journeyOf(booking), changes)} />
              {cancellation?.nonRefundable ? (
                <p className="rounded-xl border border-amber-300/40 bg-amber-500/10 px-4 py-3 text-sm text-white">
                  This booking is non-refundable. A change we approve doesn’t make it refundable again.
                </p>
              ) : movesThePickup(changes) ? (
                <p className="rounded-xl border border-amber-300/40 bg-amber-500/10 px-4 py-3 text-sm text-white" data-cancellation-terms>
                  By sending this request, you agree that moving your booking to a later time doesn’t extend your cancellation deadline
                  {cancellation?.deadlineLabel ? <>, which stays <strong>{cancellation.deadlineLabel}</strong></> : null}. If you move it to an earlier time, the deadline is 24 hours before the new pickup.
                </p>
              ) : null}
              {contactGate ? <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className={secondary}>Contact us on WhatsApp</a> : null}
              {error ? <p className="rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-sm text-red-100" role="alert">{error}</p> : null}
              <button type="button" disabled={busy} onClick={() => void submit()} className={primary}>{busy ? "Sending…" : "Send request for approval"}</button>
              <button type="button" disabled={busy} onClick={() => go("edit")} className={secondary}>Edit my request</button>
            </div>
          )}
        </section>
      ) : null}

      {error && step === "view" ? (
        <p id="manage-booking-error" className="rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-sm text-red-100" role="alert" aria-live="assertive">
          {error}
        </p>
      ) : null}

      {booking && step === "view" ? (
        <div className="space-y-2 text-center text-sm">
          <p className="text-white/70">
            Prefer email? <a href={`mailto:${SITE.email}`} className="text-emerald underline">{SITE.email}</a>
          </p>
          <button
            type="button"
            className="min-h-11 w-full text-white/70 underline"
            onClick={() => {
              setBooking(null);
              setRequest(null);
              setManageToken("");
              setPaymentReference("");
              setCustomerEmail("");
              setNotice("");
              setError("");
            }}
          >
            Look up a different booking
          </button>
          <QuoteNavLink href="/#quote" className="flex min-h-11 items-center justify-center text-emerald underline">Get a new quote</QuoteNavLink>
        </div>
      ) : null}
    </div>
  );
}
