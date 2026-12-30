/**
 * The 10% price-objection offer, Worker side (#1398): the owner's switches, the ledger's client, the
 * eligibility check, the offered quotation and the figures for the owner.
 *
 *   GET  /owner/whatsapp-centre/price-offer   switches, readiness, recent changes and results
 *   POST /owner/whatsapp-centre/price-offer   save { settings: { whatsapp, quickReminder } }
 *
 * Owner key only (checked in index.ts). Saving never sends anything and never changes an offer
 * already sent. Settings that cannot be read count as off.
 */
import { applyBfsMinimumFare } from "../shared/bfs-minimum-fare";
import type { OwnerPricingSettings } from "../shared/owner-pricing-config";
import {
  PRICE_OFFER_MIN_VALID_MS,
  PRICE_OFFER_PERCENT,
  priceOfferFor,
  type PriceOfferAmounts,
  type PriceOfferRefusal,
} from "../shared/price-offer";
import { PRICE_OFFER_OFF, PRICE_OFFER_SETTINGS_KEY, parsePriceOfferSettings, type PriceOfferSettings } from "../shared/price-offer-settings";
import { formatQuickQuoteAmount, type QuickQuoteRecord } from "../shared/quick-quote";
import { sameCustomerPhone } from "../shared/whatsapp-pickup-info";
import { fareExplanationEligibility, type FareExplanationEligibility } from "./fare-explanation-eligibility";
import { listUpcomingPaidBookings } from "./paid-booking-store";
import { listRecentPendingCheckouts } from "./pending-checkout-store";
import type { PriceOfferJob } from "./price-offer-ledger";
import { priceOfferResults } from "./price-offer-results";
import { priceQuickQuoteForOffer } from "./quick-quote-handlers";
import { createQuickQuoteRecord } from "./quick-quote-store";

// ---------------------------------------------------------------------------
// The owner's switches
// ---------------------------------------------------------------------------

export const PRICE_OFFER_AUDIT_KEY = "price-offer:audit";

export async function readPriceOfferSettings(store: KVNamespace | undefined): Promise<PriceOfferSettings> {
  if (!store) return { ...PRICE_OFFER_OFF };
  try {
    return parsePriceOfferSettings(await store.get(PRICE_OFFER_SETTINGS_KEY, "json"));
  } catch {
    return { ...PRICE_OFFER_OFF };
  }
}

type AuditEntry = { at: string; change: string };
async function readAudit(store: KVNamespace): Promise<AuditEntry[]> {
  const raw = (await store.get(PRICE_OFFER_AUDIT_KEY, "json").catch(() => null)) as unknown;
  return Array.isArray(raw) ? (raw as AuditEntry[]).filter((e) => e && typeof e.at === "string" && typeof e.change === "string") : [];
}

const MODE_NAMES = { off: "Off", owner: "Owner only", on: "On" } as const;

export async function savePriceOfferSettings(store: KVNamespace, next: Record<string, unknown>, now = new Date()): Promise<{ settings: PriceOfferSettings; change: string }> {
  // Read strictly: if what is saved cannot be read, nothing is written over it.
  const before = parsePriceOfferSettings(await store.get(PRICE_OFFER_SETTINGS_KEY, "json"));
  const after = parsePriceOfferSettings({ ...next, updatedAt: now.toISOString() });
  const change = [
    before.whatsapp !== after.whatsapp ? `10% offer: ${MODE_NAMES[before.whatsapp]} → ${MODE_NAMES[after.whatsapp]}` : "",
    before.quickReminder !== after.quickReminder ? `Five-minute reminder: ${MODE_NAMES[before.quickReminder]} → ${MODE_NAMES[after.quickReminder]}` : "",
  ].filter(Boolean).join("; ");
  if (!change) return { settings: before, change: "No change" };
  await store.put(PRICE_OFFER_SETTINGS_KEY, JSON.stringify(after));
  await store.put(PRICE_OFFER_AUDIT_KEY, JSON.stringify([{ at: now.toISOString(), change }, ...(await readAudit(store))].slice(0, 50)));
  return { settings: after, change };
}

