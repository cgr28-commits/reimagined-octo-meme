"use client";

import { forwardRef, type ReactNode } from "react";
import { withBasePath } from "@/lib/paths";
import {
  ESTATE_VEHICLE,
  EXECUTIVE_VEHICLE,
  MINIBUS_VEHICLE,
  vehicleShortLabel,
} from "@/lib/vehicle-selection";
import { EXECUTIVE_CUSTOMER_CAPACITY, MINIBUS_CUSTOMER_DESCRIPTION } from "../../shared/vehicle-display";
import { VehicleQuoteArt, type VehicleArtId } from "@/components/vehicle-quote-art";
import { warmVehicleQuoteArt } from "@/lib/vehicle-art-sources";
import { QuoteLuggageIcon as QuoteSuitcaseIcon } from "@/components/quote-vehicle-line-icons";
import {
  formatPublicSuitcaseChoice,
  isFivePlusLuggage,
} from "../../shared/vehicle-capacity";
import QuoteReassurance from "@/components/QuoteReassurance";
import { AUTHORITATIVE_QUOTE_UNAVAILABLE_MESSAGE } from "@/lib/authoritative-quote-fare";

type QuoteResultShowcaseProps = {
  vehicleType: string;
  passengers: number;
  suitcases: number;
  priceLabel: string;
  /** Desktop (1200px+) only: replaces priceLabel visually; below 1200px the original label shows. */
  desktopPriceLabel?: string;
  formattedPrice: string;
  fareShare?: string | null;
  hasAirportCollection?: boolean;
  bookButton: ReactNode;
  /** Compact Business Class inclusions, directly under the book button. */
  businessClassInclusions?: ReactNode;
  layoutBusinessClassInclusions?: ReactNode;
  /** Vehicle changed; keep the card and wait for the new authoritative price. */
  priceUpdating?: boolean;
  /** Shown only when the first displayed price already includes the 10%. */
  surchargeNote?: string | null;
  /** Pickup 30+ days away: "Secure it today for £56 (20% deposit)". */
  depositNote?: string | null;
  /** Holiday pricing notice (St Patrick's Day, Christmas, New Year), directly under the price. Display only. */
  holidayNote?: ReactNode;
  /** Tapping the deposit pill: preselect "Pay a deposit" and continue like Book. */
  onDepositSelect?: () => void;
  /** Google stars under the price promise (instant prices only). */
  trustBadge?: ReactNode;
  /** Worker quote failed. Do not show a fallback fare in the price slot. */
  priceUnavailable?: boolean;
  /** Why, when trying again would not help. Replaces the usual message and its button. */
  priceUnavailableMessage?: string;
  onRetryPrice?: () => void;
  /** The customer has not chosen a vehicle yet: the journey only, with no vehicle, price or total (#1454). */
  awaitingVehicle?: boolean;
  requestQuote?: { heading: string; description: string };
  /** The chosen request-only vehicle's starting price (e.g. "£75"). Not the fare for the journey (#1395, #1454). */
  startingPrice?: string | null;
  /** Desktop (1200px+) only: the optional 10% offer, with the total (#1407, #1454). */
  savedQuoteOffer?: ReactNode;
  /** Desktop (1200px+) only: fixed fare beside a metered fare, below the main action (#1405). */
  fareComparison?: ReactNode;
  /** Desktop (1200px+) only: the journey summary at the top of the price panel. */
  desktopJourney?: ReactNode;
  /** Desktop (1200px+) only: between the total and the main action (price breakdown). */
  desktopBreakdown?: ReactNode;
  /** Desktop (1200px+) only: after the main action (secondary quote actions). */
  desktopActions?: ReactNode;
  /** Date-specific booking message: under the price, straight above the book button. */
  bookingMessage?: ReactNode;
  /** Smart Journey fare (owner decision, 22 Dec 2026): straight above the book button, where the customer decides. */
  smartJourneyOffer?: ReactNode;
};

// Presentational only: image follows the vehicle type already chosen for
// the party. No new selection rules.

