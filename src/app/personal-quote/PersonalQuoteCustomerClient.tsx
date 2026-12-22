"use client";

import { emailAddressProblem } from "../../../shared/email-typo";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import BookingTermsConsent from "@/components/BookingTermsConsent";
import ReviewRequestNotice from "@/components/ReviewRequestNotice";
import { noteReviewNotice, reviewNoticeFields } from "@/lib/review-link-api";
import FiniteOptionSelect, {
  ONLINE_PASSENGER_OPTIONS,
  PERSONAL_QUOTE_SUITCASE_OPTIONS,
} from "@/components/FiniteOptionSelect";
import { CustomerSmartAvailabilityBlocked } from "@/components/CustomerSmartAvailabilityBlocked";
import { OwnerNoAvailabilityBlocked } from "@/components/OwnerNoAvailabilityBlocked";
import { isCustomerSmartAvailabilityBlockMessage } from "@/lib/customer-smart-availability-client";
import { isOwnerNoAvailabilityMessage } from "../../../shared/booking-notice";
import { useCustomerSmartAvailabilityPreflight } from "@/lib/use-customer-smart-availability-preflight";
import type { CustomerPublicAlternativeTime } from "../../../shared/customer-smart-availability";
import {
  buildPaymentRedirectUrl,
  createPaymentCheckout,
  isSumUpPaymentEnabled,
} from "@/lib/create-payment";
import { isValidEmailAddress, isValidMobileNumber, type BookingDetails } from "@/lib/booking-message";
import { VEHICLE_TYPES } from "@/lib/data";
import { createPaymentReturnToken, savePendingPayment } from "@/lib/pending-payment";
import { fetchPersonalQuoteByToken, type PersonalQuotePublicSummary } from "@/lib/personal-quote-api";
import { TERMS_LAST_UPDATED } from "@/lib/terms";
import { CANCELLATION_POLICY_VERSION } from "../../../shared/refund-ops";
import {
  PERSONAL_QUOTE_MAX_PASSENGERS,
  PERSONAL_QUOTE_MIN_PASSENGERS,
  PERSONAL_QUOTE_PASSENGER_LIMIT_ERROR,
  applyPersonalQuoteDiscount,
  describePersonalQuoteDiscount,
  describePersonalQuotePayment,
  formatPersonalQuoteAmount,
  isLiveDiscountPersonalQuote,
  isValidPersonalQuotePassengerCount,
  personalQuoteFareLockedFor,
  personalQuoteLockedSchedule,
} from "../../../shared/personal-quote";
import { QuoteLockNotice, QuotedDateTime } from "@/components/QuotedSchedule";
import { calculateServerQuote } from "@/lib/quick-quote-api";

/** Same passenger choices as the main quote tool, within the personal quote limit (1–4). */
const PERSONAL_PASSENGER_OPTIONS = ONLINE_PASSENGER_OPTIONS.filter(
  (count) => count >= PERSONAL_QUOTE_MIN_PASSENGERS && count <= PERSONAL_QUOTE_MAX_PASSENGERS,
);

import { getPaymentBookingBlockers } from "../../../shared/paid-booking-gate";
import { formatReturnJourneyDiscountPercent } from "../../../shared/return-journey-discount";
import ExpressDropOffChoice from "@/components/ExpressDropOffChoice";
import {
  canProceedWithoutExpressDropOff,
  composeFareWithExpressDropOff,
  expressDropOffBreakdownLabel,
  resolveExpressDropOff,
  shouldDefaultExpressSelectedOnNewEligibility,
} from "../../../shared/express-drop-off";
import { resolveAirportTransferIntent } from "../../../shared/airport-transfer-intent";

/** Personal-quote links: saloon/estate only — no minibus / 5–7 options. */
const PERSONAL_QUOTE_VEHICLE_TYPES = VEHICLE_TYPES.filter(
  (v) => !v.toLowerCase().includes("minibus") && !v.includes("5–7"),
) as unknown as readonly (typeof VEHICLE_TYPES)[number][];

function readTokenFromLocation(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("t")?.trim() ?? "";
}

