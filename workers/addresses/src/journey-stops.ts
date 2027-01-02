/**
 * Add a stop (#1462), Worker side.
 *
 *   GET/POST /owner/whatsapp-centre/journey-stops   the owner's switch and charge per stop (owner key, checked in index.ts)
 *   POST     /quote/with-stops                      a price for a journey with stops
 *
 * The price is the normal fare for the direct journey, from the normal calculator, plus for each direction the
 * difference that calculator gives for the real road route through the stops, plus the charge per stop. Nothing
 * here changes a journey without stops. The answer carries no receipt and can't be booked yet: it says so.
 *
 * Anything these rules can't price safely is refused with "stops_need_owner_price", never guessed.
 */
import { corsHeaders } from "../shared/google-places";
import { ADDRESS_CONFIRMATION_MESSAGE, ADDRESS_CONFIRMATION_REASON, OUTSIDE_SERVICE_AREA_MESSAGE, OUTSIDE_SERVICE_AREA_REASON } from "../shared/ireland-service-area";
import { normalizeBfsCityCentreFare, normalizeCityCentreFare } from "../shared/city-centre-fare";
import { normalizeDerryCorridor } from "../shared/corridor-fares";
import { cityOfResolvedPoint } from "../shared/belfast-dublin-ends";
import { isPublishedPickupPlace } from "../shared/event-venue-pickups";
import { resolvePaymentAirportContextFromAddresses } from "../shared/open-website-payment-fares";
import { postcodePricingIsEnabled, postcodeRuleApproved } from "../shared/postcode-pricing";
import { matchServedAirportCode, SERVED_AIRPORTS } from "../shared/served-airports";
import {
  JOURNEY_STOP_INCLUDED_MINUTES,
  JOURNEY_STOPS_CUSTOMER_READY,
  JOURNEY_STOPS_OFF,
  JOURNEY_STOPS_PROBLEM_MESSAGES,
  JOURNEY_STOPS_SETTINGS_KEY,
  journeyStopsAllowed,
  journeyViaLine,
  parseJourneyStops,
  parseJourneyStopsSettings,
  priceStopLeg,
  returnDiscountOnStops,
  readJourneyStopsChoices,
  totalWithStops,
  type JourneyStop,
  type JourneyStopsChoices,
  type JourneyStopsSettings,
} from "../shared/journey-stops";
import { drivingMilesFromKm, formatQuote } from "../../../src/lib/quote";
import { fetchOsrmRouteThrough, isRoadRouteMetrics } from "../../../src/lib/trip-route";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../../../src/lib/vehicle-selection";
import { ownerAuthorized } from "./driver-auth";
import { mainQuoteRequestBody, priceWithMainQuoteTool } from "./main-quote-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { handleQuoteCalculateRequest, resolveProtectedQuoteRoute, withQuoteInternals } from "./quote-handlers";
import { resolveWorkerStopPoint } from "./resolve-route-metrics";

const AUDIT_KEY = "journey-stops:audit";
const NAMES = { off: "Off", owner: "Owner only", on: "On" } as const;
type Point = { lat: number; lng: number };
type StopsEnv = NonNullable<Parameters<typeof handleQuoteCalculateRequest>[2]>;

export const isOwnerJourneyStopsPath = (path: string) => path === "/owner/whatsapp-centre/journey-stops" || path === "/api/owner/whatsapp-centre/journey-stops";
export const isJourneyStopsQuotePath = (path: string) => path === "/quote/with-stops" || path === "/api/quote/with-stops";

/** Missing or unreadable is off. */
export async function readJourneyStopsSettings(store: KVNamespace | undefined): Promise<JourneyStopsSettings> {
  if (!store) return { ...JOURNEY_STOPS_OFF };
  try {
    return parseJourneyStopsSettings(await store.get(JOURNEY_STOPS_SETTINGS_KEY, "json"));
  } catch {
    return { ...JOURNEY_STOPS_OFF };
  }
}

type AuditEntry = { at: string; change: string };
async function readAudit(store: KVNamespace): Promise<AuditEntry[]> {
  const raw = (await store.get(AUDIT_KEY, "json").catch(() => null)) as unknown;
  return Array.isArray(raw) ? (raw as AuditEntry[]).filter((e) => e && typeof e.at === "string" && typeof e.change === "string") : [];
}

