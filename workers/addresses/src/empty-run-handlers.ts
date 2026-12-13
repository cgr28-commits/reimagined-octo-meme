/**
 * Empty Run discount — Worker side. Loads the owner switch and confirmed jobs,
 * then calls the pure engine in shared/empty-run-pricing.ts.
 * Fail-open: any error returns "no discount" so quotes and payments never break.
 *
 * Phase 0 safety fix: recheckEmptyRunPrice() confirms, just before a special price is shown
 * again or charged, that the empty journey behind it still exists. That check never fails
 * open: if it cannot run, the special price is not honoured until the quote is refreshed.
 */

import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { OPERATING_BASE } from "./operating-base";
import { loadOccupied } from "./smart-ops-handlers";
import { getSmartOpsState } from "./smart-ops-store";
import { getBookingSettings } from "./booking-settings-store";
import { evaluateSmartAvailability } from "../shared/smart-conflict";
import { addDaysYmd } from "../shared/upcoming-jobs";
import {
  EMPTY_RUN_CONFIG_KEY,
  DEFAULT_EMPTY_RUN_SETTINGS,
  evaluateEmptyRunDiscount,
  normalizeEmptyRunSettings,
  type EmptyRunDecision,
  type EmptyRunFare,
  type EmptyRunRequest,
  type EmptyRunSettings,
} from "../shared/empty-run-pricing";
import {
  emptyRunAmountsMatch,
  emptyRunSnapshotNormalFare,
  type EmptyRunPriceSnapshot,
  type EmptyRunRecheck,
} from "../shared/empty-run-record";

let cached: { at: number; settings: EmptyRunSettings } | null = null;
const CACHE_MS = 30_000;

/** Owner settings. A storage error is thrown, so it can never be read as "the discount is on". */
async function loadEmptyRunSettingsStrict(store: KVNamespace): Promise<EmptyRunSettings> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.settings;
  const raw = await store.get(EMPTY_RUN_CONFIG_KEY, "json");
  const settings = raw ? normalizeEmptyRunSettings(raw) : { ...DEFAULT_EMPTY_RUN_SETTINGS };
  cached = { at: Date.now(), settings };
  return settings;
}

/** Owner panel read: shows the defaults if storage cannot be read (never cached, never used to price). */
export async function loadEmptyRunSettings(store: KVNamespace): Promise<EmptyRunSettings> {
  try {
    return await loadEmptyRunSettingsStrict(store);
  } catch {
    return { ...DEFAULT_EMPTY_RUN_SETTINGS };
  }
}

/** Loads the live diary and runs the engine. Throws on storage errors; callers decide how to fail. */
async function evaluateEmptyRunNow(input: {
  store: KVNamespace;
  request: EmptyRunRequest;
  fare: EmptyRunFare;
  now?: Date;
  forceEnabled?: boolean;
  /** Read the owner switch straight from storage (payment-time checks). */
  freshSettings?: boolean;
}): Promise<EmptyRunDecision> {
  if (input.freshSettings) cached = null;
  const stored = await loadEmptyRunSettingsStrict(input.store);
  const settings = input.forceEnabled ? { ...stored, enabled: true } : stored;
  if (!settings.enabled) return { applied: false, reason: "EMPTY_RUN_DISABLED" };
  const { occupied } = await loadOccupied(input.store, {
    fromYmd: addDaysYmd(input.request.tripDate, -3),
    toYmd: addDaysYmd(input.request.tripDate, 3),
  });
  const [state, booking] = await Promise.all([
    getSmartOpsState(input.store),
    getBookingSettings(input.store),
  ]);
  // Only discount or suggest times the customer can actually book.
  const isTimeAvailable = (tripDate: string, tripTime: string) =>
    !state.config.flags.smartAvailability ||
    evaluateSmartAvailability({
      requested: {
        pickupLabel: input.request.pickupLabel,
        dropoffLabel: input.request.dropoffLabel,
        pickup: input.request.pickup ?? null,
        dropoff: input.request.dropoff ?? null,
        tripDate,
        tripTime,
        durationMinutes: input.request.durationMinutes,
        airportCode: input.request.airportCode ?? null,
        isFromAirport: Boolean(input.request.fromAirport),
        vehicle: input.request.vehicle ?? null,
      },
      occupied,
      rules: state.rules,
      exceptions: state.exceptions,
      legacyPeriods: booking.unavailablePeriods,
      config: state.config,
      searchAlternatives: false,
      now: input.now,
    }).available;
  return evaluateEmptyRunDiscount({
    request: input.request,
    fare: input.fare,
    occupied,
    base: OPERATING_BASE,
    settings,
    now: input.now,
    isTimeAvailable,
  });
}