const SALOON_IMAGE = withBasePath("/images/vehicles/quote-saloon.webp");
const ESTATE_IMAGE = withBasePath("/images/vehicles/quote-estate.webp");
const BUSINESS_CLASS_IMAGE = withBasePath("/images/vehicles/quote-business-class.webp");
const MINIBUS_IMAGE = withBasePath("/images/vehicles/quote-minibus.webp");

/** The four vehicles of the quote tool, each with its plain fallback picture. */
const QUOTE_VEHICLE_ART: ReadonlyArray<{ vehicle: VehicleArtId; src: string }> = [
  { vehicle: "saloon", src: SALOON_IMAGE },
  { vehicle: "estate", src: ESTATE_IMAGE },
  { vehicle: "executive", src: BUSINESS_CLASS_IMAGE },
  { vehicle: "minibus", src: MINIBUS_IMAGE },
];

/** Kept so the browser holds the pictures until the vehicle list and the price card ask for them. */
let warmedVehiclePictures: HTMLPictureElement[] = [];
let vehicleImageWarmUpScheduled = false;

/**
 * Fetch the vehicle pictures this screen will show, at low priority. Browser only, once per page.
 *
 * The files are the ones the cards themselves pick (see src/lib/vehicle-art-sources.ts): the cropped
 * card pictures below 1200px, the desktop pictures above. The plain fallback files are not fetched:
 * no current browser shows them.
 */
function warmQuoteResultVehicleImages() {
  if (typeof window === "undefined" || warmedVehiclePictures.length > 0) return;
  warmedVehiclePictures = warmVehicleQuoteArt([
    // The vehicle list shows all four vehicles.
    ...QUOTE_VEHICLE_ART.map((art) => ({ ...art, size: "option" as const })),
    // The price card shows the selected vehicle: Saloon or Estate unless the customer picks another.
    // Below 1200px these are the same files as the list's, so nothing more is downloaded there.
    ...QUOTE_VEHICLE_ART.slice(0, 2).map((art) => ({ ...art, size: "result" as const })),
  ]);
}

/**
 * Have the vehicle pictures in the browser before a price exists, so they are already there when the
 * vehicle step opens. The quote form calls this as it renders.
 *
 * On the server it does nothing. In the browser it waits, once per page, for whichever comes first:
 * the customer touching a quote form (tap, focus or key press), or the page having finished loading
 * with the browser idle.
 *
 * These used to be preload links in the page's HTML (23 Dec 2026). On a phone connection they then
 * downloaded alongside the stylesheet, the hero photo and the page's scripts, and delayed all three.
 */
export function preloadQuoteResultVehicleImages() {
  if (typeof window === "undefined" || vehicleImageWarmUpScheduled) return;
  vehicleImageWarmUpScheduled = true;
  const firstUse = ["pointerdown", "focusin", "keydown"] as const;
  let idleHandle: number | undefined;
  let timeoutHandle: number | undefined;

  const cleanup = () => {
    for (const type of firstUse) document.removeEventListener(type, onFirstUse, true);
    window.removeEventListener("load", whenLoaded);
    if (idleHandle !== undefined && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idleHandle);
    if (timeoutHandle !== undefined) window.clearTimeout(timeoutHandle);
  };
  function run() {
    cleanup();
    warmQuoteResultVehicleImages();
  }
  function onFirstUse(event: Event) {
    if (event.target instanceof Element && event.target.closest(".quote-flow")) run();
  }
  function whenLoaded() {
    // Safari has no requestIdleCallback: a short pause after load does the same job there.
    if (typeof window.requestIdleCallback === "function") idleHandle = window.requestIdleCallback(run, { timeout: 4000 });
    else timeoutHandle = window.setTimeout(run, 2500);
  }

  for (const type of firstUse) document.addEventListener(type, onFirstUse, { capture: true, passive: true });
  if (document.readyState === "complete") whenLoaded();
  else window.addEventListener("load", whenLoaded, { once: true });
}

