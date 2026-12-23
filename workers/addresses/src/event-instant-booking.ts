/**
 * Instant price and online payment for the Down Royal Boxing Day form (owner approval, 22 Dec 2026).
 *
 *   POST /bespoke-quotes/instant-quote   fares for Saloon and Estate, whether the owner is free, other times if not
 *   POST /bespoke-quotes/instant-book    checks everything again, makes the booking request and opens the payment page
 *
 * Off unless EVENT_INSTANT_BOOKING = "1". Off, or whenever something can't be checked, the page keeps its existing
 * personalised quotation request, so no enquiry is lost.
 *
 * Nothing here has its own prices, diary or payment code: fares come from the website's calculator (each journey on its
 * own, then its return discount when both are booked), availability from the Smart Availability engine, the Smart Journey diary and the
 * reservation ledger, and payment, jobs, calendar and confirmation from the event quotation path.
 */
import { corsHeaders } from "../shared/google-places";
import { parseTurnstileHostnames, verifyTurnstileToken } from "../shared/turnstile";
import {
  createBespokeQuoteRecord,
  generateBespokeCustomerToken,
  generateBespokeQuoteReference,
  isBespokeQuoteReference,
  sha256Hex,
  validateBespokeQuoteRequest,
  type BespokeQuoteRecord,
} from "../shared/bespoke-quote";
import { eventJourneysOf } from "../shared/event-journeys";
import {
  alternativeTimes,
  instantEventById,
  isInstantEventJourney,
  waitingPolicyFor,
  INSTANT_EVENTS,
  INSTANT_MAX_PASSENGERS,
  INSTANT_VEHICLES,
  isSingleDriverDate,
  legFits,
  minutesOf,
  sevenSeaterFullMessage,
  unplacedJobs,
  type DiaryInput,
  type InstantBookingDetails,
  type InstantEvent,
  type InstantFare,
  type InstantLeg,
  type InstantLegKind,
  type InstantVehicle,
} from "../shared/event-instant-booking";
import { RACE_DAY_WAITING_VERSION } from "../shared/race-day-waiting";
import { matchServedAirportCode } from "../shared/served-airports";
import { timeSuggestionRuleForLeg } from "../shared/airport-time-safety";
import { filterUnavailablePeriodsForResource } from "../shared/availability-resource";
import { evaluateOwnerNoAvailability } from "../shared/booking-notice";
import { OCCUPANCY_DEFAULTS } from "../shared/booking-occupancy";
import { estimateDurationMinutes, occupiedJobsFromPaidBooking, type SmartOccupiedJob } from "../shared/smart-conflict";
import { addDaysYmd } from "../shared/upcoming-jobs";
import { roundCustomerPayableGbp } from "../shared/gbp";
import { returnPairDiscountGbp } from "../shared/return-journey-discount";
import type { SjCommitment } from "../shared/smart-journey-diary";
import { ESTATE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE } from "../../../src/lib/vehicle-selection";
import { ownerReservationsBetween, releaseCheckout, reservationsMode, type ReservationsEnv } from "./booking-reservations-wiring";
import { getBookingSettings } from "./booking-settings-store";
import { getPaidBookingRecord } from "./paid-booking-store";
import { getSmartOpsState } from "./smart-ops-store";
import { shouldForceShortNotice } from "./short-notice-handlers";
import { ownerCommitments, type SmartJourneyEnv } from "./smart-journey-handlers";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { resolveProtectedQuoteRoute, withQuoteInternals } from "./quote-handlers";
import { getPendingCheckout } from "./pending-checkout-store";
import { readOnlyStore } from "./read-only-store";
import { reconcileCancelledCheckout, startBespokeCheckout, type BespokePaymentEnv } from "./bespoke-payment";
import {
  applyAction,
  BESPOKE_TURNSTILE_ACTION,
  callCoordinator,
  eventRequestsEnabled,
  getBespokeQuoteRecord,
  rateAllowed,
  resolveTokenWithHash,
  type BespokeQuoteDeps,
  type BespokeQuoteEnv,
  type BespokeReadyEnv,
} from "./bespoke-quote-handlers";

export type InstantDeps = BespokeQuoteDeps & {
  now?: () => Date;
  /** Tests: stands in for the website's address and road lookup. */
  route?: typeof resolveProtectedQuoteRoute;
  /** Tests: stands in for the website's calculator. */
  price?: typeof priceWithMainQuoteTool;
};

type Env = BespokeReadyEnv & { EVENT_INSTANT_BOOKING?: string };