export async function handleOwnerPriceOffer(request: Request, env: { TRACKING_STORE?: KVNamespace; OWNER_APPROVAL_WHATSAPP?: string; WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace }): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const store = env.TRACKING_STORE;
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { settings?: Record<string, unknown> } | null;
    const s = body?.settings;
    if (!s || !["off", "owner", "on"].includes(String(s.whatsapp)) || !["off", "on"].includes(String(s.quickReminder))) {
      return Response.json({ error: "Choose a setting for the offer and the reminder" }, { status: 400, headers });
    }
    const saved = await savePriceOfferSettings(store, s).catch(() => null);
    if (!saved) return Response.json({ error: "The saved settings could not be reached. Check them before trying again." }, { status: 503, headers });
    return Response.json({ ok: true, settings: saved.settings, change: saved.change }, { headers });
  }
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  const [settings, audit, results] = await Promise.all([readPriceOfferSettings(store), readAudit(store), priceOfferResults(store).catch(() => null)]);
  return Response.json(
    { settings, ownerReady: Boolean(env.OWNER_APPROVAL_WHATSAPP?.trim()), runnerReady: Boolean(env.WHATSAPP_REPLY_RUNNER), audit: audit.slice(0, 20), results },
    { headers },
  );
}

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

type LedgerEnv = { WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace };

/** An opaque code for one contact: the number itself is never kept with a quotation. */
export async function priceOfferLedgerFor(phone: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`price-offer|${phone.replace(/\D/g, "")}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Null: the ledger could not be asked, so nothing may be assumed. */
export async function askPriceOfferLedger(env: LedgerEnv, ledger: string, path: "reserve" | "issue" | "release" | "checkout", body: Record<string, unknown>): Promise<{ outcome?: string; [key: string]: unknown } | null> {
  const ns = env.WHATSAPP_REPLY_RUNNER;
  if (!ns) return null;
  try {
    const stub = ns.get(ns.idFromName(`price-offer:${ledger}`));
    const res = await stub.fetch(`https://whatsapp-runner/offer/${path}`, { method: "POST", body: JSON.stringify(body) });
    return (await res.json().catch(() => null)) as { outcome?: string } | null;
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_ledger_error", path, error: err instanceof Error ? err.message : String(err) }));
    return null;
  }
}

export async function reservePriceOffer(env: LedgerEnv, job: PriceOfferJob, pickupDate: string): Promise<boolean> {
  return (await askPriceOfferLedger(env, job.ledger, "reserve", { quoteId: job.quoteId, pickupDate, job }))?.outcome === "reserved";
}

// ---------------------------------------------------------------------------
// Eligibility and the offered quotation
// ---------------------------------------------------------------------------

export type PriceOfferCheck =
  | { ok: true; amounts: PriceOfferAmounts; expiresAt: string }
  | { ok: false; reason: PriceOfferRefusal | "already_booked" | "checkout_started" | Extract<FareExplanationEligibility, { ok: false }>["reason"] };

/** The highest of the owner's own minimum fares that apply to this vehicle and airport. */
function minimumFareForOffer(pricing: OwnerPricingSettings, journey: QuickQuoteRecord["journey"]): number {
  const vehicle = String(journey.vehicleType ?? journey.vehicleChoice ?? "Saloon");
  const formula = pricing.saloonFormula?.enabled ? pricing.saloonFormula.minimumFareGbp : 0;
  const general = Math.max(pricing.saloon.minimumFareGbp, formula) + (/estate/i.test(vehicle) ? pricing.estate.upliftGbp : 0);
  return Math.max(general, applyBfsMinimumFare(0, vehicle, [journey.airportCode], pricing));
}

/**
 * May this quotation have the offer now? Asked when the customer objects and again just before it is
 * sent. The journey is priced again by the website's own calculator (nothing is stored), and the
 * availability checks are the payment step's own. Anything that can't be checked is a no.
 */
