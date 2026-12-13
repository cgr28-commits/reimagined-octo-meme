/**
 * Empty Run discount: what is kept when a discounted price is quoted, held or paid
 * (Phase 0 safety fix, owner instruction 12 Dec 2026).
 *
 * Two shapes, both plain data:
 *
 * 1. EmptyRunPriceSnapshot travels with a quoted special price (inside the signed quote
 *    receipt, or on a stored quote link). It holds the customer's own journey and the standard
 *    fare, which is everything needed to check, just before payment, that the empty journey
 *    behind the special price still exists. It never holds the operating base, another
 *    customer's booking, or any running-cost figure.
 *
 * 2. EmptyRunBookingFields are stored on the paid booking so the owner can see which
 *    bookings used the discount, what they saved and which booking created the empty journey.
 *
 * Pure functions. No KV, no network. Nothing here changes a price.
 */

import type { EmptyRunFare } from "./empty-run-pricing";

export type EmptyRunPoint = { lat: number; lng: number };

export type EmptyRunPriceSnapshot = {
  /** Standard transfer total before the discount (what a fresh standard quote shows). */
  normalAmountGbp: number;
  normalJourneyFareGbp: number;
  normalSurchargeGbp: number;
  airportFixedCostsGbp: number;
  /** Discounted transfer total the discount engine gave when the price was quoted. */
  discountedAmountGbp: number;
  /** The customer's own journey exactly as it was matched (points null = matched by label). */
  pickupLabel: string;
  dropoffLabel: string;
  pickup: EmptyRunPoint | null;
  dropoff: EmptyRunPoint | null;
  airportCode: string | null;
  fromAirport: boolean;
  durationMinutes: number;
  vehicle: string | null;
};

