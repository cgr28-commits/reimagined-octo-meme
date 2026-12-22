"use client";

import { useDashboardTerminalAccessFees } from "@/lib/use-dashboard-terminal-access";
import { useEffect, useMemo, useRef, useState } from "react";
import AddressInput from "@/components/AddressInput";
import OwnerSentQuotes from "@/components/OwnerSentQuotes";
import { ownerFareBreakdownLines, type OwnerFareBreakdown } from "@/lib/owner-fare-breakdown";
import CombinedAirportAccessSelector from "@/components/CombinedAirportAccessSelector";
import ExpressDropOffSelector from "@/components/ExpressDropOffSelector";
import {
  airportLabel,
  cleanExtractedText,
  countFieldValue,
  parseAirportCode,
  parseQuickQuoteMessage,
  type QuickQuoteAirportCode,
} from "../../../shared/quick-quote-parse";
import { KNOWN_EVENTS, upcomingKnownEvents } from "../../../shared/known-events";
import {
  QUICK_QUOTE_EVENT_NAME_MAX,
  applyQuickQuoteManualDiscount,
  assertQuickQuoteTransferFareFloor,
  cleanQuickQuoteEventName,
  formatQuickQuoteAmount,
  parseQuickQuoteManualTransferFare,
  quickQuoteMaxPassengersForVehicle,
  type QuickQuoteDiscountType,
  type QuickQuotePriceSource,
  type QuickQuoteValidityMode,
  type QuickQuoteVehicleChoice,
} from "../../../shared/quick-quote";
import {
  combinedFreeAlternativeAvailable,
  composeFareWithExpressDropOff,
  expressDropOffBreakdownLabel,
  resolveExpressDropOff,
  type ExpressDropOffAirportCode,
} from "../../../shared/express-drop-off";
import { formatReturnJourneyDiscountPercent } from "../../../shared/return-journey-discount";
import {
  calculateServerQuote,
  createOwnerQuickQuote,
} from "@/lib/quick-quote-api";
import { resolveTripRouteMetricsForAddresses } from "@/lib/route-point-resolver";
import type { TripRouteMetrics } from "@/lib/trip-route";
import {
  emptySelectedPlace,
  isPlaceSelected,
  placeDisplayText,
  quickSelectToPlace,
  detectAirportCodeFromPlace,
  type SelectedPlace,
} from "@/lib/selected-place";
import { resolveAirportTransferIntent } from "../../../shared/airport-transfer-intent";
import FiniteOptionSelect, {
  ONLINE_PASSENGER_OPTIONS,
  ONLINE_SUITCASE_OPTIONS,
  QUICK_QUOTE_MINIBUS_PASSENGER_OPTIONS,
  formatOnlineSuitcaseOption,
} from "@/components/FiniteOptionSelect";

const OWNER_KEY_STORAGE = "matni-owner-key";

const fieldClass =
  "quote-text-input min-h-12 rounded-xl border border-white/15 bg-navy px-3 text-base text-white";

const DISCOUNT_PERCENT_PRESETS = [5, 10, 15] as const;
const DISCOUNT_FIXED_PRESETS = [5, 10] as const;

type Draft = {
  pickupAddress: string;
  dropoffAddress: string;
  airportCode: QuickQuoteAirportCode | "";
  fromAirport: boolean;
  returnJourney: boolean;
  outboundDate: string;
  outboundTime: string;
  returnDate: string;
  returnTime: string;
  passengers: string;
  suitcases: string;
  childSeatRequired: boolean;
  flightNumber: string;
  vehicleChoice: QuickQuoteVehicleChoice;
  /** "" = no event, a known event id, or "other" (typed in eventOther). */
  eventChoice: string;
  eventOther: string;
};

const emptyDraft = (): Draft => ({
  pickupAddress: "",
  dropoffAddress: "",
  airportCode: "",
  fromAirport: false,
  returnJourney: false,
  outboundDate: "",
  outboundTime: "",
  returnDate: "",
  returnTime: "",
  passengers: "",
  suitcases: "",
  childSeatRequired: false,
  flightNumber: "",
  vehicleChoice: "Saloon",
  eventChoice: "",
  eventOther: "",
});

/** The event name sent with the quote: the picked event, or the one typed in. */
function draftEventName(draft: Draft): string | undefined {
  if (draft.eventChoice === "other") return cleanQuickQuoteEventName(draft.eventOther);
  const known = KNOWN_EVENTS.find((e) => e.id === draft.eventChoice);
  return known ? known.label : undefined;
}

function FieldLabel({
  label,
  flag,
}: {
  label: string;
  flag?: "missing" | "uncertain" | null;
}) {
  return (
    <div className="mb-1 flex min-w-0 items-center justify-between gap-2">
      <span className="min-w-0 truncate text-xs font-medium text-white/70">{label}</span>
      {flag === "missing" ? (
        <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-200">
          Missing
        </span>
      ) : null}
      {flag === "uncertain" ? (
        <span className="shrink-0 rounded bg-orange-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-200">
          Check
        </span>
      ) : null}
    </div>
  );
}

function isAirportAddress(value: string): boolean {
  return Boolean(parseAirportCode(value));
}

function resolveJourneyAddresses(
  pickupPlace: SelectedPlace,
  dropoffPlace: SelectedPlace,
  draft: Draft,
): { pickupAddress: string; dropoffAddress: string } {
  const pickupAddress = isPlaceSelected(pickupPlace)
    ? placeDisplayText(pickupPlace)
    : draft.pickupAddress.trim();
  const dropoffAddress = isPlaceSelected(dropoffPlace)
    ? placeDisplayText(dropoffPlace)
    : draft.dropoffAddress.trim();
  return { pickupAddress, dropoffAddress };
}

