/**
 * Smart Journey Stage 2c: automatic, optional Smart Journey fares for customers.
 *
 *   POST /quote/smart-journey   after the normal instant quote is shown, the page asks whether one of
 *                               the owner's empty drives can carry this journey for less. The answer
 *                               is a signed offer, or nothing. It never changes the normal quote.
 *
 * Trust: the journey and the normal fare come only from the signed normal-quote receipt; the
 * addresses are located on the server (never from browser coordinates); the offer is signed and
 * expires after 20 minutes. At payment the offer is checked again, the time is claimed in the shared
 * reservation ledger against the diary version the offer was made from, and the price is the
 * offer's, never the browser's.
 *
 * Off unless all of these hold: SMART_JOURNEY_OFFERS=1 on this Worker (production: only once Colin approves), shared
 * reservations enforced, Smart Journey switched on, and the owner's emergency switch on.
 * The emergency switch stops new offers and new Smart Journey payments only; confirmed bookings and
 * payments already in progress are untouched.
 *
 * Rules kept from earlier stages: only Good, confirmed fits on drives that can carry a discount;
 * one-way journeys; standard saloon or estate; not inside the short-notice window (24 hours);
 * airport collections (every pickup at an airport, airport to airport included) only at the landing
 * time or later, and the flight's landing time is never changed (the later collection time is stored
 * separately); airport to airport, only at the landing time itself, never later, so a flight from the
 * second airport keeps the margin a normal booking gives (round 3); non-airport pickups may move earlier
 * or later within the owner's limits; drop-offs for a flight never later.
 *
 * Fare rules (independent review of #1244): the receipt must come from the owner's pricing as it is now; a moved
 * pickup must have the same surcharge and tolls as the time asked for; never with a return-offer link or an Empty
 * Run special price (no discount stacking). The checkout pays an offer only with a receipt of the pricing version, normal
 * fare and airport charges the offer was worked out from (round 2), and only while the owner's Smart Journey prices (price
 * settings, per-drive prices and the pilot's extra costs) are as they were when it was made (round 3).
 */

import { isInstantEventJourney } from "../shared/event-instant-booking";
import { matchServedAirportCode } from "../shared/served-airports";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { HANDOVER_COLLECTION_WAIT_MINUTES, handoverAirport, normalizeHandover, type Handover } from "../shared/same-airport-handover";
import { handsOverAtSameAirport } from "../shared/booking-reservations";
import { ukOnIreland } from "../shared/smart-journey-core";
import { roundCustomerPayableGbp } from "../shared/gbp";
import { enquiryTypeOf, matchSmartJourneyEnquiry, type SjEnquiryType, type SjMatch } from "../shared/smart-journey-match";
import { matchOnwardJourney, type SjOnwardMatch } from "../shared/smart-journey-onward";
import { bestSmartJourneyOffer, driveKeyOf, onwardOverrideFor, priceOnwardLeg, priceSmartJourneyLeg, vehicleClassOf, type SjPricedOffer } from "../shared/smart-journey-pricing";
import { bytesToBase64Url, base64UrlToBytes, hmacSha256, timingSafeEqual, verifyQuoteReceipt, type QuoteReceiptClaims } from "./quote-receipt";
import { resolveProtectedQuoteRoute } from "./quote-handlers";
import { corridorEligibility, corridorPilotLive, offerAreaEligibility, shortNoticeAllowed } from "../shared/smart-journey-corridor";
import { readCorridorPilot, recordPilotOffer, recordPilotOfferShown, recordPilotOfferWithdrawn, type PilotOfferEvent } from "./smart-journey-pilot";
import { proveShortNoticeAnchors, shortNoticeAnchorIds, shortNoticeAnchorsUnchanged, type ShortNoticeAnchor } from "./smart-journey-short-notice";
import { buildOwnerDiary, ownerPlanSetAfter, readPricing, routesFor, smartJourneyActivated, type SmartJourneyDeps, type SmartJourneyEnv } from "./smart-journey-handlers";
import { budgetedRoutes, within, type RouteBudgetStats } from "./smart-journey-route-budget";
import type { SjRouteProvider } from "../shared/smart-journey-core";
import { reservationLedger } from "./booking-reservations-do";
import { readDiscountStop, reservationsMode, type ReservationsEnv, type SmartJourneyClaim } from "./booking-reservations-wiring";
import { OWNER_DRIVER } from "../shared/booking-occupancy";
import { matchingSpecialDateFare } from "../shared/special-date-fares";
import { isMonthDayInRange } from "../shared/owner-pricing-config";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { tripSurchargeRate, type OwnerPricingEngineInput } from "../../../src/lib/point-to-point-premium";
import { resolveDublinTollAllowance } from "../shared/dublin-tolls";
import type { CustomerBookingAvailabilityInput } from "../shared/customer-smart-availability";

export const SJ_OFFERS_KEY = "smart-journey:offers:v1";
export const SJ_OFFER_TTL_MS = 20 * 60_000;
/** Safety margin either side of a Smart Journey commitment (same as an ordinary booking's buffer). */
export const SJ_COMMIT_MARGIN_MS = 30 * 60_000;
export const SJ_SHORT_NOTICE_MS = 24 * 60 * 60_000;
const OFFER_FORMAT = "sjo1";
const OWNER_CAR = "owner-car";

export type SjOffersEnv = SmartJourneyEnv &
  ReservationsEnv & {
    SMART_JOURNEY_OFFERS?: string;
    QUOTE_RECEIPT_SECRET?: string;
    CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE?: string;
    GOOGLE_PLACES_API_KEY?: string;
    GETADDRESS_API_KEY?: string;
  };

/** This Worker may make offers at all (SMART_JOURNEY_OFFERS=1; production only once Colin approves). */
export function offersAllowedHere(env: SjOffersEnv): boolean {
  return String(env.SMART_JOURNEY_OFFERS ?? "").trim() === "1" && reservationsMode(env) === "enforce";
}

export async function offersSwitch(store: KVNamespace): Promise<{ enabled: boolean; updatedAt: string | null }> {
  const raw = (await store.get(SJ_OFFERS_KEY, "json").catch(() => null)) as { enabled?: unknown; updatedAt?: unknown } | null;
  return { enabled: raw?.enabled === true, updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : null };
}

export async function setOffersSwitch(store: KVNamespace, enabled: boolean, now: Date): Promise<{ enabled: boolean; updatedAt: string }> {
  const value = { enabled, updatedAt: now.toISOString() };
  await store.put(SJ_OFFERS_KEY, JSON.stringify(value));
  return value;
}

/** Offers are live for customers right now. */
export async function offersLive(env: SjOffersEnv): Promise<boolean> {
  if (!offersAllowedHere(env) || !env.TRACKING_STORE) return false;
  const [sw, active] = await Promise.all([offersSwitch(env.TRACKING_STORE), smartJourneyActivated(env.TRACKING_STORE)]);
  return sw.enabled && active;
}

// ── Signed offer ────────────────────────────────────────────────────────────────────────────

/** The parts of the normal-quote receipt an offer is bound to. */
export type SjOfferJourney = Pick<
  QuoteReceiptClaims,
  "pickupAddress" | "dropoffAddress" | "pickupPlaceId" | "dropoffPlaceId" | "vehicleType" | "passengers" | "suitcases" | "outboundDate" | "outboundTime"
