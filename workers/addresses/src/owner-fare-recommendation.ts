/**
 * Smart Quote & Approval Centre, Stage 2: private recommended fares.
 *
 *   GET  /owner/fare-recommendation/status     is it switched on?
 *   POST /owner/fare-recommendation            price an enquiry (read-only)
 *   POST /owner/fare-recommendation/decision   save the owner's private price (approve / amend / clear)
 *
 * - OFF (404) unless OWNER_FARE_RECOMMENDATIONS = "1".
 * - Owner key in the header only. No customer or driver route returns any of this.
 * - Every fare is the website's: priceWithMainQuoteTool (the live calculator with the live dashboard
 *   settings), then the website's own access charges and final rounding. No pricing lives here.
 * - Pricing runs against a read-only view of storage, so a recommendation cannot write anything.
 * - A decision writes one private key (owner-fare-decision:…). It sends nothing and changes no
 *   enquiry, quotation, booking, payment, reservation or setting.
 */
import { isExecutiveVehicle } from "../shared/executive-vehicle";
import { resolveExpressDropOff } from "../shared/express-drop-off";
import {
  applyFareDecision,
  enquiryFromBespoke,
  enquiryFromBookingJob,
  enquiryFromPersonalQuote,
  enquiryFromShortNotice,
  fareDecisionKey,
  fareDecisionState,
  fareDifference,
  parseRecommendationOverrides,
  recommendationFingerprint,
  RECOMMENDATION_SOURCES,
  resolveRecommendationInputs,
  type FareDecisionRecord,
  type RecommendationEnquiry,
  type RecommendationIssue,
  type RecommendationJourney,
  type RecommendationOverrides,
  type RecommendationSource,
  type RecommendationVehicle,
  type ResolvedRecommendationParty,
} from "../shared/fare-recommendation";
import { roundGbp } from "../shared/gbp";
import { quoteAirportAccessCharges, quoteOptionalMeetGreet } from "../shared/meet-greet";
import { resolvePaymentAirportContextFromAddresses } from "../shared/open-website-payment-fares";
import { ownerPricingEngineOptions } from "../shared/owner-pricing-config";
import { matchServedAirportCode } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import type { EventVenuePickup } from "../shared/event-venue-pickups";
import { ownerFareBreakdownLines, type OwnerFareBreakdown } from "../../../src/lib/owner-fare-breakdown";
import { isA2aPositioningChargeActive, isAirportPositioningChargeActive } from "../../../src/lib/owner-profitability-settings";
import { explainLegPremium, lateEventCollection, suggestPremiumWording, type LegPremium, type PremiumLeg } from "../../../src/lib/premium-explanation";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE, vehicleFitsParty } from "../../../src/lib/vehicle-selection";
import { getA2aQuoteByReference } from "./a2a-quote-store";
import { getBespokeQuoteRecord, type BespokeQuoteEnv } from "./bespoke-quote-handlers";
import { getBookingJob } from "./booking-job-store";
import { ownerAuthorized } from "./driver-auth";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import type { StoredOwnerPricingSettings } from "./owner-pricing-store";
import { getShortNoticeByReference } from "./short-notice-store";

type LivePricing = StoredOwnerPricingSettings & { eventVenuePickups?: EventVenuePickup[] };

export type FareRecommendationEnv = BespokeQuoteEnv &
  MainQuoteEnv & { TRACKING_STORE?: KVNamespace; OWNER_FARE_RECOMMENDATIONS?: string; EVENTS_HUB_PUBLIC?: string };

const ROUTE = /^\/(?:api\/)?owner\/fare-recommendation(?:\/(status|decision))?\/?$/;
export function isFareRecommendationPath(pathname: string): boolean {
  return ROUTE.test(pathname);
}
export function fareRecommendationsEnabled(env: Pick<FareRecommendationEnv, "OWNER_FARE_RECOMMENDATIONS">): boolean {
  return env.OWNER_FARE_RECOMMENDATIONS === "1";
}

const VEHICLE_TYPE: Record<RecommendationVehicle, string> = {
  saloon: SALOON_VEHICLE,
  estate: ESTATE_VEHICLE,
  seven_seater: MINIBUS_VEHICLE,
  business: EXECUTIVE_VEHICLE,
};

