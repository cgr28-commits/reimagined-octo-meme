/**
 * Made-up journeys for the Add a stop preview (#1462). No lookup, route or price comes from a server: while the
 * preview is open, every request the page would send to one is answered here instead.
 * The stop rules are the real ones. The fares are examples, not the owner's.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type { SelectedPlace } from "@/lib/selected-place";
import { SERVED_AIRPORTS } from "../../shared/served-airports";
import {
  JOURNEY_STOP_DEFAULT_CHARGE_GBP, JOURNEY_STOP_INCLUDED_MINUTES, parseJourneyStops, JOURNEY_STOPS_PROBLEM_MESSAGES,
  priceStopLeg, returnDiscountOnStops, totalWithStops, type PricedStopLeg,
} from "../../shared/journey-stops";

type Sample = { id: string; address: string; lat: number; lng: number };
export const SAMPLE_PLACES: readonly Sample[] = [
  { id: "example-belfast", address: "1 Example Street, Belfast, UK", lat: 54.597, lng: -5.93 },
  { id: "example-lisburn", address: "2 Example Street, Lisburn, UK", lat: 54.512, lng: -6.045 },
  { id: "example-bangor", address: "3 Sample Road, Bangor, UK", lat: 54.66, lng: -5.67 },
  { id: "example-antrim", address: "4 Sample Road, Antrim, UK", lat: 54.717, lng: -6.207 },
  { id: "example-newry", address: "5 Example Street, Newry, UK", lat: 54.176, lng: -6.349 },
  { id: "example-derry", address: "6 Sample Road, Derry, UK", lat: 54.997, lng: -7.315 },
];

/** Type a town to narrow the list; anything else shows them all, so the preview can't dead-end. */
function suggestions(query: string) {
  const q = query.trim().toLowerCase();
  const hits = SAMPLE_PLACES.filter((place) => place.address.toLowerCase().includes(q));
  return (hits.length ? hits : SAMPLE_PLACES).map((place) => {
    const [mainText, ...rest] = place.address.split(", ");
    return { id: place.id, label: place.address, address: place.address, mainText, secondaryText: rest.join(", ") };
  });
}

/** Answers the page's own server requests until the returned function is called. Everything else is left alone. */
export function answerWithSamples(): () => void {
  const real = window.fetch;
  const server = new URL(resolveWorkerBaseUrl(), window.location.href);
  const standIn: typeof window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== server.origin) return real(input, init);
    if (!url.pathname.endsWith("/addresses")) return Response.json({ error: "Preview only" }, { status: 404 });
    const id = url.searchParams.get("id");
    if (!id) return Response.json({ suggestions: suggestions(url.searchParams.get("q") ?? "") });
    const place = SAMPLE_PLACES.find((sample) => sample.id === id);
    return place
      ? Response.json({ placeId: place.id, formattedAddress: place.address, displayAddress: place.address, lat: place.lat, lng: place.lng, countryCode: "GB" })
      : Response.json({ error: "Preview only" }, { status: 404 });
  };
  window.fetch = standIn;
  return () => { if (window.fetch === standIn) window.fetch = real; };
}

const RETURN_RATE = 0.05;
const EXAMPLE_MINIMUM_GBP = 45;
const EXAMPLE_PER_MILE_GBP = 1.9;
type Point = { lat: number; lng: number };
/** Straight lines with a third added for roads. Close enough to show how the sums work, and nothing more. */
const miles = (route: readonly Point[]) => route.slice(1).reduce((sum, point, i) => {
  const from = route[i]!;
  return sum + Math.hypot((point.lat - from.lat) * 69.1, (point.lng - from.lng) * 69.1 * Math.cos((point.lat * Math.PI) / 180)) * 1.3;
}, 0);
const fare = (distance: number) => Math.max(EXAMPLE_MINIMUM_GBP, Math.round(distance * EXAMPLE_PER_MILE_GBP));

export type PreviewLeg = PricedStopLeg & { direction: "outbound" | "return"; via: string[]; extraMiles: number };
export type PreviewPrice = { ok: true; amount: number; fareGbp: number; legs: PreviewLeg[]; discountGbp: number; stops: number; chargeGbp: number; minutes: number };

export function examplePrice(journey: { pickup: SelectedPlace; dropoff: SelectedPlace; returning: boolean; outbound: SelectedPlace[]; back: SelectedPlace[] }): PreviewPrice | { ok: false; message: string } {
  const send = (places: SelectedPlace[]) => places.map((place) => ({ address: place.formattedAddress, placeId: place.placeId }));
  const checked = parseJourneyStops(
    { outbound: send(journey.outbound), return: journey.returning ? send(journey.back) : [] },
    { pickupAddress: journey.pickup.formattedAddress, dropoffAddress: journey.dropoff.formattedAddress, returnJourney: journey.returning },
  );
  if (!checked.ok) return { ok: false, message: JOURNEY_STOPS_PROBLEM_MESSAGES[checked.reason] };
  const at = (place: SelectedPlace): Point => {
    const known = SERVED_AIRPORTS.find((airport) => airport.placeId === place.placeId) ?? SAMPLE_PLACES.find((sample) => sample.id === place.placeId);
    if (!known) throw new Error("The preview only knows its own places");
    return known;
  };
  const leg = (direction: PreviewLeg["direction"], from: SelectedPlace, stops: SelectedPlace[], to: SelectedPlace): PreviewLeg => {
    const direct = miles([at(from), at(to)]), routed = miles([at(from), ...stops.map(at), at(to)]);
    return {
      direction,
      via: stops.map((place) => place.displayAddress || place.formattedAddress),
      extraMiles: Math.round((routed - direct) * 10) / 10,
      ...priceStopLeg({ stops: stops.length, directFareGbp: fare(direct), routedFareGbp: fare(routed), chargeGbp: JOURNEY_STOP_DEFAULT_CHARGE_GBP }),
    };
  };
  const legs = [leg("outbound", journey.pickup, journey.outbound, journey.dropoff), ...(journey.returning ? [leg("return", journey.dropoff, journey.back, journey.pickup)] : [])];
  const oneWay = fare(miles([at(journey.pickup), at(journey.dropoff)]));
  const fareGbp = oneWay * legs.length;
  const onFare = journey.returning ? Math.round(fareGbp * RETURN_RATE * 100) / 100 : 0;
  const onStops = journey.returning ? returnDiscountOnStops({ vehicleFaresGbp: fareGbp, legs, rate: RETURN_RATE }) : 0;
  return {
    ok: true, legs, fareGbp, chargeGbp: JOURNEY_STOP_DEFAULT_CHARGE_GBP, minutes: JOURNEY_STOP_INCLUDED_MINUTES,
    amount: totalWithStops(fareGbp - onFare, legs, onStops),
    discountGbp: Math.round((onFare + onStops) * 100) / 100,
    stops: legs.reduce((sum, item) => sum + item.stops, 0),
  };
}