export function instantBookingEnabled(env: { EVENT_INSTANT_BOOKING?: string } & Pick<BespokeQuoteEnv, "EVENT_REQUESTS_ENABLED">): boolean {
  return env.EVENT_INSTANT_BOOKING === "1" && eventRequestsEnabled(env);
}

export const INSTANT_RATE_LIMITS = { quotePerIpPerHour: 120, bookPerIpPerHour: 12 } as const;
const LABEL: Record<InstantVehicle, string> = { saloon: SALOON_VEHICLE, estate: ESTATE_VEHICLE };
const LEG_KINDS: readonly InstantLegKind[] = ["to_event", "from_event"];
/** The price a customer is shown can be paid for this long once "Book and pay" is pressed (the payment page itself lasts 30 minutes). */
const QUOTE_VALID_HOURS = 1;

const json = (body: unknown, status: number, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) } });
const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const ipOf = (r: Request) => r.headers.get("CF-Connecting-IP")?.trim() || "unknown";

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await request.text().catch(() => "");
  if (!raw || raw.length > 16 * 1024) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── The 7-Seater ─────────────────────────────────────────────────────────────────────────────

/** The owner's "Block 7-Seater only" period over a day's journey, if any. An unreadable setting never blocks. */
export async function sevenSeaterFull(store: KVNamespace | undefined, date: string, times: string[] = []): Promise<string | null> {
  if (!store || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  try {
    const periods = filterUnavailablePeriodsForResource((await getBookingSettings(store)).unavailablePeriods, "minibus");
    const at = times.filter((t) => /^\d{2}:\d{2}$/.test(t));
    const full = (at.length ? at : ["12:00"]).some(
      (tripTime) => evaluateOwnerNoAvailability({ tripDate: date, tripTime, vehicle: MINIBUS_VEHICLE, routeDurationMinutes: 30 } as never, periods).blocked,
    );
    return full ? sevenSeaterFullMessage(date) : null;
  } catch {
    return null;
  }
}

// ── The owner's one diary ────────────────────────────────────────────────────────────────────

export type OwnerDiary = { diary: DiaryInput; verified: boolean; problem?: string };

const NO_PASSENGER: ReadonlySet<SjCommitment["kind"]> = new Set(["personal", "repositioning", "planned_empty"]);

/** `waitingMinutes` is added at an address pickup (0 when its saved time already has it). Airports have their own hour. */
function jobFromCommitment(c: SjCommitment, waitingMinutes: number): SmartOccupiedJob {
  const collection = c.airport?.role === "collection";
  const drive = c.drivingMinutes && c.drivingMinutes > 0
    ? c.drivingMinutes
    : estimateDurationMinutes({ pickup: c.from.point, dropoff: c.to.point, pickupLabel: c.from.label, dropoffLabel: c.to.label });
  return {
    id: c.id, pickupLabel: c.from.label, dropoffLabel: c.to.label, pickup: c.from.point, dropoff: c.to.point, tripDate: c.date, tripTime: c.time,
    // An airport collection can take the whole included wait before the drive starts.
    durationMinutes: Math.max(drive + (collection ? OCCUPANCY_DEFAULTS.airportWaitMinutes : NO_PASSENGER.has(c.kind) ? 0 : waitingMinutes), c.durationMinutes ?? 0),
    airportCode: c.airport?.code ?? null, isFromAirport: collection,
    // One driver: his Saloon, Estate and Business Class jobs all take the same time.
    vehicle: "Saloon", resource: "owner",
  };
}

const refOf = (id: string) => id.replace(/:return$/, "");

/** A pickup's waiting for a job read from a booking: an airport collection, or a job with it already saved, gets none. */
const withWait = (j: SmartOccupiedJob, waitingMinutes: number): SmartOccupiedJob => {
  if (!waitingMinutes || matchServedAirportCode(j.pickupLabel)) return j;
  const drive = j.durationMinutes && j.durationMinutes > 0 ? j.durationMinutes : estimateDurationMinutes(j);
  return { ...j, durationMinutes: drive + waitingMinutes };
};

/** Has this paid Down Royal journey's waiting already been saved in its time (booked since 22 Dec 2026)? */
async function waitingSaved(env: Env, c: SjCommitment): Promise<boolean> {
  if (!isInstantEventJourney(c.from.label ?? "", c.to.label ?? "", c.date)) return false;
  const booking = await getPaidBookingRecord(env.TRACKING_STORE!, refOf(c.id)).catch(() => null);
  if (!booking?.bespokeQuoteReference) return false;
  const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, booking.bespokeQuoteReference).catch(() => null);
  return Boolean(record?.instant?.waitingMinutes);
}