>;

export type SjOfferClaims = {
  v: 1;
  id: string;
  exp: number;
  journey: SjOfferJourney;
  type: SjEnquiryType;
  /** The time the passenger is collected (for a flight: the meeting time after landing). */
  pickupDate: string;
  pickupTime: string;
  priceGbp: number;
  /** The normal fare the customer was shown (from the signed receipt). */
  normalFareGbp: number;
  /**
   * The rest of the fare the offer was worked out from, from the same receipt (independent review of #1244, round 2):
   * the owner's pricing version and the airport charges inside the normal fare. The checkout pays an offer only with a
   * receipt of this pricing version carrying exactly this normal fare and these airport charges. Offers made before
   * these were signed in have neither, and are refused.
   */
  pricingVersion: number;
  airportChargesGbp: number;
  /**
   * The Smart Journey prices the offer was worked out from (independent review of #1244, round 3): the version of the
   * owner's Smart Journey price settings and per-drive prices (one stored document; every save raises its version),
   * and the pilot's extra costs. The checkout refuses the offer once either has changed. Offers made before these were
   * signed in have neither, and are refused.
   */
  sjPricingVersion: number;
  pilotExtraCostsGbp: number;
  savingGbp: number;
  driveKey: string;
  opportunityId: string;
  sourceRefs: string[];
  driver: string;
  vehicle: string;
  driverVersion: number;
  /** The passenger's ride inside the empty drive (what the reservation claims). */
  rideStartMs: number;
  rideEndMs: number;
  /** The whole driver commitment reserved for this fare: travel to the passenger, the ride, onward travel, margins. */
  commitStartMs?: number;
  commitEndMs?: number;
  /** The ride itself, for the same-airport rule. Missing: neither end is an airport. */
  handover?: Handover;
  /** Made by the Belfast–Dublin pilot: payable only while the pilot is live (no emergency stop). */
  /** Where the offer was made: the Belfast–Dublin corridor or the whole service area (21 Dec 2026). */
  corridor?: "belfast-dublin" | "service-area";
  /** Offered under 24 hours before pickup: the bookings it rests on, proved again at checkout. Absent on every other fare. */
  shortNotice?: ShortNoticeAnchor[];
};

const journeyOf = (c: QuoteReceiptClaims): SjOfferJourney => ({
  pickupAddress: c.pickupAddress,
  dropoffAddress: c.dropoffAddress,
  pickupPlaceId: c.pickupPlaceId,
  dropoffPlaceId: c.dropoffPlaceId,
  vehicleType: c.vehicleType,
  passengers: c.passengers,
  suitcases: c.suitcases,
  outboundDate: c.outboundDate,
  outboundTime: c.outboundTime,
});

export async function signOffer(claims: SjOfferClaims, secret: string): Promise<string> {
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await hmacSha256(secret, `${OFFER_FORMAT}.${body}`);
  return `${OFFER_FORMAT}.${body}.${bytesToBase64Url(sig)}`;
}

export async function verifyOffer(token: unknown, secret: string, nowMs: number): Promise<{ ok: true; claims: SjOfferClaims } | { ok: false; reason: "malformed" | "bad_signature" | "expired" }> {
  if (typeof token !== "string") return { ok: false, reason: "malformed" };
  const [fmt, body, sig] = token.split(".");
  if (fmt !== OFFER_FORMAT || !body || !sig) return { ok: false, reason: "malformed" };
  const bytes = base64UrlToBytes(body);
  const sigBytes = base64UrlToBytes(sig);
  if (!bytes || !sigBytes) return { ok: false, reason: "malformed" };
  if (!timingSafeEqual(await hmacSha256(secret, `${OFFER_FORMAT}.${body}`), sigBytes)) return { ok: false, reason: "bad_signature" };
  let claims: SjOfferClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(bytes)) as SjOfferClaims;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (claims?.v !== 1 || typeof claims.exp !== "number") return { ok: false, reason: "malformed" };
  if (claims.exp <= nowMs) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}

// ── Making an offer ─────────────────────────────────────────────────────────────────────────

export type SjCustomerOffer = {
  token: string;
  priceGbp: number;
  normalFareGbp: number;
  savingGbp: number;
  pickupDate: string;
  pickupTime: string;
  requestedTime: string;
  timeChanged: boolean;
  airportCollection: boolean;
  /** An onward fare (follows a job ending nearby): the card's wording says so. Absent on every other fare. */
  onward?: true;
  expiresAt: string;
};

export type OfferDeps = SmartJourneyDeps & {
  /** Tests: server-side address location (defaults to the quote tool's own route resolver). */
  locate?: (j: SjOfferJourney) => Promise<{ pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number } } | null>;
  newOfferId?: () => string;
  /** Tests only: the area rule (production always uses offerAreaEligibility). */
  corridorEligibility?: typeof offerAreaEligibility;
  /** Tests only: where pilot report records are stored (production: the main store). */
  reportStore?: KVNamespace;
  /** Tests only: the road service behind the speed budget (production: the routing services). */
  innerRoutes?: SjRouteProvider;
  /** Tests only: whether customers can book this time (production: the owner's availability check). */
  timeBookable?: (booking: CustomerBookingAvailabilityInput) => Promise<boolean>;
};

/**
 * Which special-date surcharge applies to a journey: the owner's Christmas period surcharge, or an event /
 * special-date surcharge above 0% (New Year, concerts). A 0% "normal price" rule is not one, nor are the ordinary
 * night, evening and weekend surcharges.
 *
 * Used by the pilot checks only (owner decision, 18 Dec 2026, 20:47): it no longer decides whether a Smart Journey
 * fare is offered, and nothing reports with it. Fares apply in every surcharge period, worked out from the surcharged
 * normal fare; a moved pickup must keep that fare period (movedPickupKeepsFare).
 */
export function premiumDateRule(
  settings: { specialDateFares?: unknown; eventVenuePickups?: unknown; christmas?: { enabled?: boolean; surchargeRate?: number; startMonthDay?: string; endMonthDay?: string } | null },
  date: string, time: string, pickup: string, dropoff: string,
): { name: string; rate: number } | null {
  const xmas = settings.christmas;
  if (xmas?.enabled && Number(xmas.surchargeRate) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date) && isMonthDayInRange(date.slice(5, 10), xmas.startMonthDay ?? "12-24", xmas.endMonthDay ?? "12-27")) {
    return { name: "Christmas", rate: Number(xmas.surchargeRate) };
  }
  const rules = Array.isArray(settings.specialDateFares) ? settings.specialDateFares : [];
  const events = Array.isArray(settings.eventVenuePickups) ? settings.eventVenuePickups : [];
  const hit = matchingSpecialDateFare(rules as never, date, time, { pickup, dropoff }, events as never);
  return hit && Number(hit.rate) > 0 ? { name: String((hit as { name?: unknown }).name ?? "special date"), rate: Number(hit.rate) } : null;
}

const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
const ymd = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(ms));

/** Never throws: any problem means "no offer", and the normal quote stands. */
export { ukOnIreland } from "../shared/smart-journey-core";