export async function evaluateEmptyRunSafely(input: {
  store?: KVNamespace;
  request: EmptyRunRequest;
  fare: EmptyRunFare;
  now?: Date;
  /** Preview Worker only (EMPTY_RUN_PREVIEW_FORCE_ON). Never set on production. */
  forceEnabled?: boolean;
}): Promise<EmptyRunDecision | null> {
  try {
    if (!input.store || !input.request.tripDate) return null;
    const decision = await evaluateEmptyRunNow({ ...input, store: input.store });
    if (decision.reason === "EMPTY_RUN_DISABLED") return null;
    if (decision.applied || decision.offer) {
      console.log(`[empty-run] ${decision.reason} parent=${decision.parentJobId ?? ""}`);
    }
    return decision;
  } catch (error) {
    console.warn("[empty-run] evaluation failed; no discount", error);
    return null;
  }
}

/**
 * Re-check a quoted special price against the live diary before it is shown again or charged.
 *
 * valid      the same discount still applies to the same journey at the same amount.
 * ended      it does not: the booking that created the empty journey was cancelled or moved,
 *            the time is no longer free, the owner switched the discount off, or its amount
 *            changed. currentFare is the fare that applies now.
 * unverified the check could not run. Callers must not charge the special price on this.
 *
 * Read-only. It never changes a booking, a quote or a setting.
 */
export async function recheckEmptyRunPrice(input: {
  store?: KVNamespace;
  /** The journey as it was matched when the special price was quoted. */
  snapshot: EmptyRunPriceSnapshot;
  /** The pickup date and time being shown or paid for now. */
  tripDate: string;
  tripTime: string;
  /** A return booking never has an Empty Run price. */
  returnJourney?: boolean;
  now?: Date;
  /** Preview Worker only (EMPTY_RUN_PREVIEW_FORCE_ON). Never set on production. */
  forceEnabled?: boolean;
}): Promise<EmptyRunRecheck> {
  const { snapshot } = input;
  if (!input.store) return { status: "unverified", reason: "no_store" };
  if (!input.tripDate || !input.tripTime) return { status: "unverified", reason: "missing_time" };
  const normalFare = emptyRunSnapshotNormalFare(snapshot);
  try {
    const decision = await evaluateEmptyRunNow({
      store: input.store,
      now: input.now,
      forceEnabled: input.forceEnabled,
      freshSettings: true,
      request: {
        pickupLabel: snapshot.pickupLabel,
        dropoffLabel: snapshot.dropoffLabel,
        pickup: snapshot.pickup,
        dropoff: snapshot.dropoff,
        airportCode: snapshot.airportCode,
        fromAirport: snapshot.fromAirport,
        tripDate: input.tripDate,
        tripTime: input.tripTime,
        durationMinutes: snapshot.durationMinutes,
        returnJourney: input.returnJourney === true,
        vehicle: snapshot.vehicle,
      },
      fare: normalFare,
    });
    if (decision.applied && decision.fare) {
      const source = {
        ...(decision.parentJobId ? { sourceBookingId: decision.parentJobId } : {}),
        ...(decision.direction ? { direction: decision.direction } : {}),
      };
      if (emptyRunAmountsMatch(decision.fare.amountGbp, snapshot.discountedAmountGbp)) {
        return { status: "valid", ...source };
      }
      console.log(`[empty-run] recheck amount_changed parent=${decision.parentJobId ?? ""}`);
      return { status: "ended", reason: "amount_changed", currentFare: decision.fare, stillDiscounted: true, ...source };
    }
    console.log(`[empty-run] recheck ended reason=${decision.reason}`);
    return { status: "ended", reason: decision.reason, currentFare: normalFare, stillDiscounted: false };
  } catch (error) {
    console.warn("[empty-run] recheck failed; special price not honoured without a refresh", error);
    return { status: "unverified", reason: "check_failed" };
  }
}

export function isOwnerEmptyRunPath(pathname: string): boolean {
  return pathname === "/owner/smart-ops/empty-run" || pathname === "/api/owner/smart-ops/empty-run";
}

export async function handleOwnerEmptyRun(
  request: Request,
  env: DriverAuthEnv & { TRACKING_STORE: KVNamespace },
): Promise<{ ok: true; settings: EmptyRunSettings } | { error: string; status: number }> {
  if (!ownerAuthorized(request, env)) return { error: "Unauthorized", status: 401 };
  if (request.method === "GET") {
    cached = null;
    return { ok: true, settings: await loadEmptyRunSettings(env.TRACKING_STORE) };
  }
  if (request.method !== "POST") return { error: "Method not allowed", status: 405 };
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { error: "Invalid JSON", status: 400 };
  }
  const current = await loadEmptyRunSettings(env.TRACKING_STORE);
  const settings = normalizeEmptyRunSettings({
    ...current,
    ...(body && typeof body === "object" ? body : {}),
    updatedAt: new Date().toISOString(),
  });
  await env.TRACKING_STORE.put(EMPTY_RUN_CONFIG_KEY, JSON.stringify(settings));
  cached = { at: Date.now(), settings };
  return { ok: true, settings };
}

/** Preview Worker test switch. Production never sets this variable. */
export function emptyRunPreviewForced(env: unknown): boolean {
  return (env as { EMPTY_RUN_PREVIEW_FORCE_ON?: string } | undefined)?.EMPTY_RUN_PREVIEW_FORCE_ON === "true";
}
