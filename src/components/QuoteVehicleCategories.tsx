"use client";

import { DRIVER_UPDATES_CONFIDENCE_LINE } from "@/components/DriverUpdatesBenefits";
import type { ReactNode } from "react";
import { LockKeyhole, ShieldCheck, Star, MessageCircle, PlaneLanding, PlaneTakeoff, UserCheck, Route, Clock, Wifi } from "lucide-react";
import type { ConfidenceInclusionLine } from "../../shared/quote-confidence-inclusions";
import { useGoogleReviewSummary } from "@/lib/google-review-summary";
import { withBasePath } from "@/lib/paths";
import GoogleReviewsBadge from "@/components/GoogleReviewsBadge";
import {
  ESTATE_VEHICLE,
  EXECUTIVE_VEHICLE,
  VEHICLE_NOT_SUITABLE_CARD_MESSAGE,
  MINIBUS_VEHICLE,
  SALOON_VEHICLE,
  enabledVehicleTypesForQuote,
  luggageNeedsConfirming,
  suitableVehicleTypesForParty,
  vehicleSeatsParty,
} from "@/lib/vehicle-selection";
import {
  ESTATE_CUSTOMER_NAME,
  EXECUTIVE_CUSTOMER_DESCRIPTION,
  EXECUTIVE_CUSTOMER_NAME,
  MINIBUS_CUSTOMER_DESCRIPTION,
  MINIBUS_CUSTOMER_NAME,
  SALOON_CUSTOMER_DESCRIPTION,
  SALOON_CUSTOMER_NAME,
} from "../../shared/vehicle-display";
import { BUSINESS_CLASS_MAX_PASSENGERS } from "../../shared/passenger-limits";
import { VehicleQuoteArt, type VehicleArtId } from "@/components/vehicle-quote-art";
import { QuoteCrownIcon, QuoteLuggageIcon } from "@/components/quote-vehicle-line-icons";

/** Asked for wherever a customer tries to go on without choosing. */
export const CHOOSE_VEHICLE_MESSAGE = "Please choose your vehicle to continue.";
const VEHICLE_CHOICE_LAPSED_MESSAGE = "Your earlier vehicle no longer suits this journey. Please choose again.";
/** Owner, 1 Jan 2027 (#1466). */
const LUGGAGE_GUIDE_NOTE = {
  title: "Luggage guide",
  lines: [
    "Bag sizes vary. Capacity is a guide only.",
    "Please contact us before booking if you have oversized or unusual luggage.",
  ],
} as const;

/**
 * Card wording only, as a guide (owner, 31 Dec 2026, #1454). The quote form counts suitcases, not small bags, so the
 * fit rules stay as they were: Saloon and Business Class take 2 suitcases, Estate 4.
 */
const SALOON_LUGGAGE_CAPACITY = <>2 standard 23kg suitcases + <span className="whitespace-nowrap">3 small bags</span></>;
const ESTATE_LUGGAGE_CAPACITY = <>4 large suitcases + <span className="whitespace-nowrap">3 small bags</span></>;

/** Owner, 1 Jan 2027. */
const BUSINESS_CLASS_LUGGAGE_CAPACITY = <>2 large suitcases + <span className="whitespace-nowrap">3 small bags</span></>;

/** Card wording (owner, 13 Nov 2026). Booking records and emails keep EXECUTIVE_CUSTOMER_CAPACITY. */
const BUSINESS_CLASS_CARD_CAPACITY = `Up to ${BUSINESS_CLASS_MAX_PASSENGERS} passengers`;

const SALOON_IMAGE = withBasePath("/images/vehicles/quote-saloon.webp");
const ESTATE_IMAGE = withBasePath("/images/vehicles/quote-estate.webp");
const BUSINESS_CLASS_IMAGE = withBasePath("/images/vehicles/quote-business-class.webp");
const MINIBUS_IMAGE = withBasePath("/images/vehicles/quote-minibus.webp");

/** Desktop (1200px+) only: one plain line under each vehicle. Hidden below 1200px. */
const DESKTOP_DESCRIPTIONS: Record<string, string> = {
  saloon: "Comfortable for most airport trips",
  estate: "Additional luggage space compared with a standard Saloon. Please contact us to confirm suitability for golf bags or oversized luggage.",
  executive: "Send a request and we’ll confirm a price by email",
  minibus: "For families and groups travelling together",
};
/** Business Class with an instant price (owner switched it on, 15 Nov 2026). */
const EXECUTIVE_INSTANT_DESCRIPTION = "Premium executive vehicle";

