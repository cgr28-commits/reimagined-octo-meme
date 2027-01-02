/**
 * Belfast–Dublin Smart Journey pilot: owner settings, emergency stop and reporting (owner-only).
 *
 *   GET  /owner/smart-journey/pilot          settings, the areas, and whether offers could be live
 *   POST /owner/smart-journey/pilot          { enabled?, towns?: [{ id, enabled, radiusKm? }], extraCostsGbp? }
 *   POST /owner/smart-journey/pilot/stop     emergency stop (immediate; { resume: true } lifts it)
 *   GET  /owner/smart-journey/pilot/report   ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Nothing here makes an offer by itself: offers also need the existing Smart Journey switches (reservations
 * enforced, SMART_JOURNEY_OFFERS on this server, the owner's offers switch).
 *
 * The emergency stop is kept in the reservation ledger (owner decision, 17 Dec 2026). The ledger is one Durable
 * Object with strongly consistent storage, so the stop is the same everywhere the moment it is stored. Every
 * discounted checkout must claim its time there, and that claim is refused while the stop is on. The pilot
 * settings below are a KV value, which other Cloudflare locations can serve from cache for up to a minute: the
 * copy of the stop kept there follows the ledger and is only a first, cheap check, never the deciding one.
 * - Stopping: the ledger, tried up to three times. If it cannot be stored the owner is told the stop is NOT
 *   confirmed and nothing else is changed (while the ledger cannot be reached no discounted checkout can start).
 * - Lifting: the ledger first. If that fails, nothing is lifted. A lift can take up to a minute to reach every
 *   location, because the copy in the settings may still say "stopped" there; that only ever refuses a fare.
 * - A stop in either place counts as on, and so does a stop that cannot be read.
 */

import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import {
  BELFAST_SIDE_EXCLUDES,
  CORRIDOR_CORE,
  GREATER_BELFAST_COVERS,
  corridorPilotLive,
  townCoverage,
  normalizeCorridorPilot,
  type CorridorPilotSettings,
} from "../shared/smart-journey-corridor";
import { listPaidBookingsForTripRange } from "./paid-booking-store";
import { closeDiscountedPages, readDiscountStop, setDiscountStop, type ReservationsEnv } from "./booking-reservations-wiring";
import type { CloseOutcome } from "./close-unpaid-pages";

export const PILOT_KEY = "smart-journey:pilot:belfast-dublin:v1";
const EVENTS_PREFIX = "smart-journey:pilot:offer:";
/** An offer the server generated but did NOT return (its record was too slow): never counted, even if it lands late. */
const WITHDRAWN_PREFIX = "smart-journey:pilot:withdrawn:";
/** An offer the customer's screen actually showed (reported by the website with the signed offer token). */
const SHOWN_PREFIX = "smart-journey:pilot:shown:";
const EVENT_TTL = 400 * 86_400;

type Env = DriverAuthEnv & { TRACKING_STORE?: KVNamespace } & Partial<ReservationsEnv>;

type CentralStop = { stopped: boolean; atMs: number | null } | null;
/** The stop in the ledger. Replaceable in tests. */
export type PilotStopStore = { set: (stopped: boolean) => Promise<CentralStop>; read: () => Promise<CentralStop> };

export async function readCorridorPilot(store: KVNamespace | undefined): Promise<CorridorPilotSettings> {
  if (!store) return normalizeCorridorPilot(null);
  return normalizeCorridorPilot(await store.get(PILOT_KEY, "json").catch(() => null));
}

export async function saveCorridorPilot(store: KVNamespace, next: CorridorPilotSettings, now: Date): Promise<CorridorPilotSettings> {
  const saved = normalizeCorridorPilot({ ...next, updatedAt: now.toISOString() });
  await store.put(PILOT_KEY, JSON.stringify(saved));
  return saved;
}

/** One offer made by the pilot (no customer details: journey areas, prices and mileage only). */
export type PilotOfferEvent = {
  offerId: string;
  at: string;
  pickupDate: string;
  direction: "southbound" | "northbound" | "local";
  fromArea: string;
  toArea: string;
  movementKind: string;
  priceGbp: number;
  normalFareGbp: number;
  savingGbp: number;
  extraMiles: number;
  /** Miles of the empty drive the passenger's ride uses (what would otherwise be driven empty). */
  emptyMilesCovered: number;
  contributionGbp: number;
  /** Asked for with the owner key while testing: kept, but reported apart from customers' offers. */
  test?: true;
};

/**
 * The live checks made while Smart Journey was switched on (22 Dec 2026, 07:32 to 07:36 UTC): 27 offers, all made by
 * those checks (counted one by one against the checks run). They carry no test mark, so they are known by when they were made.
 */
