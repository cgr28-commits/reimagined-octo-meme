/**
 * Storage for promotional offers (#1407, shared with #1398), in the Worker's D1 database.
 * Migration 0010_promotional_offers.sql. Every change of state is one conditional statement, so two
 * requests at the same moment can never both be given, or both spend, the same offer.
 */
import {
  parsePromotionalOfferSettings,
  PROMOTIONAL_OFFER_OFF,
  type PromotionalOfferAmounts,
  type PromotionalOfferChoices,
  type PromotionalOfferSettings,
} from "../shared/promotional-offer";
import type { PromoDb } from "./promo-store";

/** Rows changed by a run(): D1 reports meta.changes, node:sqlite reports changes. */
function changes(result: unknown): number {
  const r = result as { meta?: { changes?: number }; changes?: number } | null;
  return Number(r?.meta?.changes ?? r?.changes ?? 0);
}

/** Throws when the database can't be read: the caller decides, and every caller treats that as off. */
export async function readPromotionalOfferSettings(db: PromoDb): Promise<PromotionalOfferSettings> {
  const row = await db.prepare("SELECT json, updated_at FROM promotional_offer_settings WHERE id = 1").first<{ json: string; updated_at: string }>();
  if (!row) return { ...PROMOTIONAL_OFFER_OFF };
  try {
    return parsePromotionalOfferSettings({ ...JSON.parse(row.json), updatedAt: row.updated_at });
  } catch {
    return { ...PROMOTIONAL_OFFER_OFF };
  }
}

export async function savePromotionalOfferSettings(db: PromoDb, choices: PromotionalOfferChoices, now: Date): Promise<PromotionalOfferSettings> {
  await db
    .prepare(
      "INSERT INTO promotional_offer_settings (id, json, updated_at) VALUES (1, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
    )
    .bind(JSON.stringify(choices), now.toISOString())
    .run();
  return readPromotionalOfferSettings(db);
}

export type PromotionalOfferClaim = {
  id: string;
  source: "website" | "whatsapp";
  channel: "email" | "whatsapp";
  journeyKey: string;
  /** The same journey by position, when both ends have one. */
  placeKey: string | null;
  pickupDate: string;
  contactHash: string;
  amounts: PromotionalOfferAmounts;
  expiresAt: string;
};

/**
 * Reserve the one offer this journey may have. Refused when the journey has had one from either
 * channel (ended or not), or when the same contact had one in the last 24 hours or for the same day.
 */
export async function claimPromotionalOffer(db: PromoDb, claim: PromotionalOfferClaim, now: Date): Promise<"claimed" | "journey_used" | "contact_busy"> {
  const at = now.toISOString();
  try {
    const result = await db
      .prepare(
        "INSERT INTO promotional_offers (id, source, channel, journey_key, place_key, pickup_date, contact_hash, percent, original_pence, saving_pence, total_pence, issued_at, expires_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (" +
          "SELECT 1 FROM promotional_offers WHERE contact_hash = ? AND journey_key <> ? AND status <> 'withdrawn' AND (pickup_date = ? OR issued_at > ?))",
      )
      .bind(
        claim.id, claim.source, claim.channel, claim.journeyKey, claim.placeKey, claim.pickupDate, claim.contactHash,
        claim.amounts.percent, claim.amounts.originalPence, claim.amounts.savingPence, claim.amounts.totalPence,
        at, claim.expiresAt,
        claim.contactHash, claim.journeyKey, claim.pickupDate, new Date(now.getTime() - 86_400_000).toISOString(),
      )
      .run();
    return changes(result) === 1 ? "claimed" : "contact_busy";
  } catch (error) {
    if (/UNIQUE/i.test(error instanceof Error ? error.message : String(error))) return "journey_used";
    throw error;
  }
}

/** Has this journey or this customer already had an offer? Only so that none is promised: the claim itself decides. */
export async function promotionalOfferTaken(db: PromoDb, claim: Pick<PromotionalOfferClaim, "journeyKey" | "placeKey" | "pickupDate" | "contactHash">, now: Date): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS taken FROM promotional_offers WHERE status <> 'withdrawn' AND (journey_key = ? OR (place_key IS NOT NULL AND place_key = ?) " +
        "OR (contact_hash = ? AND (pickup_date = ? OR issued_at > ?))) LIMIT 1",
    )
    .bind(claim.journeyKey, claim.placeKey, claim.contactHash, claim.pickupDate, new Date(now.getTime() - 86_400_000).toISOString())
    .first<{ taken: number }>();
  return row != null;
}

/** The message was certainly not sent: the customer never had the offer and may ask again. */
export async function withdrawPromotionalOffer(db: PromoDb, id: string): Promise<boolean> {
  return changes(await db.prepare("UPDATE promotional_offers SET status = 'withdrawn' WHERE id = ? AND status = 'issued'").bind(id).run()) === 1;
}

export async function notePromotionalOfferDelivery(db: PromoDb, id: string, delivery: "accepted" | "uncertain"): Promise<void> {
  await db.prepare("UPDATE promotional_offers SET delivery = ? WHERE id = ?").bind(delivery, id).run();
}