function detectAirport(pickup: string, dropoff: string): {
  isAirportTrip: boolean;
  airportCode?: string;
  isFromAirport?: boolean;
} {
  const text = `${pickup} ${dropoff}`.toUpperCase();
  const codes = [
    { code: "BFS", patterns: ["BFS", "BELFAST INTERNATIONAL", "ALDERGROVE"] },
    { code: "BHD", patterns: ["BHD", "GEORGE BEST", "CITY AIRPORT", "BELFAST CITY"] },
    { code: "LDY", patterns: ["LDY", "CITY OF DERRY", "DERRY AIRPORT"] },
    { code: "DUB", patterns: ["DUB", "DUBLIN AIRPORT"] },
  ] as const;
  for (const entry of codes) {
    if (entry.patterns.some((p) => text.includes(p))) {
      const pickupUpper = pickup.toUpperCase();
      const isFromAirport = entry.patterns.some((p) => pickupUpper.includes(p));
      return { isAirportTrip: true, airportCode: entry.code, isFromAirport };
    }
  }
  if (text.includes("AIRPORT")) {
    return { isAirportTrip: true, isFromAirport: pickup.toUpperCase().includes("AIRPORT") };
  }
  return { isAirportTrip: false };
}

function PersonalQuoteInner() {
  const searchParams = useSearchParams();
  const [token, setToken] = useState(() => searchParams.get("t")?.trim() ?? "");
  const [quote, setQuote] = useState<PersonalQuotePublicSummary | null>(null);
  const [error, setError] = useState("");
  const [availabilityAlternatives, setAvailabilityAlternatives] = useState<
    CustomerPublicAlternativeTime[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(false);

  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [mobileNumber, setMobileNumber] = useState("");
  const [tripDate, setTripDate] = useState("");
  const [tripTime, setTripTime] = useState("");
  const [returnJourney, setReturnJourney] = useState(false);
  const [returnDate, setReturnDate] = useState("");
  const [returnTime, setReturnTime] = useState("");
  const [passengers, setPassengers] = useState(2);
  const [suitcases, setSuitcases] = useState(2);
  const [vehicle, setVehicle] = useState<(typeof VEHICLE_TYPES)[number]>(
    PERSONAL_QUOTE_VEHICLE_TYPES[0] ?? VEHICLE_TYPES[0],
  );
  const [flightNumber, setFlightNumber] = useState("");
  const [returnFlightNumber, setReturnFlightNumber] = useState("");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [expressDropOffSelected, setExpressDropOffSelected] = useState(true);
  const [expressRemovalAck, setExpressRemovalAck] = useState(false);
  const [expressAckRequired, setExpressAckRequired] = useState(false);
  const [expressEditing, setExpressEditing] = useState(false);
  const expressEligibilityPrimedRef = useRef(false);
  const expressWasEligibleRef = useRef(false);

  useEffect(() => {
    const fromUrl = searchParams.get("t")?.trim() ?? readTokenFromLocation();
    setToken(fromUrl);
  }, [searchParams]);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      setQuote(null);
      setError(
        "This personal quote link is invalid or no longer available. Please contact My Airport Taxi NI.",
      );
      return;
    }

    let cancelled = false;
    (async () => {
      setLoading(true);
      setError("");
      try {
        const loaded = await fetchPersonalQuoteByToken(token);
        if (cancelled) return;
        setQuote(loaded);
        setCustomerName(loaded.customerName || "");
        // Live-priced quotes open with the journey the owner quoted; the customer can change it.
        const journey = loaded.journey;
        if (isLiveDiscountPersonalQuote(loaded) && journey) {
          if (isValidPersonalQuotePassengerCount(journey.passengers)) setPassengers(journey.passengers);
          if (Number.isInteger(journey.suitcases) && journey.suitcases >= 0) {
            setSuitcases(Math.min(PERSONAL_QUOTE_SUITCASE_OPTIONS[PERSONAL_QUOTE_SUITCASE_OPTIONS.length - 1], journey.suitcases));
          }
          const savedVehicle = PERSONAL_QUOTE_VEHICLE_TYPES.find((v) => v === journey.vehicle);
          if (savedVehicle) setVehicle(savedVehicle);
          setReturnJourney(Boolean(journey.returnJourney));
          if (journey.tripDate) setTripDate(journey.tripDate);
          if (journey.tripTime) setTripTime(journey.tripTime);
          if (journey.returnDate) setReturnDate(journey.returnDate);
          if (journey.returnTime) setReturnTime(journey.returnTime);
        }
        setExpressDropOffSelected(loaded.expressDropOffSelected !== false);
        setExpressRemovalAck(false);
        setExpressAckRequired(false);
        setExpressEditing(false);
        expressEligibilityPrimedRef.current = false;
        // Email/mobile are never returned by the public token endpoint — customer enters them.
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "This personal quote link is invalid or no longer available. Please contact My Airport Taxi NI.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const airportMeta = useMemo(() => {
    if (!quote) return { isAirportTrip: false as const };
    return detectAirport(quote.pickupLabel || "", quote.dropoffLabel || "");
  }, [quote]);

  const journeyIntent = useMemo(() => {
    if (!quote) return null;
    return resolveAirportTransferIntent({
      airportCode: quote.expressDropOffAirport ?? airportMeta.airportCode ?? null,
      fromAirport:
        typeof airportMeta.isFromAirport === "boolean" ? airportMeta.isFromAirport : null,
      pickupAddress: quote.pickupLabel || "",
      dropoffAddress: quote.dropoffLabel || "",
    });
  }, [quote, airportMeta]);

  const expressSelection = useMemo(
    () =>
      resolveExpressDropOff({
        airportCode: journeyIntent?.airportCode ?? quote?.expressDropOffAirport ?? null,
        fromAirport: journeyIntent?.fromAirport ?? false,
        returnJourney,
        selected: expressDropOffSelected,
        // Amounts stored on the quote from the owner dashboard (same as checkout charges).
        feesGbp: quote?.terminalAccessFeesGbp,
      }),
    [journeyIntent, quote?.expressDropOffAirport, quote?.terminalAccessFeesGbp, returnJourney, expressDropOffSelected],
  );

  // Airport pickup one-way stores Express as ineligible/false. Enabling return makes the
  // return leg eligible — default to selected. Keep an explicit remove when already eligible.
  useEffect(() => {
    if (!quote) return;
    const nowEligible = resolveExpressDropOff({
      airportCode: journeyIntent?.airportCode ?? quote.expressDropOffAirport ?? null,
      fromAirport: journeyIntent?.fromAirport ?? false,
      returnJourney,
      selected: true,
    }).eligible;

    if (!expressEligibilityPrimedRef.current) {
      expressEligibilityPrimedRef.current = true;
      expressWasEligibleRef.current = nowEligible;
      return;
    }

    if (
      shouldDefaultExpressSelectedOnNewEligibility({
        wasEligible: expressWasEligibleRef.current,
        nowEligible,
      })
    ) {
      setExpressDropOffSelected(true);
      setExpressRemovalAck(false);
      setExpressAckRequired(false);
    }
    expressWasEligibleRef.current = nowEligible;
  }, [quote, journeyIntent, returnJourney]);

  const paymentDisplay = useMemo(() => {
    if (!quote) return null;
    return describePersonalQuotePayment({
      agreedAmount: quote.agreedAmount,
      standardWebsiteAmount: quote.standardWebsiteAmount,
      returnJourney,
      expressDropOffSelected: expressSelection.eligible ? expressDropOffSelected : false,
      expressDropOffFee: expressSelection.feeGbp,
      expressDropOffAirport: expressSelection.airportCode,
      returnDiscountRate: quote.returnDiscountRate,
    });
  }, [quote, returnJourney, expressSelection, expressDropOffSelected]);

  const isLive = isLiveDiscountPersonalQuote(quote);
  // Issued for an agreed date and time: shown, never editable (the server refuses anything else).
  const agreedSchedule = personalQuoteLockedSchedule(quote);
  const returnScheduleLocked = Boolean(agreedSchedule?.returnDate && agreedSchedule.returnTime);
  /** Live-priced quotes: the public quote tool's price for the current choices, less the discount. */
  const [livePrice, setLivePrice] = useState<{
    key: string;
    websiteTransferGbp: number;
    discountGbp: number;
    transferGbp: number;
  } | null>(null);
  const [livePriceError, setLivePriceError] = useState("");
  const [livePriceLoading, setLivePriceLoading] = useState(false);
  const livePriceKey = JSON.stringify([
    passengers,
    suitcases,
    vehicle,
    tripDate,
    tripTime,
    returnJourney,
    returnJourney ? returnDate : "",
    returnJourney ? returnTime : "",
  ]);
  const livePriceReady =
    isLive && Boolean(tripDate && tripTime) && (!returnJourney || Boolean(returnDate && returnTime));

  useEffect(() => {
    if (!quote || !isLive || !livePriceReady) return;
    if (personalQuoteFareLockedFor(quote, { passengers, suitcases, vehicle })) {
      // The fare agreed for this journey and party stands: nothing to recalculate.
      const websiteTransferGbp = quote.standardWebsiteAmount ?? quote.agreedAmount;
      setLivePriceError("");
      setLivePrice({ key: livePriceKey, websiteTransferGbp, discountGbp: Math.max(0, Math.round((websiteTransferGbp - quote.agreedAmount) * 100) / 100), transferGbp: quote.agreedAmount });
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLivePriceLoading(true);
      setLivePriceError("");
      void calculateServerQuote(
        {
          pickupAddress: quote.pickupLabel ?? "",
          dropoffAddress: quote.dropoffLabel ?? "",
          ...(quote.journey?.pickupPlaceId ? { pickupPlaceId: quote.journey.pickupPlaceId } : {}),
          ...(quote.journey?.dropoffPlaceId ? { dropoffPlaceId: quote.journey.dropoffPlaceId } : {}),
          airportCode:
            quote.airportCode === "BFS" || quote.airportCode === "BHD" || quote.airportCode === "DUB"
              ? quote.airportCode
              : null,
          ...(typeof quote.fromAirport === "boolean" ? { fromAirport: quote.fromAirport } : {}),
          returnJourney,
          outboundDate: tripDate,
          outboundTime: tripTime,
          returnDate: returnJourney ? returnDate : "",
          returnTime: returnJourney ? returnTime : "",
          passengers,
          suitcases,
          vehicleType: vehicle,
        },
        undefined,
        controller.signal,
      )
        .then((result) => {
          if (controller.signal.aborted) return;
          if (!result.ok) {
            setLivePrice(null);
            setLivePriceError(result.message || "We couldn’t load your price. Please try again.");
            return;
          }
          const applied = applyPersonalQuoteDiscount(result.amount, {
            discountType: quote.discountType,
            discountValue: quote.discountValue,
          });
          setLivePrice({ key: livePriceKey, ...applied });
        })
        .catch(() => {
          if (!controller.signal.aborted) setLivePriceError("We couldn’t load your price. Please try again.");
        })
        .finally(() => {
          if (!controller.signal.aborted) setLivePriceLoading(false);
        });
    }, 350);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, isLive, livePriceReady, livePriceKey]);

  const currentLivePrice = livePrice && livePrice.key === livePriceKey ? livePrice : null;
  const livePayment = useMemo(() => {
    if (!currentLivePrice) return null;
    const total = composeFareWithExpressDropOff({
      transferFareGbp: currentLivePrice.transferGbp,
      expressDropOffFeeGbp: expressSelection.eligible && expressDropOffSelected ? expressSelection.feeGbp : 0,
    }).totalGbp;
    return { amount: total, label: formatPersonalQuoteAmount(total) };
  }, [currentLivePrice, expressSelection, expressDropOffSelected]);

  const handleAvailabilityBlocked = useCallback(
    (message: string, alternativeTimes: CustomerPublicAlternativeTime[]) => {
      setError(message);
      setAvailabilityAlternatives(alternativeTimes);
    },
    [],
  );

  useCustomerSmartAvailabilityPreflight(
    quote
      ? {
          pickupLabel: quote.pickupLabel,
          dropoffLabel: quote.dropoffLabel,
          tripDate,
          tripTime,
          returnJourney,
          returnDate,
          returnTime,
          vehicle,
          airportCode: quote.expressDropOffAirport ?? airportMeta.airportCode,
          isFromAirport: airportMeta.isFromAirport,
        }
      : null,
    handleAvailabilityBlocked,
  );

  function focusPersonalQuoteTime() {
    document.getElementById("personal-quote-time")?.focus();
  }

  function applyAvailabilityAlternative(option: CustomerPublicAlternativeTime) {
    setTripDate(option.tripDate);
    setTripTime(option.tripTime);
    setError("");
    setAvailabilityAlternatives([]);
  }

  function buildBooking(): BookingDetails | null {
    if (!quote || !paymentDisplay) return null;
    const pickup = (quote.pickupLabel || "").trim();
    const dropoff = (quote.dropoffLabel || "").trim();
    return {
      customerName: customerName.trim(),
      customerEmail: customerEmail.trim(),
      mobileNumber: mobileNumber.trim(),
      tripLabel: airportMeta.isAirportTrip ? "Airport transfer" : "Private transfer",
      pickupLabel: pickup,
      dropoffLabel: dropoff,
      returnJourney,
      tripDate,
      tripTime,
      returnDate: returnJourney ? returnDate : "",
      returnTime: returnJourney ? returnTime : "",
      flightNumber:
        airportMeta.isAirportTrip && airportMeta.isFromAirport ? flightNumber.trim() : "",
      returnFlightNumber:
        airportMeta.isAirportTrip &&
        returnJourney &&
        airportMeta.isFromAirport === false
          ? returnFlightNumber.trim()
          : "",
      passengers,
      suitcases,
      vehicle,
      estimatedPrice: isLive && livePayment ? livePayment.label : paymentDisplay.paymentAmountLabel,
      isAirportTrip: airportMeta.isAirportTrip,
      ...(airportMeta.airportCode ? { airportCode: airportMeta.airportCode } : {}),
      ...(typeof airportMeta.isFromAirport === "boolean"
        ? { isFromAirport: airportMeta.isFromAirport }
        : {}),
      expressDropOffSelected: expressSelection.eligible ? expressDropOffSelected : false,
      expressDropOffFee: expressSelection.feeGbp,
      expressDropOffAirport: expressSelection.airportCode,
      termsAcceptedAt: new Date().toISOString(),
      termsVersion: TERMS_LAST_UPDATED,
      cancellationPolicyVersion: CANCELLATION_POLICY_VERSION,
    };
  }

  async function handlePay(event: React.FormEvent) {
    event.preventDefault();
    if (!quote || paying) return;
    setPaying(true);
    setError("");
    try {
      if (!isSumUpPaymentEnabled()) {
        throw new Error("Online payment is not configured");
      }
      if (!termsAccepted) {
        throw new Error("Please accept the Terms & Conditions before paying.");
      }
      if (!isValidEmailAddress(customerEmail)) {
        throw new Error(emailAddressProblem(customerEmail) ?? "Please enter a valid email address.");
      }
      if (!isValidMobileNumber(mobileNumber)) {
        throw new Error("Please enter a valid mobile number.");
      }
      if (!isValidPersonalQuotePassengerCount(passengers)) {
        throw new Error(PERSONAL_QUOTE_PASSENGER_LIMIT_ERROR);
      }
      if (!paymentDisplay) {
        throw new Error("Could not calculate payment amount.");
      }
      if (isLive && !livePayment) {
        throw new Error(
          livePriceReady
            ? "Your price is still loading — please wait a moment and try again."
            : "Choose your pickup date and time to see your price.",
        );
      }
      if (
        !canProceedWithoutExpressDropOff({
          eligible: expressSelection.eligible,
          selected: expressDropOffSelected,
          removalAcknowledged: expressRemovalAck,
        })
      ) {
        setExpressAckRequired(true);
        throw new Error(
          "Please confirm you understand the free drop-off area before continuing without Express Drop-Off.",
        );
      }
      const booking = buildBooking();
      if (!booking) throw new Error("Quote details are missing.");
      if (!booking.pickupLabel || !booking.dropoffLabel) {
        throw new Error(
          "This quote is missing pickup or drop-off details. Please contact My Airport Taxi NI.",
        );
      }
      const blockers = getPaymentBookingBlockers(booking);
      if (blockers.length > 0) {
        throw new Error(blockers[0]);
      }

      // Review line (owner approval 19 Dec 2026): note what the customer saw. Never blocks the booking.
      noteReviewNotice(customerEmail, mobileNumber);
      // Amount here is display-only — Worker recalculates from KV + returnJourney + Express choice.
      const returnToken = createPaymentReturnToken();
      const checkout = await createPaymentCheckout({
        amount: isLive && livePayment ? livePayment.amount : paymentDisplay!.paymentAmount,
        description: `Personal quote ${quote.code}`,
        redirectUrl: buildPaymentRedirectUrl(returnToken),
        // The review line's choice goes with the booking (see reviewNoticeFields).
        booking: { ...booking, ...reviewNoticeFields() },
        personalQuoteCode: quote.code,
        expressDropOffSelected: expressSelection.eligible
          ? expressDropOffSelected
          : false,
        ...(typeof quote.standardWebsiteAmount === "number"
          ? { standardWebsiteAmount: quote.standardWebsiteAmount }
          : {}),
      });
      if (checkout.shortNotice && checkout.reference && checkout.cardHoldUrl) {
        // Short-notice journey: hold the card now; the owner's approval charges it.
        window.location.assign(checkout.cardHoldUrl);
        return;
      }
      if (!checkout.paymentUrl || !checkout.checkoutId) {
        throw new Error("Could not start secure payment");
      }
      savePendingPayment(
        {
          checkoutId: checkout.checkoutId,
          paymentUrl: checkout.paymentUrl,
          checkoutReference: checkout.checkoutReference,
          amountLabel: isLive && livePayment ? livePayment.label : paymentDisplay!.paymentAmountLabel,
          booking,
        },
        returnToken,
      );
      window.location.assign(checkout.paymentUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start payment");
      setPaying(false);
    }
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-white/10 bg-navy/80 p-6 text-white">
        <p className="text-sm text-white/70">Loading your personal quote…</p>
      </div>
    );
  }

  if (error && !quote) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-red-400/30 bg-navy/80 p-6 text-white">
        <h1 className="text-xl font-bold">Personal quote unavailable</h1>
        <p className="mt-3 text-sm text-white/75">{error}</p>
      </div>
    );
  }

  if (!quote || !paymentDisplay) return null;

  // Live-priced quotes pay the figure shown above, not the one-way agreed amount.
  const payAmountLabel = isLive && livePayment ? livePayment.label : paymentDisplay.paymentAmountLabel;
  const showSaving =
    typeof quote.standardWebsiteAmount === "number" &&
    typeof quote.discountAmount === "number" &&
    quote.discountAmount > 0;

  return (
    <div className="mx-auto max-w-lg rounded-2xl border border-white/10 bg-navy/80 p-5 text-white sm:p-8">
      <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Personal quote</p>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">Your private airport transfer quote</h1>
      <p className="mt-2 text-sm text-white/65">
        This is a personally agreed fare from My Airport Taxi NI. Complete your trip details below
        and pay securely by card.
      </p>

      <dl className="mt-6 grid gap-3 text-sm text-white/75">
        {quote.customerName ? (
          <div>
            <dt className="text-white/40">Prepared for</dt>
            <dd className="text-white">{quote.customerName}</dd>
          </div>
        ) : null}
        {quote.pickupLabel ? (
          <div>
            <dt className="text-white/40">Pickup</dt>
            <dd className="break-words text-white">{quote.pickupLabel}</dd>
          </div>
        ) : null}
        {quote.dropoffLabel ? (
          <div>
            <dt className="text-white/40">Destination</dt>
            <dd className="break-words text-white">{quote.dropoffLabel}</dd>
          </div>
        ) : null}
        {quote.notes ? (
          <div>
            <dt className="text-white/40">Journey notes</dt>
            <dd className="break-words text-white">{quote.notes}</dd>
          </div>
        ) : null}
        <div>
          <dt className="text-white/40">Expires</dt>
          <dd className="text-white">{quote.expiresOn}</dd>
        </div>
      </dl>

      {isLive ? (
        <div className="mt-5 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-4" aria-live="polite">
          {currentLivePrice ? (
            <div className="space-y-1 text-sm">
              {currentLivePrice.discountGbp > 0 ? (
                <>
                  <p className="text-white/70">
                    Standard price:{" "}
                    <span className="line-through">
                      {formatPersonalQuoteAmount(currentLivePrice.websiteTransferGbp)}
                    </span>
                  </p>
                  <p className="font-medium text-emerald">
                    Your discount ({describePersonalQuoteDiscount({ discountType: quote.discountType, discountValue: quote.discountValue })}):
                    {" "}−{formatPersonalQuoteAmount(currentLivePrice.discountGbp)}
                  </p>
                </>
              ) : null}
              <p className="text-lg font-bold text-white">
                Total to pay: {livePayment?.label}
                {returnJourney ? " (return)" : ""}
              </p>
            </div>
          ) : livePriceLoading ? (
            <p className="text-sm text-white/75">Working out your price…</p>
          ) : livePriceError ? (
            <p className="text-sm text-amber-100">{livePriceError}</p>
          ) : (
            <p className="text-sm text-white/75">
              Choose your pickup date and time below to see your price
              {quote.discountValue ? ` with your ${describePersonalQuoteDiscount({ discountType: quote.discountType, discountValue: quote.discountValue })}` : ""}.
            </p>
          )}
          {expressSelection.eligible && expressSelection.airportCode ? (
            <p className="mt-3 border-t border-white/10 pt-3 text-sm text-white/75">
              {expressDropOffBreakdownLabel(
                expressSelection.airportCode,
                expressDropOffSelected,
                expressSelection.service ?? "drop-off",
                expressSelection.legs[0]?.feeIfSelectedGbp,
              )}
            </p>
          ) : null}
          <p className="mt-2 text-xs text-white/55">
            {quote.fareLocked
              ? "This is the fare agreed for your journey. If you change the passengers, luggage or vehicle, the price updates automatically."
              : agreedSchedule
                ? "Same price as our website for your journey, with your personal discount applied. If you change the passengers, luggage or vehicle, the price updates automatically."
                : "Same price as our website for your journey, with your personal discount applied. If you change the date, time, passengers or luggage, the price updates automatically."}
          </p>
        </div>
      ) : (
      <div className="mt-5 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-4">
        {showSaving ? (
          <div className="space-y-1 text-sm">
            <p className="text-white/70">
              Standard fare:{" "}
              <span className="line-through">{quote.standardWebsiteAmountLabel}</span>
            </p>
            <p className="text-lg font-bold text-white">
              Your agreed fare: {quote.amountLabel}
              {paymentDisplay.returnJourney ? " each way" : ""}
            </p>
            <p className="font-medium text-emerald">You save {quote.discountAmountLabel}</p>
          </div>
        ) : (
          <p className="text-lg font-bold text-white">
            Agreed fare: {quote.amountLabel}
            {paymentDisplay.returnJourney ? " each way" : ""}
          </p>
        )}

        {paymentDisplay.returnJourney ? (
          <div className="mt-3 space-y-1 border-t border-white/10 pt-3 text-sm">
            {paymentDisplay.appliesWebsiteReturnDiscount ? (
              <>
                <p className="text-white/70">One-way fare: {paymentDisplay.oneWayAgreedLabel}</p>
                <p className="text-white/70">
                  Return journey discount: {formatReturnJourneyDiscountPercent(quote?.returnDiscountRate ?? 0)}
                </p>
                <p className="text-lg font-bold text-white">
                  Return total: {paymentDisplay.paymentAmountLabel}
                </p>
              </>
            ) : (
              <>
                <p className="text-white/70">
                  Personal agreed fare: {paymentDisplay.oneWayAgreedLabel} each way
                </p>
                <p className="text-lg font-bold text-white">
                  Return total: {paymentDisplay.paymentAmountLabel}
                </p>
              </>
            )}
          </div>
        ) : (
          <p className="mt-3 text-sm font-semibold text-white">
            Total to pay: {paymentDisplay.paymentAmountLabel}
          </p>
        )}

        {expressSelection.eligible && expressSelection.airportCode ? (
          <div className="mt-3 space-y-1 border-t border-white/10 pt-3 text-left text-sm text-white/75">
            <p>
              {expressDropOffBreakdownLabel(
                expressSelection.airportCode,
                expressDropOffSelected,
                expressSelection.service ?? "drop-off",
                expressSelection.legs[0]?.feeIfSelectedGbp,
              )}
            </p>
          </div>
        ) : null}

        <p className="mt-2 text-xs text-white/55">
          Fixed price — your payment amount is authorised server-side and cannot be changed via this
          link.
        </p>
      </div>
      )}

      {expressSelection.eligible && expressSelection.airportCode ? (
        <div className="mt-5">
          <ExpressDropOffChoice
            feeGbp={expressSelection.legs[0]?.feeIfSelectedGbp}
            mode="summary"
            editing={expressEditing}
            onEditingChange={setExpressEditing}
            airportCode={expressSelection.airportCode}
            service={expressSelection.service ?? "drop-off"}
            allowFreeAlternative={expressSelection.freeAlternativeAvailable}
            selected={expressDropOffSelected}
            removalAcknowledged={expressRemovalAck}
            requireAcknowledgement={expressAckRequired}
            onSelectedChange={(selected) => {
              setExpressDropOffSelected(selected);
              setExpressAckRequired(false);
              if (selected) setExpressRemovalAck(false);
            }}
            onRemovalAcknowledgedChange={(ack) => {
              setExpressRemovalAck(ack);
              if (ack) setExpressAckRequired(false);
            }}
          />
        </div>
      ) : null}

      {isCustomerSmartAvailabilityBlockMessage(error) ? (
        <div id="customer-smart-availability-blocked" className="mt-5">
          <CustomerSmartAvailabilityBlocked
            message={error}
            requestedTripTime={tripTime}
            alternativeTimes={availabilityAlternatives}
            onSelectAlternative={agreedSchedule ? undefined : applyAvailabilityAlternative}
            onChooseAnotherTime={agreedSchedule ? undefined : focusPersonalQuoteTime}
          />
        </div>
      ) : null}

      <form onSubmit={(e) => void handlePay(e)} className="mt-6 grid gap-3">
        <label className="block text-sm text-white/80">
          Full name
          <input
            required
            value={customerName}
            onChange={(e) => setCustomerName(e.target.value)}
            className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
          />
        </label>
        <label className="block text-sm text-white/80">
          Email
          <input
            required
            type="email"
            value={customerEmail}
            onChange={(e) => setCustomerEmail(e.target.value)}
            className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
          />
        </label>
        <label className="block text-sm text-white/80">
          Mobile
          <input
            required
            type="tel"
            value={mobileNumber}
            onChange={(e) => setMobileNumber(e.target.value)}
            className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
          />
        </label>
        {agreedSchedule ? (
          <>
            <QuotedDateTime label="Your agreed pickup" date={tripDate} time={tripTime} />
            {returnScheduleLocked ? <QuotedDateTime label="Your agreed return" date={returnDate} time={returnTime} /> : null}
            <QuoteLockNotice journey={`${quote.pickupLabel ?? "my journey"} to ${quote.dropoffLabel ?? "my destination"}`} />
          </>
        ) : (
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm text-white/80">
            Journey date
            <input
              id="personal-quote-date"
              required
              type="date"
              value={tripDate}
              onChange={(e) => setTripDate(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
            />
          </label>
          <label className="block text-sm text-white/80">
            Pickup time
            <input
              id="personal-quote-time"
              required
              type="time"
              value={tripTime}
              onChange={(e) => setTripTime(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
            />
          </label>
        </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm text-white/80">
            Passengers
            <FiniteOptionSelect
              label=""
              aria-label="Passengers"
              value={passengers}
              options={PERSONAL_PASSENGER_OPTIONS}
              required
              onChange={setPassengers}
            />
          </label>
          <label className="block text-sm text-white/80">
            Suitcases
            <FiniteOptionSelect
              label=""
              aria-label="Suitcases"
              value={suitcases}
              options={[...PERSONAL_QUOTE_SUITCASE_OPTIONS]}
              required
              onChange={setSuitcases}
            />
          </label>
        </div>
        <label className="block text-sm text-white/80">
          Vehicle
          <select
            value={vehicle}
            onChange={(e) => setVehicle(e.target.value as (typeof VEHICLE_TYPES)[number])}
            className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
          >
            {PERSONAL_QUOTE_VEHICLE_TYPES.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
        {airportMeta.isAirportTrip && airportMeta.isFromAirport ? (
          <label className="block text-sm text-white/80">
            Flight number <span className="font-normal text-white/45">(optional)</span>
            <input
              value={flightNumber}
              onChange={(e) => setFlightNumber(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white uppercase placeholder:normal-case"
              placeholder="e.g. EI3045"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
            />
            <span className="mt-1.5 block text-xs leading-snug text-white/55">
              Used to monitor your flight and adjust your collection time if your flight arrives
              early or is delayed.
            </span>
          </label>
        ) : null}
        {agreedSchedule ? null : (
        <label className="flex items-center gap-2 text-sm text-white/80">
          <input
            type="checkbox"
            checked={returnJourney}
            onChange={(e) => setReturnJourney(e.target.checked)}
            className="h-4 w-4 rounded border-white/30 bg-navy text-emerald"
          />
          Return journey
        </label>
        )}
        {returnJourney ? (
          <div className="grid grid-cols-2 gap-3">
            {returnScheduleLocked ? null : (
            <>
            <label className="block text-sm text-white/80">
              Return date
              <input
                required
                type="date"
                value={returnDate}
                onChange={(e) => setReturnDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
              />
            </label>
            <label className="block text-sm text-white/80">
              Return time
              <input
                required
                type="time"
                value={returnTime}
                onChange={(e) => setReturnTime(e.target.value)}
                className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white"
              />
            </label>
            </>
            )}
            {airportMeta.isAirportTrip && airportMeta.isFromAirport === false ? (
              <label className="col-span-2 block text-sm text-white/80">
                Return flight number{" "}
                <span className="font-normal text-white/45">(optional)</span>
                <input
                  value={returnFlightNumber}
                  onChange={(e) => setReturnFlightNumber(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white uppercase placeholder:normal-case"
                  placeholder="e.g. EI456"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                />
                <span className="mt-1.5 block text-xs leading-snug text-white/55">
                  Used to monitor your flight and adjust your collection time if your flight arrives
                  early or is delayed.
                </span>
              </label>
            ) : null}
          </div>
        ) : null}

        <BookingTermsConsent
          accepted={termsAccepted}
          onAcceptedChange={setTermsAccepted}
          mode="card-payment"
          paymentAmountLabel={payAmountLabel}
        />
        <ReviewRequestNotice />

        {isOwnerNoAvailabilityMessage(error) ? (
          <OwnerNoAvailabilityBlocked
            message={error}
            onChooseAnotherDate={agreedSchedule ? undefined : () => {
              document.getElementById("personal-quote-date")?.focus();
            }}
            onChooseAnotherTime={agreedSchedule ? undefined : () => {
              document.getElementById("personal-quote-time")?.focus();
            }}
          />
        ) : isCustomerSmartAvailabilityBlockMessage(error) ? null : (
          <>
            {error ? <p className="text-sm text-red-300">{error}</p> : null}
            <button
              type="submit"
              disabled={paying || !termsAccepted}
              className="mt-1 inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-emerald px-5 py-3 text-base font-bold text-navy disabled:opacity-60"
            >
              {paying
                ? "Opening secure payment…"
                : `Pay ${payAmountLabel} securely by card`}
            </button>
          </>
        )}
        <p className="text-center text-xs text-white/45">
          You will not be asked to run the website quote tool. The agreed fare stays fixed.
        </p>
      </form>
    </div>
  );
}

export default function PersonalQuoteCustomerClient() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-lg rounded-2xl border border-white/10 bg-navy/80 p-6 text-white">
          <p className="text-sm text-white/70">Loading your personal quote…</p>
        </div>
      }
    >
      <PersonalQuoteInner />
    </Suspense>
  );
}