export type FareLine = { label: string; value: string };
export type RecommendedJourney = {
  key: string;
  label: string;
  pickup: string;
  dropoff: string;
  date: string;
  time: string;
  returnDate?: string;
  returnTime?: string;
  routeMiles: number | null;
  routeMinutes: number | null;
  /** Calculator figure before optional airport access and the website's final rounding. */
  calculatorFareGbp: number;
  airportAccessGbp: number;
  roundingGbp: number;
  /** What the website would charge for this journey in one vehicle. */
  farePerVehicleGbp: number;
  fareGbp: number;
  lines: FareLine[];
  /** True when the airport drive-to-pickup charge is switched on but came to nothing (normal close to home). */
  noDriveCharge: boolean;
  legs: Array<PremiumLeg & { leg: "outbound" | "return" | "single" } & LegPremium>;
};

export type FareRecommendation = {
  status: "ready" | "incomplete" | "not_applicable";
  source: RecommendationSource;
  reference: string;
  reason?: string;
  missing: RecommendationIssue[];
  /** Things to look at before relying on the fare. "confirm" ones must be ticked before a decision is saved. */
  checks: Array<RecommendationIssue & { confirm: boolean }>;
  notes: string[];
  party: ResolvedRecommendationParty | null;
  known: Pick<RecommendationEnquiry, "passengers" | "suitcases" | "vehicle" | "luggageText" | "stops"> & { airportAccess: boolean };
  journeys: RecommendedJourney[];
  recommendedFareGbp: number | null;
  incompleteFare: boolean;
  /** Short notice only: the price the customer already has. Comparison only. */
  customerPrice: { gbp: number; differenceGbp: number | null; differencePercent: number | null } | null;
  decisionAllowed: boolean;
  premiumWording: string | null;
  pricingVersion: number | null;
  pricingUpdatedAt: string | null;
  fingerprint: string;
};

/** Reads pass through; writes do nothing. The calculator's background logging cannot store anything. */
export function readOnlyStore(store: KVNamespace): KVNamespace {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "put" || prop === "delete") return async () => undefined;
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const gbp = (n: number): string => `${n < 0 ? "−" : ""}£${Math.abs(n).toFixed(2)}`;

type PricedJourney = { ok: true; value: RecommendedJourney } | { ok: false; issue: RecommendationIssue };