/** The journeys of an unpaid payment page someone else has open (its addresses are only on the pending checkout). */
async function jobsOfOpenPage(env: Env, checkoutId: string, wait: number): Promise<SmartOccupiedJob[]> {
  const pending = await getPendingCheckout(env.TRACKING_STORE!, checkoutId).catch(() => null);
  if (!pending) return [];
  if (pending.bespokeQuoteReference) {
    const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, pending.bespokeQuoteReference).catch(() => null);
    if (record?.instant) {
      return record.instant.legs.map((l, i) => ({
        id: `${checkoutId}:${i}`, pickupLabel: l.pickup, dropoffLabel: l.dropoff, pickup: l.pickupPoint, dropoff: l.dropoffPoint, tripDate: l.date, tripTime: l.time, durationMinutes: l.minutes + (record.instant!.waitingMinutes ? 0 : wait), vehicle: "Saloon", resource: "owner" as const,
      }));
    }
    if (record?.category === "event") {
      return eventJourneysOf(record).map((j) => ({ id: `${checkoutId}:${j.number}`, pickupLabel: j.pickup, dropoffLabel: j.destination, tripDate: j.date, tripTime: j.time, durationMinutes: 0, vehicle: "Saloon", resource: "owner" as const })).map((j) => withWait(j, wait));
    }
  }
  return occupiedJobsFromPaidBooking({ ...pending.booking, paymentReference: checkoutId } as never).map((j) => withWait({ ...j, vehicle: "Saloon", resource: "owner" as const }, wait));
}

/**
 * Everything the owner is driving around `date`: paid bookings in any car, open requests, his own journeys (OTS, phone,
 * personal), jobs marked paid by hand and payment pages customers have open. `verified` is false when any of it could
 * not be read or placed: a customer is then never told the time is free.
 */
export async function ownerDiaryFor(env: Env, date: string, now: Date, excludeCheckoutReference?: string | null): Promise<OwnerDiary> {
  const store = env.TRACKING_STORE!;
  const empty: DiaryInput = { occupied: [], taken: [], rules: [], exceptions: [], periods: [], config: undefined as never, now };
  const no = (problem: string): OwnerDiary => ({ diary: empty, verified: false, problem });
  const renv = env as unknown as ReservationsEnv;
  if (reservationsMode(renv) !== "enforce") return no("reservations_not_enforced");
  try {
    const [state, settings, own, listed] = await Promise.all([
      getSmartOpsState(store),
      getBookingSettings(store),
      ownerCommitments(env as unknown as SmartJourneyEnv, addDaysYmd(date, -1), addDaysYmd(date, 1)),
      ownerReservationsBetween(renv, minutesOf(date, "00:00") - 86_400_000, minutesOf(date, "23:59") + 86_400_000),
    ]);
    if (!own.journeysFromLedger) return no("journeys_unverified");
    const wait = INSTANT_EVENTS.find((e) => e.date === date)?.waitingMinutes ?? 0;
    const occupied = await Promise.all(
      own.commitments.filter((c) => c.assignment?.status !== "other").map(async (c) => jobFromCommitment(c, wait && (await waitingSaved(env, c)) ? 0 : wait)),
    );
    const known = new Set(occupied.map((j) => refOf(j.id)));
    const mine = excludeCheckoutReference ? `chk:${excludeCheckoutReference}:` : null;
    const live = listed.filter((r) => r.live && !(mine && r.idempotencyKey.startsWith(mine)));
    const unknown = live.filter((r) => !r.idempotencyKey.startsWith("manual:") && r.stage !== "requested" && !(r.paymentReference && known.has(refOf(r.paymentReference))));
    if (unknown.length) {
      const { paidBookingJobsForLedger } = await import("./booking-protection-paths");
      const byHand = unknown.some((r) => r.paymentReference) ? await paidBookingJobsForLedger(store, { fromYmd: addDaysYmd(date, -1), toYmd: addDaysYmd(date, 1) }) : [];
      const seen = new Set<string>();
      for (const r of unknown) {
        const key = r.paymentReference ?? r.checkoutId ?? r.idempotencyKey;
        if (seen.has(key)) continue;
        seen.add(key);
        const found = r.paymentReference
          ? byHand.filter((j) => j.paymentReference === r.paymentReference).flatMap((j) => occupiedJobsFromPaidBooking(j)).map((j) => withWait({ ...j, vehicle: "Saloon", resource: "owner" as const }, wait))
          : r.checkoutId
            ? await jobsOfOpenPage(env, r.checkoutId, wait)
            : [];
        // Reserved for something that can't be found: its time is respected (below), but the drive to it can't be checked.
        if (!found.length && r.startMs < minutesOf(date, "23:59") && r.endMs > minutesOf(date, "00:00")) return no("reservation_not_identified");
        occupied.push(...found);
      }
    }
    if (unplacedJobs(occupied, date).length) return no("job_not_placed");
    return {
      verified: true,
      diary: {
        occupied, taken: live.map((r) => ({ startMs: r.startMs, endMs: r.endMs })), rules: state.rules, exceptions: state.exceptions,
        periods: filterUnavailablePeriodsForResource(settings.unavailablePeriods, "owner"), config: state.config, now,
      },
    };
  } catch (error) {
    console.warn(`[event-instant] diary: ${error instanceof Error ? error.message : "error"}`);
    return no("diary_error");
  }
}