async function saveSettings(store: KVNamespace, next: JourneyStopsChoices, now = new Date()) {
  // Read strictly: if what is saved can't be read, nothing is written over it.
  const before = parseJourneyStopsSettings(await store.get(JOURNEY_STOPS_SETTINGS_KEY, "json"));
  const change = [
    before.mode !== next.mode ? `Add a stop: ${NAMES[before.mode]} → ${NAMES[next.mode]}` : "",
    before.chargeGbp !== next.chargeGbp ? `Charge per stop: £${before.chargeGbp} → £${next.chargeGbp}` : "",
  ].filter(Boolean).join("; ");
  if (!change) return { settings: before, change: "No change" };
  const settings: JourneyStopsSettings = { ...next, updatedAt: now.toISOString() };
  await store.put(JOURNEY_STOPS_SETTINGS_KEY, JSON.stringify(settings));
  await store.put(AUDIT_KEY, JSON.stringify([{ at: now.toISOString(), change }, ...(await readAudit(store))].slice(0, 50)));
  return { settings, change };
}

export async function handleOwnerJourneyStops(request: Request, env: { TRACKING_STORE?: KVNamespace }): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const store = env.TRACKING_STORE;
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { settings?: unknown } | null;
    const choices = readJourneyStopsChoices(body?.settings);
    if (!choices) return Response.json({ error: "Choose Off or Owner only, and a whole number of pounds from 0 to 50" }, { status: 400, headers });
    if (choices.mode === "on" && !JOURNEY_STOPS_CUSTOMER_READY) return Response.json({ error: "Stops can't be turned on for customers yet" }, { status: 409, headers });
    const saved = await saveSettings(store, choices).catch(() => null);
    if (!saved) return Response.json({ error: "The saved settings could not be reached. Check them before trying again." }, { status: 503, headers });
    return Response.json({ ok: true, ...saved }, { headers });
  }
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  // A failed read is an error here, never shown to the owner as "Off".
  const raw = await store.get(JOURNEY_STOPS_SETTINGS_KEY, "json").catch(() => undefined);
  if (raw === undefined) return Response.json({ error: "The saved settings could not be reached." }, { status: 503, headers });
  return Response.json({ settings: parseJourneyStopsSettings(raw), customerReady: JOURNEY_STOPS_CUSTOMER_READY, audit: (await readAudit(store)).slice(0, 20) }, { headers });
}

const OWNER_PRICE_REASON = "stops_need_owner_price";
const OWNER_PRICE_MESSAGE = "We need to price this journey with stops for you. Please send us the details and we'll reply with a price.";
const AIRPORT_RADIUS_KM = 2;
const SAME_PLACE_KM = 0.05;