const LIVE_CHECKS = { fromMs: Date.parse("2026-12-22T07:32:00Z"), toMs: Date.parse("2026-12-22T07:36:14Z") };
export function isTestOffer(e: Pick<PilotOfferEvent, "at" | "test">): boolean {
  const at = Date.parse(e.at);
  return e.test === true || (at >= LIVE_CHECKS.fromMs && at <= LIVE_CHECKS.toMs);
}

/**
 * Stores one pilot offer for the report. Returns true only if it was stored. (17 Dec 2026: the offer is shown to
 * the customer only when this succeeds, so the report always matches the offers customers actually received.)
 */
export async function recordPilotOffer(store: KVNamespace | undefined, event: PilotOfferEvent): Promise<boolean> {
  if (!store) return false;
  try {
    await store.put(`${EVENTS_PREFIX}${event.pickupDate}:${event.offerId}`, JSON.stringify(event), { expirationTtl: EVENT_TTL });
    return true;
  } catch {
    return false;
  }
}

/** Marks a generated offer as not returned to the customer, so a record that lands late is never counted. */
export async function recordPilotOfferWithdrawn(store: KVNamespace | undefined, pickupDate: string, offerId: string): Promise<boolean> {
  if (!store) return false;
  try {
    await store.put(`${WITHDRAWN_PREFIX}${pickupDate}:${offerId}`, "1", { expirationTtl: EVENT_TTL });
    return true;
  } catch {
    return false;
  }
}

/** The customer's screen showed this offer (once per offer; repeats are harmless). */
export async function recordPilotOfferShown(store: KVNamespace | undefined, pickupDate: string, offerId: string): Promise<boolean> {
  if (!store) return false;
  try {
    await store.put(`${SHOWN_PREFIX}${pickupDate}:${offerId}`, "1", { expirationTtl: EVENT_TTL });
    return true;
  } catch {
    return false;
  }
}

/** Reads run this many at a time: one after another, a long history took the owner's report past two minutes. */
const REPORT_READS_AT_ONCE = 6;

async function inGroups<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += REPORT_READS_AT_ONCE) {
    out.push(...(await Promise.all(items.slice(i, i + REPORT_READS_AT_ONCE).map(read))));
  }
  return out;
}