// ── Reading and pricing the journeys ─────────────────────────────────────────────────────────

type AskedLeg = { kind: InstantLegKind; address: string; placeId: string; date: string; time: string };

function askedLegs(body: Record<string, unknown>, event: InstantEvent): AskedLeg[] | null {
  const raw = body.legs && typeof body.legs === "object" ? (body.legs as Record<string, unknown>) : {};
  const out: AskedLeg[] = [];
  for (const kind of LEG_KINDS) {
    const l = raw[kind] as Record<string, unknown> | undefined;
    if (!l || typeof l !== "object") continue;
    const leg = { kind, address: text(l.address, 300), placeId: text(l.placeId, 300), date: text(l.date, 10), time: text(l.time, 5) };
    if (leg.address.length < 5 || leg.date !== event.date || !/^([01]\d|2[0-3]):[0-5]\d$/.test(leg.time)) return null;
    out.push(leg);
  }
  return out.length ? out : null;
}

export type InstantQuote =
  | { mode: "book"; fares: Record<InstantVehicle, InstantFare>; pricingVersion: number; measured: InstantLeg[] }
  | { mode: "unavailable"; legs: Array<{ kind: InstantLegKind; time: string; available: boolean; alternatives: string[] }>; message: string }
  /** Can't be booked online: the page keeps its personalised quotation request. `reason` is never shown. */
  | { mode: "request"; reason: string };