const CATEGORIES = [
  {
    id: "saloon" as const,
    vehicle: SALOON_VEHICLE,
    title: SALOON_CUSTOMER_NAME,
    capacity: SALOON_CUSTOMER_DESCRIPTION,
    luggage: SALOON_LUGGAGE_CAPACITY,
    luggageIcon: "suitcase" as const,
    detail: null,
    detailIcon: null,
    image: SALOON_IMAGE,
    art: "saloon" as VehicleArtId,
  },
  {
    id: "estate" as const,
    vehicle: ESTATE_VEHICLE,
    title: ESTATE_CUSTOMER_NAME,
    capacity: "1–4 passengers",
    luggage: ESTATE_LUGGAGE_CAPACITY,
    luggageIcon: "suitcase" as const,
    detail: null,
    detailIcon: null,
    image: ESTATE_IMAGE,
    art: "estate" as VehicleArtId,
  },
  {
    id: "executive" as const,
    vehicle: EXECUTIVE_VEHICLE,
    title: EXECUTIVE_CUSTOMER_NAME,
    capacity: BUSINESS_CLASS_CARD_CAPACITY,
    luggage: BUSINESS_CLASS_LUGGAGE_CAPACITY,
    luggageIcon: "suitcase" as const,
    detail: EXECUTIVE_CUSTOMER_DESCRIPTION,
    detailIcon: "crown" as const,
    image: BUSINESS_CLASS_IMAGE,
    art: "executive" as VehicleArtId,
  },
  {
    id: "minibus" as const,
    vehicle: MINIBUS_VEHICLE,
    title: MINIBUS_CUSTOMER_NAME,
    capacity: MINIBUS_CUSTOMER_DESCRIPTION,
    luggage: "We’ll confirm space for your bags",
    luggageIcon: "suitcase" as const,
    detail: null,
    detailIcon: null,
    image: MINIBUS_IMAGE,
    art: "minibus" as VehicleArtId,
  },
] as const;

function VehicleLineIcon({ name }: { name: "suitcase" | "crown" | null }) {
  if (name === "suitcase") return <QuoteLuggageIcon className="mt-px h-3.5 w-3.5" />;
  if (name === "crown") return <QuoteCrownIcon className="mt-px h-3.5 w-3.5" />;
  return null;
}

/**
 * No price before a choice, and never on a card that isn't chosen (owner, 1 Jan 2027, #1454: "I don’t think the site
 * should show a price unless the customer selects a vehicle. Once selected the price appears on the right hand side").
 * The chosen vehicle's fare is in the price panel on desktop and in the bottom bar on phones and tablets, and since
 * 2 Jan 2027 (#1482) the same total is also on the chosen Saloon or Estate card.
 */
