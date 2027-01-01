"use client";

import { overnightTooSoonBody } from "../../../shared/owner-quiet-hours";
import PaymentMethodLogos from "@/components/PaymentMethodLogos";
import { formatBookingDate } from "@/lib/format-datetime";
import { buildMarketingOptInFields } from "@/lib/marketing-api";
import MarketingOptIn from "@/components/MarketingOptIn";
import { emailAddressProblem } from "../../../shared/email-typo";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import BookingTermsConsent from "@/components/BookingTermsConsent";
import ReviewRequestNotice from "@/components/ReviewRequestNotice";
import { noteReviewNotice, reviewNoticeFields } from "@/lib/review-link-api";
import { CustomerSmartAvailabilityBlocked } from "@/components/CustomerSmartAvailabilityBlocked";
import { OwnerNoAvailabilityBlocked } from "@/components/OwnerNoAvailabilityBlocked";
import { isCustomerSmartAvailabilityBlockMessage } from "@/lib/customer-smart-availability-client";
import { NO_BLOCK_DETAIL, useCustomerSmartAvailabilityPreflight, type AvailabilityBlockDetail } from "@/lib/use-customer-smart-availability-preflight";
import type { CustomerPublicAlternativeTime } from "../../../shared/customer-smart-availability";
import {
  buildPaymentRedirectUrl,
  createPaymentCheckout,
  isSumUpPaymentEnabled,
} from "@/lib/create-payment";
import {
  isValidEmailAddress,
  isValidMobileNumber,
  type BookingDetails,
} from "@/lib/booking-message";
import { createPaymentReturnToken, savePendingPayment } from "@/lib/pending-payment";
import {
  fetchQuickQuoteById,
  QuoteOfferEndedError,
  rescheduleQuickQuote,
  type QuickQuotePublicSummary,
} from "@/lib/quick-quote-api";
import { OfferDeadline } from "@/components/SavedQuoteOffer";
import { forgetOfferContact, recallOfferContact, type OfferContact } from "@/lib/offer-contact";
import { formatOfferPence } from "../../../shared/promotional-offer";
import { TERMS_LAST_UPDATED } from "@/lib/terms";
import { CANCELLATION_POLICY_VERSION } from "../../../shared/refund-ops";
import { getPaymentBookingBlockers } from "../../../shared/paid-booking-gate";
import ExpressDropOffChoice from "@/components/ExpressDropOffChoice";
import { formatQuickQuoteAmount, quickQuoteTripLabel } from "../../../shared/quick-quote";
import { eventFareShareLabel } from "../../../shared/event-fare-share";
import {
  canProceedWithoutExpressDropOff,
  composeFareWithExpressDropOff,
  expressDropOffBreakdownLabel,
  resolveExpressDropOff,
} from "../../../shared/express-drop-off";
import ShortNoticeRequestReceived from "@/components/ShortNoticeRequestReceived";
import CardBalancePaymentChoice from "@/components/CardBalancePaymentChoice";
import {
  CARD_BALANCE_AGREEMENT_REQUIRED_MESSAGE,
  calculateCardBalanceQuote,
  cardBalanceDueDateLabel,
  cardBalancePayButtonLabel,
  isCardBalanceDateEligible,
} from "../../../shared/deposit-card-balance";
import ShortNoticeCheckoutNotice, {
  MinibusNoticeCheckoutNotice,
  ShortNoticePaymentFollowUp,
  TooSoonCheckoutNotice,
} from "@/components/ShortNoticeCheckoutNotice";
import { MINIBUS_NOTICE_CTA } from "../../../shared/availability-resource";
import { isPublicMinibusVehicle } from "../../../shared/owner-pricing-config";
import {
  classifyPickupLeadWindow,
  isOwnerNoAvailabilityMessage,
  isWithinMinimumBookingNotice,
  tooSoonRequestBody,
  isBelowMinimumShortNoticeLead,
} from "../../../shared/booking-notice";
import { useMinimumBookingNoticeHours } from "@/lib/use-minimum-booking-notice-hours";
import { useCardBalanceDepositEnabled } from "@/lib/use-card-balance-deposit-enabled";

const fieldClass =
  "quote-text-input min-h-12 rounded-xl border border-white/15 bg-navy px-3 text-base text-white placeholder:text-white/35";

/** "1 Feb 2027 at 12:00 (UK time)": the month in words, so it reads the same wherever the customer's phone is set to. */
const plainUkDateTime = (date: string, time: string) => `${formatBookingDate(date)} at ${time.trim()} (UK time)`;

function readIdFromLocation(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("id")?.trim() ?? "";
}