/** Fares, then the owner's diary. Any doubt is "request": never a guessed price, never an unchecked time. */
export async function quoteInstantJourneys(env: Env, event: InstantEvent, asked: AskedLeg[], passengers: number, deps: InstantDeps = {}): Promise<InstantQuote> {
  const now = (deps.now ?? (() => new Date()))();
  const request = (reason: string): InstantQuote => ({ mode: "request", reason });
  const store = env.TRACKING_STORE;
  if (!store) return request("not_configured");
  // An airport has its own charges and flight times: those stay with the personalised quotation.
  if (asked.some((l) => matchServedAirportCode(l.address))) return request("airport");
  const keys = env as unknown as { GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };
  const route = deps.route ?? resolveProtectedQuoteRoute;
  const measured: InstantLeg[] = [];
  for (const l of asked) {
    const there = l.kind === "to_event";
    const pickup = there ? l.address : event.venueAddress;
    const dropoff = there ? event.venueAddress : l.address;
    const r = await route({
      pickupAddress: pickup, dropoffAddress: dropoff, pickupPlaceId: there ? l.placeId || null : null, dropoffPlaceId: there ? null : l.placeId || null,
      googlePlacesApiKey: keys.GOOGLE_PLACES_API_KEY, getAddressApiKey: keys.GETADDRESS_API_KEY,
    }).catch(() => null);
    if (!r?.pickup || !r.dropoff || !(r.metrics.durationMinutes > 0)) return request("route_not_measured");
    measured.push({
      kind: l.kind, pickup, dropoff, pickupPoint: r.pickup, dropoffPoint: r.dropoff, date: l.date, time: l.time,
      minutes: Math.ceil(r.metrics.durationMinutes) + event.trafficMinutes + event.waitingMinutes, distanceKm: r.metrics.distanceKm,
    });
  }

  // 1. Is the owner free, and may this time be booked without asking him first?
  const { diary, verified, problem } = await ownerDiaryFor(env, event.date, now);
  if (!verified) return request(problem ?? "diary_unverified");
  const bookable = async (leg: InstantLeg, time: string): Promise<"yes" | "closed" | "ask"> => {
    const s = await shouldForceShortNotice(store, {
      pickupLabel: leg.pickup, dropoffLabel: leg.dropoff, tripDate: leg.date, tripTime: time, returnJourney: false, vehicle: SALOON_VEHICLE, passengers, suitcases: 0, routeDurationMinutes: leg.minutes,
      pickupLat: leg.pickupPoint?.lat, pickupLng: leg.pickupPoint?.lng, dropoffLat: leg.dropoffPoint?.lat, dropoffLng: leg.dropoffPoint?.lng,
    } as never, now);
    return s.noAvailability ? "closed" : s.shortNotice || s.tooSoon ? "ask" : "yes";
  };
  const legs: Extract<InstantQuote, { mode: "unavailable" }>["legs"] = [];
  for (const leg of measured) {
    const sibling = measured.find((o) => o !== leg) ?? null;
    if (sibling && measured[1] && minutesOf(measured[1].date, measured[1].time) <= minutesOf(measured[0]!.date, measured[0]!.time)) return request("return_before_outbound");
    const fits = legFits(leg, diary, sibling);
    const may = await bookable(leg, leg.time);
    if (fits && may === "ask") return request("owner_confirms_first");
    const available = fits && may === "yes";
    const rule = timeSuggestionRuleForLeg({ pickupLabel: leg.pickup, dropoffLabel: leg.dropoff } as never);
    legs.push({
      kind: leg.kind, time: leg.time, available,
      alternatives: available || rule === "none" ? [] : await alternativeTimes(leg, diary, sibling, async (t) => (await bookable(leg, t)) === "yes"),
    });
  }
  if (legs.some((l) => !l.available)) {
    const free = legs.filter((l) => !l.available).every((l) => l.alternatives.length > 0);
    return { mode: "unavailable", legs, message: free ? "That time isn't available. These times are free:" : "Sorry, we're not available at that time." };
  }

  // 2. The website's own fare for each journey in each car, one way each, from one copy of the owner's live settings.
  const pricing = await loadOwnerPricingOrDefault(env as never).catch(() => null);
  // The loader falls back to the built-in defaults (version 1) when the saved settings can't be read.
  if (!pricing || !(Number(pricing.version) > 1)) return request("pricing_unreadable");
  const price = deps.price ?? priceWithMainQuoteTool;
  const fares = {} as Extract<InstantQuote, { mode: "book" }>["fares"];
  for (const vehicle of INSTANT_VEHICLES) {
    const each: InstantFare["legs"] = [];
    const exact: Array<{ fareGbp: number; chargesAndTollsGbp: number }> = [];
    for (const [i, leg] of measured.entries()) {
      let driveReason: string | null = null;
      const placeId = asked[i]!.placeId || null;
      const q = await price(
        mainQuoteRequestBody({
          pickupAddress: leg.pickup, dropoffAddress: leg.dropoff, pickupPlaceId: leg.kind === "to_event" ? placeId : null, dropoffPlaceId: leg.kind === "to_event" ? null : placeId,
          returnJourney: false, outboundDate: leg.date, outboundTime: leg.time, passengers, suitcases: 0, vehicleType: LABEL[vehicle],
        }),
        withQuoteInternals({ ...env, TRACKING_STORE: readOnlyStore(store) } as never, { pricing, onDriveToPickup: (s: { reason: string | null }) => { driveReason = s.reason; } } as never) as MainQuoteEnv,
      );
      if (!q.ok || q.vehicleType !== LABEL[vehicle]) return request("no_fare");
      if (driveReason === "missing_point" || driveReason === "routing_failed") return request("drive_charge_unavailable");
      // Never a discounted fare: the standard fare is used if an Empty Run price came back.
      const normal = Number(q.payload.emptyRunNormalAmountGbp);
      const amount = Number.isFinite(normal) && normal > 0 ? normal : q.amount;
      const fareGbp = roundCustomerPayableGbp(amount);
      if (!(fareGbp >= 1)) return request("no_fare");
      each.push({ kind: leg.kind, fareGbp });
      exact.push({ fareGbp: amount, chargesAndTollsGbp: (q.airportFixedCostsGbp ?? 0) + (Number(q.payload.dublinTollsGbp) || 0) });
    }
    const apart = Math.round(each.reduce((s, l) => s + l.fareGbp, 0) * 100) / 100;
    // Both ways together: the website's return discount, at the rate in force now (0 while a promotional offer runs),
    // rounded once at the end like its own return price.
    const discount = returnPairDiscountGbp(exact, pricing.returnDiscount.rate);
    const totalGbp = discount > 0 ? roundCustomerPayableGbp(exact.reduce((s, l) => s + l.fareGbp, 0) - discount) : apart;
    const savingGbp = Math.round((apart - totalGbp) * 100) / 100;
    fares[vehicle] = { totalGbp, legs: each, ...(savingGbp > 0 ? { returnDiscount: { percent: Math.round(pricing.returnDiscount.rate * 1000) / 10, savingGbp } } : {}) };
  }
  return { mode: "book", fares, pricingVersion: Number(pricing.version), measured };
}