export default function QuoteVehicleCategories({
  passengers,
  suitcases,
  selectedVehicle = null,
  onSelectVehicle,
  publicMinibusEnabled = true,
  publicExecutiveEnabled = true,
  recommendedVehicle = null,
  selectedTotal = null,
  selectedTotalNote,
  requestQuoteVehicles = [],
  heading,
  desktopTopNotice,
  selectedFooter,
  selectedOffer,
  selectedOfferFirst = false,
  confidenceInclusions = [],
  confidenceWaiting = [],
  benefitsUnderSelected = false,
  choiceLapsed = false,
  minibusFirst = false,
  benefitsAfter,
}: {
  passengers: number | null;
  suitcases: number | null;
  /** Booked vehicle. Only a category that fits this party can be selected. */
  selectedVehicle?: string | null;
  onSelectVehicle?: (vehicle: (typeof CATEGORIES)[number]["vehicle"]) => void;
  publicMinibusEnabled?: boolean;
  publicExecutiveEnabled?: boolean;
  /** The vehicle that best suits the party: a badge only. It never chooses for the customer (#1466). */
  recommendedVehicle?: string | null;
  /** The chosen vehicle's current full total, exactly as in the summary. Left out while it is being worked out. */
  selectedTotal?: string | null;
  selectedTotalNote?: string;
  requestQuoteVehicles?: readonly string[];
  /** Visible list heading (mobile Design 2 uses "Choose your vehicle"). */
  heading?: string;
  /** A notice above "Book with confidence" (e.g. big-event demand). */
  desktopTopNotice?: ReactNode;
  /** Shown straight under the chosen vehicle — phones' date-specific booking message. */
  selectedFooter?: ReactNode;
  /** The optional 10% saved-quote offer (#1407), next to the selected vehicle: above its card, or straight under it. */
  selectedOffer?: ReactNode;
  selectedOfferFirst?: boolean;
  /** Journey inclusions for "Book with confidence" (terminal access, tolls, parking). */
  confidenceInclusions?: readonly ConfidenceInclusionLine[];
  /** Complimentary waiting for this journey's pick-ups (phones), shown first in Book with confidence. */
  confidenceWaiting?: readonly ConfidenceInclusionLine[];
  /**
   * Book with confidence and expected demand sit under the whole list, so every vehicle can be seen and compared
   * before choosing and nothing moves when one is chosen (#1454).
   */
  benefitsUnderSelected?: boolean;
  /** The vehicle chosen earlier no longer suits the journey: ask for a new choice. */
  choiceLapsed?: boolean;
  /** The 8-Seater pages list it first. Never chosen for the customer. */
  minibusFirst?: boolean;
  /** Rendered after Book with confidence in the under-selected block (e.g. expected demand). */
  benefitsAfter?: ReactNode;
}) {
  const enabled = enabledVehicleTypesForQuote({
    publicMinibusEnabled,
    publicExecutiveEnabled,
  });
  const suitable =
    passengers != null && suitcases != null
      ? suitableVehicleTypesForParty(passengers, suitcases, {
          publicMinibusEnabled,
          publicExecutiveEnabled,
        })
      : enabled;
  const benefitsBelow = benefitsUnderSelected;
  // Always all four, in this order, whatever the party or luggage (owner, 1 Jan 2027, #1466).
  const options = [...CATEGORIES];
  if (minibusFirst) options.sort((a, b) => Number(b.id === "minibus") - Number(a.id === "minibus"));
  // Book with confidence (owner, 14 Nov 2026): reassurance with the vehicle choice.
  const confidenceBox = (
    <div data-vehicle-confidence>
      <p data-vehicle-confidence-title>Book with confidence</p>
      <ul data-vehicle-confidence-list>
        {confidenceWaiting.map((line) => (
          <li key={line.text} data-vehicle-confidence-waiting>
            <InclusionIcon icon={line.icon} />
            <span>{line.text}</span>
          </li>
        ))}
        <li>
          <ShieldCheck size={18} strokeWidth={2.2} aria-hidden="true" />
          <span>100% refund if cancelled 24+ hours before pickup</span>
        </li>
        <li>
          <Star size={18} strokeWidth={2.2} aria-hidden="true" data-vehicle-confidence-star />
          <span data-confidence-rating-text>
            <ConfidenceRatingText />
          </span>
          {/* Phones only (shown by mobile-home-mockup.css): same Google badge content as the homepage. */}
          <span data-confidence-rating-phone hidden>
            <GoogleReviewsBadge variant="confidence" />
          </span>
        </li>
        <li>
          <LockKeyhole size={18} strokeWidth={2.2} aria-hidden="true" />
          <span>Secure online booking</span>
        </li>
        {confidenceInclusions.map((line) => (
          <li key={line.text} data-vehicle-confidence-inclusion={line.icon} className="min-w-0 max-w-full !whitespace-normal">
            <InclusionIcon icon={line.icon} />
            <span>{keepPlaceNames(line.text)}</span>
          </li>
        ))}
        <li data-vehicle-confidence-driver-contact className="min-w-0 max-w-full !whitespace-normal">
          <UserCheck size={18} strokeWidth={2.2} aria-hidden="true" />
          <span>Driver contact details provided, normally 24 hours before pickup.</span>
        </li>
        <li data-vehicle-confidence-vehicle-amenities className="min-w-0 max-w-full !whitespace-normal">
          <Wifi size={18} strokeWidth={2.2} aria-hidden="true" />
          <span>Complimentary Wi-Fi and phone charging in selected vehicles.</span>
        </li>
        <li data-vehicle-confidence-driver-updates>
          <MessageCircle size={18} strokeWidth={2.2} aria-hidden="true" />
          <span>{DRIVER_UPDATES_CONFIDENCE_LINE}</span>
        </li>
      </ul>
    </div>
  );

  return (
    <div className="scroll-mt-20 space-y-1.5" data-quote-vehicle-categories>
      {desktopTopNotice ? <div data-vehicle-top-notice>{desktopTopNotice}</div> : null}
      {benefitsBelow ? null : confidenceBox}
      <p
        id="quote-vehicle-choice"
        className="form-label mb-0 scroll-mt-44 md:scroll-mt-28"
        data-quote-vehicle-options-heading
      >
        {heading ?? "Vehicle options"}
      </p>
      {choiceLapsed ? (
        <p role="alert" data-vehicle-choice-lapsed className="rounded-xl border border-amber-500/60 bg-amber-50 px-3 py-2 text-sm font-semibold leading-snug text-navy">
          {VEHICLE_CHOICE_LAPSED_MESSAGE}
        </p>
      ) : null}
      <div
        className="grid grid-cols-1 gap-1.5"
        role="list"
        aria-label="Vehicle options for this journey"
      >
        {options.map((option) => {
          const offered = enabled.some((vehicle) => vehicle === option.vehicle);
          const seats = passengers == null || vehicleSeatsParty(option.vehicle, passengers);
          // Over the luggage guide: still the customer's choice, as a request we confirm first.
          const confirmLuggage =
            offered && passengers != null && suitcases != null &&
            luggageNeedsConfirming(option.vehicle, passengers, suitcases);
          const fits = offered && (confirmLuggage || suitable.some((vehicle) => vehicle === option.vehicle));
          const recommended = fits && !confirmLuggage && recommendedVehicle === option.vehicle;
          const isSelected = fits && selectedVehicle === option.vehicle;
          return (
            <div
              key={option.id}
              role="listitem"
              className="min-w-0"
              data-vehicle-request-row={fits && requestQuoteVehicles.includes(option.vehicle) ? "true" : undefined}
            >
              {isSelected && selectedOfferFirst ? selectedOffer : null}
              <button
                type="button"
                data-vehicle-category={option.id}
                data-vehicle-suitable={fits ? "true" : "false"}
                data-vehicle-recommended={recommended ? "true" : undefined}
                aria-pressed={isSelected}
                aria-disabled={!fits}
                disabled={!fits}
                onClick={() => {
                  if (!fits) return;
                  onSelectVehicle?.(option.vehicle);
                }}
                className={`flex w-full flex-col gap-1 overflow-hidden rounded-2xl border-2 bg-white px-2.5 py-1.5 text-left text-navy shadow-sm disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-100 ${
                  isSelected
                    ? "border-[var(--quote-selected-border)] shadow-[0_0_0_1px_var(--quote-selected-border)]"
                    : "border-navy/15"
                }`}
              >
                <span data-vehicle-option-layout className="grid grid-cols-[6.4rem_minmax(0,1fr)_1.5rem] items-center gap-x-2.5">
                  <VehicleQuoteArt
                    vehicle={option.art}
                    src={option.image}
                    alt=""
                    size="option"
                  />
                  <span data-vehicle-option-copy className="min-w-0">
                    <span data-vehicle-name className="block text-[0.95rem] font-bold leading-tight text-navy tracking-[-0.02em]">
                      {recommended ? <span data-vehicle-recommended-badge>Recommended</span> : null}
                      {option.title.replace(/ \(.*$/, "")}{" "}
                      {/* The bracketed part stays together. */}
                      <span data-vehicle-name-bracket className="whitespace-nowrap">
                        {option.title.replace(/^.*? (?=\()/, "")}
                      </span>
                    </span>
                    {fits && requestQuoteVehicles.includes(option.vehicle) ? (
                      <span className="mt-0.5 block text-[0.78rem] font-bold text-navy" data-vehicle-on-request>On request · Request quote</span>
                    ) : null}
                    {fits && requestQuoteVehicles.includes(option.vehicle) ? (
                      <span className="hidden" data-vehicle-desktop-badge>On request</span>
                    ) : null}
                    {option.capacity ? (
                      <span className="mt-0.5 block text-[0.84rem] font-semibold leading-tight text-navy">
                        {option.capacity}
                      </span>
                    ) : null}
                    {option.luggage ? (
                      <span className="mt-0.5 flex items-start gap-1 text-[0.78rem] font-semibold leading-tight text-navy">
                        <VehicleLineIcon name={option.luggageIcon} />
                        <span>
                          <span data-vehicle-luggage-guide>Luggage guide</span> {option.luggage}
                        </span>
                      </span>
                    ) : null}
                    {option.detail ? (
                      <span className="mt-0.5 flex items-start gap-1 text-[0.78rem] font-medium leading-tight text-navy">
                        <VehicleLineIcon name={option.detailIcon} />
                        <span>
                          {option.detail}
                        </span>
                      </span>
                    ) : option.luggage ? null : (
                      <span className="block text-[0.78rem] leading-tight text-transparent" aria-hidden>
                        {"\u00a0"}
                      </span>
                    )}
                    <span className="hidden" data-vehicle-desktop-desc>
                      {option.id === "executive" && !requestQuoteVehicles.includes(option.vehicle)
                        ? EXECUTIVE_INSTANT_DESCRIPTION
                        : DESKTOP_DESCRIPTIONS[option.id]}
                    </span>
                    {isSelected && selectedTotal && !confirmLuggage && !requestQuoteVehicles.includes(option.vehicle) &&
                    (option.vehicle === SALOON_VEHICLE || option.vehicle === ESTATE_VEHICLE) ? (
                      <span data-vehicle-card-total>
                        <strong>{selectedTotal}</strong> <span>{selectedTotalNote}</span>
                      </span>
                    ) : null}
                    {!fits ? (
                      <span data-vehicle-card-status="unavailable">
                        {!offered ? "Not available to book online" : !seats ? "Not enough seats for your group" : VEHICLE_NOT_SUITABLE_CARD_MESSAGE}
                      </span>
                    ) : confirmLuggage ? (
                      <span data-vehicle-card-status="confirm">
                        {isSelected
                          ? "Your suitcases are over this vehicle’s guide. Send a request and we’ll confirm the space and your price before you pay."
                          : "Over the luggage guide. We’ll confirm the space first."}
                      </span>
                    ) : null}
                  </span>
                  {fits && requestQuoteVehicles.includes(option.vehicle) ? (
                    <span className="hidden" data-vehicle-desktop-request>
                      {option.vehicle === MINIBUS_VEHICLE ? (
                        <span data-vehicle-desktop-from>
                          <small>Subject to availability</small>
                        </span>
                      ) : null}
                      <span data-vehicle-desktop-request-action>Request a quote</span>
                    </span>
                  ) : null}
                  {fits ? (
                    <span className="hidden" data-vehicle-desktop-select aria-hidden>
                      {isSelected ? (
                        <>
                          <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden focusable="false">
                            <circle cx="8" cy="8" r="8" fill="currentColor" />
                            <path d="M4.6 8.3l2.2 2.2 4.6-4.8" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                          Selected
                        </>
                      ) : (
                        "Select"
                      )}
                    </span>
                  ) : null}
                  {isSelected ? (
                    <span
                      data-vehicle-selection-indicator
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#147a2a] text-[13px] font-bold text-white"
                      aria-hidden
                    >
                      ✓
                    </span>
                  ) : (
                    <span
                      data-vehicle-selection-indicator
                      className="h-6 w-6 shrink-0 rounded-full border-2 border-navy/30"
                      aria-hidden
                    />
                  )}
                </span>
              </button>
              {isSelected && !selectedOfferFirst ? selectedOffer : null}
              {isSelected && selectedFooter ? (
                <div data-vehicle-selected-footer>{selectedFooter}</div>
              ) : null}
            </div>
          );
        })}
      </div>
      <div data-vehicle-luggage-note style={{ order: 99 }}>
        <p data-vehicle-luggage-note-title>{LUGGAGE_GUIDE_NOTE.title}</p>
        {LUGGAGE_GUIDE_NOTE.lines.map((line) => <p key={line}>{line}</p>)}
      </div>
      {benefitsBelow ? (
        <div data-vehicle-selected-benefits style={{ order: 100 }}>
          {confidenceBox}
          {benefitsAfter}
        </div>
      ) : null}
    </div>
  );
}

/** An airport's name stays on one line; the rest of the sentence wraps around it. */
function keepPlaceNames(text: string): ReactNode {
  return text.split(/(Belfast International|Belfast City Airport|Dublin Airport|Meet & Greet|Business Class)/).map((part, index) =>
    index % 2 ? <span key={index} className="whitespace-nowrap">{part}</span> : part);
}

function InclusionIcon({ icon }: { icon: ConfidenceInclusionLine["icon"] }) {
  const props = { size: 18, strokeWidth: 2.2, "aria-hidden": true } as const;
  if (icon === "pickup") return <PlaneLanding {...props} />;
  if (icon === "dropoff") return <PlaneTakeoff {...props} />;
  if (icon === "meet-greet") return <UserCheck {...props} />;
  if (icon === "waiting") return <Clock {...props} />;
  return <Route {...props} />;
}

/** Desktop "Book with confidence" rating text: the shared live Google numbers, or none. */
function ConfidenceRatingText() {
  const { rating, count } = useGoogleReviewSummary();
  if (!rating && !count) return <>Rated on Google</>;
  return (
    <>
      {rating ? `${rating} Google rating` : "Google rating"}
      {count ? ` · ${count} reviews` : ""}
    </>
  );
}