/**
 * The normal transfer price exactly as the customer is shown and charged it: the quote rounds the vehicle fare
 * to whole pounds (unless it keeps its pence, e.g. the BFS minimum). A Smart Journey fare replaces exactly
 * this amount, so "£69 instead of £87" means the customer pays £69 more or less nothing else changes.
 */
export function shownTransferGbp(r: Pick<QuoteReceiptClaims, "transferAmountGbp" | "preserveBfsMinimumPence">): number {
  return r.preserveBfsMinimumPence ? Math.round(r.transferAmountGbp * 100) / 100 : roundCustomerPayableGbp(r.transferAmountGbp);
}

/**
 * A return-offer link (5% off booking the journey back) or its discount never combines with a Smart Journey fare: no
 * discount stacking (owner decision, 18 Dec 2026). The offer lookup and the checkout both refuse it; the checkout's
 * refusal is the one that counts.
 */
export function hasReturnOffer(token: unknown): boolean {
  return typeof token === "string" ? token.trim() !== "" : token === true;
}

/**
 * A moved pickup keeps the normal fare the offer is worked out from. The offer starts from the receipt's fare, which
 * the quote engine worked out for the time the customer asked for. When the matched pickup moves, every part of the
 * normal fare that depends on the time must be the same at the new time, or the candidate is dropped (never
 * re-priced):
 *   - the surcharge rate, from the quote engine's own `tripSurchargeRate` (Christmas period, special dates and event
 *     venues, evening, night and weekend), and the special-date-only rate that fixed postcode fares use;
 *   - the Dublin tolls of an address-to-address journey (Port Tunnel peak times, the M50 rate for the year).
 * Without this, a 23:50 New Year's Day request moved to 00:10 on 2 January was priced from the New Year fare (more than
 * the normal fare for 00:10), and a 23:50 request on 30 December moved into New Year's Eve from the cheaper Christmas
 * fare (past the maximum discount). Airport collections never come here: their booking keeps the landing time the
 * fare was quoted for, and only the meeting time moves.
 */
export function movedPickupKeepsFare(input: {
  pricing: OwnerPricingEngineInput;
  receipt: Pick<QuoteReceiptClaims, "pickupAddress" | "dropoffAddress" | "outboundDate" | "outboundTime" | "durationMinutes">;
  points: { pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number } };
  /** The quote adds Dublin tolls to address-to-address journeys only. */
  addressToAddress: boolean;
  pickupDate: string;
  pickupTime: string;
}): boolean {
  const r = input.receipt;
  if (input.pickupDate === r.outboundDate && input.pickupTime === r.outboundTime) return true;
  const endpoints = { pickup: r.pickupAddress, dropoff: r.dropoffAddress };
  const fareParts = (date: string, time: string): number[] => [
    tripSurchargeRate(date, time, input.pricing, endpoints, false),
    tripSurchargeRate(date, time, input.pricing, endpoints, true),
    input.addressToAddress
      ? resolveDublinTollAllowance({
          pickup: input.points.pickup,
          dropoff: input.points.dropoff,
          pickupLabel: r.pickupAddress,
          dropoffLabel: r.dropoffAddress,
          durationMinutes: r.durationMinutes,
          outboundDate: date,
          outboundTime: time,
          returnJourney: false,
        }).outboundGbp
      : 0,
  ];
  const asked = fareParts(r.outboundDate, r.outboundTime);
  const moved = fareParts(input.pickupDate, input.pickupTime);
  return asked.every((part, i) => Number.isFinite(part) && part === moved[i]);
}

/** What the website sends with the quote receipt when it asks for a Smart Journey fare. */
export type SjOfferRequest = {
  returnOfferToken?: unknown;
  /** The website the request came from: the availability check applies as it will at payment. */
  origin?: string | null;
  availabilityPreview?: boolean;
  /** Asked with the owner key (testing): the offer is recorded as a test and never counted as a customer's. */
  ownerTest?: boolean;
};

/**
 * Offer speed budget (17 Dec 2026). The normal quote is shown before this runs and never waits for it; these
 * limits keep the optional offer quick, and anything slower simply means "no offer".
 */
export const SJ_OFFER_BUDGET = { locateMs: 2500, routesDeadlineMs: 3500, routeCallMs: 2500, totalMs: 6000, recordMs: 1000 } as const;
type InnerResult = { offer: SjCustomerOffer | null; reason: string; event?: PilotOfferEvent };
export type SjOfferTiming = { totalMs: number; phase?: string; marks?: Record<string, number>; locateMs?: number; diaryMs?: number; matchMs?: number; routes?: RouteBudgetStats };

/**
 * The same store, but each value and list is read once (one offer checks several times against the same settings and
 * bookings), and nothing is written: some lookups repair an index as they go, and a repair made from remembered values could
 * save it with a journey missing (independent review of #1302). A price lookup has no business writing; the next ordinary
 * lookup makes the repair.
 */