async function priceJourney(
  j: RecommendationJourney,
  e: RecommendationEnquiry,
  o: RecommendationOverrides,
  party: ResolvedRecommendationParty,
  pricing: LivePricing,
  env: MainQuoteEnv,
  request: Request,
): Promise<PricedJourney> {
  const fail = (code: string, message: string): PricedJourney => ({
    ok: false,
    issue: { code, message: e.journeys.length > 1 ? `${j.label}: ${message}` : message, journeyKey: j.key },
  });
  const vehicleType = VEHICLE_TYPE[party.vehicle];
  const quote = await priceWithMainQuoteTool(
    {
      ...mainQuoteRequestBody({
        pickupAddress: j.pickup, dropoffAddress: j.dropoff,
        pickupPlaceId: j.pickupPlaceId ?? null, dropoffPlaceId: j.dropoffPlaceId ?? null,
        returnJourney: j.returnJourney, outboundDate: j.date, outboundTime: j.time,
        returnDate: j.returnDate, returnTime: j.returnTime,
        passengers: party.passengersPerVehicle, suitcases: party.suitcasesPerVehicle,
        ...(party.vehicle === "seven_seater" ? { vehicleChoice: "Minibus" } : { vehicleType }),
      }),
      includeOwnerFareBreakdown: true,
    },
    env,
    { forwardAuthFrom: request },
  );
  if (!quote.ok) return fail(quote.reason ?? "calculator_refused", quote.message);
  if (quote.vehicleType !== vehicleType) {
    return fail("vehicle_changed", "the calculator can't price this party in the chosen vehicle. Choose a larger vehicle or add another.");
  }

  // From here: the website's own steps after the calculator (access, Business Class minimum, whole pounds).
  const context = resolvePaymentAirportContextFromAddresses(j.pickup, j.dropoff);
  if (!context.ok) return fail("airport_unclear", "the pickup and destination can't be the same airport.");
  const c = context.context;
  const executive = isExecutiveVehicle(quote.vehicleType);
  const options = ownerPricingEngineOptions(pricing);
  const single = o.airportAccess ?? null;
  const access = quoteAirportAccessCharges({
    expressLegs: resolveExpressDropOff({
      airportCode: c.airportCode, fromAirport: c.fromAirport, returnJourney: j.returnJourney,
      selected: true, outboundSelected: true, returnSelected: true,
    }).legs,
    airportCode: c.airportCode, fromAirport: c.fromAirport, returnJourney: j.returnJourney,
    isAirportToAirport: c.isAirportToAirport, pickupAirportCode: c.pickupAirportCode, dropoffAirportCode: c.dropoffAirportCode,
    fees: pricing.meetGreet, terminalAccessFees: pricing.terminalAccess, meetGreetIncluded: executive,
    visitChoices: single ? {} : e.access.visits,
    outboundChoice: single ?? e.access.outbound ?? "free",
    returnChoice: single ?? e.access.back ?? "free",
  });
  const dublinMeetGreet = quoteOptionalMeetGreet({
    selected: matchServedAirportCode(j.pickup) === "DUB" && (single ?? e.access.outbound) === "meet-greet",
    pickupAirportCode: matchServedAirportCode(j.pickup), fees: pricing.meetGreet, included: executive,
  });
  const accessGbp = roundGbp(access.airportAccessChargeGbp + (dublinMeetGreet.ok ? dublinMeetGreet.feeGbp : 0));
  const payable = roundGbp(
    composeWebsiteFareBreakdown({
      preserveFixedFarePence: quote.preserveBfsMinimumPence === true,
      journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
      airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
      nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
      airportAccessChargeGbp: access.airportAccessChargeGbp,
      outboundAirportAccessChargeGbp: access.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: access.returnAirportAccessChargeGbp,
      returnJourney: quote.returnJourney,
      businessClassMinimumFareGbp: executive ? options.executiveMinimumFareGbp : undefined,
      outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
      returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
      returnDiscountRate: options.returnDiscountRate,
    }).finalAmountPayableGbp + (dublinMeetGreet.ok ? dublinMeetGreet.feeGbp : 0),
  );
  const adjustment = roundGbp(payable - quote.amount - accessGbp);

  const breakdown = quote.payload.ownerFareBreakdown as OwnerFareBreakdown | undefined;
  const engineSurcharge = quote.nightWeekendSurchargeGbp ?? 0;
  const diagnostics = (quote.payload.diagnostics ?? {}) as { routeMiles?: number; routeDurationMinutes?: number };
  // The calculator leaves the drive-to-pickup charge out when it can't measure the drive from home, so a
  // booking is never blocked. Here that would be an unreliable fare. Between two addresses it can be proved:
  // if they are more than twice the free distance apart, at least one of them is outside it.
  const drive = pricing.profitability;
  const noDriveCharge = Boolean(breakdown) && breakdown!.legs.every((l) => l.driveToPickupChargeGbp === 0) && !breakdown!.notes.some((n) => n.startsWith("Derry corridor"));
  if (
    noDriveCharge && breakdown!.journeyType === "address-to-address" && isA2aPositioningChargeActive(drive) &&
    (diagnostics.routeMiles ?? 0) > 2 * drive.positioningA2aFreeMiles + 10
  ) {
    return fail("drive_charge_unavailable", "the drive from home couldn't be measured, so the fare would be too low. Try again in a moment.");
  }
  // Use the line-by-line explanation only when it agrees with the calculator's own figures.
  const unexplained = breakdown?.otherAdjustments.reduce((s, a) => s + Math.abs(a.amountGbp), 0) ?? Infinity;
  const detailed = breakdown && Math.abs(breakdown.surchargesGbp - engineSurcharge) < 0.02 && (unexplained < 1 || Boolean(breakdown.otherAdjustments[0]?.label.startsWith("Profitability")));
  const lines: FareLine[] = detailed
    ? ownerFareBreakdownLines(breakdown).filter((l) => l.label !== "Final customer price").map((l) => ({ label: l.label, value: l.value.replace(/^£-/, "−£") }))
    : summaryLines(quote);
  lines.push({ label: "Calculator fare", value: gbp(quote.amount) });
  for (const leg of access.legs) {
    if (leg.chargeGbp) {
      lines.push({ label: `${leg.option === "meet-greet" ? "Meet & Greet" : "Express access"}, ${leg.airportCode} ${leg.service}${j.returnJourney ? ` (${leg.leg})` : ""}`, value: gbp(leg.chargeGbp) });
    }
  }
  if (dublinMeetGreet.ok && dublinMeetGreet.feeGbp) lines.push({ label: "Meet & Greet, Dublin Airport", value: gbp(dublinMeetGreet.feeGbp) });
  if (adjustment) lines.push({ label: Math.abs(adjustment) < 1 ? "Rounded to the nearest pound, as on the website" : "Business Class minimum fare and rounding", value: gbp(adjustment) });

  const out: PremiumLeg = { date: j.date, time: j.time, pickup: j.pickup, dropoff: j.dropoff };
  const legs: RecommendedJourney["legs"] = [{ ...out, leg: j.returnJourney ? "outbound" : "single", ...explainLegPremium(out, pricing) }];
  if (j.returnJourney) {
    const back: PremiumLeg = { date: j.returnDate ?? "", time: j.returnTime ?? "", pickup: j.dropoff, dropoff: j.pickup };
    legs.push({ ...back, leg: "return", ...explainLegPremium(back, pricing) });
  }
  // Say which rate each surcharge line is and why, but only when that rate really produces the line's amount.
  if (detailed) {
    for (const [i, l] of legs.entries()) {
      const b = breakdown!.legs[i];
      if (!b?.surchargeGbp) continue;
      const on = b.baseJourneyFareGbp + b.dublinAirportAdjustmentGbp + b.minimumFareUpliftGbp + b.driveToPickupChargeGbp;
      const tag = breakdown!.legs.length > 1 ? ` (${l.leg})` : "";
      const line = lines.find((x) => x.label === `Surcharge${tag}`);
      if (!line || Math.abs(on * l.rate - b.surchargeGbp) > 0.02) continue;
      line.label = `Surcharge ${Math.round(l.rate * 1000) / 10}%, ${l.premium ? l.eventName ?? l.premium.ruleName : l.rate === l.normalRate ? "your normal rate" : "a higher rate"}${tag}`;
    }
  }
  // A fixed postcode fare can carry no surcharge at all: never explain one that was not charged.
  if (!(engineSurcharge > 0)) for (const l of legs) l.premium = null;

  return {
    ok: true,
    value: {
      key: j.key, label: j.label, pickup: j.pickup, dropoff: j.dropoff, date: j.date, time: j.time,
      ...(j.returnJourney ? { returnDate: j.returnDate, returnTime: j.returnTime } : {}),
      routeMiles: diagnostics.routeMiles ?? null,
      routeMinutes: diagnostics.routeDurationMinutes == null ? null : Math.round(diagnostics.routeDurationMinutes),
      calculatorFareGbp: quote.amount, airportAccessGbp: accessGbp, roundingGbp: adjustment,
      farePerVehicleGbp: payable, fareGbp: roundGbp(payable * party.vehicleCount), lines,
      noDriveCharge: noDriveCharge && breakdown!.journeyType === "airport-transfer" && isAirportPositioningChargeActive(drive), legs,
    },
  };
}

