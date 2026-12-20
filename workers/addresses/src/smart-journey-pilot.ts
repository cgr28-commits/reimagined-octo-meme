/**
 * Belfast–Dublin Smart Journey pilot: owner settings, emergency stop and reporting (owner-only).
 *
 *   GET  /owner/smart-journey/pilot          settings, the areas, and whether offers could be live
 *   POST /owner/smart-journey/pilot          { enabled?, towns?: [{ id, enabled, radiusKm? }], extraCostsGbp? }
 *   POST /owner/smart-journey/pilot/stop     emergency stop (immediate; { resume: true } lifts it)
 *   GET  /owner/smart-journey/pilot/report   ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Nothing here makes an offer by itself: offers also need the existing Smart Journey switches (reservations
 * enforced, SMART_JOURNEY_OFFERS on this server, the owner's offers switch). The stop works at once whatever
 * those are, and unpaid pilot offers cannot be paid while it is on.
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

export const PILOT_KEY = "smart-journey:pilot:belfast-dublin:v1";
const EVENTS_PREFIX = "smart-journey:pilot:offer:";
/** An offer the server generated but did NOT return (its record was too slow): never counted, even if it lands late. */
const WITHDRAWN_PREFIX = "smart-journey:pilot:withdrawn:";
/** An offer the customer's screen actually showed (reported by the website with the signed offer token). */
const SHOWN_PREFIX = "smart-journey:pilot:shown:";
const EVENT_TTL = 400 * 86_400;

type Env = DriverAuthEnv & { TRACKING_STORE?: KVNamespace };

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
  direction: "southbound" | "northbound";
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
};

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
  byDirection: Record<"southbound" | "northbound", { offers: number; displayed: number; accepted: number }>;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

export async function pilotReport(store: KVNamespace, from: string, to: string): Promise<PilotReport> {
  const events: PilotOfferEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ prefix: EVENTS_PREFIX, cursor, limit: 1000 });
    for (const k of page.keys) {
      const day = k.name.slice(EVENTS_PREFIX.length, EVENTS_PREFIX.length + 10);
      if (day < from || day > to) continue;
      const e = (await store.get(k.name, "json").catch(() => null)) as PilotOfferEvent | null;
      if (e?.offerId) events.push(e);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  // Offers generated but not returned (their record was too slow and may have landed later) are never counted.
  const withdrawn = new Set(await keysFor(store, WITHDRAWN_PREFIX, from, to));
  const counted = events.filter((e) => !withdrawn.has(e.offerId));
  events.length = 0;
  events.push(...counted);
  const shown = new Set(await keysFor(store, SHOWN_PREFIX, from, to));
  const displayed = events.filter((e) => shown.has(e.offerId));
  const byOffer = new Map(events.map((e) => [e.offerId, e]));
  // Bookings on the offers' own trip dates (not a capped "upcoming" list, which a busy store can cut short).
  const bookings = [];
  for (const day of [...new Set(events.map((e) => e.pickupDate))].sort()) {
    bookings.push(...(await listPaidBookingsForTripRange(store, day, day, { limit: 400 }).catch(() => [])));
  }
  const accepted = bookings.filter((b) => {
    const sj = (b as { smartJourney?: { offerId?: string } }).smartJourney;
    const cancelled = b.status === "cancelled" || b.operationalStatus === "cancelled" || b.status === "refunded";
    return sj?.offerId && byOffer.has(sj.offerId) && !cancelled;
  });
  const acc = accepted.map((b) => byOffer.get((b as { smartJourney: { offerId: string } }).smartJourney.offerId)!);
  const dir = (d: "southbound" | "northbound") => ({ offers: events.filter((e) => e.direction === d).length, displayed: displayed.filter((e) => e.direction === d).length, accepted: acc.filter((e) => e.direction === d).length });
  return {
    from,
    to,
    offersGenerated: events.length,
    offersDisplayed: displayed.length,
    acceptedBookings: acc.length,
    acceptanceRatePercent: displayed.length ? Math.round((acc.length / displayed.length) * 100) : null,
    additionalRevenueGbp: r2(acc.reduce((s, e) => s + e.priceGbp, 0)),
    customerSavingsGbp: r2(acc.reduce((s, e) => s + e.savingGbp, 0)),
    extraMiles: Math.round(acc.reduce((s, e) => s + e.extraMiles, 0) * 10) / 10,
    emptyMilesSaved: Math.round(acc.reduce((s, e) => s + e.emptyMilesCovered, 0) * 10) / 10,
    estimatedContributionGbp: r2(acc.reduce((s, e) => s + e.contributionGbp, 0)),
    byDirection: { southbound: dir("southbound"), northbound: dir("northbound") },
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function handleOwnerCorridorPilot(
  request: Request,
  env: Env,
  path: "settings" | "stop" | "report",
  deps: { now?: () => Date; offersLive?: () => Promise<boolean> } = {},
): Promise<{ status: number; body: unknown }> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  const store = env.TRACKING_STORE;
  if (!store) return { status: 503, body: { error: "Storage unavailable" } };
  const now = (deps.now ?? (() => new Date()))();
  const current = await readCorridorPilot(store);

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
    const saved = await saveCorridorPilot(store, { ...current, emergencyStop: body.resume !== true }, now);
    return { status: 200, body: { ok: true, settings: saved, live: false } };
  }

  if (request.method === "GET") {
    const offersSwitchedOn = deps.offersLive ? await deps.offersLive() : false;
    return {
      status: 200,
      body: {
        ok: true,
        settings: current,
        core: CORRIDOR_CORE,
        // Plain words for the dashboard: exactly what each side covers with every switch off.
        coverage: {
          belfastSide: ["Belfast International Airport", "George Best Belfast City Airport", ...GREATER_BELFAST_COVERS],
          dublinSide: ["Dublin Airport", "Dublin city (inside the M50, about 10 km from the centre)"],
          notIncluded: [...BELFAST_SIDE_EXCLUDES],
          townsPartlyCovered: current.towns.filter((t) => townCoverage(t).partlyCovered).map((t) => t.id),
          rules: ["One-way journeys only", "Standard saloon and estate only", "Smart Journey fares are worked out from the normal fare, holiday and event surcharges included; every minimum, the maximum discount and the minimum saving still apply"],
        },
        pilotLive: corridorPilotLive(current),
        // Customers see pilot offers only when this AND the existing Smart Journey offer switches are on.
        offersLive: offersSwitchedOn && corridorPilotLive(current),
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
    ...(Array.isArray(body.towns)
      ? { towns: current.towns.map((t) => { const b = (body.towns as Array<{ id?: string; enabled?: boolean; radiusKm?: number }>).find((x) => x?.id === t.id); return b ? { ...t, enabled: b.enabled === true, ...(typeof b.radiusKm === "number" ? { radiusKm: b.radiusKm } : {}) } : t; }) }
      : {}),
    ...(typeof body.extraCostsGbp === "number" ? { extraCostsGbp: body.extraCostsGbp } : {}),
  };
  const saved = await saveCorridorPilot(store, merged, now);
  return { status: 200, body: { ok: true, settings: saved, pilotLive: corridorPilotLive(saved) } };
}
