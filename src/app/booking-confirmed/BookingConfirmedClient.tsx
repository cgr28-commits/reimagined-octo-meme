"use client";

import { readCachedCustomerProfile, requestCustomerLoginCode } from "@/lib/customer-account-api";
import Link from "next/link";
import { CHECKOUT_CANCELLATION_SUMMARY, CANCELLATION_POLICY_PATH } from "../../../shared/cancellation-policy";
import { useEffect, useState } from "react";
import { clearPaymentHandoff } from "@/lib/booking-draft-storage";
import GoogleAdsConversion from "@/components/GoogleAdsConversion";
import { saveToContactsHref } from "@/lib/contact-card";
import { SITE } from "@/lib/data";
import {
  finalizePaidBookingFromUrl,
  isPaymentReturnSearch,
  type FinalizePaidBookingResult,
} from "@/lib/finalize-paid-booking";
import { readPendingPaymentForReturn } from "@/lib/pending-payment";
import {
  formatCustomerPromoPricingLines,
  parseWebsitePromoPricingFields,
} from "../../../shared/website-promo-pricing";
import { formatAirportAccessOptionCustomerLines } from "../../../shared/express-drop-off";
import { formatGbpAmountExact } from "../../../shared/gbp";
import {
  PAYMENT_DETAILS_HEADING,
  REMAINING_BALANCE_CASH_ONLY,
  bookingTotalLabel,
  cashDueOnTheDayCopy,
  depositPaidOnlineLabel,
  isDepositCashPaymentMethod,
  paymentSummaryCashDueLabel,
} from "../../../shared/deposit-cash";

type ViewStatus = "loading" | "confirmed" | "pending" | "missing" | "error";