export async function checkPriceOffer(
  env: { TRACKING_STORE: KVNamespace } & Record<string, unknown>,
  record: QuickQuoteRecord,
  quoteBody: Record<string, unknown>,
  phone: string,
  now = new Date(Date.now()),
): Promise<PriceOfferCheck> {
  const store = env.TRACKING_STORE;
  try {
    // The rules that need no lookup first, so a journey that can never have the offer costs nothing.
    const parts = { outboundFixedGbp: 0, wholePoundTotal: true, travelToPickupInFare: false };
    const early = priceOfferFor(record, { calculatedFareGbp: record.calculatedAmount ?? NaN, specialPrice: false, fareParts: parts, minimumFareGbp: 0 }, now);
    if (!early.ok) return early;

    const day = record.journey.outboundDate;
    const [bookings, pages] = await Promise.all([
      listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 400, limit: 250 }),
      listRecentPendingCheckouts(store, { limit: 80 }),
    ]);
    if (bookings.some((b) => b.tripDate === day && sameCustomerPhone(b.mobileNumber, phone))) return { ok: false, reason: "already_booked" };
    if (pages.some((p) => p.quickQuoteId === record.id || (p.booking?.tripDate === day && sameCustomerPhone(p.booking?.mobileNumber, phone) && Date.parse(p.createdAt) >= Date.parse(record.createdAt)))) {
      return { ok: false, reason: "checkout_started" };
    }

    const fresh = await priceQuickQuoteForOffer(quoteBody, env as never);
    if (!fresh) return { ok: false, reason: "not_known" };
    const offer = priceOfferFor(record, { ...fresh, minimumFareGbp: minimumFareForOffer(fresh.ownerPricing, record.journey) }, now);
    if (!offer.ok) return offer;

    // Free now, and still bookable without the owner's approval when the offer runs out. Where the minimum
    // notice falls inside the half hour, the offer ends before it.
    for (let ends = Date.parse(offer.expiresAt); ends - now.getTime() >= PRICE_OFFER_MIN_VALID_MS; ends -= PRICE_OFFER_MIN_VALID_MS) {
      const at = await fareExplanationEligibility(env, store, record, new Date(ends - 1));
      if (!at.ok) continue;
      const today = await fareExplanationEligibility(env, store, record, now);
      return today.ok ? { ...offer, expiresAt: new Date(ends).toISOString() } : { ok: false, reason: today.reason };
    }
    return { ok: false, reason: "expiring" };
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_check_failed", error: err instanceof Error ? err.message : String(err) }));
    return { ok: false, reason: "not_known" };
  }
}

/**
 * The offered quotation: the same journey, vehicle, party, date and charges as the full-price one, with
 * the saving taken off. The full-price quotation is not touched.
 */
export async function createOfferedQuotation(store: KVNamespace, original: QuickQuoteRecord, offer: Extract<PriceOfferCheck, { ok: true }>, ledger: string): Promise<QuickQuoteRecord> {
  const { id: _id, createdAt: _createdAt, expiresAt: _expiresAt, status: _status, ...same } = original;
  const { amounts } = offer;
  const record = await createQuickQuoteRecord(store, {
    ...same,
    quotedAmount: amounts.offerGbp,
    quotedAmountLabel: formatQuickQuoteAmount(amounts.offerGbp),
    // A fixed amount: 10% of the vehicle fare only, so the charges in the fare are never discounted.
    discountType: "fixed",
    discountValue: amounts.savingGbp,
    discountAmount: amounts.savingGbp,
    ttlSeconds: Math.max(1, Math.floor((Date.parse(offer.expiresAt) - Date.now()) / 1000)),
    priceOffer: {
      channel: "whatsapp_price_objection",
      percent: PRICE_OFFER_PERCENT,
      originalQuoteId: original.id,
      originalAmount: amounts.originalGbp,
      originalAmountLabel: original.quotedAmountLabel,
      savingLabel: formatQuickQuoteAmount(amounts.savingGbp),
      ledger,
    },
  });
  return record;
}
