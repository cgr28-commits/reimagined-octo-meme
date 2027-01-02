/**
 * Cloudflare Worker helper: resolve driving-route metrics the same way the
 * public site / Personal Quotes do (catalogue → place ID → geocode → OSRM).
 *
 * Commercial pricing uses road routing (OSRM) only — never haversine×1.48.
 * Payment must pass place IDs and must NOT trust browser lat/lng.
 */

import { addressFitsPlace } from "../shared/address-place-match";
import { geocodeAddress, rememberedPlace, resolveGooglePlaceLocation } from "../shared/google-places";
import { addressStatesGreatBritain, isOnIslandOfIreland } from "../shared/ireland-service-area";
import {
  isGetAddressPlaceId,
  resolveGetAddressDetails,
} from "../shared/getaddress";
import {
  isIdealPostcodesPlaceId,
  resolveIdealPostcodesDetails,
} from "../shared/ideal-postcodes";
import {
  resolveRoutePointWithPlaceId,
  resolveTripRouteMetricsForAddresses,
  resolveTripRouteMetricsOutcome,
  type RouteResolveFailureReason,
  type RouteResolveOutcome,
  type RoutePointSource,
  type TripRouteMetricsLike,
} from "../shared/route-metrics-resolver";
import { estimateTripRouteMetrics, fetchRoadTripRouteMetrics } from "../../../src/lib/trip-route";

/**
 * Isolated staging only. The staging Cloudflare account cannot reach the public road router
 * (the live Worker can), so Stage 2c's end-to-end test could not get a quote there. When the
 * staging config sets STAGING_ROUTE_FIXTURE = "1" AND the Worker holds a Stripe TEST key, a road
 * route that cannot be measured falls back to the straight-line estimate. Never active on the
 * live Worker: wrangler.toml never sets the flag (guarded by check-smart-journey-stage2c) and the
 * live Stripe key is not a test key.
 */
let stagingRouteFixture = false;
export function configureStagingRouteFixture(env: { STAGING_ROUTE_FIXTURE?: string; STRIPE_SECRET_KEY?: string } | undefined): void {
  stagingRouteFixture =
    env?.STAGING_ROUTE_FIXTURE === "1" && String(env?.STRIPE_SECRET_KEY ?? "").trim().startsWith("sk_test_");
}
export function stagingRouteFixtureOn(): boolean {
  return stagingRouteFixture;
}
export async function roadRouteMetrics(oLat: number, oLng: number, dLat: number, dLng: number) {
  const measured = await fetchRoadTripRouteMetrics(oLat, oLng, dLat, dLng);
  if (measured || !stagingRouteFixture) return measured;
  const estimate = estimateTripRouteMetrics(oLat, oLng, dLat, dLng);
  return estimate ? { ...estimate, source: "osrm" as const } : null;
}

export type WorkerRouteMetricsEnv = {
  googlePlacesApiKey?: string;
  getAddressApiKey?: string;
};