/** The calculator's own totals, for journeys the line-by-line explanation doesn't cover (some airport-to-airport). */
function summaryLines(q: { amount: number; returnJourney: boolean; nightWeekendSurchargeGbp?: number; airportFixedCostsGbp?: number; outboundOneWayBeforeAccessGbp?: number; returnOneWayBeforeAccessGbp?: number }): FareLine[] {
  const lines: FareLine[] = [];
  const out = q.outboundOneWayBeforeAccessGbp ?? q.amount;
  lines.push({ label: q.returnJourney ? "Outbound fare" : "Journey fare", value: gbp(out) });
  if (q.returnJourney && q.returnOneWayBeforeAccessGbp != null) {
    lines.push({ label: "Return fare", value: gbp(q.returnOneWayBeforeAccessGbp) });
    const discount = roundGbp(q.amount - out - q.returnOneWayBeforeAccessGbp);
    if (discount) lines.push({ label: "Return discount", value: gbp(discount) });
  }
  if (q.nightWeekendSurchargeGbp) lines.push({ label: "Surcharge included above", value: gbp(q.nightWeekendSurchargeGbp) });
  if (q.airportFixedCostsGbp) lines.push({ label: "Airport charges and tolls included above", value: gbp(q.airportFixedCostsGbp) });
  return lines;
}