const QuoteResultShowcase = forwardRef<HTMLDivElement, QuoteResultShowcaseProps>(
  function QuoteResultShowcase(
    {
      vehicleType,
      passengers,
      suitcases,
      priceLabel,
      desktopPriceLabel,
      formattedPrice,
      fareShare,
      awaitingVehicle = false,
      hasAirportCollection = false,
      bookButton,
      businessClassInclusions = null,
      layoutBusinessClassInclusions = null,
      priceUpdating = false,
      surchargeNote = null,
      depositNote = null,
      holidayNote = null,
      onDepositSelect,
      trustBadge = null,
      priceUnavailable = false,
      priceUnavailableMessage,
      onRetryPrice,
      requestQuote,
      startingPrice = null,
      savedQuoteOffer = null,
      fareComparison = null,
      desktopJourney = null,
      desktopBreakdown = null,
      desktopActions = null,
      bookingMessage = null,
      smartJourneyOffer = null,
    },
    ref,
  ) {
  const isExecutive =
    vehicleType === EXECUTIVE_VEHICLE || String(vehicleType).toLowerCase().includes("executive") ||
    String(vehicleType).toLowerCase().includes("business class");
  const isMinibus =
    !isExecutive &&
    (vehicleType === MINIBUS_VEHICLE || String(vehicleType).toLowerCase().includes("minibus"));
  const isEstate =
    !isExecutive &&
    !isMinibus &&
    (vehicleType === ESTATE_VEHICLE || String(vehicleType).toLowerCase().includes("estate"));
  const vehicleLabel = vehicleShortLabel(vehicleType);
  const art: VehicleArtId = isMinibus
    ? "minibus"
    : isEstate
      ? "estate"
      : isExecutive
        ? "executive"
        : "saloon";
  const vehicleImage = isMinibus
    ? MINIBUS_IMAGE
    : isEstate
      ? ESTATE_IMAGE
      : isExecutive
        ? BUSINESS_CLASS_IMAGE
        : SALOON_IMAGE;
  const capacityLine = isMinibus ? MINIBUS_CUSTOMER_DESCRIPTION : isExecutive ? EXECUTIVE_CUSTOMER_CAPACITY : "1–4 passengers";
  const detailLine = isMinibus ? MINIBUS_CUSTOMER_DESCRIPTION : isExecutive
    ? <>{EXECUTIVE_CUSTOMER_CAPACITY} · 2 large suitcases + <span className="whitespace-nowrap">3 small bags</span></>
    : isEstate
      ? <>Up to 4 passengers · 4 large suitcases + <span className="whitespace-nowrap">3 small bags</span></>
      : <>Up to 4 passengers · 2 standard 23kg suitcases + <span className="whitespace-nowrap">3 small bags</span></>;
  const passengerLabel = passengers === 1 ? "1 passenger" : `${passengers} passengers`;
  const suitcaseLabel = isFivePlusLuggage(suitcases)
    ? "5+ suitcases"
    : suitcases === 1
      ? "1 suitcase"
      : `${formatPublicSuitcaseChoice(suitcases)} suitcases`;

  if (awaitingVehicle) {
    return (
      <div
        ref={ref}
        data-quote-result-card
        data-quote-awaiting-vehicle
        className="quote-result-card overflow-hidden rounded-2xl border border-navy/10 bg-white px-3 py-2 text-navy shadow-[0_8px_22px_rgba(2,10,24,0.16)] sm:px-3.5 sm:py-2.5"
        style={{ overflowAnchor: "none" }}
      >
        {desktopJourney}
        <div className="mt-1 min-w-0 text-center">
          <div data-quote-awaiting-copy className="mt-3">
            <p className="text-base font-bold leading-snug">{priceUnavailable ? "Price unavailable" : "Choose your vehicle"}</p>
            <p data-quote-fare-status={priceUnavailable ? "unavailable" : undefined} className="mt-1 text-sm font-medium leading-snug">
              {priceUnavailable ? priceUnavailableMessage ?? AUTHORITATIVE_QUOTE_UNAVAILABLE_MESSAGE : "Your total appears here once you choose."}
            </p>
            {priceUnavailable && onRetryPrice && !priceUnavailableMessage ? (
              <button type="button" onClick={onRetryPrice} data-quote-price-retry className="mt-2 inline-flex min-h-11 items-center justify-center rounded-xl border border-current px-4 py-2 text-sm font-semibold">
                Try again
              </button>
            ) : null}
          </div>
          <div className="mt-3" data-quote-result-main-action>{bookButton}</div>
          {desktopActions}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={ref}
      id="quote-selected-vehicle-card"
      data-quote-selected-vehicle-card
      data-quote-result-card
      className="quote-result-card overflow-hidden rounded-2xl border border-navy/10 bg-white px-3 py-2 text-navy shadow-[0_8px_22px_rgba(2,10,24,0.16)] sm:px-3.5 sm:py-2.5"
      style={{ overflowAnchor: "none" }}
    >
      {desktopJourney}
      <div className="min-w-0 text-center" data-quote-vehicle-summary>
        <p
          key={vehicleType}
          data-quote-result-heading
          className="font-sans text-base font-bold leading-tight tracking-[-0.02em] text-navy"
        >
          {vehicleLabel}
        </p>
        <p className="sr-only">Vehicle for this journey</p>
        <p data-quote-result-capacity className="mt-0.5 text-[0.84rem] font-semibold leading-tight text-navy">{capacityLine}</p>
        <div data-quote-result-detail-slot>
        {detailLine ? (
          <p className="flex items-start justify-center gap-1 text-[0.78rem] font-medium leading-tight text-navy">
            <QuoteSuitcaseIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0">{detailLine}</span>
          </p>
        ) : null}
        </div>
        <div data-quote-result-art className="mt-0.5">
          <VehicleQuoteArt
            vehicle={art}
            src={vehicleImage}
            alt={
              isMinibus
                ? "8-Seater Minibus airport transfer vehicle"
                : isEstate
                  ? "Estate airport transfer vehicle"
                  : isExecutive
                    ? "Premium executive vehicle"
                    : "Saloon airport transfer vehicle"
            }
            size="result"
          />
        </div>
        <div data-quote-party className="mt-0.5 flex flex-wrap items-center justify-center gap-x-3.5 gap-y-0.5 text-[0.84rem] font-semibold leading-tight text-navy min-[390px]:flex-nowrap">
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <PassengerIcon />
            {passengerLabel}
          </span>
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <QuoteSuitcaseIcon className="h-4 w-4" />
            {suitcaseLabel}
          </span>
        </div>
      </div>

      <div className="mt-1 min-w-0 text-center">
        <div data-quote-info-grid>
          <div data-quote-layout-reference aria-hidden="true" inert>
            <div data-quote-instant-reference>
              <QuoteReassurance hasAirportCollection={hasAirportCollection} />
              <p className="text-[0.72rem] font-bold uppercase tracking-[0.16em]">{priceLabel}</p>
              <p className="mt-0.5 min-h-[2.35rem]" />
            </div>
          </div>
          <div data-quote-changing-info key={vehicleType}>
        {!requestQuote && !priceUnavailable ? <QuoteReassurance hasAirportCollection={hasAirportCollection} /> : null}
        <div data-quote-result-price>
          {requestQuote ? (
            <div data-quote-manual-state>
              <p className="text-[0.72rem] font-bold uppercase tracking-[0.16em] text-navy">{startingPrice ? "Starting price" : priceLabel}</p>
              <div className="mt-0.5 flex min-h-8 items-center justify-center" data-quote-fare-status="on-request">
                <span className="font-sans text-[clamp(1.85rem,1rem+3.4vw,2.35rem)] font-extrabold leading-none tracking-[-0.04em] text-navy tabular-nums">{startingPrice ? `From ${startingPrice}` : "TBC"}</span>
              </div>
              {startingPrice ? (
                <p data-quote-starting-price className="mt-1 text-sm font-semibold leading-snug">
                  A starting price, not the fare for this journey. Subject to availability.
                </p>
              ) : null}
            </div>
          ) : (
          <>
          <p className="text-[0.72rem] font-bold uppercase tracking-[0.16em] text-navy">
            {desktopPriceLabel ? (
              <>
                {/* <bdi>, not <span>: price-box rules size every span like the price itself. */}
                <bdi data-price-label-default>{priceLabel}</bdi>
                <bdi className="hidden" data-price-label-desktop>{desktopPriceLabel}</bdi>
              </>
            ) : (
              priceLabel
            )}
          </p>
          {priceUnavailable ? (
            <div className="mt-1" data-quote-fare-status="unavailable">
              <p className="text-sm font-semibold leading-snug text-navy">
                {priceUnavailableMessage ?? AUTHORITATIVE_QUOTE_UNAVAILABLE_MESSAGE}
              </p>
              {onRetryPrice && !priceUnavailableMessage ? (
                <button
                  type="button"
                  onClick={onRetryPrice}
                  data-quote-price-retry
                  className="mt-2 inline-flex min-h-11 items-center justify-center rounded-xl border border-navy/20 px-4 py-2 text-sm font-semibold text-navy hover:border-navy/40"
                >
                  Try again
                </button>
              ) : null}
            </div>
          ) : (
            <p
              data-quote-fare-status={
                priceUpdating ? "updating" : formattedPrice.startsWith("£") ? "ready" : "pending"
              }
              className="mt-0.5 flex min-h-8 items-center justify-center"
            >
              <span
                className={
                  !formattedPrice.startsWith("£")
                    ? "font-sans text-sm font-semibold leading-tight text-navy"
                    : "font-sans text-[clamp(1.85rem,1rem+3.4vw,2.35rem)] font-extrabold leading-none tracking-[-0.04em] text-navy tabular-nums"
                }
              >
                {formattedPrice}
              </span>
            </p>
          )}
          {priceUpdating && formattedPrice.startsWith("£") ? (
            <p className="text-[11px] font-semibold leading-none text-navy">Updating price…</p>
          ) : null}
          </>
          )}
        </div>
        {fareShare ? <p data-event-fare-share className="mt-1 text-sm font-semibold">{fareShare}</p> : null}
        {depositNote ? (
          <button
            type="submit"
            data-quote-deposit-note
            onClick={onDepositSelect}
            aria-label={`${depositNote} — book with a deposit`}
            className="mx-auto mt-2 block w-full rounded-full bg-[#2FBF4A] px-4 py-1.5 text-center text-sm font-extrabold leading-tight text-[#071C38] shadow-sm transition hover:brightness-105 active:brightness-95"
          >
            {(() => {
              // Two lines: "Secure your booking today for just £48" / "(20% deposit)".
              const split = depositNote.lastIndexOf(" (");
              if (split < 0) return depositNote;
              return (
                <>
                  <span className="block">{depositNote.slice(0, split)}</span>
                  <span className="block whitespace-nowrap">{depositNote.slice(split + 1)}</span>
                </>
              );
            })()}
          </button>
        ) : null}
        {surchargeNote ? (
          <p className="mt-0.5 text-xs font-semibold text-navy" data-night-weekend-surcharge-badge>
            {surchargeNote}
          </p>
        ) : null}
        {holidayNote}

          </div>
        </div>
        {desktopBreakdown}
        {savedQuoteOffer}
        {bookingMessage}
        {smartJourneyOffer ? <div className="mt-3" data-quote-result-smart-journey>{smartJourneyOffer}</div> : null}
        <div className="mt-3" data-quote-result-main-action>{bookButton}</div>
        {fareComparison}
        {desktopActions}
        <div data-quote-footer-grid>
          <div data-quote-layout-reference aria-hidden="true" inert>
            <p className="mt-1.5 text-xs font-semibold leading-tight">The price you see is the price you pay.</p>
            {layoutBusinessClassInclusions}
          </div>
          <div data-quote-result-footer>
        {priceUnavailable ? null : (
          <p data-quote-assurance className="mt-1.5 text-xs font-semibold leading-tight text-[#147a2a]">{requestQuote ? "Your fixed price will be confirmed before booking." : "The price you see is the price you pay."}</p>
        )}
        {priceUnavailable || requestQuote || !trustBadge ? null : (
          <div data-quote-trust className="mt-2 flex justify-center">{trustBadge}</div>
        )}
        {requestQuote ? null : businessClassInclusions}
          </div>
        </div>
      </div>
    </div>
  );
  },
);

export default QuoteResultShowcase;

function PassengerIcon() {
  return (
    <svg className="h-4 w-4 text-navy" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M12 12a3.25 3.25 0 1 0 0-6.5 3.25 3.25 0 0 0 0 6.5Z"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <path
        d="M5.5 19.25c.7-3 3.1-4.75 6.5-4.75s5.8 1.75 6.5 4.75"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