function kmBetween(a: Point, b: Point): number {
  const dLat = (a.lat - b.lat) * 111.2;
  const dLng = (a.lng - b.lng) * 111.2 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

class Refused extends Error {
  constructor(readonly status: number, readonly reason: string, message: string, readonly why?: string) { super(message); }
}
const needsOwner = (why: string) => new Refused(422, OWNER_PRICE_REASON, OWNER_PRICE_MESSAGE, why);
const noRoute = () => new Refused(422, "routing_unavailable", "We couldn't measure that route just now. Please try again in a moment.");

export async function handleJourneyStopsQuote(request: Request, origin: string | null, env: StopsEnv): Promise<Response> {
  const headers = { ...corsHeaders(origin), "Cache-Control": "no-store" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  const owner = ownerAuthorized(request, env);
  const settings = await readJourneyStopsSettings(env.TRACKING_STORE);
  // Before anything is read or looked up, so the switch being off costs nothing.
  if (!journeyStopsAllowed(settings.mode, owner)) {
    return Response.json({ ok: false, reason: "stops_unavailable", message: "Stops can't be added online yet. Please contact us for a price." }, { status: 409, headers });
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return Response.json({ error: "Invalid JSON" }, { status: 400, headers });
  try {
    return Response.json(await quoteWithStops(body, settings, env), { headers });
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return Response.json(
      { ok: false, reason: error.reason, message: error.message, ...(owner && error.why ? { ownerNote: error.why } : {}) },
      { status: error.status, headers },
    );
  }
}

async function quoteWithStops(body: Record<string, unknown>, settings: JourneyStopsSettings, env: StopsEnv) {
  const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string).trim() : "");
  const pickupAddress = text("pickupAddress"), dropoffAddress = text("dropoffAddress");
  const pickupPlaceId = text("pickupPlaceId"), dropoffPlaceId = text("dropoffPlaceId");
  if (!pickupAddress || !dropoffAddress || typeof body.returnJourney !== "boolean" || typeof body.passengers !== "number" || typeof body.suitcases !== "number") {
    throw new Refused(422, "incomplete", "Please complete the journey details.");
  }
  if (!pickupPlaceId || !dropoffPlaceId) throw new Refused(422, ADDRESS_CONFIRMATION_REASON, ADDRESS_CONFIRMATION_MESSAGE);
  const returnJourney = body.returnJourney;
  const parsed = parseJourneyStops(body.stops, { pickupAddress, dropoffAddress, returnJourney });
  if (!parsed.ok) throw new Refused(422, parsed.reason, JOURNEY_STOPS_PROBLEM_MESSAGES[parsed.reason]);
  const { stops } = parsed;
  const all = [...stops.outbound, ...stops.return];
  if (!all.length) throw new Refused(422, "stops_invalid", "Add at least one stop.");

  // Everything that can be settled from the words alone comes before any lookup.
  const pricing = await loadOwnerPricingOrDefault(env);
  const ends = resolvePaymentAirportContextFromAddresses(pickupAddress, dropoffAddress);
  if (ends.ok && ends.context.isAirportToAirport) throw needsOwner("Airport to airport journeys have their own fares.");
  if (pricing.saloonFormula?.enabled !== true && postcodePricingIsEnabled(pricing.postcodePricingEnabled, pricing.postcodeRules) && pricing.postcodeRules?.some((rule) => rule.enabled && postcodeRuleApproved(rule))) throw needsOwner("Fixed postcode fares are on, and they don't go by mileage.");
  const refuseSpecialPlace = (label: string) => {
    if (matchServedAirportCode(label)) throw needsOwner("A stop is at an airport, which has its own charges.");
    if (isPublishedPickupPlace(pricing.eventVenuePickups, label)) throw needsOwner("A stop is at an event venue with its own fare.");
  };
  for (const stop of all) refuseSpecialPlace(stop.address);

  const keys = { googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY, getAddressApiKey: env.GETADDRESS_API_KEY };
  const direct = await resolveProtectedQuoteRoute({ pickupAddress, dropoffAddress, pickupPlaceId, dropoffPlaceId, ...keys });
  if (!direct?.pickup || !direct.dropoff) throw noRoute();
  const { pickup, dropoff } = direct;

  const points = new Map<string, Point>();
  for (const stop of all) {
    const key = `${stop.placeId}\n${stop.address}`;
    if (points.has(key)) continue;
    const found = await resolveWorkerStopPoint(stop, keys);
    if (!found.ok) {
      if (found.reason === "outside_service_area") throw new Refused(422, OUTSIDE_SERVICE_AREA_REASON, OUTSIDE_SERVICE_AREA_MESSAGE);
      if (found.reason === "provider_unavailable") throw noRoute();
      throw new Refused(422, ADDRESS_CONFIRMATION_REASON, ADDRESS_CONFIRMATION_MESSAGE);
    }
    // Again with the server's own names for the place, so another name for it changes nothing.
    found.labels.forEach(refuseSpecialPlace);
    if (SERVED_AIRPORTS.some((airport) => kmBetween(airport, found.point) < AIRPORT_RADIUS_KM)) throw needsOwner("A stop is at an airport, which has its own charges.");
    points.set(key, found.point);
  }
  const at = (stop: JourneyStop) => points.get(`${stop.placeId}\n${stop.address}`)!;
  const dublin = (point: Point) => cityOfResolvedPoint(point) === "dublin";
  if (all.some((stop) => dublin(at(stop))) && !dublin(pickup) && !dublin(dropoff)) throw needsOwner("A stop is in Dublin, so tolls may apply that the fare doesn't include.");

  const legs = [
    { direction: "outbound" as const, stops: stops.outbound, route: [pickup, ...stops.outbound.map(at), dropoff] },
    ...(returnJourney ? [{ direction: "return" as const, stops: stops.return, route: [dropoff, ...stops.return.map(at), pickup] }] : []),
  ];
  for (const leg of legs) {
    if (leg.stops.length && leg.route.some((point, i) => leg.route.slice(0, i).some((earlier) => kmBetween(point, earlier) < SAME_PLACE_KM))) {
      throw new Refused(422, "stop_duplicate", JOURNEY_STOPS_PROBLEM_MESSAGES.stop_duplicate);
    }
  }

  const journey = mainQuoteRequestBody({
    pickupAddress, dropoffAddress, pickupPlaceId, dropoffPlaceId, returnJourney,
    outboundDate: text("outboundDate"), outboundTime: text("outboundTime"), returnDate: text("returnDate"), returnTime: text("returnTime"),
    passengers: body.passengers as number, suitcases: body.suitcases as number, vehicleType: text("vehicleType"),
  });
  /**
   * The normal calculator, on one road route. The direct journey keeps any fixed fare the owner has set for it
   * (Derry, city centre). Detours are priced with those off, so the extra miles are always at the mileage fares.
   */
  const byMileage = {
    ...pricing,
    derryCorridor: { ...normalizeDerryCorridor(pricing.derryCorridor), enabled: false },
    cityCentreFare: { ...normalizeCityCentreFare(pricing.cityCentreFare), enabled: false },
    bfsCityCentreFare: { ...normalizeBfsCityCentreFare(pricing.bfsCityCentreFare), enabled: false },
  };
  const price = async (metrics: { distanceKm: number; durationMinutes: number }, settingsUsed: typeof pricing) => {
    let fixedFare = false, protectedFare = false;
    const quote = await priceWithMainQuoteTool(journey, withQuoteInternals(env, {
      pricing: settingsUsed,
      route: { metrics, pickup, dropoff },
      onDriveToPickup: (status) => { fixedFare = status.corridorFareUsed; },
      onOfferFacts: (facts) => { protectedFare = facts.profitProtected; },
    }));
    if (!quote.ok) throw new Refused(quote.status, quote.reason ?? "no_fare", quote.message);
    if (quote.vehicleType !== SALOON_VEHICLE && quote.vehicleType !== ESTATE_VEHICLE) throw needsOwner("Only the Saloon and Estate can be priced with stops.");
    // Should a fixed fare ever reach the detour sums, they can't be trusted.
    if (fixedFare && settingsUsed === byMileage) throw needsOwner("The extra miles couldn't be worked out for this fixed fare.");
    if (protectedFare) throw needsOwner("Your profit protection set this fare.");
    return quote;
  };

  const base = await price(direct.metrics, pricing);
  let closed = (base.payload.ownerAvailability as { blocked?: boolean } | undefined)?.blocked === true;
  const priced = [];
  for (const leg of legs) {
    const field = leg.direction === "outbound" ? "outboundOneWayBeforeAccessGbp" : "returnOneWayBeforeAccessGbp";
    let metrics: { distanceKm: number; durationMinutes: number } = direct.metrics;
    let directMetrics = metrics;
    let parts = priceStopLeg({ stops: 0, directFareGbp: 0, routedFareGbp: 0, chargeGbp: 0 });
    if (leg.stops.length) {
      // The way back can be a different road, so its detour is measured against the direct route in that direction.
      const [road, home] = await Promise.all([
        fetchOsrmRouteThrough(leg.route),
        leg.direction === "return" ? fetchOsrmRouteThrough([dropoff, pickup]) : null,
      ]);
      if (!isRoadRouteMetrics(road) || (leg.direction === "return" && !isRoadRouteMetrics(home))) throw noRoute();
      if (home) directMetrics = { distanceKm: home.distanceKm, durationMinutes: home.durationMinutes };
      const baseline = await price(directMetrics, byMileage);
      metrics = { distanceKm: road.distanceKm, durationMinutes: road.durationMinutes + leg.stops.length * JOURNEY_STOP_INCLUDED_MINUTES };
      const routed = await price(metrics, byMileage);
      const before = baseline[field], after = routed[field];
      if (before == null || after == null) throw needsOwner("The fare for one direction couldn't be worked out on its own.");
      parts = priceStopLeg({ stops: leg.stops.length, directFareGbp: before, routedFareGbp: after, chargeGbp: settings.chargeGbp });
      closed ||= (routed.payload.ownerAvailability as { blocked?: boolean } | undefined)?.blocked === true;
    }
    const miles = (km: number) => Math.round(drivingMilesFromKm(km) * 10) / 10;
    priced.push({
      direction: leg.direction,
      via: journeyViaLine(leg.stops),
      miles: miles(metrics.distanceKm),
      extraMiles: Math.max(0, Math.round((miles(metrics.distanceKm) - miles(directMetrics.distanceKm)) * 10) / 10),
      durationMinutes: Math.round(metrics.durationMinutes),
      ...parts,
    });
  }
  let returnDiscountOnStopsGbp = 0;
  if (returnJourney) {
    const { outboundOneWayBeforeAccessGbp: out, returnOneWayBeforeAccessGbp: back } = base;
    if (out == null || back == null) throw needsOwner("The fare for one direction couldn't be worked out on its own.");
    returnDiscountOnStopsGbp = returnDiscountOnStops({ vehicleFaresGbp: out + back, legs: priced, rate: pricing.returnDiscount.rate });
  }
  const amount = totalWithStops(base.amount, priced, returnDiscountOnStopsGbp);
  return {
    ok: true as const,
    /** No booking, payment or diary entry carries stops yet. */
    bookable: false as const,
    amount,
    amountLabel: formatQuote(amount),
    directAmount: base.amount,
    vehicleType: base.vehicleType,
    /** The return discount on the extra miles and stop charges. The one on the normal fare is already in directAmount. */
    returnDiscountOnStopsGbp,
    chargePerStopGbp: settings.chargeGbp,
    includedMinutesPerStop: JOURNEY_STOP_INCLUDED_MINUTES,
    /** The owner has closed this time. */
    closed,
    legs: priced,
  };
}