function money(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function point(value: unknown): EmptyRunPoint | null {
  if (!value || typeof value !== "object") return null;
  const lat = Number((value as { lat?: unknown }).lat);
  const lng = Number((value as { lng?: unknown }).lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  // Kept exactly as used for the original match, so the re-check sees the same journey.
  return { lat, lng };
}

function finite(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

/**
 * Strict reader: anything incomplete or inconsistent is not a snapshot. Numbers are kept
 * exactly as stored (never re-rounded) so the re-check gives the engine the same inputs.
 */
export function normalizeEmptyRunPriceSnapshot(raw: unknown): EmptyRunPriceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const normalAmountGbp = finite(input.normalAmountGbp);
  const normalJourneyFareGbp = finite(input.normalJourneyFareGbp);
  const normalSurchargeGbp = finite(input.normalSurchargeGbp);
  const airportFixedCostsGbp = finite(input.airportFixedCostsGbp);
  const discountedAmountGbp = finite(input.discountedAmountGbp);
  const durationMinutes = finite(input.durationMinutes);
  if (
    normalAmountGbp == null ||
    normalJourneyFareGbp == null ||
    normalSurchargeGbp == null ||
    airportFixedCostsGbp == null ||
    discountedAmountGbp == null ||
    durationMinutes == null
  ) {
    return null;
  }
  if (normalAmountGbp < 1 || normalJourneyFareGbp <= 0 || normalSurchargeGbp < 0 || airportFixedCostsGbp < 0) return null;
  // A special price is always below the standard price.
  if (discountedAmountGbp < 1 || discountedAmountGbp >= normalAmountGbp) return null;
  if (durationMinutes <= 0) return null;
  if (typeof input.pickupLabel !== "string" || typeof input.dropoffLabel !== "string") return null;
  if (!input.pickupLabel.trim() || !input.dropoffLabel.trim()) return null;
  const airportCode = String(input.airportCode ?? "").trim().toUpperCase();
  const vehicle = typeof input.vehicle === "string" && input.vehicle.trim() ? input.vehicle : null;
  return {
    normalAmountGbp,
    normalJourneyFareGbp,
    normalSurchargeGbp,
    airportFixedCostsGbp,
    discountedAmountGbp,
    pickupLabel: input.pickupLabel,
    dropoffLabel: input.dropoffLabel,
    pickup: point(input.pickup),
    dropoff: point(input.dropoff),
    airportCode: airportCode || null,
    fromAirport: input.fromAirport === true,
    durationMinutes,
    vehicle,
  };
}

/** Build the snapshot at the moment the discount is applied to a quote. */
export function buildEmptyRunPriceSnapshot(input: {
  normalFare: {
    amountGbp: number;
    journeyFareGbp: number;
    airportFixedCostsGbp: number;
    nightWeekendSurchargeGbp: number;
  };
  discountedAmountGbp: number;
  pickupLabel: string;
  dropoffLabel: string;
  pickup?: EmptyRunPoint | null;
  dropoff?: EmptyRunPoint | null;
  airportCode?: string | null;
  fromAirport?: boolean | null;
  durationMinutes: number;
  vehicle?: string | null;
}): EmptyRunPriceSnapshot | null {
  return normalizeEmptyRunPriceSnapshot({
    normalAmountGbp: input.normalFare.amountGbp,
    normalJourneyFareGbp: input.normalFare.journeyFareGbp,
    normalSurchargeGbp: input.normalFare.nightWeekendSurchargeGbp,
    airportFixedCostsGbp: input.normalFare.airportFixedCostsGbp,
    discountedAmountGbp: input.discountedAmountGbp,
    pickupLabel: input.pickupLabel,
    dropoffLabel: input.dropoffLabel,
    pickup: input.pickup ?? null,
    dropoff: input.dropoff ?? null,
    airportCode: input.airportCode ?? null,
    fromAirport: input.fromAirport === true,
    durationMinutes: input.durationMinutes,
    vehicle: input.vehicle ?? null,
  });
}

/** The standard (undiscounted) fare held in a snapshot, in the discount engine's own shape. */
export function emptyRunSnapshotNormalFare(snapshot: EmptyRunPriceSnapshot): EmptyRunFare {
  return {
    amountGbp: snapshot.normalAmountGbp,
    journeyFareGbp: snapshot.normalJourneyFareGbp,
    airportFixedCostsGbp: snapshot.airportFixedCostsGbp,
    nightWeekendSurchargeGbp: snapshot.normalSurchargeGbp,
  };
}

export function emptyRunSnapshotSavingGbp(snapshot: EmptyRunPriceSnapshot): number {
  return Math.round((snapshot.normalAmountGbp - snapshot.discountedAmountGbp) * 100) / 100;
}

/** Amounts equal to the penny (special prices are whole pounds; tolerate 2p like checkout). */
export function emptyRunAmountsMatch(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(Math.round(a * 100) - Math.round(b * 100)) <= 2;
}

/** Result of re-checking a quoted special price just before it is shown again or charged. */
export type EmptyRunRecheck =
  | {
      status: "valid";
      /** Booking whose empty journey this fills, as found now. */
      sourceBookingId?: string;
      direction?: EmptyRunLegDirection;
    }
  /**
   * The empty journey has gone, the discount is switched off, or its amount changed.
   * currentFare is the transfer fare that applies now: the standard fare, or the discount at
   * its new amount (stillDiscounted) when the owner's discount settings changed.
   */
  | {
      status: "ended";
      reason: string;
      currentFare: EmptyRunFare;
      stillDiscounted: boolean;
      sourceBookingId?: string;
      direction?: EmptyRunLegDirection;
    }
  /** The check itself could not run. Never treated as valid. */
  | { status: "unverified"; reason: string };

/** to_parent = the empty drive out to a booking's pickup; from_parent = the empty drive home. */
export type EmptyRunLegDirection = "to_parent" | "from_parent";

function poundsLabel(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return `£${rounded.toFixed(rounded % 1 === 0 ? 0 : 2)}`;
}

/**
 * Shown when a special price can no longer be honoured before payment. Same shape as the
 * existing "price has been updated" message, with the reason first. The customer must review
 * the new price and agree again; nothing is charged until they do.
 */
export function emptyRunPriceEndedMessage(displayedGbp: number, currentGbp: number): string {
  return (
    `The special price for this time is no longer available. Your fare has changed from ${poundsLabel(displayedGbp)} ` +
    `to ${poundsLabel(currentGbp)}. Please review the updated price before continuing to payment.`
  );
}

/** How the discounted booking was made. */
export type EmptyRunBookingChannel = "website" | "quote_link" | "personal_quote";

export type EmptyRunBookingFields = {
  /** Amount taken off the standard transfer fare by the Empty Run discount. */
  emptyRunSavingGbp?: number;
  /** Standard transfer fare before the discount. */
  emptyRunNormalAmountGbp?: number;
  /** Booking (payment reference, with ":return" for a return leg) that created the empty journey. */
  emptyRunSourceBookingId?: string;
  emptyRunDirection?: EmptyRunLegDirection;
  emptyRunChannel?: EmptyRunBookingChannel;
  /** When the discount was confirmed at checkout (ISO). */
  emptyRunRecordedAt?: string;
};

/** Fields to store on a booking paid at an Empty Run price. Empty when there was no saving. */
export function buildEmptyRunBookingFields(input: {
  normalAmountGbp: number;
  discountedAmountGbp: number;
  sourceBookingId?: string | null;
  direction?: EmptyRunLegDirection | null;
  channel: EmptyRunBookingChannel;
  now?: Date;
}): EmptyRunBookingFields {
  const normal = money(input.normalAmountGbp);
  const discounted = money(input.discountedAmountGbp);
  if (normal == null || discounted == null) return {};
  const saving = Math.round((normal - discounted) * 100) / 100;
  if (!(saving > 0)) return {};
  const source = String(input.sourceBookingId ?? "").trim();
  return {
    emptyRunSavingGbp: saving,
    emptyRunNormalAmountGbp: normal,
    ...(source ? { emptyRunSourceBookingId: source.slice(0, 120) } : {}),
    ...(input.direction === "to_parent" || input.direction === "from_parent"
      ? { emptyRunDirection: input.direction }
      : {}),
    emptyRunChannel: input.channel,
    emptyRunRecordedAt: (input.now ?? new Date()).toISOString(),
  };
}

/** Validated read of the stored fields from any booking-like object (unknown fields ignored). */
export function readEmptyRunBookingFields(booking: unknown): EmptyRunBookingFields {
  if (!booking || typeof booking !== "object") return {};
  const input = booking as Record<string, unknown>;
  const saving = money(input.emptyRunSavingGbp);
  const normal = money(input.emptyRunNormalAmountGbp);
  if (saving == null || normal == null || !(saving > 0) || !(normal > saving)) return {};
  const source = typeof input.emptyRunSourceBookingId === "string" ? input.emptyRunSourceBookingId.trim() : "";
  const recordedAt = typeof input.emptyRunRecordedAt === "string" ? input.emptyRunRecordedAt.trim() : "";
  return {
    emptyRunSavingGbp: saving,
    emptyRunNormalAmountGbp: normal,
    ...(source ? { emptyRunSourceBookingId: source.slice(0, 120) } : {}),
    ...(input.emptyRunDirection === "to_parent" || input.emptyRunDirection === "from_parent"
      ? { emptyRunDirection: input.emptyRunDirection }
      : {}),
    ...(input.emptyRunChannel === "website" ||
    input.emptyRunChannel === "quote_link" ||
    input.emptyRunChannel === "personal_quote"
      ? { emptyRunChannel: input.emptyRunChannel }
      : {}),
    ...(recordedAt && Number.isFinite(Date.parse(recordedAt)) ? { emptyRunRecordedAt: recordedAt } : {}),
  };
}