function readOnce(store: KVNamespace | undefined): KVNamespace | undefined {
  if (!store) return undefined;
  const seen = new Map<string, Promise<unknown>>();
  const once = (key: string, read: () => Promise<unknown>) => {
    let p = seen.get(key);
    if (!p) seen.set(key, (p = read()));
    return p;
  };
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "get") return (...a: unknown[]) => once(`get:${JSON.stringify(a)}`, () => (target.get as (...x: unknown[]) => Promise<unknown>)(...a));
      if (prop === "list") return (...a: unknown[]) => once(`list:${JSON.stringify(a)}`, () => (target.list as (...x: unknown[]) => Promise<unknown>)(...a));
      if (prop === "put" || prop === "delete") return async () => undefined;
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * Whether a customer could pay for this time straight away, by the checkout's own rules (/payments, in the same order):
 * not a time the owner has closed, not refused by the availability check, and not a time taken as a request the owner
 * confirms first (a request-only period, or a clash when the owner's setting is "request").
 */
async function customerTimeBookable(env: SjOffersEnv, store: KVNamespace | undefined, booking: CustomerBookingAvailabilityInput, request: SjOfferRequest, now: Date): Promise<boolean> {
  if (!store) return false;
  const [{ enforceCustomerSmartAvailabilityGate }, { evaluateOwnerNoAvailabilityFromStore, shouldForceShortNotice }] = await Promise.all([
    import("./smart-ops-handlers"),
    import("./short-notice-handlers"),
  ]);
  const [closed, gate, held] = await Promise.all([
    evaluateOwnerNoAvailabilityFromStore(store, booking as never),
    enforceCustomerSmartAvailabilityGate({
      store,
      booking,
      positioningEnv: env,
      origin: request.origin ?? null,
      previewRequested: request.availabilityPreview === true,
      previewWorkerEnforce: env.CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE === "1",
      now,
    }),
    shouldForceShortNotice(store, booking as never, now),
  ]);
  // A clash taken as a request is in "held", which leaves out jobs another driver has accepted, as the checkout does.
  return !closed.blocked && !gate.blocked && !held.shortNotice && !held.noAvailability;
}

export async function findSmartJourneyOffer(env: SjOffersEnv, quoteReceipt: unknown, deps: OfferDeps = {}, request: SjOfferRequest = {}): Promise<{ offer: SjCustomerOffer | null; reason: string; timing?: SjOfferTiming }> {
  const t0 = Date.now();
  const timing: SjOfferTiming = { totalMs: 0 };
  // The whole lookup is time-boxed too: whatever step is slow, the answer is "no offer" within the budget, and
  // the timing says which step it was (owner key only).
  const found = await within(findSmartJourneyOfferInner(env, quoteReceipt, deps, t0, timing, request), SJ_OFFER_BUDGET.totalMs, { offer: null, reason: "budget" } as InnerResult);
  if (found.reason === "budget") console.warn(`[smart-journey] offer lookup over budget in phase ${timing.phase ?? "?"}: ${JSON.stringify(timing.marks ?? {})}`);
  // The pilot report records an offer ONLY here, after the search finished in time and just before the offer is
  // returned to the customer (17 Dec 2026): a search that ran out of time — even one that finishes later in the
  // background — can never record an offer the customer didn't receive. If the record can't be stored quickly,
  // the offer is not shown either, so the report and what customers saw always match.
  let out: { offer: SjCustomerOffer | null; reason: string } = { offer: found.offer, reason: found.reason };
  if (found.offer && found.event) {
    const store = deps.reportStore ?? env.TRACKING_STORE;
    const stored = await within(recordPilotOffer(store, found.event), SJ_OFFER_BUDGET.recordMs, false);
    if (!stored) {
      out = { offer: null, reason: "report_unavailable" };
      // The slow record may still land later: mark this offer withdrawn so the report never counts it.
      await within(recordPilotOfferWithdrawn(store, found.event.pickupDate, found.event.offerId), SJ_OFFER_BUDGET.recordMs, false);
    }
  }
  timing.totalMs = Date.now() - t0;
  return { ...out, timing };
}

async function findSmartJourneyOfferInner(env: SjOffersEnv, quoteReceipt: unknown, deps: OfferDeps, t0: number, timing: SjOfferTiming, request: SjOfferRequest): Promise<InnerResult> {
  timing.marks = {};
  const mark = (phase: string) => {
    timing.phase = phase;
    timing.marks![phase] = Date.now() - t0;
  };
  try {
    mark("switches");
    if (!(await offersLive(env))) return { offer: null, reason: "off" };
    // No discount stacking: a journey booked through a return-offer link gets the normal quote only.
    if (hasReturnOffer(request.returnOfferToken)) return { offer: null, reason: "return_offer" };
    mark("receipt");
    const secret = env.QUOTE_RECEIPT_SECRET?.trim() ?? "";
    const now = (deps.now ?? (() => new Date()))();
    const verified = secret ? await verifyQuoteReceipt(quoteReceipt, secret, now.getTime()) : null;
    if (!verified?.ok) return { offer: null, reason: "no_receipt" };
    const r = verified.claims;
    if (r.returnJourney) return { offer: null, reason: "return_journey" };
    // An Empty Run special price is already a discount: never a Smart Journey fare on top (the checkout refuses it too).
    if (r.emptyRun) return { offer: null, reason: "special_price" };
    // No discounts on Down Royal Boxing Day journeys, wherever they are quoted (owner, 22 Dec 2026).
    if (isInstantEventJourney(r.pickupAddress, r.dropoffAddress, r.outboundDate)) return { offer: null, reason: "event_no_discount" };
    const vehicle = vehicleClassOf(r.vehicleType);
    if (vehicle !== "standard" && vehicle !== "estate") return { offer: null, reason: "vehicle" };
    const requestedMs = parseLondonLocalDateTime(r.outboundDate, r.outboundTime)?.getTime();
    if (!requestedMs || requestedMs <= now.getTime()) return { offer: null, reason: "short_notice" };
    // Under 24 hours: only with the owner's separate switch, and only on a drive that is certain (see proved below).
    const shortNoticeOn = shortNoticeAllowed(await readCorridorPilot(env.TRACKING_STORE));
    if (!shortNoticeOn && requestedMs - now.getTime() < SJ_SHORT_NOTICE_MS) return { offer: null, reason: "short_notice" };

    const journey = journeyOf(r);
    mark("locate");
    const tLocate = Date.now();
    const located = await within((deps.locate ??
      (async (j: SjOfferJourney) => {
        const route = await resolveProtectedQuoteRoute({
          pickupAddress: j.pickupAddress,
          dropoffAddress: j.dropoffAddress,
          pickupPlaceId: j.pickupPlaceId || null,
          dropoffPlaceId: j.dropoffPlaceId || null,
          googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
          getAddressApiKey: env.GETADDRESS_API_KEY,
        });
        return route?.pickup && route.dropoff ? { pickup: route.pickup, dropoff: route.dropoff } : null;
      }))(journey), SJ_OFFER_BUDGET.locateMs, null);
    timing.locateMs = Date.now() - tLocate;
    if (!located) return { offer: null, reason: Date.now() - tLocate >= SJ_OFFER_BUDGET.locateMs ? "locate_timeout" : "not_located" };

    // Belfast–Dublin pilot (17 Dec 2026): until the wider rollout, offers are made ONLY for one-way journeys with
    // one end in the Belfast area and the other in the Dublin area, in either direction. Everyone else gets the
    // normal instant quote as today (this returns "no offer", never an error).
    mark("pilot");
    const pilot = await readCorridorPilot(env.TRACKING_STORE);
    if (!corridorPilotLive(pilot)) return { offer: null, reason: pilot.emergencyStop ? "pilot_stopped" : "pilot_off" };
    // The owner's chosen area (21 Dec 2026): his whole service area, or the Belfast–Dublin corridor only.
    const corridor = (deps.corridorEligibility ?? offerAreaEligibility)(located.pickup, located.dropoff, pilot, { from: r.pickupAddress, to: r.dropoffAddress });
    if (!corridor.eligible) return { offer: null, reason: `outside_area:${corridor.reason}` };
    // Surcharge periods (owner decision, 18 Dec 2026, 20:47): Smart Journey fares apply all year, Christmas, New Year,
    // St Patrick's Day, bank holidays and event dates included. The fare is worked out from the normal fare the
    // customer is shown, surcharge included (shownTransferGbp below), and every safeguard still applies to it:
    // vehicle minimum, minimum contribution, maximum discount, minimum saving, availability and timing. A pickup the
    // match moves must stay in the same fare period as the time asked for (movedPickupKeepsFare below).

    const fromAirport = matchServedAirportCode(r.pickupAddress);
    const toAirport = matchServedAirportCode(r.dropoffAddress);
    // A pickup at an airport is always an airport collection, airport to airport included (review of #1244, round 2):
    // its time is the flight's landing time, so it is collected only at that time or later, and the booking keeps the
    // landing time. Airport-to-airport journeys (e.g. Belfast International → Dublin Airport) used to be matched as an
    // ordinary pickup, which could move the collection before the landing and replaced the landing time at checkout.
    // The owner's preview uses this same rule (enquiryTypeOf), so it shows what customers are offered (round 3).
    // Airport to airport, the match keeps the collection at the landing time itself, never later (round 3), so a flight
    // from the second airport keeps the margin a normal booking gives.
    const type: SjEnquiryType = enquiryTypeOf(fromAirport, toAirport);
    const enquiry = {
      from: { label: r.pickupAddress, point: located.pickup, airportCode: fromAirport, ...ukOnIreland(r.pickupAddress, located.pickup) },
      to: { label: r.dropoffAddress, point: located.dropoff, airportCode: toAirport, ...ukOnIreland(r.dropoffAddress, located.dropoff) },
      date: r.outboundDate,
      time: r.outboundTime,
      type,
    };
    // The diary for the requested day (a shifted pickup never leaves the day's drives).
    // Road routes for customer offers: remembered between requests and time-boxed (see smart-journey-route-budget).
    const routes = deps.routes ?? budgetedRoutes(deps.innerRoutes ?? routesFor({}), { store: env.TRACKING_STORE, deadlineAtMs: t0 + SJ_OFFER_BUDGET.routesDeadlineMs, perCallMs: SJ_OFFER_BUDGET.routeCallMs });
    // The website and the checkout refuse a time the owner's availability check says is taken (/quote/availability and
    // /payments). A Smart Journey fare is only ever shown for a time that check allows too (owner request, 22 Dec 2026).
    const availabilityStore = readOnce(env.TRACKING_STORE);
    const bookable = (tripDate: string, tripTime: string) =>
      (deps.timeBookable ?? ((b) => customerTimeBookable(env, availabilityStore, b, request, now)))({
        pickupLabel: r.pickupAddress,
        dropoffLabel: r.dropoffAddress,
        tripDate,
        tripTime,
        returnJourney: false,
        vehicle: r.vehicleType,
        airportCode: fromAirport ?? toAirport ?? null,
        isFromAirport: Boolean(fromAirport),
        routeDurationMinutes: r.durationMinutes,
        pickupLat: located.pickup.lat,
        pickupLng: located.pickup.lng,
        dropoffLat: located.dropoff.lat,
        dropoffLng: located.dropoff.lng,
      });
    mark("diary");
    const tDiary = Date.now();
    const [askedTimeBookable, built, pricing, fares] = await Promise.all([
      bookable(r.outboundDate, r.outboundTime),
      buildOwnerDiary(env, r.outboundDate, r.outboundDate, { ...deps, routes, cachedPlacesOnly: true, onTiming: (step, ms) => { timing.marks![`diary.${step}_ms`] = ms; } }),
      readPricing(env.TRACKING_STORE),
      // The owner's fares, read the way the quote tool reads them, and only for a journey that could get an offer.
      loadOwnerPricingOrDefault(env as Parameters<typeof loadOwnerPricingOrDefault>[0]).catch(() => null),
    ]);
    timing.diaryMs = Date.now() - tDiary;
    // The receipt must come from the owner's pricing as it is now. A receipt made before a price or surcharge change
    // (receipts last up to 3 hours) gets no offer: its fare is out of date, and the checkout would refuse it anyway.
    // Saved pricing that can't be read also means no offer, refused as "pricing_version": the loader doesn't fail, it
    // falls back to the default settings (version 1), which never match a receipt made from the owner's saved settings
    // (every save raises the version). "pricing_unreadable" is only for the loader itself failing unexpectedly.
    // The owner's journeys must come from the reservation ledger: on the copy (ledger slow) a discounted offer could
    // be made over a journey whose last change the copy doesn't have yet (independent review, 20 Dec 2026).
    if (!askedTimeBookable) return { offer: null, reason: "time_unavailable" };
    if (!built.journeysFromLedger) return { offer: null, reason: "diary_unverified" };
    // A booking the diary could not place on the map is still a real job: no fare is offered around it, because the
    // drive to and from it can't be checked (independent review of #1299, finding 2). The owner's diary places such
    // bookings from their addresses, after which fares can be offered again.
    if (built.diary.skipped.some((x) => /no map position/.test(x.reason))) return { offer: null, reason: "unplaced_booking" };
    if (!fares) return { offer: null, reason: "pricing_unreadable" };
    if (fares.version !== r.pricingVersion) return { offer: null, reason: "pricing_version" };
    mark("match");
    const tMatch = Date.now();
    const result = await matchSmartJourneyEnquiry({ diary: built.diary, enquiry, settings: built.settings, routes: built.routes, blocked: built.blocked, sameAirportGapMinutes: built.sameAirportGapMinutes });
    timing.matchMs = Date.now() - tMatch;
    if ("stats" in routes) timing.routes = (routes as { stats: RouteBudgetStats }).stats;
    if (result.enquiryBlockedReason) return { offer: null, reason: "blocked" };

    // The normal fare as the customer sees and pays it (whole pounds unless the fare keeps its pence).
    const fare = { normalFareGbp: shownTransferGbp(r), airportChargesGbp: r.airportFixedCostsGbp, vehicle };
    const byId = new Map(built.diary.movements.map((m) => [m.id, m]));

    // Onward fares (22 Dec 2026): a journey starting near where a confirmed job ends. Only while the owner has them on;
    // off, nothing here runs and every answer is as before.
    const onwardSettings = pricing.items.onward;
    const onwardMatch = onwardSettings.enabled
      ? (await matchOnwardJourney({ diary: built.diary, enquiry, settings: built.settings, routes: built.routes, blocked: built.blocked, sameAirportGapMinutes: built.sameAirportGapMinutes, choices: built.choices, maxWaitMinutes: onwardSettings.maxWaitMinutes })).match
      : null;
    const matches: (SjMatch | SjOnwardMatch)[] = onwardMatch ? [...result.matches, onwardMatch] : result.matches;

    // The owner's existing reservations around the requested day (bookings, open payment pages, protected
    // commitments, other Smart Journey bookings).
    mark("ledger");
    const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
    const listed = await ledger.list(requestedMs - 2 * 86_400_000, requestedMs + 2 * 86_400_000, OWNER_DRIVER);
    // The owner's emergency stop as the ledger holds it (the same everywhere at once): no fare is shown.
    if (listed.discountStop) return { offer: null, reason: "pilot_stopped" };
    const driverVersion = listed.driverVersions[OWNER_DRIVER] ?? 0;
    const live = listed.reservations.filter((x) => x.live);
    // The time physically taken by an existing reservation: bookings and Smart Journey claims carry a 30-minute
    // safety buffer each side (which may be shared with ours); protected manual commitments are exact.
    const physical = (x: (typeof live)[number]) => {
      const buffer = x.idempotencyKey.startsWith("manual:") ? 0 : SJ_COMMIT_MARGIN_MS;
      return { startMs: x.startMs + buffer, endMs: x.endMs - buffer };
    };
    // A candidate is offered only if (1) its ACTUAL pickup is at least 24 hours away (a matched pickup can be
    // earlier than requested), and (2) nothing already reserved needs the driver during the driving it
    // requires: to the passenger, the ride, and on to the next commitment. Safety buffers may be shared;
    // physical driving time may not. The reserved interval then never has to be cut into that driving.
    // In the diary, and at the same time there: a booking just moved in the ledger but not yet in the diary is not settled.
    const shown = [
      ...built.diary.segments.flatMap((s) => (s.type === "commitment" ? [{ id: s.commitment.id, startMs: s.startMs }] : s.movement.ownId ? [{ id: s.movement.ownId, startMs: s.movement.plannedDepartMs }] : [])),
      ...built.diary.otherDrivers.flatMap((c) => { const t = parseLondonLocalDateTime(c.date, c.time)?.getTime(); return t ? [{ id: c.id, startMs: t }] : []; }),
    ];
    const inDiary = (x: (typeof live)[number]) =>
      shown.some((c) => c.startMs >= x.startMs && c.startMs < x.endMs &&
        (x.idempotencyKey.startsWith("manual:") ? x.idempotencyKey.startsWith(`manual:${c.id}:`) : x.stage === "confirmed" && Boolean(x.paymentReference) && (c.id === x.paymentReference || c.id === `${x.paymentReference}:return`)));
    // Drives certain enough for a pickup under 24 hours away: each booking they rest on is paid in full, past its
    // free-cancellation time, accepted by the owner, and a confirmed reservation in the ledger. Never an onward fare.
    const proved = new Map<string, ShortNoticeAnchor[]>();
    let notProved: string | null = null;
    if (shortNoticeOn && corridor.scope === "belfast-dublin") {
      for (const m of matches) {
        if ("onward" in m || m.pickupMs === null || m.pickupMs - now.getTime() >= SJ_SHORT_NOTICE_MS || proved.has(m.movementId)) continue;
        const movement = byId.get(m.movementId);
        const ids = movement ? shortNoticeAnchorIds(movement) : [];
        const checked = await proveShortNoticeAnchors(env.TRACKING_STORE, listed, ids, secret, now.getTime());
        if (checked.ok) proved.set(m.movementId, checked.anchors);
        else notProved = checked.reason;
      }
    }
    const commitmentFor = (m: SjMatch | SjOnwardMatch) => {
      if (m.pickupMs === null || !m.routes) return null;
      if (m.pickupMs - now.getTime() < SJ_SHORT_NOTICE_MS && ("onward" in m || !proved.has(m.movementId))) return null;
      const rideStartMs = m.pickupMs;
      const rideEndMs = m.pickupMs + ((m.extraWaitingMinutes ?? 0) + m.routes.passenger.minutes) * 60_000;
      const travelStartMs = rideStartMs - m.routes.toPickup.minutes * 60_000;
      const travelEndMs = rideEndMs + m.routes.onward.minutes * 60_000;
      // Anything reserved nearby that the diary does not show yet: an unpaid page, a request, a payment going through, or
      // a paid job whose record has not arrived. Where the car would be is not known, so no onward fare until it is.
      if ("onward" in m) {
        const nearFrom = travelStartMs - onwardSettings.maxWaitMinutes * 60_000;
        const nearTo = travelEndMs + onwardSettings.maxWaitMinutes * 60_000;
        if (live.some((x) => !inDiary(x) && x.startMs < nearTo && x.endMs > nearFrom)) return null;
      }
      if (live.some((x) => { const p = physical(x); return p.startMs < travelEndMs && p.endMs > travelStartMs; })) return null;
      // Meet neighbouring reservations without a gap (their buffers already cover that time).
      // Next to a job that ends (or starts) at this same airport, the margins may be shared: only its journey counts, and
      // the owner's gap between them is checked here and again by the ledger (same-airport rule, 23 Dec 2026).
      const handover = normalizeHandover({ from: handoverAirport(r.pickupAddress), to: handoverAirport(r.dropoffAddress), pickupMs: rideStartMs, endsByMs: rideStartMs + (Math.max(m.extraWaitingMinutes ?? 0, handoverAirport(r.pickupAddress) ? HANDOVER_COLLECTION_WAIT_MINUTES : 0) + m.routes.passenger.minutes) * 60_000 });
      const ride = { driver: OWNER_DRIVER, vehicle: OWNER_CAR, startMs: rideStartMs, endMs: rideEndMs, handover, sameAirportGapMinutes: built.sameAirportGapMinutes };
      const besides = (x: (typeof live)[number]) => Boolean(x.handover) && handsOverAtSameAirport({ ...x, createdAtMs: 0 }, ride);
      const prevEndMs = Math.max(-Infinity, ...live.filter((x) => x.startMs < travelStartMs).map((x) => (besides(x) && x.handover!.pickupMs < rideStartMs ? x.handover!.endsByMs : x.endMs)));
      const nextStartMs = Math.min(Infinity, ...live.filter((x) => x.endMs > travelEndMs).map((x) => (besides(x) && x.handover!.pickupMs > rideStartMs ? x.handover!.pickupMs : x.startMs)));
      const commitStartMs = Math.min(travelStartMs, Math.max(travelStartMs - SJ_COMMIT_MARGIN_MS, prevEndMs));
      // An onward fare with room for another job after it reserves the ride alone, as an ordinary booking does: the owner
      // is not assumed to be driving home. With a commitment close behind it, the drive on to that is reserved too.
      const keepUntilMs = "onward" in m && m.onward.leavesRoomAfter ? rideEndMs : travelEndMs;
      const commitEndMs = Math.max(keepUntilMs, Math.min(keepUntilMs + SJ_COMMIT_MARGIN_MS, nextStartMs));
      // A neighbour's buffer may reach into our driving time; the ledger must still see no overlap.
      const startMs = Math.max(commitStartMs, prevEndMs);
      const endMs = Math.min(commitEndMs, nextStartMs);
      if (startMs > rideStartMs || endMs < rideEndMs) return null;
      return { rideStartMs, rideEndMs, commitStartMs: startMs, commitEndMs: endMs, handover };
    };
    const timed = matches
      .map((m) => ({ m, commitment: commitmentFor(m) }))
      .filter((x): x is { m: SjMatch | SjOnwardMatch; commitment: NonNullable<ReturnType<typeof commitmentFor>> } => x.commitment !== null);
    // A moved pickup is never priced from another fare period: dropped unless the surcharge and tolls are the same at
    // the moved time (see movedPickupKeepsFare). Airport collections keep the landing time the fare was quoted for.
    const sameFare = timed.filter(({ m }) =>
      type === "airport_collection" ||
      movedPickupKeepsFare({
        pricing: fares,
        receipt: r,
        points: located,
        addressToAddress: !fromAirport && !toAirport,
        pickupDate: ymd(m.pickupMs!),
        pickupTime: hhmm(m.pickupMs!),
      }),
    );
    const candidates = sameFare
      .map(({ m, commitment }) => {
        const movement = byId.get(m.movementId);
        const driveKey = "onward" in m ? m.onward.driveKey : movement ? driveKeyOf(movement) : null;
        const own = "onward" in m ? onwardOverrideFor(pricing.items.overrides, m, onwardSettings) : driveKey ? pricing.items.overrides[driveKey] ?? null : null;
        // The pilot's own extra costs (e.g. a toll a detour adds) are added to the drive's, never replacing them.
        const override = pilot.extraCostsGbp > 0 ? { ...(own ?? { setAt: "pilot" }), extraCostsGbp: (own?.extraCostsGbp ?? 0) + pilot.extraCostsGbp } : own;
        return { m, commitment, movement, driveKey, shiftMinutes: m.shiftMinutes, offer: "onward" in m ? priceOnwardLeg({ settings: pricing.items.settings, onward: onwardSettings, match: m, fare, override }) : priceSmartJourneyLeg({ settings: pricing.items.settings, match: m, fare, override }) };
      })
      .filter((c) => c.driveKey && (c.movement || "onward" in c.m));
    // The best fare whose own pickup time the availability check allows. A match that keeps the time asked for was
    // checked above; one that moves the pickup is checked at its moved time.
    let choices = candidates;
    let best = bestSmartJourneyOffer(choices);
    let movedTimeRefused = false;
    for (let tries = 0; best && type !== "airport_collection"; tries++) {
      const day = ymd(best.m.pickupMs!);
      const time = hhmm(best.m.pickupMs!);
      if (day === r.outboundDate && time === r.outboundTime) break;
      if (tries < 3 && (await bookable(day, time))) break;
      movedTimeRefused = true;
      const refusedMs = best.m.pickupMs;
      // After a few refusals, only a fare at the time asked for (already checked) is still considered.
      choices = choices.filter((c) => (tries < 3 ? c.m.pickupMs !== refusedMs : ymd(c.m.pickupMs!) === r.outboundDate && hhmm(c.m.pickupMs!) === r.outboundTime));
      best = bestSmartJourneyOffer(choices);
    }
    if (!best && movedTimeRefused) return { offer: null, reason: "time_unavailable" };
    if (!best && notProved && !timed.length) return { offer: null, reason: `short_notice:${notProved}` };
    if (!best) return { offer: null, reason: timed.length > 0 && sameFare.length === 0 ? "moved_pickup_fare" : "no_fit" };
    const priced = best.offer as SjPricedOffer;
    const m = best.m;
    const movement = best.movement ?? null;
    const onward = "onward" in m ? m.onward : null;
    const { rideStartMs, rideEndMs, commitStartMs, commitEndMs } = best.commitment;
    // What the drive rests on: the owner's own drive (if entered by the owner) and the commitments around it.
    const sourceRefs = [...new Set((onward ? [onward.afterId, onward.nextId] : [movement!.ownId, movement!.prevId, movement!.nextId, movement!.followedById]).filter((x): x is string => Boolean(x)))];
    if (!sourceRefs.length) sourceRefs.push(best.driveKey!);

    const claims: SjOfferClaims = {
      v: 1,
      id: (deps.newOfferId ?? (() => crypto.randomUUID().replace(/-/g, "").slice(0, 16)))(),
      exp: now.getTime() + SJ_OFFER_TTL_MS,
      journey,
      type,
      pickupDate: ymd(m.pickupMs!),
      pickupTime: hhmm(m.pickupMs!),
      priceGbp: priced.priceGbp,
      normalFareGbp: priced.normalFareGbp,
      pricingVersion: r.pricingVersion,
      airportChargesGbp: fare.airportChargesGbp,
      sjPricingVersion: pricing.version,
      pilotExtraCostsGbp: pilot.extraCostsGbp,
      savingGbp: priced.savingGbp,
      driveKey: best.driveKey!,
      // One onward journey per gap between two commitments: once it is booked, the next one follows on from it.
      opportunityId: `${best.driveKey}${onward ? `>${onward.nextId ?? "end"}` : ""}@${onward ? onward.day : movement!.day}`.slice(0, 160),
      sourceRefs,
      driver: OWNER_DRIVER,
      vehicle: OWNER_CAR,
      driverVersion,
      rideStartMs,
      rideEndMs,
      commitStartMs,
      commitEndMs,
      ...(best.commitment.handover ? { handover: best.commitment.handover } : {}),
      corridor: corridor.scope,
      ...(rideStartMs - now.getTime() < SJ_SHORT_NOTICE_MS ? { shortNotice: proved.get(m.movementId)! } : {}),
    };
    // Pilot reporting: journey areas, prices and mileage only (no customer details).
    const passengerMiles = m.routes?.passenger.miles ?? 0;
    const emptyMiles = m.routes?.withoutPassenger.miles ?? 0;
    mark("report");
    const event: PilotOfferEvent = {
      offerId: claims.id,
      at: now.toISOString(),
      pickupDate: claims.pickupDate,
      direction: corridor.direction,
      fromArea: corridor.from,
      toArea: corridor.to,
      movementKind: m.movementKind,
      priceGbp: priced.priceGbp,
      normalFareGbp: priced.normalFareGbp,
      savingGbp: priced.savingGbp,
      extraMiles: m.extraMiles ?? 0,
      emptyMilesCovered: onward ? 0 : Math.round(Math.min(passengerMiles, emptyMiles) * 10) / 10,
      contributionGbp: priced.contributionGbp,
      ...(request.ownerTest ? { test: true as const } : {}),
    };
    return {
      reason: "offer",
      event,
      offer: {
        token: await signOffer(claims, secret),
        priceGbp: claims.priceGbp,
        normalFareGbp: claims.normalFareGbp,
        savingGbp: claims.savingGbp,
        pickupDate: claims.pickupDate,
        pickupTime: claims.pickupTime,
        requestedTime: r.outboundTime,
        timeChanged: claims.pickupDate !== r.outboundDate || claims.pickupTime !== r.outboundTime,
        airportCollection: type === "airport_collection",
        ...(onward ? { onward: true as const } : {}),
        expiresAt: new Date(claims.exp).toISOString(),
      },
    };
  } catch (error) {
    console.warn(`[smart-journey-offer] no offer: ${error instanceof Error ? error.message : "error"}`);
    return { offer: null, reason: "error" };
  }
}

/**
 * The website reports that a pilot offer was actually displayed (17 Dec 2026). Only a valid, unexpired signed offer
 * token is accepted, so nothing can be counted for an offer the server never made. Answers the same either way.
 */
export async function markSmartJourneyOfferShown(env: SjOffersEnv, token: unknown, deps: { now?: () => Date; reportStore?: KVNamespace } = {}): Promise<{ counted: boolean }> {
  const secret = env.QUOTE_RECEIPT_SECRET?.trim() ?? "";
  if (!secret) return { counted: false };
  const v = await verifyOffer(token, secret, (deps.now ?? (() => new Date()))().getTime()).catch(() => null);
  if (!v || !v.ok || (v.claims.corridor !== "belfast-dublin" && v.claims.corridor !== "service-area")) return { counted: false };
  const counted = await within(recordPilotOfferShown(deps.reportStore ?? env.TRACKING_STORE, v.claims.pickupDate, v.claims.id), SJ_OFFER_BUDGET.recordMs, false);
  return { counted };
}

// ── Paying for an offer ─────────────────────────────────────────────────────────────────────

export type { SmartJourneyBookingFields } from "../shared/smart-journey-booking";
import type { SmartJourneyBookingFields } from "../shared/smart-journey-booking";

export type SjCheckoutDecision =
  | {
      ok: true;
      amountGbp: number;
      /** Booking changes: the pickup time for non-airport journeys; airport collections keep the landing time. */
      tripDate: string;
      tripTime: string;
      fields: SmartJourneyBookingFields;
      claim: SmartJourneyClaim;
      interval: { startMs: number; endMs: number; handover?: Handover | null };
    }
  | { ok: false; message: string; reason: string };

export const SJ_OFFER_GONE_MESSAGE = "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.";

/** Two amounts in pounds that are equal to the penny (anything that is not a real amount never is). */
function samePence(a: unknown, b: unknown): boolean {
  return typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && Math.round(a * 100) === Math.round(b * 100);
}

/** Checked again immediately before a Smart Journey payment page is created. */
/** The owner's ordinary rules would take this pickup as a normal booking now: never one needing his approval. */
async function ordinaryNoticeMet(store: KVNamespace, c: SjOfferClaims, r: QuoteReceiptClaims, now: Date): Promise<boolean> {
  try {
    const { shouldForceShortNotice } = await import("./short-notice-handlers");
    const at = { tripDate: c.pickupDate, tripTime: c.pickupTime };
    const held = await shouldForceShortNotice(store, { ...at, pickupLabel: r.pickupAddress, dropoffLabel: r.dropoffAddress, vehicle: r.vehicleType, passengers: r.passengers, suitcases: r.suitcases, returnJourney: false, routeDurationMinutes: r.durationMinutes } as never, now);
    return !held.shortNotice && !held.noAvailability && !held.tooSoon;
  } catch {
    return false;
  }
}

export async function decideSmartJourneyCheckout(env: SjOffersEnv, input: { token: unknown; receipt: QuoteReceiptClaims; nowMs: number; returnOfferToken?: unknown }): Promise<SjCheckoutDecision> {
  const gone = (reason: string): SjCheckoutDecision => ({ ok: false, reason, message: SJ_OFFER_GONE_MESSAGE });
  // No discount stacking: a checkout carrying a return-offer link (5% off the journey back) never takes a Smart
  // Journey fare, whatever the browser showed. This refusal is the authoritative one.
  if (hasReturnOffer(input.returnOfferToken)) return gone("return_offer");
  // The emergency switch stops new Smart Journey payments (a page already created can still be paid).
  if (!(await offersLive(env))) return gone("off");
  const secret = env.QUOTE_RECEIPT_SECRET?.trim() ?? "";
  if (!secret) return gone("no_secret");
  const v = await verifyOffer(input.token, secret, input.nowMs);
  if (!v.ok) return gone(v.reason);
  const c = v.claims;
  // Pilot emergency stop (or the pilot switched off): unpaid pilot offers cannot be paid, at once.
  const pilot = await readCorridorPilot(env.TRACKING_STORE);
  if (!corridorPilotLive(pilot)) return gone("pilot_stopped");
  // The stop as the reservation ledger holds it: one place, the same everywhere at once (the setting above is a KV
  // value and can lag at other locations). If it cannot be read, the fare is refused: a discounted checkout never
  // starts on a stop that could not be verified. The claim itself checks again, in the same step that takes the time.
  const central = await readDiscountStop(env);
  if (!central) return gone("stop_unverified");
  if (central.stopped) return gone("pilot_stopped");
  // Only offers made under the current area rules can be paid (21 Dec 2026): a corridor offer while the whole area is
  // chosen is still inside it, but a whole-area offer is refused once the owner narrows the area to Belfast–Dublin.
  if (c.corridor !== "belfast-dublin" && c.corridor !== "service-area") return gone("not_pilot");
  if (c.corridor === "service-area" && pilot.area !== "service") return gone("outside_area");
  const expected = journeyOf(input.receipt);
  if (JSON.stringify(c.journey) !== JSON.stringify(expected)) return gone("journey_mismatch");
  // The offer is paid only with the receipt fare it was worked out from (independent review of #1244, round 2): the
  // same pricing version, and the same normal fare and airport charges to the penny. The payment replaces the receipt's
  // normal fare with the offer's price, so an offer made before a price or surcharge change, paired with a receipt made
  // after it, would be charged against the new, higher normal fare: past the maximum discount, with the old normal fare
  // on the booking. Offers made before this check carry no pricing version and are refused (they last 20 minutes).
  if (!Number.isInteger(c.pricingVersion) || c.pricingVersion !== input.receipt.pricingVersion) return gone("pricing_version");
  if (!samePence(c.normalFareGbp, shownTransferGbp(input.receipt)) || !samePence(c.airportChargesGbp, input.receipt.airportFixedCostsGbp)) return gone("fare_changed");
  // And only at the Smart Journey prices it was worked out from (independent review of #1244, round 3): the owner's
  // Smart Journey price settings and per-drive prices unchanged since (same version), and the same pilot extra costs.
  // After any change (a higher minimum, a smaller discount, a drive set to no offer, a new cost) the offer is no longer
  // available; asked again, the customer gets the current price. Prices that can't be read refuse it too.
  const sjPricing = await readPricing(env.TRACKING_STORE).catch(() => null);
  if (!sjPricing) return gone("sj_pricing_unreadable");
  if (!Number.isInteger(c.sjPricingVersion) || c.sjPricingVersion !== sjPricing.version || !samePence(c.pilotExtraCostsGbp, pilot.extraCostsGbp)) return gone("sj_pricing_changed");
  // An onward fare rests on him staying available after that job: a plan he has set since (go home, stay) ends it.
  if (c.driveKey.startsWith("onward>")) {
    const planned = await ownerPlanSetAfter(env.TRACKING_STORE, c.driveKey.slice("onward>".length)).catch(() => true);
    if (planned) return gone("owner_plan");
  }
  if (c.shortNotice) {
    // Offered under 24 hours before pickup: still switched on, his ordinary minimum notice still met, and every booking
    // it rests on unchanged and still certain. The ledger then refuses it if his diary changed since the offer.
    if (!shortNoticeAllowed(pilot) || c.corridor !== "belfast-dublin" || !Array.isArray(c.shortNotice)) return gone("short_notice");
    if (!(await ordinaryNoticeMet(env.TRACKING_STORE, c, input.receipt, new Date(input.nowMs)))) return gone("minimum_notice");
    const held = await reservationLedger(env.BOOKING_RESERVATIONS!).list(c.rideStartMs - 2 * 86_400_000, c.rideStartMs + 2 * 86_400_000, OWNER_DRIVER).catch(() => null);
    if (!held) return gone("short_notice:ledger_unreadable");
    if ((held.driverVersions[OWNER_DRIVER] ?? 0) !== c.driverVersion) return gone("short_notice:diary_changed");
    const anchors = await shortNoticeAnchorsUnchanged(env.TRACKING_STORE, held, c.shortNotice, secret, input.nowMs);
    if (!anchors.ok) return gone(`short_notice:${anchors.reason}`);
  } else if (c.rideStartMs - input.nowMs < SJ_SHORT_NOTICE_MS - SJ_OFFER_TTL_MS) return gone("short_notice");
  const collection = c.type === "airport_collection";
  return {
    ok: true,
    amountGbp: c.priceGbp,
    tripDate: collection ? input.receipt.outboundDate : c.pickupDate,
    tripTime: collection ? input.receipt.outboundTime : c.pickupTime,
    fields: {
      offerId: c.id,
      priceGbp: c.priceGbp,
      normalFareGbp: c.normalFareGbp,
      savingGbp: c.savingGbp,
      requestedTime: input.receipt.outboundTime,
      pickupDate: c.pickupDate,
      pickupTime: c.pickupTime,
      ...(collection ? { collectionTime: c.pickupTime } : {}),
      driveKey: c.driveKey,
    },
    claim: { opportunityId: c.opportunityId, sourceRefs: c.sourceRefs, ifDriverVersion: c.driverVersion },
    interval: { startMs: c.commitStartMs ?? c.rideStartMs, endMs: c.commitEndMs ?? c.rideEndMs, handover: normalizeHandover(c.handover) },
  };
}