const publicQuote = (q: InstantQuote) => (q.mode === "book" ? { mode: q.mode, fares: q.fares } : q.mode === "unavailable" ? q : { mode: q.mode });

export async function handleInstantQuote(request: Request, env: Env, origin: string | null, deps: InstantDeps = {}): Promise<Response> {
  const body = await readBody(request);
  const event = instantEventById(body?.eventId);
  if (!body || !event) return json({ error: "Not found" }, 404, origin);
  if (!(await rateAllowed(env.BESPOKE_QUOTE_COORDINATOR, `bq-instant-ip:${ipOf(request)}`, INSTANT_RATE_LIMITS.quotePerIpPerHour, 3600))) {
    return json({ error: "Too many requests. Please try again later." }, 429, origin);
  }
  const enabled = instantBookingEnabled(env);
  const status = { ok: true, enabled, sevenSeater: await sevenSeaterFull(env.TRACKING_STORE, event.date) };
  const passengers = Number(body.passengers);
  const asked = askedLegs(body, event);
  if (!enabled || !asked || !Number.isInteger(passengers) || passengers < 1 || passengers > INSTANT_MAX_PASSENGERS) return json(status, 200, origin);
  const quote = await quoteInstantJourneys(env, event, asked, passengers, deps);
  if (quote.mode === "request") console.log(JSON.stringify({ event: "event_instant_request", reason: quote.reason }));
  return json({ ...status, quote: publicQuote(quote) }, 200, origin);
}

// ── Booking ──────────────────────────────────────────────────────────────────────────────────

/** The customer's own earlier unpaid page (they came back to change something): closed so it can't be paid or hold the time. */
async function closeEarlierPage(env: Env, deps: InstantDeps, token: unknown): Promise<"ok" | "paid" | "wait"> {
  if (!token) return "ok";
  const old = await resolveTokenWithHash(env, token);
  if (!old?.record.instant) return "ok";
  if (["PAID", "CONFIRMED", "PAYMENT_REVIEW", "REFUND_REQUIRED"].includes(old.record.status)) return "ok"; // a separate, finished booking
  return cancelInstant(env, deps, old.record, "replaced by the customer's new booking");
}

async function cancelInstant(env: Env, deps: InstantDeps, record: BespokeQuoteRecord, why: string): Promise<"ok" | "paid" | "wait"> {
  const cancelled = await applyAction(env, deps, record.reference, { type: "owner_cancel", note: why });
  if (!cancelled.ok) return cancelled.code === "invalid_status" ? "ok" : "wait";
  const attempt = cancelled.record.paymentAttempt;
  if (!attempt) return "ok";
  if (attempt.checkoutId) {
    const closed = await reconcileCancelledCheckout(env as unknown as BespokePaymentEnv, deps, record.reference).catch(() => "wait" as const);
    if (closed === "paid") return "paid";
    if (closed === "wait") return "wait";
  }
  if (attempt.checkoutReference) await releaseCheckout(env as never, attempt.checkoutReference, why, undefined, { onlyIfHeld: true });
  return "ok";
}