export async function recommendFare(
  e: RecommendationEnquiry,
  o: RecommendationOverrides,
  env: FareRecommendationEnv,
  request: Request,
  now = new Date(),
): Promise<FareRecommendation> {
  const fingerprint = recommendationFingerprint(e, o);
  const hasAirportVisit = e.journeys.some((j) => [j.pickup, j.dropoff].some((a) => ["BFS", "BHD", "DUB"].includes(matchServedAirportCode(a) ?? "")));
  const base: FareRecommendation = {
    status: "incomplete", source: e.source, reference: e.reference, missing: [], checks: [], notes: [...e.notes], party: null,
    known: { passengers: e.passengers, suitcases: e.suitcases, vehicle: e.vehicle, ...(e.luggageText ? { luggageText: e.luggageText } : {}), stops: e.stops, airportAccess: hasAirportVisit },
    journeys: [], recommendedFareGbp: null, incompleteFare: false,
    customerPrice: e.customerPriceGbp === undefined ? null : { gbp: e.customerPriceGbp, differenceGbp: null, differencePercent: null },
    decisionAllowed: false, premiumWording: null, pricingVersion: null, pricingUpdatedAt: null, fingerprint,
  };
  if (e.closedReason) return { ...base, status: "not_applicable", reason: e.closedReason };

  const { missing, party } = resolveRecommendationInputs(e, o, now);
  if (!party) return { ...base, missing };

  const safeEnv = { ...env, ...(env.TRACKING_STORE ? { TRACKING_STORE: readOnlyStore(env.TRACKING_STORE) } : {}) };
  const pricing = (await loadOwnerPricingOrDefault(safeEnv)) as LivePricing;

  const journeys: RecommendedJourney[] = [];
  const failed: RecommendationIssue[] = [];
  for (const j of e.journeys) {
    const r = await priceJourney(j, e, o, party, pricing, safeEnv, request);
    if (r.ok) journeys.push(r.value);
    else failed.push(r.issue);
  }
  const withSettings = { ...base, party, pricingVersion: pricing.version, pricingUpdatedAt: pricing.updatedAt };
  // One journey that can't be priced means no total: a part-total would look like a fare.
  if (failed.length) return { ...withSettings, missing: failed, journeys };
  const after = await loadOwnerPricingOrDefault(safeEnv);
  if (after.version !== pricing.version) {
    return { ...withSettings, missing: [{ code: "settings_changed", message: "Your pricing settings changed while this was being worked out. Try again." }] };
  }

  const checks: FareRecommendation["checks"] = [];
  const typed = e.journeys.filter((j) => [[j.pickup, j.pickupPlaceId], [j.dropoff, j.dropoffPlaceId]].some(([a, id]) => !id && !matchServedAirportCode(a ?? "")));
  if (typed.length) {
    checks.push({ code: "typed_address", confirm: true, message: `${typed.length === 1 ? "An address was" : "Some addresses were"} typed, not picked from the list. Check the miles look right.` });
  }
  if (!vehicleFitsParty(VEHICLE_TYPE[party.vehicle], party.passengersPerVehicle, party.suitcasesPerVehicle)) {
    checks.push({ code: "luggage", confirm: true, message: "This is more luggage than the vehicle normally takes. Check it fits." });
  }
  if (e.golfBags) checks.push({ code: "golf_bags", confirm: true, message: `${e.golfBags} golf bag${e.golfBags === 1 ? "" : "s"} to carry as well as suitcases. Check they fit.` });
  if (e.suitcasesAreMinimum && o.suitcases === undefined) checks.push({ code: "five_plus", confirm: true, message: "The customer chose 5 or more large bags. Check the exact number." });
  if (o.priceWithoutStops && e.stops.length) checks.push({ code: "stops_excluded", confirm: true, message: `Extra stops are not in this fare: ${e.stops.join("; ")}.` });
  if (hasAirportVisit && !o.airportAccess && !e.access.chosen && party.vehicle !== "business") {
    checks.push({ code: "airport_access", confirm: false, message: "No airport access option was chosen, so the free area is assumed." });
  }

  if (journeys.some((j) => j.noDriveCharge)) {
    checks.push({ code: "no_drive_charge", confirm: false, message: "No drive-to-pickup charge was added. That is normal close to home; further away, work the fare out again." });
  }
  const events = pricing.eventVenuePickups ?? [];
  let ordinaryVenueRate = false;
  const sameEvent = (name: string) => e.event && name.trim().toLowerCase() === e.event.title.trim().toLowerCase();
  for (const j of journeys) {
    for (const leg of j.legs) {
      if (leg.eventName && leg.premium && !sameEvent(leg.eventName)) {
        ordinaryVenueRate = true;
        checks.push({
          code: "venue_rate", confirm: true, journeyKey: j.key,
          message: `A ${Math.round(leg.rate * 100)}% event collection rate was added because ${leg.pickup.split(",")[0]} is listed for "${leg.eventName}" that day. Check the customer is coming from that event.`,
        });
      }
      const late = leg.premium ? null : lateEventCollection(leg, events);
      if (late) {
        checks.push({
          code: "late_event", confirm: true, journeyKey: j.key,
          message: `This ${leg.time} collection is after "${late.name}", but the event collection rate stopped at ${late.end.slice(11)}. Your normal rate was used.`,
        });
      }
    }
  }

  const total = roundGbp(journeys.reduce((s, j) => s + j.fareGbp, 0));
  const allLegs = journeys.flatMap((j) => j.legs.map((l) => ({ leg: l.leg, premium: l.premium })));
  const diff = e.customerPriceGbp === undefined ? null : fareDifference(e.customerPriceGbp, total);
  return {
    ...withSettings, status: "ready", journeys, checks, recommendedFareGbp: total,
    incompleteFare: Boolean(o.priceWithoutStops && e.stops.length),
    notes: [...e.notes, ...(party.vehicleCount > 1 ? [`Each journey is priced for ${party.vehicleCount} vehicles.`] : [])],
    customerPrice: e.customerPriceGbp === undefined ? null : { gbp: e.customerPriceGbp, differenceGbp: diff!.gbp, differencePercent: diff!.percent },
    // Short notice: the card is held for the price the customer saw, so there is nothing to amend.
    decisionAllowed: e.source !== "short_notice",
    premiumWording: ordinaryVenueRate ? null : suggestPremiumWording(allLegs),
  };
}

