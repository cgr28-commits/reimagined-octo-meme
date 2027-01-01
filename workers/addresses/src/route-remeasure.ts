/**
 * Journey times after an address change (owner decision, 16 Dec 2026).
 * When a booking's pickup or drop-off changes, its stored road time no longer describes the journey.
 * The route is measured again; if that fails, the old time is cleared rather than kept, so the
 * reservation uses a cautious estimate (and is flagged) instead of the previous route's time.
 * A date or time change alone keeps the stored road time.
 */
import { resolveWorkerTripRouteMetricsForPayment } from "./resolve-route-metrics";

export type RouteFields = {
  routeDurationMinutes?: number | null;
  /** Return route measured on its own (roads can differ in each direction). */
  returnRouteDurationMinutes?: number | null;
  routeDistanceKm?: number | null;
  journeyDuration?: string;
  journeyDistance?: string;
  pickupLat?: number | null;
  pickupLng?: number | null;
  dropoffLat?: number | null;
  dropoffLng?: number | null;
};

type Booking = { pickupLabel?: string | null; dropoffLabel?: string | null; pickupPlaceId?: string | null; dropoffPlaceId?: string | null; returnJourney?: boolean | null };

/** Road minutes of one leg, or null. Never throws. */
async function measureLeg(env: Env, measure: Measure, from: string, to: string, fromPlaceId: string | null, toPlaceId: string | null) {
  try {
    const outcome = await measure({ pickupAddress: from, dropoffAddress: to, pickupPlaceId: fromPlaceId, dropoffPlaceId: toPlaceId, googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY, getAddressApiKey: env.GETADDRESS_API_KEY, allowOutsideIreland: true });
    return outcome.ok && outcome.metrics.durationMinutes > 0 ? outcome : null;
  } catch {
    return null;
  }
}
type Env = { GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };
export type Measure = typeof resolveWorkerTripRouteMetricsForPayment;

/** Route fields to save with an edit, or {} when neither address changed. Never throws. */
export async function routeFieldsAfterAddressChange(
  env: Env,
  existing: Booking,
  changes: { pickupLabel?: string; dropoffLabel?: string },
  measure: Measure = resolveWorkerTripRouteMetricsForPayment,
): Promise<RouteFields> {
  const pickup = (changes.pickupLabel ?? existing.pickupLabel ?? "").trim();
  const dropoff = (changes.dropoffLabel ?? existing.dropoffLabel ?? "").trim();
  const pickupChanged = changes.pickupLabel !== undefined && pickup !== (existing.pickupLabel ?? "").trim();
  const dropoffChanged = changes.dropoffLabel !== undefined && dropoff !== (existing.dropoffLabel ?? "").trim();
  if (!pickupChanged && !dropoffChanged) return {};
  const cleared: RouteFields = {
    routeDurationMinutes: null,
    returnRouteDurationMinutes: null,
    routeDistanceKm: null,
    journeyDuration: "",
    journeyDistance: "",
    ...(pickupChanged ? { pickupLat: null, pickupLng: null } : {}),
    ...(dropoffChanged ? { dropoffLat: null, dropoffLng: null } : {}),
  };
  if (!pickup || !dropoff) return cleared;
  try {
    const outcome = await measure({
      pickupAddress: pickup,
      dropoffAddress: dropoff,
      // A changed address's old place id no longer applies.
      pickupPlaceId: pickupChanged ? null : existing.pickupPlaceId ?? null,
      dropoffPlaceId: dropoffChanged ? null : existing.dropoffPlaceId ?? null,
      googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
      getAddressApiKey: env.GETADDRESS_API_KEY,
      // An existing booking, not a price: measured wherever it goes (#1451).
      allowOutsideIreland: true,
    });
    if (!outcome.ok || !(outcome.metrics.durationMinutes > 0)) return cleared;
    const back = existing.returnJourney ? await measureLeg(env, measure, dropoff, pickup, null, null) : null;
    return {
      ...cleared,
      routeDurationMinutes: Math.round(outcome.metrics.durationMinutes * 10) / 10,
      ...(back ? { returnRouteDurationMinutes: Math.round(back.metrics.durationMinutes * 10) / 10 } : {}),
      routeDistanceKm: outcome.metrics.distanceKm,
      ...(outcome.pickup ? { pickupLat: outcome.pickup.lat, pickupLng: outcome.pickup.lng } : {}),
      ...(outcome.dropoff ? { dropoffLat: outcome.dropoff.lat, dropoffLng: outcome.dropoff.lng } : {}),
    };
  } catch {
    return cleared;
  }
}

/**
 * A return journey whose outbound road time is known but whose return was never measured: measure the
 * return leg on its own (reversed route), keeping the verified outbound untouched. {} if it can't be
 * measured (the return then stays flagged as an estimate). Never throws.
 */
export async function returnLegFieldsIfMissing(env: Env, booking: Booking & { returnRouteDurationMinutes?: number | null }, measure: Measure = resolveWorkerTripRouteMetricsForPayment): Promise<RouteFields> {
  if (!booking.returnJourney || Number(booking.returnRouteDurationMinutes) > 0) return {};
  const pickup = (booking.pickupLabel ?? "").trim();
  const dropoff = (booking.dropoffLabel ?? "").trim();
  if (!pickup || !dropoff) return {};
  const back = await measureLeg(env, measure, dropoff, pickup, booking.dropoffPlaceId ?? null, booking.pickupPlaceId ?? null);
  return back ? { returnRouteDurationMinutes: Math.round(back.metrics.durationMinutes * 10) / 10 } : {};
}

/** Road time for a booking saved without one (at payment). {} if it can't be measured. Never throws. */
export async function routeFieldsForUnmeasuredBooking(env: Env, booking: Booking, measure: Measure = resolveWorkerTripRouteMetricsForPayment): Promise<RouteFields> {
  const pickup = (booking.pickupLabel ?? "").trim();
  const dropoff = (booking.dropoffLabel ?? "").trim();
  if (!pickup || !dropoff) return {};
  try {
    const outcome = await measure({
      pickupAddress: pickup,
      dropoffAddress: dropoff,
      pickupPlaceId: booking.pickupPlaceId ?? null,
      dropoffPlaceId: booking.dropoffPlaceId ?? null,
      googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
      getAddressApiKey: env.GETADDRESS_API_KEY,
      // An existing booking, not a price: measured wherever it goes (#1451).
      allowOutsideIreland: true,
    });
    if (!outcome.ok || !(outcome.metrics.durationMinutes > 0)) return {};
    const back = booking.returnJourney ? await measureLeg(env, measure, dropoff, pickup, booking.dropoffPlaceId ?? null, booking.pickupPlaceId ?? null) : null;
    return {
      routeDurationMinutes: Math.round(outcome.metrics.durationMinutes * 10) / 10,
      ...(back ? { returnRouteDurationMinutes: Math.round(back.metrics.durationMinutes * 10) / 10 } : {}),
      routeDistanceKm: outcome.metrics.distanceKm,
      ...(outcome.pickup ? { pickupLat: outcome.pickup.lat, pickupLng: outcome.pickup.lng } : {}),
      ...(outcome.dropoff ? { dropoffLat: outcome.dropoff.lat, dropoffLng: outcome.dropoff.lng } : {}),
    };
  } catch {
    return {};
  }
}