export default function QuickQuoteOwnerClient() {
  const dashboardTerminalAccess = useDashboardTerminalAccessFees();
  const [ownerKey, setOwnerKey] = useState(() => {
    if (typeof window === "undefined") return "";
    return localStorage.getItem(OWNER_KEY_STORAGE)?.trim() ?? "";
  });
  const [keyInput, setKeyInput] = useState("");
  const [paste, setPaste] = useState("");
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [pickupPlace, setPickupPlace] = useState<SelectedPlace>(() => emptySelectedPlace());
  const [dropoffPlace, setDropoffPlace] = useState<SelectedPlace>(() => emptySelectedPlace());
  const [uncertain, setUncertain] = useState<string[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [fareLabel, setFareLabel] = useState("");
  const [fareAmount, setFareAmount] = useState<number | null>(null);
  const [calculatedFareAmount, setCalculatedFareAmount] = useState<number | null>(null);
  const [ownerFareBreakdown, setOwnerFareBreakdown] = useState<OwnerFareBreakdown | null>(null);
  const [lastRouteMetrics, setLastRouteMetrics] = useState<TripRouteMetrics | null>(null);
  const [vehicleType, setVehicleType] = useState("");
  const [discountType, setDiscountType] = useState<QuickQuoteDiscountType>("none");
  const [discountValue, setDiscountValue] = useState(0);
  const [customDiscountInput, setCustomDiscountInput] = useState("");
  const [priceSource, setPriceSource] = useState<QuickQuotePriceSource>("website-pricing-engine");
  const [manualTransferFareInput, setManualTransferFareInput] = useState("");
  const [validityMode, setValidityMode] = useState<QuickQuoteValidityMode>("none");
  const [customValidityDays, setCustomValidityDays] = useState("14");
  const [expressDropOffSelected, setExpressDropOffSelected] = useState(true);
  const [expressRemovalAck, setExpressRemovalAck] = useState(false);
  const [expressAckRequired, setExpressAckRequired] = useState(false);
  const linkRevision = useRef(0);
  const [bookingUrl, setBookingUrl] = useState("");
  const [whatsappReply, setWhatsappReply] = useState("");
  const [flightTimeHint, setFlightTimeHint] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pickupSuggestToken, setPickupSuggestToken] = useState(0);
  const [dropoffSuggestToken, setDropoffSuggestToken] = useState(0);

  const maxPassengers = quickQuoteMaxPassengersForVehicle(draft.vehicleChoice);
  const passengerOptions =
    draft.vehicleChoice === "Minibus"
      ? QUICK_QUOTE_MINIBUS_PASSENGER_OPTIONS
      : ONLINE_PASSENGER_OPTIONS;

  const discountBreakdown = useMemo(() => {
    if (calculatedFareAmount == null) return null;
    return applyQuickQuoteManualDiscount(calculatedFareAmount, discountType, discountValue);
  }, [calculatedFareAmount, discountType, discountValue]);

  const expressSelection = useMemo(
    () =>
      resolveExpressDropOff({
        feesGbp: dashboardTerminalAccess,
        airportCode: draft.airportCode || null,
        fromAirport: draft.fromAirport,
        returnJourney: draft.returnJourney,
        selected: expressDropOffSelected,
      }),
    [
      dashboardTerminalAccess,
      draft.airportCode,
      draft.fromAirport,
      draft.returnJourney,
      expressDropOffSelected,
    ],
  );

  const pricedFare = useMemo(() => {
    if (!discountBreakdown) return null;
    return composeFareWithExpressDropOff({
      transferFareGbp: discountBreakdown.customerFare,
      expressDropOffFeeGbp: expressSelection.feeGbp,
    });
  }, [discountBreakdown, expressSelection.feeGbp]);

  // Changing airport / direction / return mode clears stale Express Drop-Off choice.
  useEffect(() => {
    setExpressDropOffSelected(true);
    setExpressRemovalAck(false);
    setExpressAckRequired(false);
  }, [draft.airportCode, draft.fromAirport, draft.returnJourney]);

  const flagFor = (name: string): "missing" | "uncertain" | null => {
    if (missing.includes(name)) return "missing";
    if (uncertain.includes(name)) return "uncertain";
    return null;
  };

  const canCalculate = useMemo(() => {
    const { pickupAddress, dropoffAddress } = resolveJourneyAddresses(
      pickupPlace,
      dropoffPlace,
      draft,
    );
    if (!pickupAddress || !dropoffAddress) return false;
    // Date/time optional for fare calculation — customer must set before payment.
    const pax = Number(draft.passengers);
    const bags = Number(draft.suitcases);
    const maxPax = quickQuoteMaxPassengersForVehicle(draft.vehicleChoice);
    if (!Number.isInteger(pax) || pax < 1 || pax > maxPax) return false;
    if (!Number.isInteger(bags) || bags < 0) return false;
    if (
      draft.returnJourney &&
      ((draft.returnDate && !draft.returnTime) || (!draft.returnDate && draft.returnTime))
    ) {
      return false;
    }
    return true;
  }, [draft, pickupPlace, dropoffPlace]);

  function clearBookingLink() {
    linkRevision.current += 1;
    setBookingUrl("");
    setWhatsappReply("");
  }

  function clearQuoteOutputs() {
    setFareAmount(null);
    setFareLabel("");
    setCalculatedFareAmount(null);
    setOwnerFareBreakdown(null);
    setLastRouteMetrics(null);
    setVehicleType("");
    clearBookingLink();
  }

  function resetDiscount() {
    setDiscountType("none");
    setDiscountValue(0);
    setCustomDiscountInput("");
  }

  function resetPriceSource() {
    setPriceSource("website-pricing-engine");
    setManualTransferFareInput("");
  }

  function invalidateLinkForValidityChange() {
    clearBookingLink();
    setNotice(calculatedFareAmount == null ? "" : "Generate a new booking link to use this time limit.");
  }

  function resetValidity() {
    setValidityMode("none");
    setCustomValidityDays("14");
  }

  function applyManualTransferFare() {
    const parsed = parseQuickQuoteManualTransferFare(manualTransferFareInput);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    const discounted = applyQuickQuoteManualDiscount(parsed.amount, discountType, discountValue);
    const floor = assertQuickQuoteTransferFareFloor(discounted.customerFare);
    if (!floor.ok) {
      setError(floor.message);
      return;
    }
    setError("");
    setPriceSource("owner-manual");
    setCalculatedFareAmount(parsed.amount);
    const composed = composeFareWithExpressDropOff({
      transferFareGbp: discounted.customerFare,
      expressDropOffFeeGbp: resolveExpressDropOff({
        feesGbp: dashboardTerminalAccess,
        airportCode: draft.airportCode || null,
        fromAirport: draft.fromAirport,
        returnJourney: draft.returnJourney,
        selected: expressDropOffSelected,
      }).feeGbp,
    });
    setFareAmount(composed.totalGbp);
    setFareLabel(formatQuickQuoteAmount(composed.totalGbp));
    setVehicleType(
      draft.vehicleChoice === "Minibus"
        ? "Minibus (partner / on request)"
        : draft.vehicleChoice === "Estate"
          ? "Estate Car"
          : "Standard Saloon",
    );
    clearBookingLink();
    setNotice("Manual transfer price applied — generate the booking link when ready.");
  }

  function resetExpressDropOff() {
    setExpressDropOffSelected(true);
    setExpressRemovalAck(false);
    setExpressAckRequired(false);
  }

  function setVehicleChoice(choice: QuickQuoteVehicleChoice) {
    const maxPax = quickQuoteMaxPassengersForVehicle(choice);
    setDraft((d) => {
      const pax = Number(d.passengers);
      const nextPassengers =
        Number.isInteger(pax) && pax > maxPax ? String(maxPax) : d.passengers;
      return { ...d, vehicleChoice: choice, passengers: nextPassengers };
    });
    clearQuoteOutputs();
  }

  function applyDiscountPreset(type: QuickQuoteDiscountType, value: number) {
    setDiscountType(type);
    setDiscountValue(value);
    setCustomDiscountInput("");
    clearBookingLink();
    if (calculatedFareAmount != null) {
      const next = applyQuickQuoteManualDiscount(calculatedFareAmount, type, value);
      const composed = composeFareWithExpressDropOff({
        transferFareGbp: next.customerFare,
        expressDropOffFeeGbp: resolveExpressDropOff({
          feesGbp: dashboardTerminalAccess,
          airportCode: draft.airportCode || null,
          fromAirport: draft.fromAirport,
          returnJourney: draft.returnJourney,
          selected: expressDropOffSelected,
        }).feeGbp,
      });
      setFareAmount(composed.totalGbp);
      setFareLabel(formatQuickQuoteAmount(composed.totalGbp));
    }
  }

  function applyCustomDiscount(type: QuickQuoteDiscountType) {
    const raw = Number(customDiscountInput);
    if (!Number.isFinite(raw) || raw < 0) {
      setError(type === "percent" ? "Enter a valid percentage." : "Enter a valid £ amount.");
      return;
    }
    setError("");
    applyDiscountPreset(type, raw);
  }

  function unlock() {
    const key = keyInput.trim();
    if (!key) {
      setError("Enter your OWNER_ACCESS_KEY.");
      return;
    }
    localStorage.setItem(OWNER_KEY_STORAGE, key);
    setOwnerKey(key);
    setError("");
  }

  function startAgain() {
    setPaste("");
    setDraft(emptyDraft());
    setPickupPlace(emptySelectedPlace());
    setDropoffPlace(emptySelectedPlace());
    setUncertain([]);
    setMissing([]);
    clearQuoteOutputs();
    resetDiscount();
    resetPriceSource();
    resetValidity();
    resetExpressDropOff();
    setFlightTimeHint("");
    setError("");
    setNotice("Started again.");
  }

  function applyAirport(code: QuickQuoteAirportCode) {
    const place = quickSelectToPlace(code);
    if (!place) return;
    const label = placeDisplayText(place) || airportLabel(code);
    const fromAirport = draft.fromAirport;
    if (fromAirport) {
      setPickupPlace(place);
      setDropoffPlace((prev) => (isAirportAddress(draft.dropoffAddress) ? emptySelectedPlace() : prev));
      setDraft((prev) => ({
        ...prev,
        airportCode: code,
        pickupAddress: label,
        dropoffAddress: isAirportAddress(prev.dropoffAddress) ? "" : prev.dropoffAddress,
      }));
    } else {
      setDropoffPlace(place);
      setPickupPlace((prev) => (isAirportAddress(draft.pickupAddress) ? emptySelectedPlace() : prev));
      setDraft((prev) => ({
        ...prev,
        airportCode: code,
        dropoffAddress: label,
        pickupAddress: isAirportAddress(prev.pickupAddress) ? "" : prev.pickupAddress,
      }));
    }
    clearQuoteOutputs();
  }

  function setDirection(fromAirport: boolean) {
    const code = draft.airportCode;
    if (!code) {
      setDraft((prev) => ({ ...prev, fromAirport }));
      clearQuoteOutputs();
      return;
    }
    const place = quickSelectToPlace(code);
    if (!place) {
      setDraft((prev) => ({ ...prev, fromAirport }));
      clearQuoteOutputs();
      return;
    }
    const airportText = placeDisplayText(place) || airportLabel(code);

    if (fromAirport) {
      const customerSide =
        !isAirportAddress(draft.dropoffAddress) && draft.dropoffAddress.trim()
          ? draft.dropoffAddress
          : !isAirportAddress(draft.pickupAddress) && draft.pickupAddress.trim()
            ? draft.pickupAddress
            : "";
      setPickupPlace(place);
      setDropoffPlace(emptySelectedPlace());
      setDraft((prev) => ({
        ...prev,
        fromAirport: true,
        pickupAddress: airportText,
        dropoffAddress: customerSide,
      }));
    } else {
      const customerSide =
        !isAirportAddress(draft.pickupAddress) && draft.pickupAddress.trim()
          ? draft.pickupAddress
          : !isAirportAddress(draft.dropoffAddress) && draft.dropoffAddress.trim()
            ? draft.dropoffAddress
            : "";
      setDropoffPlace(place);
      setPickupPlace(emptySelectedPlace());
      setDraft((prev) => ({
        ...prev,
        fromAirport: false,
        dropoffAddress: airportText,
        pickupAddress: customerSide,
      }));
    }
    clearQuoteOutputs();
  }

  function extract() {
    setError("");
    setNotice("");
    clearQuoteOutputs();
    setFlightTimeHint("");
    if (!paste.trim()) {
      setError("Paste a WhatsApp message first.");
      return;
    }
    const parsed = parseQuickQuoteMessage(paste);
    const passengersRaw = countFieldValue(parsed.passengers.value);
    const suitcasesRaw = countFieldValue(parsed.suitcases.value);
    const maxPax = quickQuoteMaxPassengersForVehicle(draft.vehicleChoice);
    const passengers =
      passengersRaw && Number(passengersRaw) > maxPax
        ? String(maxPax)
        : passengersRaw && Number(passengersRaw) >= 1
          ? String(Math.min(maxPax, Math.max(1, Number(passengersRaw))))
          : passengersRaw;
    const suitcasesNum = Number(suitcasesRaw);
    const suitcases =
      suitcasesRaw && Number.isFinite(suitcasesNum)
        ? String(suitcasesNum >= 5 ? 5 : Math.max(0, suitcasesNum))
        : suitcasesRaw;
    const airportCode = parsed.airportCode.value ?? "";
    const fromAirport = parsed.fromAirport.value ?? false;
    let nextPickup = cleanExtractedText(parsed.pickupAddress.value ?? "");
    let nextDropoff = cleanExtractedText(parsed.dropoffAddress.value ?? "");
    let nextPickupPlace = emptySelectedPlace();
    let nextDropoffPlace = emptySelectedPlace();
    const flightNumber =
      parsed.flightNumber.value && !/^BT\d/i.test(parsed.flightNumber.value)
        ? parsed.flightNumber.value
        : "";

    if (airportCode === "BFS" || airportCode === "BHD" || airportCode === "DUB") {
      const airportPlace = quickSelectToPlace(airportCode);
      if (airportPlace) {
        const airportText = placeDisplayText(airportPlace) || airportLabel(airportCode);
        if (fromAirport) {
          nextPickupPlace = airportPlace;
          nextPickup = airportText;
        } else {
          nextDropoffPlace = airportPlace;
          nextDropoff = airportText;
        }
      }
    }

    const nextDraft: Draft = {
      pickupAddress: nextPickup,
      dropoffAddress: nextDropoff,
      airportCode,
      fromAirport,
      returnJourney: parsed.returnJourney.value ?? false,
      outboundDate: parsed.outboundDate.value ?? "",
      outboundTime: parsed.outboundTime.value ?? "",
      returnDate: parsed.returnDate.value ?? "",
      returnTime: parsed.returnTime.value ?? "",
      passengers,
      suitcases,
      childSeatRequired: parsed.childSeatRequired.value ?? false,
      flightNumber,
      vehicleChoice: draft.vehicleChoice,
      // Reading a pasted message keeps whatever event was already picked.
      eventChoice: draft.eventChoice,
      eventOther: draft.eventOther,
    };

    setPickupPlace(nextPickupPlace);
    setDropoffPlace(nextDropoffPlace);
    setDraft(nextDraft);

    // Kick Places search for unconfirmed (non-airport) addresses — one-tap confirm.
    if (!isPlaceSelected(nextPickupPlace) && nextPickup.trim().length >= 3) {
      setPickupSuggestToken((n) => n + 1);
    }
    if (!isPlaceSelected(nextDropoffPlace) && nextDropoff.trim().length >= 3) {
      setDropoffSuggestToken((n) => n + 1);
    }

    // Missing badges from what actually landed in React state — not parser alone.
    const nextMissing: string[] = [];
    if (!nextDraft.pickupAddress.trim()) nextMissing.push("pickupAddress");
    if (!nextDraft.dropoffAddress.trim()) nextMissing.push("dropoffAddress");
    if (!nextDraft.outboundDate) nextMissing.push("outboundDate");
    if (!nextDraft.outboundTime) nextMissing.push("outboundTime");
    if (!nextDraft.passengers.trim()) nextMissing.push("passengers");
    if (!nextDraft.suitcases.trim()) nextMissing.push("suitcases");
    if (nextDraft.returnJourney) {
      if (!nextDraft.returnDate) nextMissing.push("returnDate");
      if (!nextDraft.returnTime) nextMissing.push("returnTime");
    }
    setUncertain(parsed.uncertainFields);
    setMissing(nextMissing);
    setFlightTimeHint(parsed.flightTime.value ?? "");

    if (nextMissing.length || parsed.uncertainFields.length) {
      setNotice(
        "Review highlighted fields. Tap a suggested address to confirm, then Calculate Quote.",
      );
    } else if (!isPlaceSelected(nextPickupPlace) || !isPlaceSelected(nextDropoffPlace)) {
      setNotice(
        "Details extracted — tap the suggested address below to confirm, then Calculate Quote.",
      );
    } else {
      setNotice("Details extracted — check everything looks right, then Calculate Quote.");
    }
  }

  async function calculate() {
    setError("");
    setNotice("");
    clearBookingLink();
    if (!canCalculate) {
      setError("Fill all required journey fields first (including return date/time when return).");
      return;
    }
    const passengers = Number(draft.passengers);
    const maxPax = quickQuoteMaxPassengersForVehicle(draft.vehicleChoice);
    if (passengers > maxPax) {
      setError(
        draft.vehicleChoice === "Minibus"
          ? `Minibus quotes are limited to ${maxPax} passengers.`
          : `${draft.vehicleChoice} quotes are limited to ${maxPax} passengers. Switch to Minibus for larger parties.`,
      );
      return;
    }
    const { pickupAddress, dropoffAddress } = resolveJourneyAddresses(
      pickupPlace,
      dropoffPlace,
      draft,
    );
    if (!isPlaceSelected(pickupPlace) && !isAirportAddress(pickupAddress)) {
      setError("Select the pickup address from the suggestions list.");
      return;
    }
    if (!isPlaceSelected(dropoffPlace) && !isAirportAddress(dropoffAddress)) {
      setError("Select the destination address from the suggestions list.");
      return;
    }
    setBusy(true);
    try {
      // Resolve driving distance in the browser (same path as public TripMap /
      // Personal Quotes). Worker OSRM/geocode alone is not reliable for every
      // premises pick, and missing metrics silently skipped the BFS floor.
      // Prefer browser metrics (OSRM works in most browsers). If geocode/OSRM
      // fail locally, still ask the Worker — it can geocode with the server
      // Places key and estimate distance when OSRM is blocked from Cloudflare.
      const routeMetrics = await resolveTripRouteMetricsForAddresses(
        {
          address: pickupAddress,
          lat: pickupPlace.lat,
          lng: pickupPlace.lng,
        },
        {
          address: dropoffAddress,
          lat: dropoffPlace.lat,
          lng: dropoffPlace.lng,
        },
      );
      if (routeMetrics) {
        setLastRouteMetrics(routeMetrics);
      }

      const inferred = resolveAirportTransferIntent({
        airportCode: draft.airportCode || null,
        fromAirport: draft.fromAirport,
        pickupAddress,
        dropoffAddress,
      });
      const airportCode =
        inferred && inferred.airportCode !== "LDY"
          ? inferred.airportCode
          : draft.airportCode || null;
      const fromAirport = inferred?.fromAirport ?? draft.fromAirport;
      if (
        airportCode &&
        (airportCode !== draft.airportCode || fromAirport !== draft.fromAirport)
      ) {
        setDraft((d) => ({ ...d, airportCode, fromAirport }));
      }

      const result = await calculateServerQuote(
        {
          pickupAddress,
          dropoffAddress,
          airportCode,
          fromAirport,
          returnJourney: draft.returnJourney,
          outboundDate: draft.outboundDate,
          outboundTime: draft.outboundTime,
          returnDate: draft.returnJourney ? draft.returnDate : undefined,
          returnTime: draft.returnJourney ? draft.returnTime : undefined,
          passengers,
          suitcases: Number(draft.suitcases),
          childSeatRequired: draft.childSeatRequired,
          flightNumber: draft.flightNumber.trim() || undefined,
          vehicleChoice: draft.vehicleChoice,
          pickupLat: pickupPlace.lat ?? undefined,
          pickupLng: pickupPlace.lng ?? undefined,
          dropoffLat: dropoffPlace.lat ?? undefined,
          dropoffLng: dropoffPlace.lng ?? undefined,
          routeMetrics: routeMetrics ?? undefined,
        },
        ownerKey,
      );
      if (!result.ok) {
        setFareAmount(null);
        setFareLabel("");
        setCalculatedFareAmount(null);
        setOwnerFareBreakdown(null);
        setError(result.message);
        return;
      }
      setCalculatedFareAmount(result.amount);
      setOwnerFareBreakdown(result.ownerFareBreakdown ?? null);
      setPriceSource("website-pricing-engine");
      const discounted = applyQuickQuoteManualDiscount(
        result.amount,
        discountType,
        discountValue,
      );
      const express = resolveExpressDropOff({
        feesGbp: dashboardTerminalAccess,
        airportCode: airportCode,
        fromAirport,
        returnJourney: draft.returnJourney,
        selected: expressDropOffSelected,
      });
      const composed = composeFareWithExpressDropOff({
        transferFareGbp: discounted.customerFare,
        expressDropOffFeeGbp: express.feeGbp,
      });
      setFareAmount(composed.totalGbp);
      setFareLabel(formatQuickQuoteAmount(composed.totalGbp));
      setVehicleType(result.vehicleType);
      setNotice(
        express.eligible
          ? "Calculated fare ready. Confirm Express Drop-Off, apply an optional discount if needed, then generate a booking link."
          : "Calculated fare ready. Apply an optional discount if needed, then generate a booking link.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not calculate fare");
    } finally {
      setBusy(false);
    }
  }

  async function generateLink() {
    clearBookingLink();
    const revision = linkRevision.current;
    setError("");
    setNotice("");
    if (!ownerKey) {
      setError("Unlock with OWNER_ACCESS_KEY first.");
      return;
    }
    if (calculatedFareAmount == null || fareAmount == null) {
      setError("Calculate the quote first.");
      return;
    }
    if (
      expressSelection.eligible &&
      !expressDropOffSelected &&
      !expressRemovalAck
    ) {
      setExpressAckRequired(true);
      setError(
        "Please confirm you understand the free drop-off area before continuing without Express Drop-Off.",
      );
      return;
    }
    const { pickupAddress, dropoffAddress } = resolveJourneyAddresses(
      pickupPlace,
      dropoffPlace,
      draft,
    );
    setBusy(true);
    try {
      let routeMetrics = lastRouteMetrics;
      if (!routeMetrics) {
        routeMetrics = await resolveTripRouteMetricsForAddresses(
          {
            address: pickupAddress,
            lat: pickupPlace.lat,
            lng: pickupPlace.lng,
          },
          {
            address: dropoffAddress,
            lat: dropoffPlace.lat,
            lng: dropoffPlace.lng,
          },
        );
        if (routeMetrics) {
          setLastRouteMetrics(routeMetrics);
        }
      }

      const inferred = resolveAirportTransferIntent({
        airportCode: draft.airportCode || null,
        fromAirport: draft.fromAirport,
        pickupAddress,
        dropoffAddress,
      });
      const airportCode =
        inferred && inferred.airportCode !== "LDY"
          ? inferred.airportCode
          : draft.airportCode || null;
      const fromAirport = inferred?.fromAirport ?? draft.fromAirport;

      const created = await createOwnerQuickQuote(ownerKey, {
        pickupAddress,
        dropoffAddress,
        airportCode,
        fromAirport,
        returnJourney: draft.returnJourney,
        outboundDate: draft.outboundDate,
        outboundTime: draft.outboundTime,
        returnDate: draft.returnJourney ? draft.returnDate : undefined,
        returnTime: draft.returnJourney ? draft.returnTime : undefined,
        passengers: Number(draft.passengers),
        suitcases: Number(draft.suitcases),
        childSeatRequired: draft.childSeatRequired,
        flightNumber: draft.flightNumber.trim() || undefined,
        eventName: draftEventName(draft),
        vehicleChoice: draft.vehicleChoice,
        vehicleType: vehicleType || undefined,
        discountType,
        discountValue,
        priceSource,
        ...(priceSource === "owner-manual" && calculatedFareAmount != null
          ? { manualTransferFare: calculatedFareAmount }
          : {}),
        validityMode,
        ...(validityMode === "custom"
          ? { validityDays: Math.floor(Number(customValidityDays)) }
          : {}),
        expressDropOffSelected: expressSelection.eligible
          ? expressDropOffSelected
          : false,
        pickupLat: pickupPlace.lat ?? undefined,
        pickupLng: pickupPlace.lng ?? undefined,
        dropoffLat: dropoffPlace.lat ?? undefined,
        dropoffLng: dropoffPlace.lng ?? undefined,
        routeMetrics: routeMetrics ?? undefined,
      });
      if (revision !== linkRevision.current) return;
      setBookingUrl(created.bookingUrl);
      setWhatsappReply(created.whatsappReply);
      setCalculatedFareAmount(
        typeof created.quote.calculatedAmount === "number"
          ? created.quote.calculatedAmount
          : calculatedFareAmount,
      );
      setFareAmount(created.quote.quotedAmount);
      setFareLabel(created.quote.quotedAmountLabel);
      if (created.quote.discountType) {
        setDiscountType(created.quote.discountType);
      }
      if (typeof created.quote.discountValue === "number") {
        setDiscountValue(created.quote.discountValue);
      }
      setNotice("Booking link ready — Copy WhatsApp Reply.");
    } catch (err) {
      if (revision === linkRevision.current) {
        setError(err instanceof Error ? err.message : "Could not create booking link");
      }
    } finally {
      setBusy(false);
    }
  }

  async function copyReply() {
    if (!whatsappReply) {
      setError("Generate a booking link first.");
      return;
    }
    try {
      await navigator.clipboard.writeText(whatsappReply);
      setNotice("WhatsApp reply copied.");
    } catch {
      setError("Could not copy — select the reply text manually.");
    }
  }

  if (!ownerKey) {
    return (
      <section className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-navy-dark/70 p-4">
        <p className="text-sm text-white/75">
          Enter your live <span className="text-white">OWNER_ACCESS_KEY</span> (same as the owner
          dashboard). It stays on this phone only.
        </p>
        <input
          type="password"
          value={keyInput}
          onChange={(e) => setKeyInput(e.target.value)}
          placeholder="OWNER_ACCESS_KEY"
          className={fieldClass}
        />
        {error ? <p className="break-words text-sm text-red-300">{error}</p> : null}
        <button
          type="button"
          onClick={unlock}
          className="min-h-12 w-full max-w-full rounded-xl bg-emerald px-4 text-base font-semibold text-navy"
        >
          Unlock Quick Quote
        </button>
      </section>
    );
  }

  return (
    <div className="w-full min-w-0 max-w-full space-y-5">
      <section className="min-w-0 space-y-3">
        <label className="block text-sm font-medium text-white/80">Paste WhatsApp message</label>
        <textarea
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          rows={7}
          placeholder="Paste the customer’s WhatsApp enquiry here…"
          className="quote-text-input w-full max-w-full rounded-2xl border border-white/15 bg-navy-dark/80 px-4 py-3 text-base leading-relaxed text-white placeholder:text-white/35"
        />
        <button
          type="button"
          onClick={extract}
          className="min-h-12 w-full max-w-full rounded-xl bg-white px-4 text-base font-semibold text-navy"
        >
          Extract journey details
        </button>
      </section>

      <section className="min-w-0 space-y-3 overflow-hidden rounded-2xl border border-white/10 bg-navy-dark/60 p-4">
        <p className="text-sm font-semibold text-white">Airport shortcuts</p>
        <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-3">
          {(
            [
              ["BFS", "Belfast International"],
              ["BHD", "Belfast City"],
              ["DUB", "Dublin Airport"],
            ] as const
          ).map(([code, label]) => (
            <button
              key={code}
              type="button"
              onClick={() => applyAirport(code)}
              className={`min-h-11 min-w-0 rounded-xl border px-3 text-sm font-medium ${
                draft.airportCode === code
                  ? "border-emerald bg-emerald/15 text-emerald"
                  : "border-white/15 text-white/85"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setDirection(true)}
            className={`min-h-11 min-w-0 rounded-xl border text-sm ${
              draft.fromAirport ? "border-emerald text-emerald" : "border-white/15 text-white/80"
            }`}
          >
            From airport
          </button>
          <button
            type="button"
            onClick={() => setDirection(false)}
            className={`min-h-11 min-w-0 rounded-xl border text-sm ${
              !draft.fromAirport ? "border-emerald text-emerald" : "border-white/15 text-white/80"
            }`}
          >
            To airport
          </button>
        </div>
      </section>

      <section className="min-w-0 space-y-3 overflow-hidden rounded-2xl border border-white/10 bg-navy-dark/60 p-4">
        <p className="text-sm font-semibold text-white">Journey details</p>

        <div className="min-w-0">
          <FieldLabel label="Pickup address" flag={flagFor("pickupAddress")} />
          <AddressInput
            id="qq-pickup"
            name="qq-pickup"
            hideLabel
            label="Pickup address"
            value={draft.pickupAddress}
            onChange={(value) => {
              setDraft((d) => ({ ...d, pickupAddress: value }));
              setPickupPlace(emptySelectedPlace());
              clearQuoteOutputs();
            }}
            onSelectPlace={(place) => {
              setPickupPlace(place);
              setDraft((d) => {
                const pickupAddress = placeDisplayText(place);
                const next = { ...d, pickupAddress };
                const inferred = resolveAirportTransferIntent({
                  airportCode:
                    detectAirportCodeFromPlace(place) ||
                    detectAirportCodeFromPlace(dropoffPlace) ||
                    d.airportCode ||
                    null,
                  fromAirport: detectAirportCodeFromPlace(place)
                    ? true
                    : detectAirportCodeFromPlace(dropoffPlace)
                      ? false
                      : d.fromAirport,
                  pickupAddress,
                  dropoffAddress: placeDisplayText(dropoffPlace) || d.dropoffAddress,
                });
                if (inferred && inferred.airportCode !== "LDY") {
                  next.airportCode = inferred.airportCode;
                  next.fromAirport = inferred.fromAirport;
                }
                return next;
              });
              clearQuoteOutputs();
              setMissing((m) => m.filter((x) => x !== "pickupAddress"));
            }}
            confirmedPlace={isPlaceSelected(pickupPlace) ? pickupPlace : null}
            requireSuggestion={false}
            disableAutoScroll
            autoSuggestToken={pickupSuggestToken}
            autoConfirmExactMatch
            placeholder="Type address — then tap a suggestion"
            helperText="Suggestions open after extract — tap once to confirm"
            airportCode="A2A"
            className="min-w-0"
          />
        </div>
        <div className="min-w-0">
          <FieldLabel label="Destination address" flag={flagFor("dropoffAddress")} />
          <AddressInput
            id="qq-dropoff"
            name="qq-dropoff"
            hideLabel
            label="Destination address"
            value={draft.dropoffAddress}
            onChange={(value) => {
              setDraft((d) => ({ ...d, dropoffAddress: value }));
              setDropoffPlace(emptySelectedPlace());
              clearQuoteOutputs();
            }}
            onSelectPlace={(place) => {
              setDropoffPlace(place);
              setDraft((d) => {
                const dropoffAddress = placeDisplayText(place);
                const next = { ...d, dropoffAddress };
                const inferred = resolveAirportTransferIntent({
                  airportCode:
                    detectAirportCodeFromPlace(pickupPlace) ||
                    detectAirportCodeFromPlace(place) ||
                    d.airportCode ||
                    null,
                  fromAirport: detectAirportCodeFromPlace(pickupPlace)
                    ? true
                    : detectAirportCodeFromPlace(place)
                      ? false
                      : d.fromAirport,
                  pickupAddress: placeDisplayText(pickupPlace) || d.pickupAddress,
                  dropoffAddress,
                });
                if (inferred && inferred.airportCode !== "LDY") {
                  next.airportCode = inferred.airportCode;
                  next.fromAirport = inferred.fromAirport;
                }
                return next;
              });
              clearQuoteOutputs();
              setMissing((m) => m.filter((x) => x !== "dropoffAddress"));
            }}
            confirmedPlace={isPlaceSelected(dropoffPlace) ? dropoffPlace : null}
            requireSuggestion={false}
            disableAutoScroll
            autoSuggestToken={dropoffSuggestToken}
            autoConfirmExactMatch
            placeholder="Type address — then tap a suggestion"
            helperText="Suggestions open after extract — tap once to confirm"
            airportCode="A2A"
            className="min-w-0"
          />
        </div>

        <div className="grid min-w-0 grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              setDraft((d) => ({ ...d, returnJourney: false, returnDate: "", returnTime: "" }));
              clearQuoteOutputs();
            }}
            className={`min-h-11 min-w-0 rounded-xl border text-sm ${
              !draft.returnJourney ? "border-emerald text-emerald" : "border-white/15 text-white/80"
            }`}
          >
            One-way
          </button>
          <button
            type="button"
            onClick={() => {
              setDraft((d) => ({ ...d, returnJourney: true }));
              clearQuoteOutputs();
            }}
            className={`min-h-11 min-w-0 rounded-xl border text-sm ${
              draft.returnJourney ? "border-emerald text-emerald" : "border-white/15 text-white/80"
            }`}
          >
            Return
          </button>
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <FieldLabel label="Outbound date" flag={flagFor("outboundDate")} />
            <input
              type="date"
              value={draft.outboundDate}
              onChange={(e) => {
                setDraft((d) => ({ ...d, outboundDate: e.target.value }));
                clearQuoteOutputs();
                setMissing((m) => m.filter((x) => x !== "outboundDate"));
              }}
              className={fieldClass}
            />
          </div>
          <div className="min-w-0">
            <FieldLabel label="Outbound time" flag={flagFor("outboundTime")} />
            <input
              type="time"
              value={draft.outboundTime}
              onChange={(e) => {
                setDraft((d) => ({ ...d, outboundTime: e.target.value }));
                clearQuoteOutputs();
                setMissing((m) => m.filter((x) => x !== "outboundTime"));
              }}
              className={fieldClass}
            />
          </div>
        </div>

        {draft.returnJourney ? (
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="min-w-0">
              <FieldLabel
                label="Return date"
                flag={!draft.returnDate ? "missing" : flagFor("returnDate")}
              />
              <input
                type="date"
                value={draft.returnDate}
                onChange={(e) => {
                  setDraft((d) => ({ ...d, returnDate: e.target.value }));
                  clearQuoteOutputs();
                }}
                className={fieldClass}
              />
            </div>
            <div className="min-w-0">
              <FieldLabel
                label="Return time"
                flag={!draft.returnTime ? "missing" : flagFor("returnTime")}
              />
              <input
                type="time"
                value={draft.returnTime}
                onChange={(e) => {
                  setDraft((d) => ({ ...d, returnTime: e.target.value }));
                  clearQuoteOutputs();
                }}
                className={fieldClass}
              />
            </div>
          </div>
        ) : null}

        <div className="min-w-0">
          <FieldLabel label="Vehicle" />
          <div className="grid min-w-0 grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => setVehicleChoice("Saloon")}
              className={`min-h-11 min-w-0 rounded-xl border text-sm ${
                draft.vehicleChoice === "Saloon"
                  ? "border-emerald text-emerald"
                  : "border-white/15 text-white/80"
              }`}
            >
              Saloon
            </button>
            <button
              type="button"
              onClick={() => setVehicleChoice("Estate")}
              className={`min-h-11 min-w-0 rounded-xl border text-sm ${
                draft.vehicleChoice === "Estate"
                  ? "border-emerald text-emerald"
                  : "border-white/15 text-white/80"
              }`}
            >
              Estate
            </button>
            <button
              type="button"
              onClick={() => setVehicleChoice("Minibus")}
              className={`min-h-11 min-w-0 rounded-xl border text-sm ${
                draft.vehicleChoice === "Minibus"
                  ? "border-emerald text-emerald"
                  : "border-white/15 text-white/80"
              }`}
            >
              Minibus
            </button>
          </div>
          {draft.vehicleChoice === "Minibus" ? (
            <p className="mt-2 break-words text-xs text-white/50">
              Owner/Driver only — uses existing central Minibus pricing (not advertised as
              MATNI-owned fleet on the public site). Suitable for partner / subcontract work.
            </p>
          ) : null}
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <FieldLabel
              label={`Passengers (max ${maxPassengers})`}
              flag={flagFor("passengers")}
            />
            <FiniteOptionSelect
              label=""
              aria-label={`Passengers (max ${maxPassengers})`}
              value={draft.passengers.trim() ? Number(draft.passengers) : ""}
              options={[...passengerOptions]}
              allowEmpty
              emptyLabel="Select passengers"
              required
              onChange={(next) => {
                setDraft((d) => ({ ...d, passengers: String(next) }));
                clearQuoteOutputs();
                setMissing((m) => m.filter((x) => x !== "passengers"));
              }}
            />
          </div>
          <div className="min-w-0">
            <FieldLabel label="Luggage" flag={flagFor("suitcases")} />
            <FiniteOptionSelect
              label=""
              aria-label="Luggage"
              value={
                draft.suitcases.trim()
                  ? Number(draft.suitcases) >= 5
                    ? 5
                    : Number(draft.suitcases)
                  : ""
              }
              options={[...ONLINE_SUITCASE_OPTIONS]}
              formatOption={formatOnlineSuitcaseOption}
              allowEmpty
              emptyLabel="Select luggage"
              required
              onChange={(next) => {
                setDraft((d) => ({ ...d, suitcases: String(next) }));
                clearQuoteOutputs();
                setMissing((m) => m.filter((x) => x !== "suitcases"));
              }}
            />
          </div>
        </div>

        <label className="flex min-h-11 min-w-0 items-center gap-3 rounded-xl border border-white/10 px-3 text-sm text-white/80">
          <input
            type="checkbox"
            checked={draft.childSeatRequired}
            onChange={(e) => setDraft((d) => ({ ...d, childSeatRequired: e.target.checked }))}
            className="h-4 w-4 shrink-0 rounded border-white/30"
          />
          Child seat required
        </label>

        <div className="min-w-0">
          <FieldLabel label="Flight number" flag={flagFor("flightNumber")} />
          <input
            value={draft.flightNumber}
            onChange={(e) => setDraft((d) => ({ ...d, flightNumber: e.target.value }))}
            placeholder="Optional"
            className={fieldClass}
          />
        </div>
        <div className="min-w-0">
          <FieldLabel label="Event" flag={undefined} />
          <select
            value={draft.eventChoice}
            onChange={(e) => setDraft((d) => ({ ...d, eventChoice: e.target.value }))}
            className={fieldClass}
            aria-label="Event"
          >
            <option value="">No event</option>
            {upcomingKnownEvents().map((ev) => (
              <option key={ev.id} value={ev.id}>
                {ev.label}
              </option>
            ))}
            <option value="other">Other – type the event</option>
          </select>
          {draft.eventChoice === "other" ? (
            <input
              value={draft.eventOther}
              onChange={(e) => setDraft((d) => ({ ...d, eventOther: e.target.value }))}
              placeholder="e.g. Ulster Rugby – Kingspan Stadium"
              maxLength={QUICK_QUOTE_EVENT_NAME_MAX}
              className={`${fieldClass} mt-2`}
              aria-label="Event name"
            />
          ) : null}
          <p className="mt-1 break-words text-xs text-white/55">
            Optional. Shown on the customer&apos;s quote page, WhatsApp message and booking confirmation.
          </p>
        </div>
        {flightTimeHint ? (
          <p className="break-words text-xs text-white/55">
            Flight time mentioned in message: <span className="text-white/85">{flightTimeHint}</span>{" "}
            (pickup time is separate — confirm above).
          </p>
        ) : null}
      </section>

      <section className="min-w-0 space-y-3 overflow-hidden rounded-2xl border border-white/10 bg-navy-dark/60 p-4">
        <p className="text-sm font-semibold text-white">Price source</p>
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              setPriceSource("website-pricing-engine");
              clearQuoteOutputs();
            }}
            className={`min-h-11 rounded-xl border text-sm ${
              priceSource === "website-pricing-engine"
                ? "border-emerald text-emerald"
                : "border-white/15 text-white/80"
            }`}
          >
            Website price
          </button>
          <button
            type="button"
            onClick={() => {
              setPriceSource("owner-manual");
              clearQuoteOutputs();
            }}
            className={`min-h-11 rounded-xl border text-sm ${
              priceSource === "owner-manual"
                ? "border-emerald text-emerald"
                : "border-white/15 text-white/80"
            }`}
          >
            Manual price
          </button>
        </div>
        {priceSource === "owner-manual" ? (
          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
            <input
              type="text"
              inputMode="decimal"
              value={manualTransferFareInput}
              onChange={(e) => setManualTransferFareInput(e.target.value)}
              placeholder="Transfer fare £1–£5,000 (before discount)"
              className={fieldClass}
            />
            <button
              type="button"
              onClick={() => applyManualTransferFare()}
              className="min-h-12 rounded-xl bg-emerald px-4 text-sm font-semibold text-navy"
            >
              Apply manual £
            </button>
          </div>
        ) : (
          <p className="text-xs text-white/55">
            Uses the same website pricing engine as the public quote tool. ROI and NI addresses are
            allowed via A2A lookup; the real airport code is still used for pricing.
          </p>
        )}

        <p className="pt-2 text-sm font-semibold text-white">Link validity</p>
        <div className="flex min-w-0 flex-wrap gap-2">
          {(
            [
              ["none", "No time limit"],
              ["2h", "2 hours"],
              ["24h", "24 hours"],
              ["7d", "7 days"],
              ["30d", "30 days"],
              ["custom", "Custom days"],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => {
                if (mode === validityMode) return;
                setValidityMode(mode);
                invalidateLinkForValidityChange();
              }}
              className={`min-h-10 rounded-xl border px-3 text-sm ${
                validityMode === mode
                  ? "border-emerald text-emerald"
                  : "border-white/15 text-white/80"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {validityMode === "custom" ? (
          <input
            type="number"
            min={1}
            max={365}
            value={customValidityDays}
            onChange={(e) => {
              setCustomValidityDays(e.target.value);
              invalidateLinkForValidityChange();
            }}
            placeholder="1–365 days"
            className={fieldClass}
          />
        ) : null}
      </section>

      {calculatedFareAmount != null && discountBreakdown && pricedFare ? (
        <section className="min-w-0 space-y-4 overflow-hidden rounded-2xl border border-emerald/40 bg-emerald/10 px-4 py-5">
          <div className="text-center">
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
              Calculated fare
            </p>
            <p className="mt-1 break-words font-display text-4xl text-white">
              {formatQuickQuoteAmount(discountBreakdown.calculatedFare)}
            </p>
            {vehicleType ? (
              <p className="mt-1 break-words text-sm text-white/60">{vehicleType}</p>
            ) : null}
            {draft.returnJourney ? (
              <p className="mt-2 break-words text-xs text-white/55">
                Includes the website {formatReturnJourneyDiscountPercent()} return-booking
                discount (already in the calculated fare). Manual discount below is separate.
              </p>
            ) : null}
          </div>

          {ownerFareBreakdown ? (
            <details className="rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-left">
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider text-white/70">
                How this price is made (owner only)
              </summary>
              <dl className="mt-2 space-y-1 text-xs text-white/80">
                {ownerFareBreakdownLines(ownerFareBreakdown).map((line, index) => (
                  <div key={`${line.label}-${index}`} className="flex justify-between gap-3">
                    <dt className="min-w-0 break-words text-white/60">{line.label}</dt>
                    <dd className="max-w-[60%] break-words text-right">{line.value}</dd>
                  </div>
                ))}
              </dl>
              {ownerFareBreakdown.notes.length ? (
                <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-white/50">
                  {ownerFareBreakdown.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              ) : null}
            </details>
          ) : null}

          {expressSelection.eligible && expressSelection.airportCode && expressSelection.legs.length > 1 ? (
            <CombinedAirportAccessSelector
              airportCode={expressSelection.airportCode}
              totalFeeGbp={expressSelection.feeIfSelectedGbp}
              allowFreeAlternative={combinedFreeAlternativeAvailable(expressSelection.legs)}
              selected={expressDropOffSelected}
              removalAcknowledged={expressRemovalAck}
              requireAcknowledgement={expressAckRequired}
onSelectedChange={(selected) => {
                setExpressDropOffSelected(selected);
                setExpressAckRequired(false);
                clearBookingLink();
                if (calculatedFareAmount != null) {
                  const next = applyQuickQuoteManualDiscount(
                    calculatedFareAmount,
                    discountType,
                    discountValue,
                  );
                  const fee = resolveExpressDropOff({
                    feesGbp: dashboardTerminalAccess,
                    airportCode: draft.airportCode || null,
                    fromAirport: draft.fromAirport,
                    returnJourney: draft.returnJourney,
                    selected,
                  }).feeGbp;
                  const composed = composeFareWithExpressDropOff({
                    transferFareGbp: next.customerFare,
                    expressDropOffFeeGbp: fee,
                  });
                  setFareAmount(composed.totalGbp);
                  setFareLabel(formatQuickQuoteAmount(composed.totalGbp));
                }
              }}
              onRemovalAcknowledgedChange={(ack) => {
                setExpressRemovalAck(ack);
                if (ack) setExpressAckRequired(false);
              }}
            />
          ) : expressSelection.eligible && expressSelection.airportCode ? (
            <ExpressDropOffSelector
              airportCode={expressSelection.airportCode as ExpressDropOffAirportCode}
              feeGbp={expressSelection.legs[0]?.feeIfSelectedGbp}
              service={expressSelection.service ?? "drop-off"}
              allowFreeAlternative={expressSelection.freeAlternativeAvailable}
              selected={expressDropOffSelected}
              removalAcknowledged={expressRemovalAck}
              requireAcknowledgement={expressAckRequired}
              onSelectedChange={(selected) => {
                setExpressDropOffSelected(selected);
                setExpressAckRequired(false);
                clearBookingLink();
                if (calculatedFareAmount != null) {
                  const next = applyQuickQuoteManualDiscount(
                    calculatedFareAmount,
                    discountType,
                    discountValue,
                  );
                  const fee = resolveExpressDropOff({
                    feesGbp: dashboardTerminalAccess,
                    airportCode: draft.airportCode || null,
                    fromAirport: draft.fromAirport,
                    returnJourney: draft.returnJourney,
                    selected,
                  }).feeGbp;
                  const composed = composeFareWithExpressDropOff({
                    transferFareGbp: next.customerFare,
                    expressDropOffFeeGbp: fee,
                  });
                  setFareAmount(composed.totalGbp);
                  setFareLabel(formatQuickQuoteAmount(composed.totalGbp));
                }
              }}
              onRemovalAcknowledgedChange={(ack) => {
                setExpressRemovalAck(ack);
                if (ack) setExpressAckRequired(false);
              }}
            />
          ) : null}

          <div className="min-w-0 space-y-2 border-t border-white/10 pt-4">
            <p className="text-sm font-semibold text-white">Optional discount</p>
            <div className="flex min-w-0 flex-wrap gap-2">
              <button
                type="button"
                onClick={() => applyDiscountPreset("none", 0)}
                className={`min-h-10 rounded-xl border px-3 text-sm ${
                  discountType === "none"
                    ? "border-emerald text-emerald"
                    : "border-white/15 text-white/80"
                }`}
              >
                No discount
              </button>
              {DISCOUNT_PERCENT_PRESETS.map((pct) => (
                <button
                  key={`pct-${pct}`}
                  type="button"
                  onClick={() => applyDiscountPreset("percent", pct)}
                  className={`min-h-10 rounded-xl border px-3 text-sm ${
                    discountType === "percent" && discountValue === pct
                      ? "border-emerald text-emerald"
                      : "border-white/15 text-white/80"
                  }`}
                >
                  {pct}%
                </button>
              ))}
              {DISCOUNT_FIXED_PRESETS.map((gbp) => (
                <button
                  key={`gbp-${gbp}`}
                  type="button"
                  onClick={() => applyDiscountPreset("fixed", gbp)}
                  className={`min-h-10 rounded-xl border px-3 text-sm ${
                    discountType === "fixed" && discountValue === gbp
                      ? "border-emerald text-emerald"
                      : "border-white/15 text-white/80"
                  }`}
                >
                  £{gbp}
                </button>
              ))}
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto_auto]">
              <input
                type="text"
                inputMode="decimal"
                value={customDiscountInput}
                onChange={(e) => setCustomDiscountInput(e.target.value)}
                placeholder="Custom amount"
                className={fieldClass}
              />
              <button
                type="button"
                onClick={() => applyCustomDiscount("percent")}
                className="min-h-12 rounded-xl border border-white/15 px-3 text-sm text-white/85"
              >
                Apply %
              </button>
              <button
                type="button"
                onClick={() => applyCustomDiscount("fixed")}
                className="min-h-12 rounded-xl border border-white/15 px-3 text-sm text-white/85"
              >
                Apply £
              </button>
            </div>
          </div>

          <div className="space-y-1 border-t border-white/10 pt-4 text-sm text-white/80">
            <p>
              Transfer fare:{" "}
              <span className="text-white">
                {formatQuickQuoteAmount(discountBreakdown.calculatedFare)}
              </span>
            </p>
            <p>
              Discount:{" "}
              <span className="text-white">
                {discountBreakdown.discountType === "none"
                  ? "None"
                  : discountBreakdown.discountType === "percent"
                    ? `${discountBreakdown.discountValue}% (−${formatQuickQuoteAmount(discountBreakdown.discountAmount)})`
                    : `−${formatQuickQuoteAmount(discountBreakdown.discountAmount)}`}
              </span>
            </p>
            {expressSelection.eligible && expressSelection.airportCode ? (
              <p>
                {expressDropOffBreakdownLabel(
                  expressSelection.airportCode,
                  expressDropOffSelected,
                  expressSelection.service ?? "drop-off",
                )}
              </p>
            ) : null}
            <p className="pt-1 text-base font-semibold text-white">
              Customer price: {formatQuickQuoteAmount(pricedFare.totalGbp)}
            </p>
          </div>
        </section>
      ) : null}

      {error ? <p className="break-words text-sm text-red-300">{error}</p> : null}
      {notice ? <p className="break-words text-sm text-emerald/90">{notice}</p> : null}

      <div className="grid min-w-0 gap-2">
        <button
          type="button"
          disabled={busy || (priceSource === "website-pricing-engine" ? !canCalculate : false)}
          onClick={() =>
            void (priceSource === "owner-manual" ? Promise.resolve(applyManualTransferFare()) : calculate())
          }
          className="min-h-12 w-full max-w-full rounded-xl bg-emerald px-4 text-base font-semibold text-navy disabled:opacity-40"
        >
          {busy
            ? "Working…"
            : priceSource === "owner-manual"
              ? "Apply Manual Price"
              : "Calculate Quote"}
        </button>
        <button
          type="button"
          disabled={busy || calculatedFareAmount == null}
          onClick={() => void generateLink()}
          className="min-h-12 w-full max-w-full rounded-xl bg-white px-4 text-base font-semibold text-navy disabled:opacity-40"
        >
          Generate Booking Link
        </button>
        <button
          type="button"
          disabled={busy || !whatsappReply}
          onClick={() => void copyReply()}
          className="min-h-12 w-full max-w-full rounded-xl border border-white/20 px-4 text-base font-semibold text-white disabled:opacity-40"
        >
          Copy WhatsApp Reply
        </button>
        <button
          type="button"
          onClick={startAgain}
          className="min-h-11 w-full max-w-full rounded-xl px-4 text-sm font-medium text-white/60 underline-offset-2 hover:underline"
        >
          Start Again
        </button>
      </div>

      {whatsappReply ? (
        <section className="min-w-0 space-y-2 overflow-hidden rounded-2xl border border-white/10 bg-black/20 p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-white/50">Reply preview</p>
          <pre className="max-w-full whitespace-pre-wrap break-words text-sm leading-relaxed text-white/85">
            {whatsappReply}
          </pre>
          {bookingUrl ? (
            <p className="break-all text-xs text-emerald/80">{bookingUrl}</p>
          ) : null}
        </section>
      ) : null}

      <OwnerSentQuotes ownerKey={ownerKey} refreshKey={bookingUrl} />
    </div>
  );
}