function buildPlaceIdResolver(env: WorkerRouteMetricsEnv) {
  const googleKey = env.googlePlacesApiKey?.trim() ?? "";
  const getAddressKey = env.getAddressApiKey?.trim() ?? "";

  return async (placeId: string, addressHint?: string) => {
    const id = placeId.trim();
    if (!id) {
      return { point: null as { lat: number; lng: number } | null };
    }

    // Ideal Postcodes: coords often embedded; A2A filter accepts NI + ROI.
    if (isIdealPostcodesPlaceId(id)) {
      try {
        const details = await resolveIdealPostcodesDetails(id, "A2A");
        if (
          details &&
          typeof details.lat === "number" &&
          typeof details.lng === "number" &&
          Number.isFinite(details.lat) &&
          Number.isFinite(details.lng)
        ) {
          return { point: { lat: details.lat, lng: details.lng } };
        }
        const hint = details?.formattedAddress || addressHint;
        if (hint && googleKey) {
          const coords = await geocodeAddress(googleKey, hint);
          if (coords) return { point: coords };
        }
        return { point: null };
      } catch {
        return { point: null, providerError: true };
      }
    }

    // GetAddress (legacy place IDs) — resolve with server key when present.
    if (isGetAddressPlaceId(id)) {
      if (!getAddressKey) {
        const hint = addressHint?.trim();
        if (hint && googleKey) {
          try {
            const coords = await geocodeAddress(googleKey, hint);
            if (coords) return { point: coords };
          } catch {
            return { point: null, providerError: true };
          }
        }
        return { point: null };
      }
      try {
        const details = await resolveGetAddressDetails(getAddressKey, id, "A2A");
        if (
          details &&
          typeof details.lat === "number" &&
          typeof details.lng === "number" &&
          Number.isFinite(details.lat) &&
          Number.isFinite(details.lng)
        ) {
          return { point: { lat: details.lat, lng: details.lng } };
        }
        const hint = details?.formattedAddress || addressHint;
        if (hint && googleKey) {
          const coords = await geocodeAddress(googleKey, hint);
          if (coords) return { point: coords };
        }
        return { point: null };
      } catch {
        return { point: null, providerError: true };
      }
    }

    // Google Place ID (ChIJ… / Places API resource name).
    if (!googleKey) {
      return { point: null, providerError: true };
    }
    const google = await resolveGooglePlaceLocation(googleKey, id);
    if (google.ok) {
      return {
        point: { lat: google.lat, lng: google.lng },
        address: google.address,
        ...(addressHint && !addressFitsPlace(addressHint, google.address) ? { addressMismatch: true } : {}),
      };
    }
    if (google.reason === "provider_error") {
      return { point: null, providerError: true };
    }
    return { point: null };
  };
}

/**
 * Where the server places one stop (#1462): its own lookup of the chosen place, never a position from the request.
 * No text search to fall back on, so a stop costs one place lookup at most.
 */
export async function resolveWorkerStopPoint(
  stop: { address: string; placeId: string },
  env: WorkerRouteMetricsEnv,
): Promise<{ ok: true; point: { lat: number; lng: number }; labels: string[] } | { ok: false; reason: "outside_service_area" | "address_mismatch" | "provider_unavailable" | "place_unresolved" }> {
  if (addressStatesGreatBritain(stop.address)) return { ok: false, reason: "outside_service_area" };
  const lookUp = buildPlaceIdResolver({ getAddressApiKey: env.getAddressApiKey, googlePlacesApiKey: env.googlePlacesApiKey });
  let ownAddress = "";
  const found = await resolveRoutePointWithPlaceId({
    address: stop.address,
    placeId: stop.placeId,
    trustClientCoordinates: false,
    geocode: async () => null,
    resolvePlaceId: async (placeId, hint) => {
      const place = await lookUp(placeId, hint);
      if ("address" in place && place.address) ownAddress = place.address;
      return place;
    },
  });
  if (!found.point) return { ok: false, reason: found.providerError ? "provider_unavailable" : "place_unresolved" };
  if (!isOnIslandOfIreland(found.point.lat, found.point.lng)) return { ok: false, reason: "outside_service_area" };
  if (found.addressMismatch) return { ok: false, reason: "address_mismatch" };
  // What the server itself knows this place as, whatever text came with it.
  return { ok: true, point: found.point, labels: [...new Set([ownAddress, ...(rememberedPlace(stop.placeId)?.labels ?? [])].filter(Boolean))] };
}

/** The two ends a route was measured between, and how the server came by each position. */
export type ResolvedRouteEnds = {
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  pickupSource: RoutePointSource | null;
  dropoffSource: RoutePointSource | null;
};

/**
 * Quote / saved-quote path: may use known client coords when present.
 * Prefer place IDs when supplied.
 */
