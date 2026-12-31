"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import HeroSlideshow from "@/components/HeroSlideshow";
import { fetchSavedQuoteByToken, type SavedQuotePublicSummary } from "@/lib/saved-quote-api";
import type { SelectedPlace } from "@/lib/selected-place";
import { formatOfferPence } from "../../../shared/promotional-offer";
import { SAVED_QUOTE_ADD_SCHEDULE_COPY, savedQuoteHasSchedule } from "../../../shared/saved-quote";
/**
 * Safari now and then drops the move to the booking page. Still here after this long: try once more. Still here after as
 * long again: show the quote, with its booking button. Never both at once: a move cancels what the shown quote is loading.
 */
const STILL_HERE_MS = 3000;
export default function SavedQuoteCustomerClient() {
  const [quote,setQuote] = useState<SavedQuotePublicSummary | null>(null);
  const [error,setError] = useState("");
  useEffect(() => {
    // Fragment tokens never reach static hosting logs or referrer headers. Old query links still work.
    const hash = new URLSearchParams(location.hash.slice(1));
    const token = hash.get("t") || new URLSearchParams(location.search).get("t") || "";
    // "Change my journey" from the payment page comes back with edit=1: show the editable quote.
    const editing = hash.get("edit") === "1";
    if (location.search) history.replaceState(null,"",`${location.pathname}#t=${encodeURIComponent(token)}`);
    let cancelled = false;
    let stillHere: ReturnType<typeof setTimeout> | undefined;
    fetchSavedQuoteByToken(token).then(result => {
      if (cancelled) return;
      if (result.ok) {
        // A price still held: go straight to the payment page (owner, 13 Nov 2026), keeping a way back.
        // The 10% offer first, while it lasts (#1407): it is what their message shows.
        const held = result.quote.offer ?? result.quote.heldPrice;
        if (held?.bookingUrl && !editing) {
          try {
            const target = new URL(held.bookingUrl, location.origin);
            const sameSite = target.origin === location.origin || /(^|\.)myairporttaxini\.co\.uk$/.test(target.hostname);
            if (sameSite) {
              const move = () => location.replace(`${location.origin}${target.pathname}${target.search}#change=${encodeURIComponent(token)}`);
              move();
              stillHere = setTimeout(() => {
                move();
                stillHere = setTimeout(() => setQuote(result.quote), STILL_HERE_MS);
              }, STILL_HERE_MS);
              return;
            }
          } catch { /* fall through to the quote page */ }
        }
        setQuote(result.quote);
      }
      else setError(result.error === "expired" ? "Your saved quote has expired. Please get a new quote." : result.message || "This saved quote is unavailable. Please get a new quote.");
    }).catch(() => { if (!cancelled) setError("We couldn’t retrieve your quote. Please try again."); });
    return () => { cancelled = true; clearTimeout(stillHere); };
  }, []);
  if (error) return <div className="mx-auto max-w-lg px-4 pb-16 pt-36 text-center text-white md:pt-40"><p role="alert">{error}</p><Link className="btn-primary mt-4 inline-block" href="/#quote">Get a new quote</Link></div>;
  if (!quote) return <p role="status" className="px-4 pb-16 pt-36 text-center text-white md:pt-40">Retrieving your quote…</p>;
  const j = quote.journey;
  const place = (pickup: boolean): SelectedPlace => ({
    placeId: (pickup ? j.pickupPlaceId : j.dropoffPlaceId) || "",
    formattedAddress: pickup ? j.pickupLabel : j.dropoffLabel,
    lat: (pickup ? j.pickupLat : j.dropoffLat) ?? null,
    lng: (pickup ? j.pickupLng : j.dropoffLng) ?? null,
    countryCode: (pickup ? j.pickupCountryCode : j.dropoffCountryCode) || null,
    postalCode: (pickup ? j.pickupPostalCode : j.dropoffPostalCode) || null,
    placeName: (pickup ? j.pickupPlaceName : j.dropoffPlaceName) || null,
    streetNumber: (pickup ? j.pickupStreetNumber : j.dropoffStreetNumber) || null,
  });
  // Always navy: the phone design turns "white" into navy ink, which could not be read here.
  const summary = <div data-saved-quote-summary style={{ ["--color-white" as string]: "#ffffff" }} className="mx-auto flex max-w-[1400px] flex-col gap-3 rounded-2xl border border-emerald/40 bg-[#0b2a52] p-4 text-left text-white sm:flex-row sm:items-center sm:justify-between sm:gap-5 sm:p-5">
    {quote.offer ? <>
      <div className="min-w-0">
        <p className="text-base font-bold">Your {quote.offer.percent}% offer · {formatOfferPence(quote.offer.totalPence)} (was {formatOfferPence(quote.offer.originalPence)})</p>
        <p className="mt-1 text-sm font-bold text-white">Offer valid until {quote.offer.untilLabel} (UK time)</p>
        <p className="mt-1 text-sm text-white">Ref {quote.reference}. Not booked yet.</p>
        <p className="mt-1 text-xs text-white">The offer is for this journey, date and time. If you edit your journey below, it is priced again without the offer.</p>
      </div>
      <a className="btn-primary block shrink-0 text-center sm:inline-block" href={quote.offer.bookingUrl} referrerPolicy="no-referrer">Book now at {formatOfferPence(quote.offer.totalPence)}</a>
    </> : quote.heldPrice ? <>
      <div className="min-w-0">
        <p className="text-base font-bold">Your saved quote · {quote.heldPrice.amountLabel}</p>
        <p className="mt-1 text-sm text-white">Ref {quote.reference}. Price held until {quote.heldPrice.heldUntilLabel}. Not booked yet.</p>
        <p className="mt-1 text-xs text-white">Want to change something? Edit your journey below; a changed journey is priced again.</p>
      </div>
      <a className="btn-primary block shrink-0 text-center sm:inline-block" href={quote.heldPrice.bookingUrl} referrerPolicy="no-referrer">Book at {quote.heldPrice.amountLabel}</a>
    </> : <div className="min-w-0">
      <p className="text-base font-bold">Your saved quote · original fare {quote.amountLabel}</p>
      <p className="mt-1 text-sm text-white">Ref {quote.reference}. {savedQuoteHasSchedule(j)
        ? `Retrieve until ${quote.expiresAtLabel}. Your fare is recalculated using current prices. Not booked yet.`
        : `Retrieve until ${quote.expiresAtLabel}. ${SAVED_QUOTE_ADD_SCHEDULE_COPY} Not booked yet.`}</p>
    </div>}
  </div>;
  return <HeroSlideshow
    heading="Your saved quote"
    intro="Your journey details are filled in below."
    belowIntro={summary}
    benefits={j.isAirportTrip ? undefined : "city"}
    journey={{
      airportCode: j.airportCode || "",
      direction: j.isFromAirport ? "from-airport" : "to-airport",
      addressHint: j.isFromAirport ? j.dropoffLabel : j.pickupLabel,
    }}
    restore={{
      quote,
      journeyIntent: j.isAirportTrip ? j.isFromAirport ? "from-airport" : "to-airport" : "address-to-address",
      pickupPlace: place(true),
      dropoffPlace: place(false),
      dropoffHint: j.dropoffLabel,
    }}
  />;
}