function BookQuoteInner() {
  const searchParams = useSearchParams();
  const [id, setId] = useState(() => searchParams.get("id")?.trim() ?? "");
  const [quote, setQuote] = useState<QuickQuotePublicSummary | null>(null);
  const [error, setError] = useState("");
  /** A 10% offer that has ended (#1407), and the same journey at its full price. */
  const [offerEnded, setOfferEnded] = useState<{ message: string; fullPrice: { url: string; amountLabel: string } | null } | null>(null);
  const [blockDetail, setBlockDetail] = useState<AvailabilityBlockDetail>(NO_BLOCK_DETAIL);
  const [availabilityAlternatives, setAvailabilityAlternatives] = useState<
    CustomerPublicAlternativeTime[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(false);
  const [
    minimumBookingNoticeHours,
    ,
    minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours,
    minibusMinimumBookingNoticeHours,
  ] = useMinimumBookingNoticeHours();
  const cardBalanceDepositEnabled = useCardBalanceDepositEnabled();
  const [shortNoticeResult, setShortNoticeResult] = useState<{
    reference: string;
    whatsappUrl: string;
    amountLabel?: string;
    underMinimumNotice?: boolean;
    noticeHours?: number;
    luggageCapacity?: boolean;
    minibusNotice?: boolean;
  } | null>(null);

  const [customerName, setCustomerName] = useState("");
  /** What they chose on the booking details page before taking the offer there. */
  const [broughtAlong, setBroughtAlong] = useState<OfferContact>({});
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [customerEmail, setCustomerEmail] = useState("");
  const [mobileNumber, setMobileNumber] = useState("");
  const [flightNumber, setFlightNumber] = useState("");
  const [returnFlightNumber, setReturnFlightNumber] = useState("");
  const [tripDate, setTripDate] = useState("");
  const [payDeposit, setPayDeposit] = useState(false);
  const [cardBalanceAgreed, setCardBalanceAgreed] = useState(false);
  const [tripTime, setTripTime] = useState("");
  const [returnDate, setReturnDate] = useState("");
  const [returnTime, setReturnTime] = useState("");
  const [childSeatRequired, setChildSeatRequired] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [expressDropOffSelected, setExpressDropOffSelected] = useState(true);
  const [expressRemovalAck, setExpressRemovalAck] = useState(false);
  const [expressAckRequired, setExpressAckRequired] = useState(false);
  const [expressEditing, setExpressEditing] = useState(false);

  useEffect(() => {
    const fromUrl = searchParams.get("id")?.trim() ?? readIdFromLocation();
    setId(fromUrl);
  }, [searchParams]);

  useEffect(() => {
    if (!id) {
      setLoading(false);
      setQuote(null);
      setError(
        "This quote link is invalid or no longer available. Please contact My Airport Taxi NI.",
      );
      return;
    }

    let cancelled = false;
    (async () => {
      setLoading(true);
      setError("");
      try {
        const loaded = await fetchQuickQuoteById(id);
        if (cancelled) return;
        setQuote(loaded);
        setFlightNumber(loaded.journey.flightNumber ?? "");
        setReturnFlightNumber(loaded.journey.returnFlightNumber ?? "");
        setChildSeatRequired(Boolean(loaded.journey.childSeatRequired));
        setTripDate(loaded.journey.outboundDate?.trim() || "");
        setTripTime(loaded.journey.outboundTime?.trim() || "");
        setReturnDate(loaded.journey.returnDate?.trim() || "");
        setReturnTime(loaded.journey.returnTime?.trim() || "");
        // WhatsApp quotes are priced without Express; the customer can add it here.
        setExpressDropOffSelected(loaded.journey.expressDropOffSelected !== false);
        setExpressRemovalAck(false);
        setExpressAckRequired(false);
        setExpressEditing(false);
        if (loaded.offer) {
          // What they typed on the quote screen a moment ago, in this tab only.
          const typed = recallOfferContact(loaded.id);
          setBroughtAlong(typed);
          setMarketingOptIn(typed.marketingOptIn === true);
          if (typed.name) setCustomerName((now) => now || typed.name!);
          if (typed.email) setCustomerEmail((now) => now || typed.email!);
          if (typed.mobile) setMobileNumber((now) => now || typed.mobile!);
        }
      } catch (err) {
        if (!cancelled && err instanceof QuoteOfferEndedError) setOfferEnded({ message: err.message, fullPrice: err.fullPrice });
        else if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "This quote link is invalid or no longer available. Please contact My Airport Taxi NI.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  // The offer has ended: nothing they typed for it is kept.
  useEffect(() => { if (offerEnded) forgetOfferContact(id); }, [offerEnded, id]);

  const journey = quote?.journey;
  const offerUntil = quote?.offer?.expiresAt ?? null;
  useEffect(() => {
    // Left open past the deadline: ask the server, which answers with the full price.
    const left = Date.parse(offerUntil ?? "") - Date.now();
    if (!offerUntil || !(left > 0)) return;
    const timer = window.setTimeout(() => {
      void fetchQuickQuoteById(id).catch((err) => {
        if (err instanceof QuoteOfferEndedError) setOfferEnded({ message: err.message, fullPrice: err.fullPrice });
      });
    }, left + 1500);
    return () => window.clearTimeout(timer);
  }, [offerUntil, id]);

  // Changing the pickup date/time re-prices the quote (night, evening, weekend and
  // Christmas surcharges) before payment.
  const [repricing, setRepricing] = useState(false);
  const [priceUpdatedFrom, setPriceUpdatedFrom] = useState<string | null>(null);
  const scheduleTimeOk = (date: string, time: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(date.trim()) && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time.trim());
  const scheduleDiffers =
    Boolean(journey) &&
    (tripDate.trim() !== (journey?.outboundDate ?? "") ||
      tripTime.trim() !== (journey?.outboundTime ?? "") ||
      (Boolean(journey?.returnJourney) &&
        (returnDate.trim() !== (journey?.returnDate ?? "") || returnTime.trim() !== (journey?.returnTime ?? ""))));
  const scheduleReady =
    scheduleTimeOk(tripDate, tripTime) &&
    (!journey?.returnJourney || (!returnDate.trim() && !returnTime.trim()) || scheduleTimeOk(returnDate, returnTime));

  const repriceForSchedule = useCallback(async (): Promise<boolean> => {
    if (!quote) return false;
    setRepricing(true);
    try {
      const before = quote.quotedAmountLabel;
      const updated = await rescheduleQuickQuote(quote.id, {
        outboundDate: tripDate.trim(),
        outboundTime: tripTime.trim(),
        ...(quote.journey.returnJourney && returnDate.trim() && returnTime.trim()
          ? { returnDate: returnDate.trim(), returnTime: returnTime.trim() }
          : {}),
      });
      setQuote(updated);
      setPriceUpdatedFrom(updated.quotedAmountLabel !== before ? before : null);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "We couldn't update the price for that time. Please try again.");
      return false;
    } finally {
      setRepricing(false);
    }
  }, [quote, tripDate, tripTime, returnDate, returnTime]);

  useEffect(() => {
    if (!scheduleDiffers || !scheduleReady || repricing) return;
    const timer = setTimeout(() => {
      void repriceForSchedule();
    }, 700);
    return () => clearTimeout(timer);
  }, [scheduleDiffers, scheduleReady, repricing, repriceForSchedule]);

  const handleAvailabilityBlocked = useCallback(
    (message: string, alternativeTimes: CustomerPublicAlternativeTime[], detail: AvailabilityBlockDetail) => {
      setError(message);
      setAvailabilityAlternatives(alternativeTimes);
      setBlockDetail(detail);
    },
    [],
  );
  const handleAvailabilityFree = useCallback((shownMessage: string) => {
    setError((prev) => (isCustomerSmartAvailabilityBlockMessage(prev) || (shownMessage && prev === shownMessage) ? "" : prev));
    setAvailabilityAlternatives([]);
    setBlockDetail(NO_BLOCK_DETAIL);
  }, []);

  useCustomerSmartAvailabilityPreflight(
    journey
      ? {
          pickupLabel: journey.pickupAddress,
          dropoffLabel: journey.dropoffAddress,
          tripDate,
          tripTime,
          returnJourney: Boolean(journey.returnJourney),
          returnDate,
          returnTime,
          vehicle: journey.vehicleType,
          airportCode: journey.airportCode,
          isFromAirport: journey.fromAirport,
        }
      : null,
    handleAvailabilityBlocked,
    handleAvailabilityFree,
  );

  function focusBookQuoteTime() {
    document.getElementById(blockDetail.blockedLeg === "return" ? "book-quote-return-time" : "book-quote-time")?.focus();
  }

  function applyAvailabilityAlternative(option: CustomerPublicAlternativeTime) {
    setTripDate(option.tripDate);
    setTripTime(option.tripTime);
    setError("");
    setAvailabilityAlternatives([]);
  }

  const expressSelection = useMemo(() => {
    if (!journey) {
      return resolveExpressDropOff({ selected: expressDropOffSelected });
    }
    return resolveExpressDropOff({
      airportCode: journey.airportCode,
      fromAirport: journey.fromAirport,
      returnJourney: journey.returnJourney,
      selected: expressDropOffSelected,
      // Amounts stored on the quote from the owner dashboard (same as checkout charges).
      feesGbp: journey.terminalAccessFeesGbp,
    });
  }, [journey, expressDropOffSelected]);

  /** Quote was created without Express (e.g. WhatsApp) — offer it as an optional add-on. */
  const expressOptional =
    !quote?.offer && journey?.expressDropOffSelected === false && expressSelection.freeAlternativeAvailable;

  const displayPricing = useMemo(() => {
    if (!quote || !journey) return null;
    const storedFee =
      typeof journey.expressDropOffFee === "number" && Number.isFinite(journey.expressDropOffFee)
        ? Math.max(0, journey.expressDropOffFee)
        : 0;
    const transferFareGbp = Math.round((quote.quotedAmount - storedFee) * 100) / 100;
    return composeFareWithExpressDropOff({
      transferFareGbp,
      expressDropOffFeeGbp: expressSelection.feeGbp,
    });
  }, [quote, journey, expressSelection.feeGbp]);
  const pickupLeadWindow =
    tripDate && tripTime
      ? classifyPickupLeadWindow(
          tripDate,
          tripTime,
          new Date(),
          minimumBookingNoticeHours,
          minimumShortNoticeLeadHours,
        )
      : "unknown";
  const isMinibusQuote = isPublicMinibusVehicle(journey?.vehicleType);
  const isTooSoonPickup = !isMinibusQuote && pickupLeadWindow === "too_soon";
  // Too soon only because we're closed overnight (22:00–07:00), not the normal lead time.
  const isOvernightTooSoon =
    isTooSoonPickup &&
    Boolean(tripDate && tripTime) &&
    !isBelowMinimumShortNoticeLead(tripDate, tripTime, new Date(), minimumShortNoticeLeadHours);
  const isMinimumNoticeRequest = !isMinibusQuote && pickupLeadWindow === "short_notice";
  const isMinibusNoticeRequest =
    isMinibusQuote &&
    Boolean(tripDate && tripTime) &&
    isWithinMinimumBookingNotice(
      tripDate,
      tripTime,
      new Date(),
      minibusMinimumBookingNoticeHours,
    ) &&
    !isCustomerSmartAvailabilityBlockMessage(error) &&
    !isOwnerNoAvailabilityMessage(error);
  const isAvailabilityRequest = isMinimumNoticeRequest || isMinibusNoticeRequest;
  // Pay a deposit now, balance by card 7 days before (pickup 30+ days away).
  const cardBalanceOffer =
    displayPricing &&
    !isAvailabilityRequest &&
    cardBalanceDepositEnabled &&
    isCardBalanceDateEligible(tripDate, tripTime)
      ? calculateCardBalanceQuote(displayPricing.totalGbp)
      : null;
  const depositChosen = Boolean(cardBalanceOffer?.eligible && payDeposit);
  const booking = useMemo((): BookingDetails | null => {
    if (!quote || !journey || !displayPricing) return null;
    return {
      customerName: customerName.trim(),
      customerEmail: customerEmail.trim(),
      mobileNumber: mobileNumber.trim(),
      ...journey.diaryRoute,
      tripLabel: quickQuoteTripLabel({ ...journey, childSeatRequired }),
      pickupLabel: journey.pickupAddress,
      dropoffLabel: journey.dropoffAddress,
      returnJourney: Boolean(journey.returnJourney),
      tripDate: tripDate.trim(),
      tripTime: tripTime.trim(),
      returnDate: journey.returnJourney ? returnDate.trim() : "",
      returnTime: journey.returnJourney ? returnTime.trim() : "",
      flightNumber: journey.fromAirport ? flightNumber.trim() : "",
      returnFlightNumber:
        journey.returnJourney && !journey.fromAirport ? returnFlightNumber.trim() : "",
      passengers: journey.passengers,
      suitcases: journey.suitcases,
      vehicle: journey.vehicleType || "Standard Saloon (1–4 passengers)",
      isAirportTrip: Boolean(journey.airportCode),
      airportCode: journey.airportCode ?? undefined,
      isFromAirport: journey.fromAirport,
      estimatedPrice: formatQuickQuoteAmount(displayPricing.totalGbp),
      expressDropOffSelected: expressSelection.eligible
        ? expressDropOffSelected
        : false,
      expressDropOffFee: expressSelection.feeGbp,
      expressDropOffAirport: expressSelection.airportCode,
      termsAcceptedAt: termsAccepted ? new Date().toISOString() : undefined,
      termsVersion: TERMS_LAST_UPDATED,
      cancellationPolicyVersion: CANCELLATION_POLICY_VERSION,
      ...(broughtAlong.heardAbout ? { heardAbout: broughtAlong.heardAbout } : {}),
      ...buildMarketingOptInFields(marketingOptIn),
      // Ticked on the page before: it stands even if the line can't be shown here. What is on screen here comes after it.
      ...(broughtAlong.noReviewRequest ? { reviewNotice: "no_thanks" as const } : {}),
    };
  }, [
    quote,
    journey,
    displayPricing,
    expressSelection,
    expressDropOffSelected,
    customerName,
    customerEmail,
    mobileNumber,
    flightNumber,
    returnFlightNumber,
    childSeatRequired,
    termsAccepted,
    tripDate,
    tripTime,
    returnDate,
    returnTime,
    broughtAlong.heardAbout,
    broughtAlong.noReviewRequest,
    marketingOptIn,
  ]);

  async function pay() {
    setError("");
    if (isTooSoonPickup) {
      setError(
        isOvernightTooSoon
          ? overnightTooSoonBody()
          : tooSoonRequestBody(minimumShortNoticeLeadHours),
      );
      focusBookQuoteTime();
      return;
    }
    if (!quote || !booking || !displayPricing) return;
    if (repricing) {
      setError("Updating your price for the new pickup time…");
      return;
    }
    if (scheduleDiffers) {
      // Re-price first so the customer sees the price they will pay.
      if (await repriceForSchedule()) {
        setError("Your price has been updated for the new pickup time. Please check it and tap pay again.");
      }
      return;
    }
    if (!isSumUpPaymentEnabled()) {
      setError("Secure payment is not available right now. Please contact My Airport Taxi NI.");
      return;
    }
    if (!customerName.trim() || customerName.trim().length < 2) {
      setError("Please enter your full name.");
      return;
    }
    if (!isValidEmailAddress(customerEmail)) {
      setError(emailAddressProblem(customerEmail) ?? "Please enter a valid email address.");
      return;
    }
    if (!isValidMobileNumber(mobileNumber)) {
      setError("Please enter a valid WhatsApp / mobile number.");
      return;
    }
    if (!termsAccepted) {
      setError("Please accept the Terms & Conditions to continue.");
      return;
    }
    if (journey?.returnJourney && (!returnDate.trim() || !returnTime.trim())) {
      setError("Please enter your return date and time before paying.");
      return;
    }
    if (
      !canProceedWithoutExpressDropOff({
        eligible: expressSelection.eligible,
        selected: expressDropOffSelected,
        removalAcknowledged: expressRemovalAck,
      })
    ) {
      setExpressAckRequired(true);
      setError(
        "Please confirm you understand the free drop-off area before continuing without Express Drop-Off.",
      );
      return;
    }
    const blockers = getPaymentBookingBlockers(booking);
    if (blockers.length) {
      setError(blockers[0]);
      return;
    }

    if (depositChosen && !cardBalanceAgreed) {
      setError(CARD_BALANCE_AGREEMENT_REQUIRED_MESSAGE);
      return;
    }

    // Review line (owner approval 19 Dec 2026): note what the customer saw. Never blocks the booking.
    noteReviewNotice(customerEmail, mobileNumber);
    setPaying(true);
    try {
      const returnToken = createPaymentReturnToken();
      const checkout = await createPaymentCheckout({
        amount: displayPricing.totalGbp,
        description: `My Airport Taxi NI booking`,
        redirectUrl: buildPaymentRedirectUrl(returnToken),
        // The review line's choice goes with the booking (see reviewNoticeFields).
        booking: { ...booking, ...reviewNoticeFields() },
        quickQuoteId: quote.id,
        standardWebsiteAmount: displayPricing.transferFareGbp,
        expressDropOffSelected: expressSelection.eligible
          ? expressDropOffSelected
          : false,
        ...(depositChosen
          ? { paymentMethod: "DEPOSIT_CARD_BALANCE" as const, cardBalanceAgreementAccepted: true }
          : {}),
      });
      if (checkout.shortNotice && checkout.reference && checkout.cardHoldUrl) {
        // Stripe: the customer authorises a card hold now; the owner's approval
        // charges it and confirms the booking.
        window.location.assign(checkout.cardHoldUrl);
        return;
      }
      if (checkout.shortNotice && checkout.reference && checkout.whatsappUrl) {
        setShortNoticeResult({
          reference: checkout.reference,
          whatsappUrl: checkout.whatsappUrl,
          amountLabel:
            checkout.amountLabel ??
            (displayPricing
              ? formatQuickQuoteAmount(displayPricing.totalGbp)
              : quote.quotedAmountLabel),
          underMinimumNotice: checkout.underMinimumNotice === true || isAvailabilityRequest,
          noticeHours:
            checkout.minibusNotice || isMinibusNoticeRequest
              ? checkout.minimumBookingNoticeHours ??
                checkout.minimumNoticeHours ??
                minibusMinimumBookingNoticeHours
              : checkout.minimumBookingNoticeHours ??
                checkout.minimumNoticeHours ??
                minimumBookingNoticeHours,
          minibusNotice: checkout.minibusNotice === true || isMinibusNoticeRequest,
          luggageCapacity: checkout.luggageCapacity === true,
        });
        setPaying(false);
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
          amountLabel: formatQuickQuoteAmount(displayPricing.totalGbp),
          booking,
        },
        returnToken,
      );
      window.location.assign(checkout.paymentUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start payment");
      setPaying(false);
      // The stored price may have changed (for example a special price that has ended).
      // Show the current price, so the amount on screen is always the amount that would be paid.
      void showCurrentPriceAfterPaymentError(quote);
    }
  }

  async function showCurrentPriceAfterPaymentError(shown: QuickQuotePublicSummary) {
    try {
      const latest = await fetchQuickQuoteById(shown.id);
      if (
        latest.quotedAmountLabel !== shown.quotedAmountLabel ||
        latest.priceChange?.previousAmountLabel !== shown.priceChange?.previousAmountLabel
      ) {
        setQuote(latest);
        setPriceUpdatedFrom(null);
      }
    } catch (err) {
      if (err instanceof QuoteOfferEndedError) setOfferEnded({ message: err.message, fullPrice: err.fullPrice });
      // Otherwise keep the page as it is; the message above already tells the customer what happened.
    }
  }

  if (loading) {
    return (
      <div className="mx-auto w-full min-w-0 max-w-lg rounded-2xl border border-white/10 bg-navy-dark/70 p-6 text-center text-white/70">
        Loading your quote…
      </div>
    );
  }

  if (shortNoticeResult) {
    return (
      <div className="mx-auto w-full min-w-0 max-w-lg rounded-2xl border border-white/10 bg-navy-dark/70 p-6">
        <ShortNoticeRequestReceived
          reference={shortNoticeResult.reference}
          amountLabel={shortNoticeResult.amountLabel}
          whatsappUrl={shortNoticeResult.whatsappUrl}
          underMinimumNotice={shortNoticeResult.underMinimumNotice !== false}
          noticeHours={
            shortNoticeResult.minibusNotice
              ? shortNoticeResult.noticeHours ?? minibusMinimumBookingNoticeHours
              : shortNoticeResult.noticeHours ?? minimumBookingNoticeHours
          }
          luggageCapacity={shortNoticeResult.luggageCapacity === true}
          minibusNotice={shortNoticeResult.minibusNotice === true}
        />
      </div>
    );
  }

  if (offerEnded && !paying) {
    return (
      <div role="alert" data-offer-ended className="mx-auto w-full min-w-0 max-w-lg space-y-4 rounded-2xl border border-white/20 bg-navy-dark/70 p-6 text-center text-white">
        <p className="text-balance text-base">{offerEnded.message}</p>
        {offerEnded.fullPrice ? (
          <a className="btn-primary block w-full text-center" href={offerEnded.fullPrice.url}>Book at {offerEnded.fullPrice.amountLabel}</a>
        ) : (
          <Link className="btn-primary block w-full text-center" href="/#quote">Get a new quote</Link>
        )}
      </div>
    );
  }

  if (error && !quote) {
    return (
      <div className="mx-auto w-full min-w-0 max-w-lg break-words rounded-2xl border border-red-400/30 bg-navy-dark/70 p-6 text-center text-red-200">
        {error}
      </div>
    );
  }

  if (!quote || !journey) return null;
  const fareShare = repricing || scheduleDiffers ? null : eventFareShareLabel(displayPricing?.totalGbp ?? quote.quotedAmount, journey);

  return (
    <div className="mx-auto w-full min-w-0 max-w-lg space-y-5">
      <section className="min-w-0 overflow-hidden rounded-2xl border border-emerald/35 bg-emerald/10 px-4 py-6 text-center sm:px-5">
        <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Fixed fare</p>
        <p className="mt-1 break-words font-sans text-4xl font-extrabold tabular-nums text-white">
          {displayPricing
            ? formatQuickQuoteAmount(displayPricing.totalGbp)
            : quote.quotedAmountLabel}
        </p>
        {fareShare ? <p data-event-fare-share className="mt-1 text-sm font-semibold text-white">{fareShare}</p> : null}
        {repricing ? (
          <p className="mt-2 text-sm text-white/70" role="status">Updating the price for your new pickup time…</p>
        ) : priceUpdatedFrom ? (
          <p className="mt-2 text-sm text-white/70" role="status">
            Price updated for your new pickup time (was {priceUpdatedFrom}). Night, weekend and holiday times can change the fare.
          </p>
        ) : quote.priceChange?.reason === "special_price_ended" ? (
          <p className="mt-2 text-balance text-sm text-white/70" role="status" data-special-price-ended>
            {/* A non-breaking space keeps "(was £185)" on one line without a separate element. */}
            The special price for this time is no longer available (was{"\u00A0"}
            {quote.priceChange.previousAmountLabel}). Please check the price above before you pay.
          </p>
        ) : null}
        {expressSelection.eligible && expressSelection.airportCode ? (
          <div className="mt-3 space-y-1 text-left text-sm text-white/80">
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
        {quote.offer ? (
          <div data-offer-summary className="mt-3 space-y-1 text-white">
            <p className="text-sm">
              {quote.offer.percent}% off your vehicle fare: <span data-sqo-kept>was {formatOfferPence(quote.offer.originalPence)},</span> <span data-sqo-kept>you save {formatOfferPence(quote.offer.savingPence)}</span>
            </p>
            <p className="text-balance text-base font-bold"><OfferDeadline label={quote.offer.untilLabel} /></p>
            <p className="text-balance text-xs text-white/75">
              For this date and time. Please book with the {quote.offer.channel === "email" ? "email address" : "mobile number"} it was sent to.
            </p>
          </div>
        ) : null}
        <p className={quote.offer ? "hidden" : "mt-2 break-words text-sm text-white/70"}>
          {quote.expiresAt == null || quote.expiresAt === ""
            ? "Fixed price · no hidden extras"
            : `Price held until ${new Date(quote.expiresAt).toLocaleString("en-GB", {
                timeZone: "Europe/London",
                weekday: "short",
                day: "numeric",
                month: "short",
                hour: "2-digit",
                minute: "2-digit",
              })}`}
        </p>
        <PaymentMethodLogos className="mt-4" />
      </section>

      {expressSelection.eligible && expressSelection.airportCode && (!quote.offer || expressDropOffSelected) ? (
        <ExpressDropOffChoice
          mode="summary"
          terminalAccessIncluded={!expressOptional}
          editing={expressEditing}
          onEditingChange={setExpressEditing}
          airportCode={expressSelection.airportCode}
          feeGbp={expressSelection.legs[0]?.feeIfSelectedGbp}
          service={expressSelection.service ?? "drop-off"}
          allowFreeAlternative={expressOptional}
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
      ) : null}

      <section className="min-w-0 space-y-2 overflow-hidden rounded-2xl border border-white/10 bg-navy-dark/70 p-4 text-sm text-white/80 sm:p-5">
        <p className="text-xs font-semibold uppercase tracking-wide text-white/45">Journey</p>
        {journey.eventName ? (
          <p className="break-words">
            <span className="text-white/50">Event:</span> {journey.eventName}
          </p>
        ) : null}
        <p className="break-words">
          <span className="text-white/50">Pickup:</span> {journey.pickupAddress}
        </p>
        <p className="break-words">
          <span className="text-white/50">Drop-off:</span> {journey.dropoffAddress}
        </p>
        <p className="break-words">
          <span className="text-white/50">When:</span>{" "}
          {tripDate.trim() && tripTime.trim()
            ? plainUkDateTime(tripDate, tripTime)
            : "Not set"}
        </p>
        {journey.returnJourney ? (
          <p className="break-words">
            <span className="text-white/50">Return:</span>{" "}
            {returnDate.trim() && returnTime.trim()
              ? plainUkDateTime(returnDate, returnTime)
              : "Not set"}
          </p>
        ) : (
          <p>
            <span className="text-white/50">Type:</span> One-way
          </p>
        )}
        <div className="grid grid-cols-2 gap-3 pt-2">
          <div className="min-w-0">
            <label htmlFor="book-quote-date" className="mb-1 block text-xs text-white/45">Pickup date</label>
            {/* An offer's date and time can't change, so they are shown in words. A date picker shows the phone's own order. */}
            <input
              id="book-quote-date"
              type={quote.offer ? "text" : "date"}
              value={quote.offer ? formatBookingDate(tripDate) : tripDate}
              disabled={Boolean(quote.offer)}
              onChange={(e) => setTripDate(e.target.value)}
              className={`${fieldClass} block w-full min-w-0 max-w-full appearance-none`}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="book-quote-time" className="mb-1 block text-xs text-white/45">Pickup time</label>
            <input
              id="book-quote-time"
              type={quote.offer ? "text" : "time"}
              value={tripTime}
              disabled={Boolean(quote.offer)}
              onChange={(e) => setTripTime(e.target.value)}
              className={`${fieldClass} block w-full min-w-0 max-w-full appearance-none`}
            />
          </div>
        </div>
        {journey.returnJourney ? (
          <div className="grid grid-cols-2 gap-3">
            <div className="min-w-0">
              <label htmlFor="book-quote-return-date" className="mb-1 block text-xs text-white/45">Return date</label>
              <input
                id="book-quote-return-date"
                type="date"
                value={returnDate}
                onChange={(e) => setReturnDate(e.target.value)}
                className={`${fieldClass} block w-full min-w-0 max-w-full appearance-none`}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="book-quote-return-time" className="mb-1 block text-xs text-white/45">Return time</label>
              <input
                id="book-quote-return-time"
                type="time"
                value={returnTime}
                onChange={(e) => setReturnTime(e.target.value)}
                className={`${fieldClass} block w-full min-w-0 max-w-full appearance-none`}
              />
            </div>
          </div>
        ) : null}
        <p className="text-xs text-white/45">
          {quote.offer
            ? "Your offer is for this date and time. To travel at another time, use Change my journey."
            : "Date and time are required before secure payment. Empty fields show as Not set."}
        </p>
        <p>
          <span className="text-white/50">Passengers / bags:</span> {journey.passengers} /{" "}
          {journey.suitcases}
        </p>
      </section>

      {isCustomerSmartAvailabilityBlockMessage(error) && !isMinimumNoticeRequest ? (
        <div id="customer-smart-availability-blocked">
          <CustomerSmartAvailabilityBlocked
            message={error}
            requestedTripTime={blockDetail.blockedLeg === "return" ? returnTime : tripTime}
            nextAvailableTime={blockDetail.nextAvailableTime}
            nextTimeIsLanding={Boolean(blockDetail.blockedLeg === "return" ? journey && journey.airportCode && !journey.fromAirport : journey?.fromAirport)}
            blockedLeg={blockDetail.blockedLeg}
            dayFull={blockDetail.dayFull}
            alternativeTimes={availabilityAlternatives}
            onSelectAlternative={applyAvailabilityAlternative}
            onChooseAnotherTime={focusBookQuoteTime}
            onChooseAnotherDate={() => document.getElementById(blockDetail.blockedLeg === "return" ? "book-quote-return-date" : "book-quote-date")?.focus()}
          />
        </div>
      ) : null}

      <section className="min-w-0 space-y-3 overflow-hidden rounded-2xl border border-white/10 bg-navy-dark/70 p-4 sm:p-5">
        <p className="text-sm font-semibold text-white">Confirm your details</p>
        <div className="min-w-0">
          <input
            value={customerName}
            onChange={(e) => setCustomerName(e.target.value)}
            placeholder="Full name"
            autoComplete="name"
            className={fieldClass}
          />
        </div>
        <div className="min-w-0">
          <input
            value={mobileNumber}
            onChange={(e) => { setMobileNumber(e.target.value); setMarketingOptIn(false); }}
            placeholder="WhatsApp / mobile number"
            autoComplete="tel"
            inputMode="tel"
            className={fieldClass}
          />
        </div>
        <div className="min-w-0">
          <input
            type="email"
            value={customerEmail}
            onChange={(e) => { setCustomerEmail(e.target.value); setMarketingOptIn(false); }}
            placeholder="Email for confirmation"
            autoComplete="email"
            className={fieldClass}
          />
        </div>
        {journey.fromAirport ? (
          <div className="min-w-0 space-y-1.5">
            <label htmlFor="book-quote-flight-number" className="block text-xs font-medium text-white/60">
              Flight number <span className="font-normal text-white/40">(optional)</span>
            </label>
            <input
              id="book-quote-flight-number"
              value={flightNumber}
              onChange={(e) => setFlightNumber(e.target.value)}
              placeholder="e.g. EI304"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className={`${fieldClass} uppercase placeholder:normal-case`}
            />
            <p className="text-xs leading-snug text-white/55">
              Used to monitor your flight and adjust your collection time if your flight arrives
              early or is delayed.
            </p>
          </div>
        ) : null}
        {journey.returnJourney && !journey.fromAirport ? (
          <div className="min-w-0 space-y-1.5">
            <label
              htmlFor="book-quote-return-flight-number"
              className="block text-xs font-medium text-white/60"
            >
              Return flight number <span className="font-normal text-white/40">(optional)</span>
            </label>
            <input
              id="book-quote-return-flight-number"
              value={returnFlightNumber}
              onChange={(e) => setReturnFlightNumber(e.target.value)}
              placeholder="e.g. EI456"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className={`${fieldClass} uppercase placeholder:normal-case`}
            />
            <p className="text-xs leading-snug text-white/55">
              Used to monitor your flight and adjust your collection time if your flight arrives
              early or is delayed.
            </p>
          </div>
        ) : null}
        <label className="flex min-w-0 items-center gap-3 text-sm text-white/75">
          <input
            type="checkbox"
            checked={childSeatRequired}
            onChange={(e) => setChildSeatRequired(e.target.checked)}
            className="h-4 w-4 shrink-0 rounded"
          />
          <span className="min-w-0 break-words">Child seat required</span>
        </label>
      </section>

      <div className="min-w-0 space-y-2 sm:space-y-3">
        {isTooSoonPickup && !isOwnerNoAvailabilityMessage(error) ? (
          <TooSoonCheckoutNotice
            leadHours={minimumShortNoticeLeadHours}
            onChooseAnotherTime={focusBookQuoteTime}
            overnight={isOvernightTooSoon}
          />
        ) : null}
        {isMinibusNoticeRequest && !isOwnerNoAvailabilityMessage(error) ? (
          <MinibusNoticeCheckoutNotice />
        ) : null}
        {isMinimumNoticeRequest && !isOwnerNoAvailabilityMessage(error) ? (
          <ShortNoticeCheckoutNotice noticeHours={minimumBookingNoticeHours} />
        ) : null}
        {isTooSoonPickup ? null : (
        <BookingTermsConsent
          accepted={termsAccepted}
          onAcceptedChange={setTermsAccepted}
          mode={isAvailabilityRequest ? "booking-request" : "card-payment"}
          paymentAmountLabel={
            displayPricing
              ? formatQuickQuoteAmount(displayPricing.totalGbp)
              : quote.quotedAmountLabel
          }
          error={!termsAccepted && error.includes("Terms") ? error : undefined}
        />
        )}
        {/* Shown only to someone who ticked it a moment ago. It was agreed for that contact, so changing it asks again. */}
        {broughtAlong.marketingShown && !isTooSoonPickup ? <MarketingOptIn checked={marketingOptIn} onCheckedChange={setMarketingOptIn} /> : null}
        {isTooSoonPickup ? null : <ReviewRequestNotice startAsNoThanks={broughtAlong.noReviewRequest} />}
      </div>

      {isOwnerNoAvailabilityMessage(error) ? (
        <OwnerNoAvailabilityBlocked
          message={error}
          onChooseAnotherDate={() => {
            document.getElementById("book-quote-date")?.focus();
          }}
          onChooseAnotherTime={focusBookQuoteTime}
        />
      ) : isTooSoonPickup ? null : isCustomerSmartAvailabilityBlockMessage(error) && !isMinimumNoticeRequest ? null : (
        <div className="space-y-2 sm:space-y-3">
          {error ? <p className="break-words text-sm text-red-300">{error}</p> : null}
          {isAvailabilityRequest ? (
            <ShortNoticePaymentFollowUp windowHours={shortNoticeConfirmationWindowHours} />
          ) : (
            <p className="text-balance text-xs leading-relaxed text-white/70">
              {depositChosen ? "Your booking is confirmed once your deposit is paid." : "Your booking is confirmed once your payment is complete."}
            </p>
          )}
          {cardBalanceOffer?.eligible ? (
            <CardBalancePaymentChoice
              offer={cardBalanceOffer}
              dueDateLabel={cardBalanceDueDateLabel(tripDate, tripTime)}
              depositSelected={payDeposit}
              disabled={paying}
              onSelectDeposit={(deposit) => {
                setPayDeposit(deposit);
                // Choosing the deposit (with the Terms tick) accepts the balance terms shown.
                setCardBalanceAgreed(deposit);
                setError((prev) => (prev === CARD_BALANCE_AGREEMENT_REQUIRED_MESSAGE ? "" : prev));
              }}
            />
          ) : null}
          <button
            type="button"
            disabled={paying || repricing || (depositChosen && !cardBalanceAgreed)}
            onClick={() => void pay()}
            className="min-h-12 w-full max-w-full break-words rounded-xl bg-emerald px-4 py-3 text-base font-semibold leading-snug text-navy disabled:opacity-50"
          >
            {paying
              ? isAvailabilityRequest && !isMinimumNoticeRequest
                ? "Submitting booking request…"
                : "Starting secure payment…"
              : isMinibusNoticeRequest
                ? `${MINIBUS_NOTICE_CTA} — ${
                    displayPricing
                      ? formatQuickQuoteAmount(displayPricing.totalGbp)
                      : quote.quotedAmountLabel
                  }`
                : isMinimumNoticeRequest
                ? `Book Now — ${
                    displayPricing
                      ? formatQuickQuoteAmount(displayPricing.totalGbp)
                      : quote.quotedAmountLabel
                  }`
                : depositChosen && cardBalanceOffer
                  ? cardBalancePayButtonLabel(cardBalanceOffer.depositGbp)
                  : `Confirm Booking & Pay ${
                    displayPricing
                      ? formatQuickQuoteAmount(displayPricing.totalGbp)
                      : quote.quotedAmountLabel
                  }`}
          </button>
          {isAvailabilityRequest ? null : <PaymentMethodLogos className="pt-1" />}
        </div>
      )}
      {isAvailabilityRequest ? null : (
        <p className="break-words px-1 pb-[max(1rem,env(safe-area-inset-bottom))] text-center text-xs text-white/45">
          You’ll complete payment on our secure card payment page. Your card details go straight to our payment provider and are never stored by us.
        </p>
      )}
    </div>
  );
}

export default function BookQuoteCustomerClient() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto w-full min-w-0 max-w-lg rounded-2xl border border-white/10 bg-navy-dark/70 p-6 text-center text-white/70">
          Loading…
        </div>
      }
    >
      <BookQuoteInner />
    </Suspense>
  );
}