export async function resolveWorkerTripRouteMetrics(options: {
  pickupAddress: string;
  dropoffAddress: string;
  pickupPlaceId?: string | null;
  dropoffPlaceId?: string | null;
  pickupLat?: number | null;
  pickupLng?: number | null;
  dropoffLat?: number | null;
  dropoffLng?: number | null;
  googlePlacesApiKey?: string;
  getAddressApiKey?: string;
  /** Default true for backwards-compatible quote handlers. */
  trustClientCoordinates?: boolean;
  /**
   * Told the two positions the route was measured between and how each was found, when the route was
   * measured the usual way. Changes nothing about the lookup or the route. A position may be one the
   * caller passed in, or that of a place id the caller supplied: `source` says which.
   */
  onResolvedEnds?: (ends: ResolvedRouteEnds) => void;
  /** Told why there is no route, so the caller can say so. */
  onFailure?: (reason: RouteResolveFailureReason) => void;
  /** See resolveTripRouteMetricsOutcome: never for an automatic price or a payment. */
  allowOutsideIreland?: boolean;
}): Promise<TripRouteMetricsLike | null> {
  const apiKey = options.googlePlacesApiKey?.trim() ?? "";
  const geocode = async (address: string) => {
    if (!apiKey) return null;
    return geocodeAddress(apiKey, address);
  };
  const resolvePlaceId = buildPlaceIdResolver({
    googlePlacesApiKey: options.googlePlacesApiKey,
    getAddressApiKey: options.getAddressApiKey,
  });
  const trustClient = options.trustClientCoordinates !== false;

  const outcome = await resolveTripRouteMetricsOutcome({
    pickupAddress: options.pickupAddress,
    dropoffAddress: options.dropoffAddress,
    pickupPlaceId: options.pickupPlaceId,
    dropoffPlaceId: options.dropoffPlaceId,
    trustClientCoordinates: trustClient,
    pickupLat: options.pickupLat,
    pickupLng: options.pickupLng,
    dropoffLat: options.dropoffLat,
    dropoffLng: options.dropoffLng,
    geocode,
    resolvePlaceId,
    fetchRouteMetrics: roadRouteMetrics,
    allowOutsideIreland: options.allowOutsideIreland,
  });

  if (outcome.ok) {
    if (options.onResolvedEnds && outcome.pickup && outcome.dropoff) {
      options.onResolvedEnds({
        pickup: outcome.pickup,
        dropoff: outcome.dropoff,
        pickupSource: outcome.pickupSource ?? null,
        dropoffSource: outcome.dropoffSource ?? null,
      });
    }
    return outcome.metrics;
  }

  options.onFailure?.(outcome.reason);
  // Outside the island is an answer, not a lookup that failed: never fall back to the unchecked path (#1451).
  if (outcome.reason === "outside_service_area" || outcome.reason === "address_mismatch") return null;

  // Legacy callers that only pass addresses (no place IDs) keep the old path
  // when the outcome-aware resolve failed solely because coords were absent —
  // still never invents metrics.
  if (
    !options.pickupPlaceId &&
    !options.dropoffPlaceId &&
    trustClient
  ) {
    return resolveTripRouteMetricsForAddresses(
      {
        address: options.pickupAddress,
        lat: options.pickupLat,
        lng: options.pickupLng,
      },
      {
        address: options.dropoffAddress,
        lat: options.dropoffLat,
        lng: options.dropoffLng,
      },
      {
        geocode,
        fetchRouteMetrics: roadRouteMetrics,
      },
    );
  }

  return null;
}

/**
 * SumUp payment path: never trust client lat/lng; require place IDs when available;
 * return a typed failure so the customer is not told to reselect on OSRM/Google blips.
 */
export async function resolveWorkerTripRouteMetricsForPayment(options: {
  pickupAddress: string;
  dropoffAddress: string;
  pickupPlaceId?: string | null;
  dropoffPlaceId?: string | null;
  googlePlacesApiKey?: string;
  getAddressApiKey?: string;
  /** See resolveTripRouteMetricsOutcome: only to measure a booking that is already confirmed. */
  allowOutsideIreland?: boolean;
}): Promise<RouteResolveOutcome> {
  const apiKey = options.googlePlacesApiKey?.trim() ?? "";
  const geocode = async (address: string) => {
    if (!apiKey) return null;
    try {
      return await geocodeAddress(apiKey, address);
    } catch {
      return null;
    }
  };

  return resolveTripRouteMetricsOutcome({
    pickupAddress: options.pickupAddress,
    dropoffAddress: options.dropoffAddress,
    pickupPlaceId: options.pickupPlaceId,
    dropoffPlaceId: options.dropoffPlaceId,
    trustClientCoordinates: false,
    geocode,
    resolvePlaceId: buildPlaceIdResolver({
      googlePlacesApiKey: options.googlePlacesApiKey,
      getAddressApiKey: options.getAddressApiKey,
    }),
    fetchRouteMetrics: roadRouteMetrics,
    allowOutsideIreland: options.allowOutsideIreland,
  });
}