export default function BookingConfirmedClient() {
  const [status, setStatus] = useState<ViewStatus>("loading");
  const [summary, setSummary] = useState(
    "Please wait while we confirm your payment. This can take up to a minute. Please keep this page open and don’t pay again.",
  );
  const [amountPaid, setAmountPaid] = useState<string | undefined>();
  const [paymentReference, setPaymentReference] = useState<string | undefined>();
  const [customerReference, setCustomerReference] = useState<string | undefined>();
  const [transactionId, setTransactionId] = useState<string | undefined>();
  const [purchaseValue, setPurchaseValue] = useState<number | undefined>();
  const [purchaseCurrency, setPurchaseCurrency] = useState("GBP");
  const [purchaseBookingReference, setPurchaseBookingReference] = useState<string | undefined>();
  const [fireConversion, setFireConversion] = useState(false);
  const [customerEmail, setCustomerEmail] = useState<string | undefined>();
  const [customerPhone, setCustomerPhone] = useState<string | undefined>();
  const [contactsHref, setContactsHref] = useState("/My-Airport-Taxi-NI.vcf");
  const [promoLines, setPromoLines] = useState<string[]>([]);
  const [cashDueGbp, setCashDueGbp] = useState<number | null>(null);
  const [totalFareGbp, setTotalFareGbp] = useState<number | null>(null);
  const [depositPaidGbp, setDepositPaidGbp] = useState<number | null>(null);
  const [cardBalanceGbp, setCardBalanceGbp] = useState<number | null>(null);

  // Paid: a later visit to the quote must not restore this journey.
  useEffect(() => {
    clearPaymentHandoff();
  }, []);

  useEffect(() => {
    setContactsHref(saveToContactsHref());
  }, []);

  useEffect(() => {
    const search = window.location.search;
    const params = new URLSearchParams(search);
    const hasPaymentReturn =
      isPaymentReturnSearch(search) ||
      Boolean(params.get("return_token")) ||
      Boolean(params.get("checkout_id")) ||
      Boolean(params.get("checkoutId"));

    // Clean tracking params from the address bar once the booking is confirmed (see below), keeping a
    // stable /booking-confirmed/. Until then the payment reference stays in the address, so Refresh
    // checks the same payment again instead of losing it.

    const pending = readPendingPaymentForReturn(search);
    // `confirmedTotal` is the booking total the server confirmed. Without it, or when it differs from the
    // booking saved in this browser, no airport parking or toll row is worked out.
    const bookingLines = (confirmedTotal?: string): string[] => {
      if (!pending?.booking) return [];
      const promoFields = parseWebsitePromoPricingFields(
        pending.booking as unknown as Record<string, unknown>,
      );
      const sjFare = pending.booking.smartJourneyFare;
      const lines = formatCustomerPromoPricingLines({
        ...promoFields,
        isAirportTrip: pending.booking.isAirportTrip,
        isAirportToAirport: pending.booking.isAirportToAirport,
        airportCode: pending.booking.airportCode,
        isFromAirport: pending.booking.isFromAirport,
        returnJourney: pending.booking.returnJourney,
        termsAcceptedAt: pending.booking.termsAcceptedAt,
      }, confirmedTotal)
        .filter((line) => !line.startsWith("Amount paid:"))
        // A Smart Journey booking shows the fare the customer chose, with the normal fare beside it.
        .map((line) =>
          sjFare && line.startsWith("Journey fare:")
            ? `Smart Journey fare: ${formatGbpAmountExact(sjFare.priceGbp)} (normal fare ${formatGbpAmountExact(sjFare.normalFareGbp)}, you saved ${formatGbpAmountExact(sjFare.savingGbp)})`
            : line,
        );
      if (typeof pending.booking.childSeats === "number" && pending.booking.childSeats > 0) {
        lines.unshift(
          `Child seats: ${pending.booking.childSeats}${
            pending.booking.childSeatNotes ? ` (${pending.booking.childSeatNotes})` : ""
          }`,
        );
      }
      const accessLines = formatAirportAccessOptionCustomerLines({
        expressDropOffSelected: pending.booking.expressDropOffSelected,
        expressDropOffFee: pending.booking.expressDropOffFee,
        expressDropOffAirport:
          pending.booking.expressDropOffAirport ?? pending.booking.airportCode,
        airportCode: pending.booking.airportCode,
        fromAirport: pending.booking.isFromAirport,
        returnJourney: pending.booking.returnJourney,
        isAirportToAirport: pending.booking.isAirportToAirport,
        pickupAirportCode: pending.booking.pickupAirportCode,
        dropoffAirportCode: pending.booking.dropoffAirportCode,
        outboundExpressDropOffSelected: pending.booking.outboundExpressDropOffSelected,
        returnExpressDropOffSelected: pending.booking.returnExpressDropOffSelected,
        outboundAirportAccessOption: pending.booking.outboundAirportAccessOption,
        returnAirportAccessOption: pending.booking.returnAirportAccessOption,
        meetGreetFeeGbp: pending.booking.meetGreetFeeGbp,
        airportAccessOption: pending.booking.airportAccessOption,
        outboundAirportAccessChargeGbp: pending.booking.outboundAirportAccessChargeGbp,
        returnAirportAccessChargeGbp: pending.booking.returnAirportAccessChargeGbp,
        requestSummaryFormat: true,
      });
      return accessLines.length > 0 ? [...accessLines, ...lines] : lines;
    };
    if (pending?.booking) {
      setCustomerEmail(pending.booking.customerEmail?.trim() || undefined);
      setCustomerPhone(pending.booking.mobileNumber?.trim() || undefined);
      setPromoLines(bookingLines());
    }

    let cancelled = false;

    void (async () => {
      // Direct visits must NOT show a fake booking success. Ads destination
      // goals can still use this URL; the event tag only fires after confirm.
      if (!hasPaymentReturn) {
        if (!cancelled) {
          setStatus("missing");
          setSummary(
            `If you’ve just paid, check your email for confirmation or use the payment link in your email again. Need help? Email ${SITE.email}.`,
          );
        }
        return;
      }

      const result: FinalizePaidBookingResult = await finalizePaidBookingFromUrl(search);
      if (cancelled) return;

      setSummary(result.summary);
      setAmountPaid(result.amountPaid);
      if (pending?.booking && result.status === "confirmed") {
        const method = result.result?.paymentMethod;
        const deposit = method === "DEPOSIT_CARD_BALANCE" || isDepositCashPaymentMethod(method);
        const totalFare = result.result?.totalFare;
        setPromoLines(
          bookingLines(
            deposit ? (typeof totalFare === "number" ? formatGbpAmountExact(totalFare) : undefined) : result.amountPaid,
          ),
        );
      }
      if (typeof result.result?.meetGreetFeeGbp === "number") {
        const fee = result.result.meetGreetFeeGbp;
        setPromoLines((lines) => [
          ...(typeof fee === "number" ? [`Meet & Greet: £${fee.toFixed(2)}`] : []),
          ...lines.filter((line) => !line.includes("Meet & Greet")),
        ]);
      }
      setPaymentReference(result.paymentReference);
      setCustomerReference(result.customerReference || result.result?.customerReference);
      const purchase = result.result?.purchase;
      setTransactionId(purchase?.transactionId);
      setPurchaseValue(purchase?.value);
      setPurchaseCurrency(purchase?.currency || "GBP");
      setPurchaseBookingReference(purchase?.bookingReference);
      if (
        result.result?.paymentMethod === "DEPOSIT_CARD_BALANCE" &&
        typeof result.result?.totalFare === "number" &&
        typeof result.result?.onlineAmountPaid === "number"
      ) {
        setCardBalanceGbp(
          Math.max(0, Math.round((result.result.totalFare - result.result.onlineAmountPaid) * 100) / 100),
        );
        setTotalFareGbp(result.result.totalFare);
        setDepositPaidGbp(result.result.onlineAmountPaid);
      } else {
        setCardBalanceGbp(null);
      }
      if (isDepositCashPaymentMethod(result.result?.paymentMethod)) {
        setCashDueGbp(
          typeof result.result?.cashBalanceDue === "number" ? result.result.cashBalanceDue : null,
        );
        setTotalFareGbp(
          typeof result.result?.totalFare === "number" ? result.result.totalFare : null,
        );
        setDepositPaidGbp(
          typeof result.result?.onlineAmountPaid === "number"
            ? result.result.onlineAmountPaid
            : null,
        );
      } else if (result.result?.paymentMethod !== "DEPOSIT_CARD_BALANCE") {
        setCashDueGbp(null);
        setTotalFareGbp(null);
        setDepositPaidGbp(null);
      } else {
        setCashDueGbp(null);
      }
      if (hasPaymentReturn && result.status === "confirmed") {
        window.history.replaceState(null, "", "/booking-confirmed/");
      }
      setStatus(result.status === "confirmed" ? "confirmed" : result.status);
      if (result.status === "confirmed" && purchase) {
        setFireConversion(true);
        void import("@/lib/ad-fraud-events").then(({ recordAdFraudBehaviour }) => {
          recordAdFraudBehaviour("payment_completed");
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <GoogleAdsConversion
        fire={fireConversion}
        value={purchaseValue}
        currency={purchaseCurrency}
        transactionId={transactionId}
        bookingReference={purchaseBookingReference}
        userData={{
          email: customerEmail,
          phone: customerPhone,
        }}
      />

      <div className="rounded-2xl border border-white/10 bg-navy/70 p-6 sm:p-8">
        {status === "confirmed" ? (
          <div aria-hidden="true" className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-emerald text-3xl font-bold text-navy">
            ✓
          </div>
        ) : null}
        <p className="text-xs font-semibold uppercase tracking-wider text-emerald">{SITE.name}</p>
        <h1 className="mt-2 text-2xl font-bold text-white sm:text-3xl">
          {status === "confirmed"
            ? "Thank You for Your Booking"
            : status === "pending"
              ? "Payment processing"
              : status === "error"
                ? "Payment check"
                : status === "loading"
                  ? "Confirming your payment…"
                  : "Checking your payment"}
        </h1>
        <p
          data-confirm-status={status}
          className={`mt-4 text-sm leading-relaxed sm:text-base ${
            status === "error"
              ? "text-red-100"
              : status === "confirmed"
                ? "text-emerald-light"
                : "text-white/75"
          }`}
        >
          {summary}
        </p>
        {status === "confirmed" ? (
          <div data-booking-acknowledgement className="mt-4 space-y-2 text-sm leading-relaxed text-white/85 sm:text-base">
            <p>Your booking request has been received successfully.</p>
            <p>Your transfer is confirmed once you receive your booking confirmation email.</p>
            <p>Please check your inbox, including your spam or junk folder.</p>
          </div>
        ) : null}
        {status === "confirmed" && customerReference ? (
          <div data-confirmed-booking-number className="mt-6 rounded-xl border border-emerald/50 bg-white px-4 py-5 text-center">
            <p className="text-xs font-bold uppercase tracking-wider text-navy/70">Your booking number</p>
            <p className="mt-2 break-words text-3xl font-bold tracking-wide text-navy sm:text-4xl">
              {customerReference.trim()}
            </p>
            <p className="mt-3 text-sm leading-relaxed text-navy/75">Keep this number for any questions about your transfer.</p>
          </div>
        ) : null}
        {status === "confirmed" && !customerReference ? (
          <p className="mt-4 text-sm leading-relaxed text-white/75">Your booking number is included in your confirmation email. Please contact us if you need help finding it.</p>
        ) : null}
        {paymentReference ? (
          <p className="mt-3 break-words text-xs text-white/50">Payment reference: {paymentReference.trim()}</p>
        ) : null}
        {status === "confirmed" && cardBalanceGbp != null ? (
          <div data-card-balance-confirmed className="mt-4 rounded-2xl border border-emerald/35 bg-emerald/10 px-4 py-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-white/50">
              {PAYMENT_DETAILS_HEADING}
            </p>
            {totalFareGbp != null ? (
              <p className="mt-2 text-sm text-white/85">{bookingTotalLabel(totalFareGbp)}</p>
            ) : null}
            {depositPaidGbp != null ? (
              <p className="mt-1 text-sm text-white/85">Deposit paid today: {formatGbpAmountExact(depositPaidGbp)}</p>
            ) : null}
            <p className="mt-1 text-sm text-white/85">Balance by card: {formatGbpAmountExact(cardBalanceGbp)}</p>
            <p className="mt-3 text-sm leading-relaxed text-white">
              We&apos;ll email you a secure link to pay the balance 7 days before your journey. If it isn&apos;t paid 3 days before pickup, the booking is cancelled and your deposit refunded in full.
            </p>
          </div>
        ) : null}
        {amountPaid && cashDueGbp == null && cardBalanceGbp == null ? (
          <p className="mt-1 text-sm text-white/50">Amount paid: {amountPaid}</p>
        ) : status === "confirmed" && cashDueGbp == null ? (
          <p className="mt-1 text-sm text-white/50">
            If you requested a fixed quote, we&apos;ll email your personal price shortly.
          </p>
        ) : null}
        {status === "confirmed" && cashDueGbp != null ? (
          <div className="mt-4 rounded-2xl border border-amber-300/35 bg-amber-500/10 px-4 py-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-white/50">
              {PAYMENT_DETAILS_HEADING}
            </p>
            {totalFareGbp != null ? (
              <p className="mt-2 text-sm text-white/85">{bookingTotalLabel(totalFareGbp)}</p>
            ) : null}
            {depositPaidGbp != null ? (
              <p className="mt-1 text-sm text-white/85">{depositPaidOnlineLabel(depositPaidGbp)}</p>
            ) : amountPaid ? (
              <p className="mt-1 text-sm text-white/85">Deposit paid online: {amountPaid}</p>
            ) : null}
            <p className="mt-1 text-sm text-white/85">{paymentSummaryCashDueLabel(cashDueGbp)}</p>
            <p className="mt-3 text-sm font-semibold leading-relaxed text-white">
              {cashDueOnTheDayCopy(cashDueGbp)}
            </p>
            <p className="mt-1.5 text-sm leading-relaxed text-white/85">
              {REMAINING_BALANCE_CASH_ONLY}
            </p>
          </div>
        ) : null}
        {status === "confirmed" && promoLines.length > 0 ? (
          <ul className="mt-3 space-y-1 text-sm text-white/65">
            {promoLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {status === "confirmed" ? (
          <p className="mt-1 text-xs text-white/40">Payment method: Card</p>
        ) : null}

        {status === "confirmed" ? (
          <p className="mt-4 text-sm leading-relaxed text-white/75" data-confirmation-cancellation-policy>
            {CHECKOUT_CANCELLATION_SUMMARY}{" "}
            <Link href={CANCELLATION_POLICY_PATH} className="text-emerald underline underline-offset-2">Cancellation Policy</Link>
          </p>
        ) : null}

        <div className="mt-8 flex flex-wrap gap-3">
          <Link
            href="/"
            data-confirm-home
            className="rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy transition-colors hover:bg-emerald-light"
          >
            Back to home
          </Link>
          <a
            href={`mailto:${SITE.email}`}
            className="rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/40"
          >
            Email us
          </a>
          {(status === "pending" || status === "error" || status === "missing") && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl border border-emerald/40 px-4 py-2.5 text-sm font-semibold text-emerald transition-colors hover:border-emerald"
            >
              Refresh
            </button>
          )}
        </div>

        {status === "confirmed" ? (
          <div className="mt-8 border-t border-white/10 pt-6">
            <p className="text-xs font-semibold uppercase tracking-wider text-white/45">
              Save us for your next journey
            </p>
            <p className="mt-2 text-sm leading-relaxed text-white/65">
              Keep {SITE.name} in your contacts so we&apos;re easy to find whenever you need another
              airport transfer.
            </p>
            <a
              href={contactsHref}
              className="mt-4 inline-flex rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-emerald/50 hover:text-emerald"
            >
              Save My Airport Taxi NI to Contacts
            </a>
          </div>
        ) : null}

        {status === "confirmed" && customerEmail ? <SaveMyDetailsCard email={customerEmail} /> : null}
      </div>
    </>
  );
}

/** "Save my details for next time" — emails a sign-in code for My bookings. Optional; guests can ignore it. */
function SaveMyDetailsCard({ email }: { email: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    const profile = readCachedCustomerProfile();
    setSignedIn(Boolean(profile && profile.email.toLowerCase() === email.trim().toLowerCase()));
  }, [email]);

  if (signedIn) {
    return (
      <div className="mt-6 rounded-xl border border-emerald/30 bg-emerald/10 p-4 text-sm text-white/80">
        This booking is in{" "}
        <a href="/my-bookings/" className="font-semibold text-emerald underline-offset-2 hover:underline">
          My bookings
        </a>
        , and your details will be filled in next time.
      </div>
    );
  }

  async function save() {
    setBusy(true);
    setError("");
    try {
      await requestCustomerLoginCode(email);
      window.location.assign(`/my-bookings/?email=${encodeURIComponent(email.trim())}&sent=1`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send the code.");
      setBusy(false);
    }
  }

  return (
    <div className="mt-6 rounded-xl border border-white/15 bg-white/[0.04] p-4">
      <p className="text-sm font-semibold text-white">Save my details for next time</p>
      <p className="mt-1 text-sm leading-relaxed text-white/65">
        See all your bookings in one place and rebook in one tap. No password — we&apos;ll email a 6-digit code to{" "}
        <span className="break-all text-white/85">{email}</span>.
      </p>
      <button
        type="button"
        onClick={() => void save()}
        disabled={busy}
        className="mt-3 min-h-11 rounded-xl bg-emerald px-4 text-sm font-semibold text-navy disabled:opacity-60"
      >
        {busy ? "Sending code…" : "Save my details"}
      </button>
      {error ? <p className="mt-2 text-sm text-red-300">{error}</p> : null}
    </div>
  );
}