async function loadEnquiry(env: FareRecommendationEnv, source: RecommendationSource, reference: string): Promise<RecommendationEnquiry | null> {
  if (source === "bespoke") {
    if (!env.BESPOKE_QUOTE_COORDINATOR) return null;
    const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, reference);
    return record ? enquiryFromBespoke(record) : null;
  }
  const store = env.TRACKING_STORE;
  if (!store) return null;
  if (source === "website_request") {
    const job = await getBookingJob(store, reference);
    return job ? enquiryFromBookingJob(job) : null;
  }
  if (source === "personal_quote") {
    const quote = await getA2aQuoteByReference(store, reference);
    return quote ? enquiryFromPersonalQuote(quote) : null;
  }
  const request = await getShortNoticeByReference(store, reference);
  return request && !request.awaitingCardHold ? enquiryFromShortNotice(request) : null;
}

export async function handleFareRecommendationRoute(
  request: Request,
  env: FareRecommendationEnv,
  headers: HeadersInit,
  now = new Date(),
): Promise<Response> {
  const respond = (body: unknown, status = 200) => {
    const h = new Headers(headers);
    h.set("Content-Type", "application/json");
    h.set("Cache-Control", "no-store");
    return new Response(JSON.stringify(body), { status, headers: h });
  };
  const url = new URL(request.url);
  const sub = ROUTE.exec(url.pathname)?.[1] ?? "";
  if (!fareRecommendationsEnabled(env)) return respond({ error: "Not found" }, 404);
  if (url.searchParams.has("key")) return respond({ error: "Send the owner key in the X-Owner-Key header, not the URL." }, 400);
  if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized — owner access required." }, 401);
  if (sub === "status") return request.method === "GET" ? respond({ ok: true, enabled: true }) : respond({ error: "Method not allowed" }, 405);
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405);
  if (!env.TRACKING_STORE) return respond({ error: "Storage is not configured" }, 503);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return respond({ error: "Invalid request." }, 400);
  const source = body.source as RecommendationSource;
  const reference = String(body.reference ?? "").trim();
  if (!(RECOMMENDATION_SOURCES as readonly unknown[]).includes(source) || !/^[A-Za-z0-9_-]{3,80}$/.test(reference)) {
    return respond({ error: "Enquiry not recognised." }, 400);
  }
  const overrides = parseRecommendationOverrides(body.overrides);
  if (!overrides.ok) return respond({ error: overrides.error }, 400);

  const enquiry = await loadEnquiry(env, source, reference);
  if (!enquiry) return respond({ error: "Enquiry not found." }, 404);
  const key = fareDecisionKey(source, reference);
  const saved = await env.TRACKING_STORE.get<FareDecisionRecord>(key, "json");
  // Re-open with the details the owner entered last time, unless he is changing them now.
  const inputs = body.overrides === undefined ? saved?.current?.overrides ?? {} : overrides.value;
  const recommendation = await recommendFare(enquiry, inputs, env, request, now);
  const view = (record: FareDecisionRecord | null) => ({
    ok: true, recommendation, overrides: inputs,
    decision: { version: record?.version ?? 0, current: record?.current ?? null, state: fareDecisionState(record, recommendation.fingerprint, recommendation.recommendedFareGbp) },
  });
  if (sub !== "decision") return respond(view(saved));

  const action = body.action;
  if (action !== "approve" && action !== "amend" && action !== "clear") return respond({ error: "Choose approve, amend or clear." }, 400);
  if (recommendation.status !== "ready" || recommendation.recommendedFareGbp === null || !recommendation.decisionAllowed) {
    return respond({ error: "There is no recommended fare to decide on yet.", code: "not_ready", ...view(saved), ok: false }, 409);
  }
  // The owner decides on the fare he was looking at, never one that moved underneath him.
  if (body.expectedFingerprint !== recommendation.fingerprint || Math.round(Number(body.expectedRecommendedFareGbp) * 100) !== Math.round(recommendation.recommendedFareGbp * 100)) {
    return respond({ error: "The recommended fare has changed. Check the new figure.", code: "fare_changed", ...view(saved), ok: false }, 409);
  }
  const confirmed = Array.isArray(body.confirmedChecks) ? body.confirmedChecks.map(String) : [];
  const unticked = recommendation.checks.filter((c) => c.confirm && !confirmed.includes(c.code));
  if (action !== "clear" && unticked.length) {
    return respond({ error: "Tick each check before saving your price.", code: "checks_open", ...view(saved), ok: false }, 409);
  }
  const result = applyFareDecision(saved, {
    action, expectedVersion: Number(body.expectedVersion ?? -1), sellingFareGbp: body.sellingFareGbp, reason: body.reason,
    recommendedFareGbp: recommendation.recommendedFareGbp, pricingVersion: recommendation.pricingVersion ?? 0,
    fingerprint: recommendation.fingerprint, overrides: inputs,
    journeys: recommendation.journeys.map((j) => ({ key: j.key, label: j.label, fareGbp: j.fareGbp })),
    incompleteFare: recommendation.incompleteFare,
  }, now);
  if (!result.ok) return respond({ error: result.error, code: result.code, ...view(saved), ok: false }, result.code === "invalid_price" ? 400 : 409);
  await env.TRACKING_STORE.put(key, JSON.stringify(result.record), { expirationTtl: 60 * 60 * 24 * 400 });
  return respond(view(result.record));
}