export async function promotionalOfferContact(db: PromoDb, id: string): Promise<{ contactHash: string; status: string } | null> {
  const row = await db.prepare("SELECT contact_hash, status FROM promotional_offers WHERE id = ?").bind(id).first<{ contact_hash: string; status: string }>();
  return row ? { contactHash: row.contact_hash, status: row.status } : null;
}

/** How long an unfinished attempt to make a payment page may keep an offer from a second try. */
export const OFFER_CHECKOUT_ATTEMPT_MS = 2 * 60_000;

/** Hold the offer for one payment page. False when it has ended, been spent, or another page has it. */
export async function holdPromotionalOffer(db: PromoDb, input: { id: string; key: string; now: Date }): Promise<boolean> {
  const at = input.now.toISOString();
  const result = await db
    .prepare(
      "UPDATE promotional_offers SET status = 'checkout', checkout_key = ?, checkout_until = ? WHERE id = ? AND expires_at > ? " +
        "AND (status = 'issued' OR (status = 'checkout' AND checkout_until IS NOT NULL AND checkout_until <= ?))",
    )
    .bind(input.key, new Date(input.now.getTime() + OFFER_CHECKOUT_ATTEMPT_MS).toISOString(), input.id, at, at)
    .run();
  return changes(result) === 1;
}

/** The payment page (or the request the owner approves) exists: it keeps the offer for good. */
export async function attachPromotionalOffer(db: PromoDb, input: { id: string; key: string; toKey: string }): Promise<boolean> {
  const result = await db
    .prepare("UPDATE promotional_offers SET checkout_key = ?, checkout_until = NULL WHERE id = ? AND status = 'checkout' AND checkout_key = ?")
    .bind(input.toKey, input.id, input.key)
    .run();
  return changes(result) === 1;
}

/** No payment page was made after all. */
export async function releasePromotionalOffer(db: PromoDb, input: { id: string; key: string }): Promise<void> {
  await db
    .prepare("UPDATE promotional_offers SET status = 'issued', checkout_key = NULL, checkout_until = NULL WHERE id = ? AND status = 'checkout' AND checkout_key = ?")
    .bind(input.id, input.key)
    .run();
}

/** A booking was paid at the offer price. Always recorded; a second one is flagged, never overwritten. */
export async function redeemPromotionalOffer(db: PromoDb, input: { id: string; bookingReference: string; now: Date }): Promise<"redeemed" | "already" | "conflict" | "missing"> {
  const at = input.now.toISOString();
  const result = await db
    .prepare("UPDATE promotional_offers SET status = 'redeemed', redeemed_at = ?, booking_reference = ?, checkout_until = NULL WHERE id = ? AND status <> 'redeemed'")
    .bind(at, input.bookingReference, input.id)
    .run();
  if (changes(result) === 1) return "redeemed";
  const row = await db.prepare("SELECT booking_reference FROM promotional_offers WHERE id = ?").bind(input.id).first<{ booking_reference: string | null }>();
  if (!row) return "missing";
  if (row.booking_reference === input.bookingReference) return "already";
  await db.prepare("UPDATE promotional_offers SET conflict_at = ? WHERE id = ?").bind(at, input.id).run();
  return "conflict";
}

export type PromotionalOfferStats = { issued: number; delivered: number; booked: number; waiting: number; savingGbp: number; revenueGbp: number };

/** Counts and totals only, for one channel's offer. */
export async function promotionalOfferStats(db: PromoDb, now: Date, source: PromotionalOfferClaim["source"] = "website"): Promise<PromotionalOfferStats> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS issued, SUM(delivery = 'accepted') AS delivered, SUM(status = 'redeemed') AS booked, " +
        "SUM(status IN ('issued', 'checkout') AND expires_at > ?) AS waiting, " +
        "SUM(CASE WHEN status = 'redeemed' THEN saving_pence ELSE 0 END) AS saving, " +
        "SUM(CASE WHEN status = 'redeemed' THEN total_pence ELSE 0 END) AS revenue " +
        "FROM promotional_offers WHERE source = ? AND status <> 'withdrawn'",
    )
    .bind(now.toISOString(), source)
    .first<Record<string, number | null>>();
  const n = (key: string) => Number(row?.[key] ?? 0);
  return { issued: n("issued"), delivered: n("delivered"), booked: n("booked"), waiting: n("waiting"), savingGbp: n("saving") / 100, revenueGbp: n("revenue") / 100 };
}

/** Hourly: withdrawn rows go after a day, unused offers 90 days after they end and once the journey's day has passed (so waiting never earns a second), and a used one loses its hashes after a year. */
export async function runPromotionalOfferRetention(db: PromoDb, now: Date): Promise<void> {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  await db.prepare("DELETE FROM promotional_offers WHERE status = 'withdrawn' AND issued_at < ?").bind(ago(1)).run();
  // Never one whose payment page or request may still be open.
  await db.prepare("DELETE FROM promotional_offers WHERE status = 'issued' AND expires_at < ? AND pickup_date < ?").bind(ago(90), ago(1).slice(0, 10)).run();
  await db
    .prepare("UPDATE promotional_offers SET contact_hash = '', journey_key = 'past:' || id, place_key = NULL WHERE status = 'redeemed' AND redeemed_at < ? AND contact_hash <> ''")
    .bind(ago(365))
    .run();
}