async function keysFor(store: KVNamespace, prefix: string, from: string, to: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ prefix, cursor, limit: 1000 });
    for (const k of page.keys) {
      const day = k.name.slice(prefix.length, prefix.length + 10);
      if (day >= from && day <= to) out.push(k.name.slice(prefix.length + 11));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

export type PilotReport = {
  from: string;
  to: string;
  /** Offers the server generated and returned to a customer's browser. */
  offersGenerated: number;
  /** Offers the customer's screen actually displayed (confirmed by the website). The acceptance rate uses this. */
  offersDisplayed: number;
  acceptedBookings: number;
  acceptanceRatePercent: number | null;
  /** Fares of accepted pilot bookings: revenue on drives that would otherwise have been empty. */
  additionalRevenueGbp: number;
  /** What those customers saved against the normal fare. */
  customerSavingsGbp: number;
  /** Extra miles the accepted bookings added to the empty drives. */
  extraMiles: number;
  /** Empty miles that carried a paying passenger instead. */
  emptyMilesSaved: number;
  /** After the extra running costs, airport charges and card fees (an estimate; never called guaranteed). */
  estimatedContributionGbp: number;
  byDirection: Record<"southbound" | "northbound" | "local", { offers: number; displayed: number; accepted: number }>;
  /** Development tests, left out of every figure above. An offer that was booked always counts as a customer's. */
  testOffers: { generated: number; displayed: number };
};

const r2 = (n: number) => Math.round(n * 100) / 100;

export async function pilotReport(store: KVNamespace, from: string, to: string): Promise<PilotReport> {
  const events: PilotOfferEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ prefix: EVENTS_PREFIX, cursor, limit: 1000 });
    const inRange = page.keys.filter((k) => {
      const day = k.name.slice(EVENTS_PREFIX.length, EVENTS_PREFIX.length + 10);
      return day >= from && day <= to;
    });
    const read = await inGroups(inRange, async (k) => (await store.get(k.name, "json").catch(() => null)) as PilotOfferEvent | null);
    for (const e of read) if (e?.offerId) events.push(e);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  // Offers generated but not returned (their record was too slow and may have landed later) are never counted.
  const withdrawn = new Set(await keysFor(store, WITHDRAWN_PREFIX, from, to));
  const counted = events.filter((e) => !withdrawn.has(e.offerId));
  events.length = 0;
  events.push(...counted);
  const shown = new Set(await keysFor(store, SHOWN_PREFIX, from, to));
  const byOffer = new Map(events.map((e) => [e.offerId, e]));
  // Bookings on the offers' own trip dates (not a capped "upcoming" list, which a busy store can cut short).
  const tripDays = [...new Set(events.map((e) => e.pickupDate))].sort();
  const bookings = (await inGroups(tripDays, (day) => listPaidBookingsForTripRange(store, day, day, { limit: 400 }).catch(() => []))).flat();
  const accepted = bookings.filter((b) => {
    const sj = (b as { smartJourney?: { offerId?: string } }).smartJourney;
    const cancelled = b.status === "cancelled" || b.operationalStatus === "cancelled" || b.status === "refunded";
    return sj?.offerId && byOffer.has(sj.offerId) && !cancelled;
  });
  // Test offers are left out of the customer figures, never deleted. One that a customer booked is not a test.
  const bookedIds = new Set(bookings.map((b) => (b as { smartJourney?: { offerId?: string } }).smartJourney?.offerId).filter(Boolean));
  const tests = events.filter((e) => isTestOffer(e) && !bookedIds.has(e.offerId));
  const testIds = new Set(tests.map((e) => e.offerId));
  const customers = events.filter((e) => !testIds.has(e.offerId));
  const displayed = customers.filter((e) => shown.has(e.offerId));
  const acc = accepted.map((b) => byOffer.get((b as { smartJourney: { offerId: string } }).smartJourney.offerId)!);
  const dir = (d: "southbound" | "northbound" | "local") => ({ offers: customers.filter((e) => e.direction === d).length, displayed: displayed.filter((e) => e.direction === d).length, accepted: acc.filter((e) => e.direction === d).length });
  return {
    from,
    to,
    offersGenerated: customers.length,
    offersDisplayed: displayed.length,
    acceptedBookings: acc.length,
    acceptanceRatePercent: displayed.length ? Math.round((acc.length / displayed.length) * 100) : null,
    additionalRevenueGbp: r2(acc.reduce((s, e) => s + e.priceGbp, 0)),
    customerSavingsGbp: r2(acc.reduce((s, e) => s + e.savingGbp, 0)),
    extraMiles: Math.round(acc.reduce((s, e) => s + e.extraMiles, 0) * 10) / 10,
    emptyMilesSaved: Math.round(acc.reduce((s, e) => s + e.emptyMilesCovered, 0) * 10) / 10,
    estimatedContributionGbp: r2(acc.reduce((s, e) => s + e.contributionGbp, 0)),
    byDirection: { southbound: dir("southbound"), northbound: dir("northbound"), local: dir("local") },
    testOffers: { generated: tests.length, displayed: tests.filter((e) => shown.has(e.offerId)).length },
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function handleOwnerCorridorPilot(
  request: Request,
  env: Env,
  path: "settings" | "stop" | "report",
  deps: { now?: () => Date; offersLive?: () => Promise<boolean>; stop?: PilotStopStore; closePages?: () => Promise<CloseOutcome | null> } = {},
): Promise<{ status: number; body: unknown }> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  const store = env.TRACKING_STORE;
  if (!store) return { status: 503, body: { error: "Storage unavailable" } };
  const now = (deps.now ?? (() => new Date()))();
  const current = await readCorridorPilot(store);
  const stop: PilotStopStore = deps.stop ?? {
    set: (stopped) => setDiscountStop(env as ReservationsEnv, stopped, "Belfast–Dublin pilot emergency stop"),
    read: () => readDiscountStop(env as ReservationsEnv),
  };
  /** Live only when the pilot is on, not stopped locally, and the ledger was read and holds no stop. */
  const liveWith = (s: CorridorPilotSettings, central: CentralStop) => corridorPilotLive(s) && central !== null && !central.stopped;
  /**
   * The stop as the ledger holds it, plus what THIS location's copy of the settings says (settingsCopyStopped).
   * The two can differ for up to a minute after a stop or a lift; the ledger is the one that decides.
   */
  const centralOut = (central: CentralStop, copy: CorridorPilotSettings) => ({ verified: central !== null, stopped: central ? central.stopped : null, atMs: central?.atMs ?? null, settingsCopyStopped: copy.emergencyStop });

  if (path === "report") {
    const url = new URL(request.url);
    const today = now.toISOString().slice(0, 10);
    const from = DATE.test(url.searchParams.get("from") ?? "") ? url.searchParams.get("from")! : `${today.slice(0, 8)}01`;
    const to = DATE.test(url.searchParams.get("to") ?? "") ? url.searchParams.get("to")! : today;
    return { status: 200, body: { ok: true, report: await pilotReport(store, from, to) } };
  }

  if (path === "stop") {
    if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
    const body = (await request.json().catch(() => ({}))) as { resume?: unknown };
    const stopping = body.resume !== true;
    // The ledger first: that is what every discounted checkout is decided against.
    const central = await stop.set(stopping);
    if (!central) {
      // Not stored, so nothing is changed and the owner is told plainly. (The settings copy is not switched on by
      // itself: it would say "stopped" at one location only and could not be told apart from a late lift.)
      return {
        status: 503,
        body: {
          ok: false,
          error: stopping
            ? "The emergency stop could NOT be confirmed. Press it again now."
            : "The stop could not be lifted just now. It is still on. Try again.",
          settings: current,
          live: false,
          central: centralOut(null, current),
        },
      };
    }
    // Every unpaid discounted page is closed too (owner decision, 18 Dec 2026). Pages being paid or paid are
    // honoured. Ordinary pages and confirmed bookings are never touched. A lift closes nothing.
    const pagesClosed = stopping ? await (deps.closePages ?? (() => closeDiscountedPages(env as ReservationsEnv)))().catch(() => null) : null;
    const pagesOut = stopping
      ? pagesClosed
        ? { checked: true, closed: pagesClosed.closed + pagesClosed.noPage, beingPaid: pagesClosed.alreadyPaid, notClosed: pagesClosed.failed }
        : { checked: false }
      : undefined;
    // The ledger has it: that is what counts. The settings copy follows. If that copy cannot be saved, a confirmed
    // stop is still reported as confirmed; a lift is reported as failed so the owner presses it again.
    const next = { ...current, emergencyStop: stopping };
    const saved = stopping ? await saveCorridorPilot(store, next, now).catch(() => next) : await saveCorridorPilot(store, next, now);
    // What the dashboard shows straight away: stopped is never live; after a lift the pilot is live again only if
    // it is switched on.
    const live = liveWith(saved, central);
    const offersSwitchedOn = live && deps.offersLive ? await deps.offersLive() : false;
    return { status: 200, body: { ok: true, settings: saved, live, pilotLive: live, offersLive: offersSwitchedOn && live, central: centralOut(central, saved), ...(pagesOut ? { unpaidDiscountedPages: pagesOut } : {}) } };
  }

  if (request.method === "GET") {
    const offersSwitchedOn = deps.offersLive ? await deps.offersLive() : false;
    const central = await stop.read();
    return {
      status: 200,
      body: {
        ok: true,
        // The ledger's stop wins over the local copy, which can lag behind it at another location.
        settings: central?.stopped && !current.emergencyStop ? { ...current, emergencyStop: true } : current,
        central: centralOut(central, current),
        core: CORRIDOR_CORE,
        // Plain words for the dashboard: exactly what each side covers with every switch off.
        coverage: {
          belfastSide: ["Belfast International Airport", "George Best Belfast City Airport", ...GREATER_BELFAST_COVERS],
          dublinSide: ["Dublin Airport", "Dublin city (inside the M50, about 10 km from the centre)"],
          notIncluded: [...BELFAST_SIDE_EXCLUDES],
          townsPartlyCovered: current.towns.filter((t) => townCoverage(t).partlyCovered).map((t) => t.id),
          rules: ["One-way journeys only", "Standard saloon and estate only", "Smart Journey fares are worked out from the normal fare, holiday and event surcharges included; every minimum, the maximum discount and the minimum saving still apply"],
        },
        pilotLive: liveWith(current, central),
        // Customers see pilot offers only when this AND the existing Smart Journey offer switches are on.
        offersLive: offersSwitchedOn && liveWith(current, central),
      },
    };
  }
  if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  const body = (await request.json().catch(() => null)) as Partial<CorridorPilotSettings> | null;
  if (!body || typeof body !== "object") return { status: 400, body: { error: "Invalid JSON" } };
  // Turning the pilot on never lifts an emergency stop: that is a separate, deliberate step.
  const merged: CorridorPilotSettings = {
    ...current,
    ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    ...(body.area === "service" || body.area === "belfast_dublin" ? { area: body.area } : {}),
    ...(Array.isArray(body.towns)
      ? { towns: current.towns.map((t) => { const b = (body.towns as Array<{ id?: string; enabled?: boolean; radiusKm?: number }>).find((x) => x?.id === t.id); return b ? { ...t, enabled: b.enabled === true, ...(typeof b.radiusKm === "number" ? { radiusKm: b.radiusKm } : {}) } : t; }) }
      : {}),
    ...(typeof body.extraCostsGbp === "number" ? { extraCostsGbp: body.extraCostsGbp } : {}),
    ...(typeof body.shortNotice === "boolean" ? { shortNotice: body.shortNotice } : {}),
  };
  const saved = await saveCorridorPilot(store, merged, now);
  const central = await stop.read();
  return { status: 200, body: { ok: true, settings: central?.stopped && !saved.emergencyStop ? { ...saved, emergencyStop: true } : saved, central: centralOut(central, saved), pilotLive: liveWith(saved, central) } };
}