export async function handleInstantBook(request: Request, env: Env, origin: string | null, deps: InstantDeps = {}): Promise<Response> {
  if (!instantBookingEnabled(env)) return json({ error: "Not found" }, 404, origin);
  if (!env.TURNSTILE_SECRET_KEY?.trim()) return json({ error: "This service is temporarily unavailable. Please WhatsApp us." }, 503, origin);
  const body = await readBody(request);
  const event = instantEventById(body?.eventId);
  if (!body || !event) return json({ error: "Not found" }, 404, origin);
  if (typeof body.website === "string" && body.website.trim()) return json({ ok: true }, 200, origin);
  const ip = ipOf(request);
  if (!(await rateAllowed(env.BESPOKE_QUOTE_COORDINATOR, `bq-instant-book-ip:${ip}`, INSTANT_RATE_LIMITS.bookPerIpPerHour, 3600))) {
    return json({ error: "Too many requests. Please try again later or contact us directly." }, 429, origin);
  }
  const human = await verifyTurnstileToken({
    secret: env.TURNSTILE_SECRET_KEY, token: body.turnstileToken, remoteIp: ip === "unknown" ? null : ip, expectedAction: BESPOKE_TURNSTILE_ACTION,
    allowedHostnames: parseTurnstileHostnames(env.TURNSTILE_ALLOWED_HOSTNAMES), fetchImpl: deps.fetchImpl,
    allowTestingKey: env.PREVIEW_ENVIRONMENT === "bespoke-preview" && env.TURNSTILE_TEST_KEYS === "1",
  });
  if (!human.ok) return json({ error: "We could not verify this request. Please refresh the page and try again." }, 403, origin);

  const asked = askedLegs(body, event);
  const vehicle = INSTANT_VEHICLES.find((v) => v === body.vehicle);
  const nonce = text(body.attemptKey, 80);
  if (!asked || !vehicle || !/^[A-Za-z0-9-]{16,80}$/.test(nonce)) return json({ error: "Please check your journey details." }, 400, origin);

  // The event, venue and date are the server's, whatever the browser sent.
  const to = asked.find((l) => l.kind === "to_event");
  const from = asked.find((l) => l.kind === "from_event");
  const both = Boolean(to && from);
  const validated = validateBespokeQuoteRequest(
    {
      ...body, category: "event", eventTitle: text(body.eventTitle, 200) || event.venueName, eventVenue: event.venueName, eventDate: event.date, eventId: undefined,
      groupVehicleRequested: false, serviceLegs: asked.map((l) => l.kind), returnJourney: both, flightNumber: undefined, additionalStops: undefined,
      pickupAddress: to ? to.address : event.venueAddress, pickupPlaceId: to?.placeId, pickupKind: to ? body.pickupKind : undefined,
      destinationAddress: to ? event.venueAddress : from!.address, destinationPlaceId: to ? undefined : from!.placeId, destinationKind: to ? undefined : body.destinationKind,
      date: (to ?? from)!.date, time: (to ?? from)!.time,
      returnDate: both ? from!.date : undefined, returnTime: both ? from!.time : undefined,
      returnPickupAddress: both ? event.venueAddress : undefined, returnDestinationAddress: both ? from!.address : undefined,
      returnPickupPlaceId: undefined, returnDestinationPlaceId: both ? from!.placeId : undefined,
    },
    (deps.now ?? (() => new Date()))(),
  );
  if (!validated.ok) return json({ error: "Please check the highlighted fields.", errors: validated.errors }, 400, origin);
  const passengers = validated.value.journey.passengers;
  if (passengers > INSTANT_MAX_PASSENGERS) return json({ error: `The Saloon and Estate carry up to ${INSTANT_MAX_PASSENGERS} passengers.`, errors: { passengers: "Up to 4 passengers." } }, 400, origin);

  // Every new booking comes under the waiting policy, so the page must have shown it: an older copy of the page is refreshed first.
  if (body.waitingPolicyVersion !== RACE_DAY_WAITING_VERSION) {
    return json({ error: "This page has been updated. Please refresh it and enter your journey again. No payment has been taken.", code: "page_outdated" }, 409, origin);
  }

  // A double press carries the same key: only the first goes on.
  const claim = await callCoordinator<{ claimed?: boolean; value?: string }>(env.BESPOKE_QUOTE_COORDINATOR, `dedupe:instant-${await sha256Hex(nonce)}`, "claim", {
    value: generateBespokeQuoteReference(), ttlSeconds: 86_400,
  });
  if (!claim.claimed || !isBespokeQuoteReference(claim.value)) return json({ error: "Your booking is already being prepared. Please wait a moment.", code: "in_progress" }, 409, origin);
  const reference = claim.value;

  const earlier = await closeEarlierPage(env, deps, body.replacesToken);
  if (earlier === "paid") return json({ error: "We've already received a payment for this booking. Please don't pay again: check your email for the confirmation.", code: "already_paid" }, 409, origin);
  if (earlier === "wait") return json({ error: "We couldn't close your earlier payment page. No new payment has been taken. Please try again in a moment.", code: "earlier_page" }, 409, origin);

  const quote = await quoteInstantJourneys(env, event, asked, passengers, deps);
  if (quote.mode !== "book") {
    return json({ error: quote.mode === "unavailable" ? "Sorry, that time has just been taken. No payment has been taken." : "We can't take this booking online just now. Please send it as a request instead.", code: "not_available", quote: publicQuote(quote) }, 409, origin);
  }
  const fare = quote.fares[vehicle];
  if (Math.round(Number(body.expectedTotalGbp) * 100) !== Math.round(fare.totalGbp * 100)) {
    return json({ error: "The price has changed. Please check the new price before you pay.", code: "price_changed", quote: publicQuote(quote) }, 409, origin);
  }

  const instant: InstantBookingDetails = {
    vehicle, vehicleLabel: LABEL[vehicle], trafficMinutes: event.trafficMinutes, waitingMinutes: event.waitingMinutes,
    legs: quote.measured.map((l, i) => ({ ...l, fareGbp: fare.legs[i]!.fareGbp })),
    ...(fare.returnDiscount ? { returnDiscountGbp: fare.returnDiscount.savingGbp } : {}),
  };
  const base = createBespokeQuoteRecord({ reference, request: validated.value, fingerprint: `instant:${await sha256Hex(nonce)}`, now: deps.now?.() });
  const waitingPolicy = waitingPolicyFor(base.event, body.waitingPolicyVersion);
  const record: BespokeQuoteRecord = { ...base, instant, ...(waitingPolicy ? { waitingPolicy } : {}), owner: { ...base.owner, availability: "available", vehicleNote: LABEL[vehicle] } };
  const created = await callCoordinator<{ created?: boolean; record?: BespokeQuoteRecord }>(env.BESPOKE_QUOTE_COORDINATOR, `quote:${reference}`, "create", { record });
  if (!created.created) return json({ error: "Your booking is already being prepared. Please wait a moment.", code: "in_progress" }, 409, origin);
  const minted = await generateBespokeCustomerToken(reference);
  const issued = await applyAction(env, deps, reference, { type: "owner_issue_quote", amountGbp: fare.totalGbp, validityHours: QUOTE_VALID_HOURS, tokenHash: minted.tokenHash });
  if (!issued.ok) return json({ error: "We couldn't start your booking. Please try again." }, 503, origin);

  // Checks the diary once more, holds the time, opens the page and checks again (bespoke-payment.ts).
  const started = await startBespokeCheckout(env as unknown as BespokePaymentEnv, deps, minted.token);
  if (!started.ok) {
    const record2 = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, reference).catch(() => null);
    if (record2) await cancelInstant(env, deps, record2, "payment page not opened").catch(() => undefined);
    return json({ error: started.error, code: started.code }, started.status, origin);
  }
  return json({ ok: true, reference, token: minted.token, paymentUrl: started.paymentUrl, checkoutId: started.checkoutId }, 201, origin);
}

