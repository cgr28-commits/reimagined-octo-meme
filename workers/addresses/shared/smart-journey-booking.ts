/**
 * Smart Journey Stage 2c: what a booking paid at a Smart Journey fare keeps. Set only by the
 * server from a verified offer; the agreed price stands even if the drive behind it later changes.
 */

export type SmartJourneyBookingFields = {
  offerId: string;
  priceGbp: number;
  normalFareGbp: number;
  savingGbp: number;
  /** The time the customer first asked for. */
  requestedTime: string;
  pickupDate: string;
  pickupTime: string;
  /** Airport collections: the meeting time after landing (the booked landing time is unchanged). */
  collectionTime?: string;
  driveKey: string;
};

const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null);
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const TIME = /^\d{2}:\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Validated copy (or nothing) for the paid booking record. */
export function readSmartJourneyFields(raw: unknown): { smartJourney?: SmartJourneyBookingFields } {
  const r = (raw && typeof raw === "object" ? (raw as { smartJourney?: unknown }).smartJourney : null) as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return {};
  const priceGbp = money(r.priceGbp);
  const normalFareGbp = money(r.normalFareGbp);
  const savingGbp = money(r.savingGbp);
  const offerId = text(r.offerId, 40);
  const driveKey = text(r.driveKey, 330);
  const requestedTime = text(r.requestedTime, 5);
  const pickupDate = text(r.pickupDate, 10);
  const pickupTime = text(r.pickupTime, 5);
  const collectionTime = text(r.collectionTime, 5);
  if (priceGbp === null || normalFareGbp === null || savingGbp === null || !offerId || !driveKey) return {};
  if (!requestedTime || !TIME.test(requestedTime) || !pickupTime || !TIME.test(pickupTime) || !pickupDate || !DATE.test(pickupDate)) return {};
  return {
    smartJourney: {
      offerId,
      priceGbp,
      normalFareGbp,
      savingGbp,
      requestedTime,
      pickupDate,
      pickupTime,
      ...(collectionTime && TIME.test(collectionTime) ? { collectionTime } : {}),
      driveKey,
    },
  };
}

/** Lines for the confirmation emails (customer and owner). Empty for other bookings. */
export function smartJourneyEmailLines(details: { smartJourney?: SmartJourneyBookingFields; tripTime?: string }, audience: "customer" | "owner"): string[] {
  const sj = details.smartJourney;
  if (!sj) return [];
  const gbp = (n: number) => `£${n.toFixed(2).replace(/\.00$/, "")}`;
  const lines = [`Smart Journey fare: ${gbp(sj.priceGbp)} (normal fare ${gbp(sj.normalFareGbp)}, you saved ${gbp(sj.savingGbp)})`];
  if (sj.collectionTime) {
    // Owner, 22 Dec 2026: never imply Meet & Greet (a paid upgrade, name board in arrivals) on a standard collection.
    const lands = sj.requestedTime || details.tripTime || "";
    lines.push(
      sj.collectionTime !== lands
        ? `Your flight lands at ${lands}. Airport collection time: ${sj.collectionTime}. We still track your flight.`
        : `Your flight lands at ${lands}. Up to 60 minutes' complimentary waiting from landing is included. We still track your flight.`,
    );
  }
  else if (sj.pickupTime !== sj.requestedTime) lines.push(`Pickup time agreed for this fare: ${sj.pickupTime} (you first asked for ${sj.requestedTime})`);
  if (audience === "owner") lines.push(`Smart Journey drive: ${sj.driveKey}`);
  return lines;
}