// ── The final check at payment ───────────────────────────────────────────────────────────────

/**
 * Immediately before and after the time is held for a payment page: can the owner really drive this?
 *  - this form's bookings: refused on a clash, and refused if his diary can't be checked;
 *  - a Business Class quotation on a day he is the only driver: refused only on a proven clash (he priced and approved it
 *    himself, and the ledger still refuses an overlap).
 * Every other quotation, and every other day, is untouched.
 */
export async function ownerCanDrive(rawEnv: unknown, record: BespokeQuoteRecord, excludeCheckoutReference: string | null, now: Date): Promise<boolean> {
  const env = rawEnv as Env;
  const business = record.category === "business_class" && isSingleDriverDate(record.journey.date);
  if (!record.instant && !business) return true;
  if (!env.TRACKING_STORE) return !record.instant;
  let legs: InstantLeg[];
  if (record.instant) legs = record.instant.legs;
  else {
    const j = record.journey;
    const keys = env as unknown as { GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };
    const measure = async (kind: InstantLegKind, pickup: string, dropoff: string, pId: string | undefined, dId: string | undefined, date: string, time: string): Promise<InstantLeg | null> => {
      const r = await resolveProtectedQuoteRoute({ pickupAddress: pickup, dropoffAddress: dropoff, pickupPlaceId: pId ?? null, dropoffPlaceId: dId ?? null, googlePlacesApiKey: keys.GOOGLE_PLACES_API_KEY, getAddressApiKey: keys.GETADDRESS_API_KEY }).catch(() => null);
      return r?.pickup && r.dropoff ? { kind, pickup, dropoff, pickupPoint: r.pickup, dropoffPoint: r.dropoff, date, time, minutes: Math.ceil(r.metrics.durationMinutes) + (matchServedAirportCode(pickup) ? OCCUPANCY_DEFAULTS.airportWaitMinutes : (INSTANT_EVENTS.find((e) => e.date === date)?.waitingMinutes ?? 0)) } : null;
    };
    const out = await measure("to_event", j.pickupAddress, j.destinationAddress, j.pickupPlaceId, j.destinationPlaceId, j.date, j.time);
    const back = j.returnJourney && j.returnDate && j.returnTime ? await measure("from_event", j.destinationAddress, j.pickupAddress, j.destinationPlaceId, j.pickupPlaceId, j.returnDate, j.returnTime) : null;
    legs = [out, back].filter((l): l is InstantLeg => l !== null && isSingleDriverDate(l.date));
    if (!legs.length) return true;
  }
  const { diary, verified } = await ownerDiaryFor(env, legs[0]!.date, now, excludeCheckoutReference);
  if (!verified) return !record.instant;
  // Overlaps are the ledger's decision for a Business Class quotation; here only the driving time between jobs is added.
  return legs.every((leg) => legFits(leg, diary, legs.find((o) => o !== leg) ?? null));
}

