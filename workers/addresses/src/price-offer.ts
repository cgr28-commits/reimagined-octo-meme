/**
 * The WhatsApp and phone offer, Worker side (#1398, and with the quotation itself since #1458): the owner's
 * switches, what may have an offer, and issuing one. Olivia follows the WhatsApp switches (voice-offer.ts).
 * Offers are claimed, held for payment and marked as used by the same service and the same
 * table as the website's offer (#1407), so a journey or a customer can never be given two.
 *
 *   GET  /owner/whatsapp-centre/price-offer   switches, readiness, recent changes and results
 *   POST /owner/whatsapp-centre/price-offer   save { settings: { whatsapp, quickReminder } }
 *
 * Owner key only (checked in index.ts). Saving never sends anything and never changes an offer
 * already sent. Settings that cannot be read count as off.
 */
import { ownerSwitchCovers } from "../shared/fare-explanation-settings";
import { promoExcludedRanges } from "../shared/promo-code";
import { PRICE_OFFER_OFF, PRICE_OFFER_SETTINGS_KEY, parsePriceOfferSettings, type PriceOfferSettings } from "../shared/price-offer-settings";
import {
  isBelfastDublinOfferRoute,
  PROMOTIONAL_OFFER_MIN_MINUTES,
  promotionalOfferEnded,
  promotionalOfferExpiresAt,
  promotionalOfferFor,
  type PromotionalOfferAmounts,
  type PromotionalOfferPermission,
  type PromotionalOfferRefusal,
} from "../shared/promotional-offer";
import { formatQuickQuoteAmount, generateQuickQuoteId, quickQuoteCalculatedAmount, quickQuoteStandsAt, type QuickQuoteRecord } from "../shared/quick-quote";
import { matchServedAirportCode } from "../shared/served-airports";
import { sameCustomerPhone } from "../shared/whatsapp-pickup-info";
import { readBelfastDublinOfferSettings } from "./belfast-dublin-offer";
import { fareExplanationEligibility, type FareExplanationEligibility } from "./fare-explanation-eligibility";
import { listUpcomingPaidBookings } from "./paid-booking-store";
import { listRecentPendingCheckouts } from "./pending-checkout-store";
import { getPromoSettings, promoDb, type PromoEnv } from "./promo-store";
import { anyOffer, NO_OFFERS, offerDb, offerFareFloorGbp, promotionalOfferContactHash, promotionalOfferJourneyKeys, secretOf } from "./promotional-offer";
import {
  claimPromotionalOffer,
  movePromotionalOffer,
  notePromotionalOfferDelivery,
  ownLivePromotionalOffer,
  promotionalOfferContact,
  promotionalOfferStats,
  promotionalOfferTaken,
  readPromotionalOfferSettings,
  withdrawPromotionalOffer,
  type LivePromotionalOffer,
  type PromotionalOfferClaim,
} from "./promotional-offer-store";
import { priceQuickQuoteForOffer, type OfferPricing } from "./quick-quote-handlers";
import { saveQuickQuote } from "./quick-quote-store";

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

/** This channel's own counts and totals. Null: the shared offers table or its key isn't there, so no offer can be made. */
async function offerResults(env: PromoEnv) {
  const db = offerDb(env);
  return db ? promotionalOfferStats(db, new Date(Date.now()), "whatsapp").catch(() => null) : null;
}

export async function handleOwnerPriceOffer(request: Request, env: { TRACKING_STORE?: KVNamespace; OWNER_APPROVAL_WHATSAPP?: string; WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace } & PromoEnv): Promise<Response> {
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
  const [settings, audit, results] = await Promise.all([readPriceOfferSettings(store), readAudit(store), offerResults(env)]);
  return Response.json(
    { settings, ownerReady: Boolean(env.OWNER_APPROVAL_WHATSAPP?.trim()), serverReady: Boolean(env.WHATSAPP_REPLY_RUNNER) && results !== null, audit: audit.slice(0, 20), results },
    { headers },
  );
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

type OfferEnv = PromoEnv & { TRACKING_STORE: KVNamespace; OWNER_APPROVAL_WHATSAPP?: string };

/** What the owner has on for this customer on WhatsApp: the general 10% offer, and Belfast ⇄ Dublin's own. Neither turns the other on; the promotion's end stops both. */
export async function whatsAppOfferPermission(env: PromoEnv & { TRACKING_STORE?: KVNamespace; OWNER_APPROVAL_WHATSAPP?: string }, phone: string, now = new Date(Date.now())): Promise<PromotionalOfferPermission> {
  const [general, route] = await Promise.all([readPriceOfferSettings(env.TRACKING_STORE), readBelfastDublinOfferSettings(env.TRACKING_STORE)]);
  const covers = (mode: "off" | "owner" | "on") => ownerSwitchCovers(mode, phone, env.OWNER_APPROVAL_WHATSAPP);
  const permission = { general: covers(general.whatsapp), belfastDublinPercent: covers(route.whatsapp) ? route.percent : null };
  if (!anyOffer(permission)) return permission;
  // Can't be read: left as it is, because every offer reads the same settings again before it is made, and is refused then.
  const db = offerDb(env), settings = db ? await readPromotionalOfferSettings(db).catch(() => null) : null;
  return settings && promotionalOfferEnded(settings, now) ? NO_OFFERS : permission;
}
type Identity = Pick<PromotionalOfferClaim, "journeyKey" | "placeKey" | "pickupDate" | "contactHash">;

export type PriceOfferCheck =
  | {
      ok: true;
      amounts: PromotionalOfferAmounts;
      expiresAt: string;
      identity: Identity;
      /** Their own live offer for this journey, which this quotation takes over (#1458). */
      follows?: LivePromotionalOffer;
      /** Closer to pickup than this, the owner confirms first. */
      noticeHours: number;
      /** On the route with its own switch and percentage. */
      belfastDublin: boolean;
    }
  | {
      ok: false;
      reason: PromotionalOfferRefusal | "not_open" | "promotion_ended" | "price_changed" | "not_set_up" | "already_had_one" | "already_booked" | "checkout_started" | Extract<FareExplanationEligibility, { ok: false }>["reason"];
    };

/** They have a booking that day, or a payment page for this quotation or day since it was made. */
async function alreadyBooking(store: KVNamespace, record: QuickQuoteRecord, phone: string): Promise<"already_booked" | "checkout_started" | null> {
  const day = record.journey.outboundDate;
  const [bookings, pages] = await Promise.all([
    listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 400, limit: 250 }),
    listRecentPendingCheckouts(store, { limit: 80 }),
  ]);
  if (bookings.some((b) => b.tripDate === day && sameCustomerPhone(b.mobileNumber, phone))) return "already_booked";
  const paying = pages.some((p) => p.quickQuoteId === record.id || (p.booking?.tripDate === day && sameCustomerPhone(p.booking?.mobileNumber, phone) && Date.parse(p.createdAt) >= Date.parse(record.createdAt)));
  return paying ? "checkout_started" : null;
}

export type PriceOfferCheckOptions = {
  /** The price just worked out for this very quotation. Without it the journey is priced again. */
  pricing?: OfferPricing;
  /** Going with a new quotation: their own live offer for the same journey comes with them, to the same deadline. */
  withQuotation?: true;
};

/**
 * May this quotation have the offer now? Asked as it is made, when the customer objects, and again just before an
 * offer promised then is sent. The price is the website calculator's own (nothing is stored), the rules are
 * the website offer's own, and the availability checks are the payment step's. Any doubt is a no.
 * phone "": a caller whose number isn't known yet (voice-offer.ts checks the contact when the link is sent).
 */
export async function checkPriceOffer(
  env: OfferEnv,
  record: QuickQuoteRecord,
  quoteBody: Record<string, unknown>,
  phone: string,
  now = new Date(Date.now()),
  options: PriceOfferCheckOptions = {},
): Promise<PriceOfferCheck> {
  const store = env.TRACKING_STORE;
  const no = (reason: Extract<PriceOfferCheck, { ok: false }>["reason"]) => ({ ok: false as const, reason });
  try {
    const db = offerDb(env);
    if (!db) return no("not_set_up");
    const j = record.journey;
    // "open" only: once a payment page exists for the quotation, the customer is already paying.
    if (record.status !== "open" || !record.expiresAt || !quickQuoteStandsAt(record, now)) return no("not_open");
    // The common reasons first, so most objections cost no map lookup.
    if (j.returnJourney) return no("return");
    const alreadyDiscounted =
      (record.discountType ?? "none") !== "none" || Boolean(record.promotionalOffer || record.emptyRun || record.specialPriceEnded) || record.createdByOwner === true || record.pricingSource !== "website-pricing-engine";
    if (alreadyDiscounted) return no("discounted");
    const [settings, promo] = await Promise.all([readPromotionalOfferSettings(db), getPromoSettings(db)]);
    if (promotionalOfferEnded(settings, now)) return no("promotion_ended");

    const busy = phone ? await alreadyBooking(store, record, phone) : null;
    if (busy) return no(busy);

    const fresh = options.pricing ?? (await priceQuickQuoteForOffer(quoteBody, env as never));
    if (!fresh || typeof fresh.fixedChargesGbp !== "number") return no("unclear");
    const pence = (gbp: number) => Math.round(gbp * 100);
    const calculated = quickQuoteCalculatedAmount(record);
    // The price they were sent, exactly as the calculator gives it now, with only its airport access charge on top.
    if (pence(fresh.calculatedFareGbp) !== pence(calculated) || pence(record.quotedAmount) - pence(calculated) !== pence(j.expressDropOffFee ?? 0)) return no("price_changed");

    const fromAirport = j.fromAirport === true;
    const pickup = { label: j.pickupAddress, airportCode: fromAirport ? j.airportCode : null, ...fresh.ends.pickup };
    const dropoff = { label: j.dropoffAddress, airportCode: fromAirport ? null : j.airportCode, ...fresh.ends.dropoff };
    const vehicleType = String(j.vehicleType ?? j.vehicleChoice ?? "");
    const offer = promotionalOfferFor(
      {
        returnJourney: false,
        vehicleType,
        eventTransfer: Boolean(j.eventTransfer || j.eventName),
        alreadyDiscounted: fresh.specialPrice,
        heldAtMinimum: fresh.heldAtMinimum,
        pickupDate: j.outboundDate,
        excludedDates: promoExcludedRanges(promo),
        pickup,
        dropoff,
        routeKm: fresh.routeKm,
        totalGbp: record.quotedAmount,
        vehicleFareGbp: (pence(calculated) - pence(fresh.fixedChargesGbp)) / 100,
        fareFloorGbp: offerFareFloorGbp(fresh.ownerPricing, vehicleType, [j.airportCode, matchServedAirportCode(j.pickupAddress), matchServedAirportCode(j.dropoffAddress)], { airportCode: j.airportCode, fromAirport, ends: fresh.ends }),
      },
      settings,
      await whatsAppOfferPermission(env, phone, now),
    );
    if (!offer.ok) return no(offer.reason);

    const expiresAt = promotionalOfferExpiresAt({
      now, minutes: settings.minutes, fullPriceUntil: record.expiresAt,
      pickupDate: j.outboundDate, pickupTime: j.outboundTime, noticeHours: fresh.noticeHours,
    });
    if (!expiresAt) return no("no_time_left");
    // Open, free at that time, and paid straight away rather than a request the owner approves.
    const bookable = await fareExplanationEligibility(env, store, record, now);
    if (!bookable.ok) return no(bookable.reason);

    const secret = secretOf(env), date = j.outboundDate.trim();
    const keys = await promotionalOfferJourneyKeys({ pickup, dropoff, date }, secret);
    if (!keys) return no("address_unclear");
    const identity: Identity = {
      ...keys,
      pickupDate: date,
      contactHash: phone ? await promotionalOfferContactHash("whatsapp", `+${phone.replace(/\D/g, "")}`, secret) : "",
    };
    if (phone && !identity.contactHash) return no("unclear");
    const yes = { ok: true as const, amounts: offer.amounts, identity, noticeHours: fresh.noticeHours, belfastDublin: isBelfastDublinOfferRoute(pickup, dropoff) };
    if (!(await promotionalOfferTaken(db, identity, now))) return { ...yes, expiresAt };
    // The same customer, the same journey and an offer still running: a changed time or party keeps it, never longer.
    const follows = options.withQuotation && phone ? await ownLivePromotionalOffer(db, identity, now) : null;
    if (!follows) return no("already_had_one");
    const ends = follows.expiresAt < expiresAt ? follows.expiresAt : expiresAt;
    if (Date.parse(ends) - now.getTime() < PROMOTIONAL_OFFER_MIN_MINUTES * 60_000) return no("no_time_left");
    return { ...yes, expiresAt: ends, follows };
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_check_failed", error: err instanceof Error ? err.message : String(err) }));
    return no("not_known");
  }
}

// ---------------------------------------------------------------------------
// Issuing
// ---------------------------------------------------------------------------

/** The same quotation at the offer's price: a fixed saving off the vehicle fare, so the charges in the fare are never discounted. */
export function atOfferPrice<T extends QuickQuoteRecord>(full: T, amounts: PromotionalOfferAmounts): T {
  const total = amounts.totalPence / 100, saving = amounts.savingPence / 100;
  return { ...full, quotedAmount: total, quotedAmountLabel: formatQuickQuoteAmount(total), discountType: "fixed", discountValue: saving, discountAmount: saving };
}

/**
 * Claim the customer's one offer, then make its quotation: a copy of the full-price one with the saving
 * taken off and a shorter life. The full-price quotation is not touched. Null: another request, on
 * any channel, had it first, or it could not be claimed.
 */
export async function issueWhatsAppPriceOffer(
  env: OfferEnv,
  full: QuickQuoteRecord,
  offer: Pick<Extract<PriceOfferCheck, { ok: true }>, "amounts" | "expiresAt" | "identity" | "follows">,
  now: Date,
  channel: "whatsapp" | "email" = "whatsapp",
): Promise<QuickQuoteRecord | null> {
  const db = offerDb(env);
  if (!db) return null;
  const claimId = crypto.randomUUID();
  const { amounts, expiresAt, identity, follows } = offer;
  const claim = { id: claimId, source: "whatsapp" as const, channel, amounts, expiresAt, ...identity };
  try {
    if (!(follows ? await movePromotionalOffer(db, follows.id, claim, now) : (await claimPromotionalOffer(db, claim, now)) === "claimed")) return null;
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_not_claimed", error: err instanceof Error ? err.message : String(err) }));
    return null;
  }
  const { id: _id, createdAt: _createdAt, expiresAt: _expiresAt, status: _status, checkoutId: _c, checkoutReference: _r, paymentUrl: _p, ...same } = atOfferPrice(full, amounts);
  const quote: QuickQuoteRecord = {
    ...same,
    id: generateQuickQuoteId(),
    createdAt: now.toISOString(),
    // One deadline everywhere: the quotation ends at the very instant the claim does.
    expiresAt,
    status: "open",
    promotionalOffer: { claimId, source: "whatsapp", channel, amounts, fullPriceQuoteId: full.id },
  };
  try {
    await saveQuickQuote(env.TRACKING_STORE, quote);
    return quote;
  } catch {
    await closeClaim(db, claimId, follows, now);
    return null;
  }
}

/** Not sent after all. An offer that came from an earlier quotation goes back to it, so the link they already have works again. */
async function closeClaim(db: NonNullable<ReturnType<typeof offerDb>>, claimId: string, follows: LivePromotionalOffer | undefined, now: Date): Promise<void> {
  const back = follows ? await movePromotionalOffer(db, claimId, follows, now, { restore: true }).catch(() => false) : false;
  if (!back) await withdrawPromotionalOffer(db, claimId).catch(() => undefined);
}

/** Certainly not sent: withdrawn, which is what closes its link, and the customer may still have one. Otherwise it stands. */
export async function settleWhatsAppPriceOffer(env: OfferEnv, quote: QuickQuoteRecord, outcome: "accepted" | "uncertain" | "not_sent", follows?: LivePromotionalOffer): Promise<void> {
  const db = promoDb(env), id = quote.promotionalOffer?.claimId;
  if (!db || !id) return;
  if (outcome !== "not_sent") {
    await notePromotionalOfferDelivery(db, id, outcome).catch(() => undefined);
    return;
  }
  await closeClaim(db, id, follows, new Date(Date.now()));
  await saveQuickQuote(env.TRACKING_STORE, { ...quote, status: "cancelled" }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Told a price on the phone first, sent afterwards (voice-offer.ts)
// ---------------------------------------------------------------------------

/** What Get Quote worked out and the caller was told, kept with the call's quotation until they ask for the link. */
export type SpokenPriceOffer = { amounts: PromotionalOfferAmounts; journeyKey: string; placeKey: string | null; belfastDublin: boolean; noticeHours: number };

/**
 * The caller has asked for the link, and who it goes to is known. Everything that can have changed since the price was
 * told is checked again; the price itself is the one they heard. `follows`: this call's own offer, sent to a wrong
 * number or an address that has since been corrected.
 */
export async function issueSpokenPriceOffer(
  env: OfferEnv,
  full: QuickQuoteRecord,
  spoken: SpokenPriceOffer,
  to: { channel: "whatsapp" | "email"; contact: string; callerPhone: string; follows?: LivePromotionalOffer },
  now = new Date(Date.now()),
): Promise<{ ok: true; quote: QuickQuoteRecord; follows?: LivePromotionalOffer } | { ok: false; reason: string }> {
  const no = (reason: string) => ({ ok: false as const, reason });
  try {
    const db = offerDb(env), store = env.TRACKING_STORE;
    if (!db) return no("not_set_up");
    if (full.status !== "open" || !full.expiresAt || !quickQuoteStandsAt(full, now)) return no("not_open");
    const phone = to.channel === "whatsapp" ? to.contact : to.callerPhone;
    const permission = await whatsAppOfferPermission(env, to.callerPhone || phone, now);
    if (spoken.belfastDublin ? permission.belfastDublinPercent === null : !permission.general) return no("switched_off");
    const busy = phone ? await alreadyBooking(store, full, phone) : null;
    if (busy) return no(busy);
    const settings = await readPromotionalOfferSettings(db), j = full.journey;
    if (promotionalOfferEnded(settings, now)) return no("promotion_ended");
    const expiresAt = promotionalOfferExpiresAt({
      now, minutes: settings.minutes, fullPriceUntil: full.expiresAt, pickupDate: j.outboundDate, pickupTime: j.outboundTime, noticeHours: spoken.noticeHours,
    });
    if (!expiresAt) return no("no_time_left");
    const bookable = await fareExplanationEligibility(env, store, full, now);
    if (!bookable.ok) return no(bookable.reason);
    const contactHash = await promotionalOfferContactHash(to.channel, to.channel === "whatsapp" ? `+${to.contact.replace(/\D/g, "")}` : to.contact, secretOf(env));
    if (!contactHash) return no("unclear");
    const identity = { journeyKey: spoken.journeyKey, placeKey: spoken.placeKey, pickupDate: j.outboundDate.trim(), contactHash };
    // Theirs from this call, unless a newer quotation has taken it over since (the WhatsApp chat, or another call): then the one they
    // hold now for this journey. The latest request always has the working link, and there is only ever one.
    const held = to.follows ? await promotionalOfferContact(db, to.follows.id) : null;
    const follows = (held?.status === "issued" ? to.follows : null) ?? (await ownLivePromotionalOffer(db, identity, now)) ?? undefined;
    const quote = await issueWhatsAppPriceOffer(env, full, { amounts: spoken.amounts, expiresAt: follows && follows.expiresAt < expiresAt ? follows.expiresAt : expiresAt, identity, follows }, now, to.channel);
    return quote ? { ok: true, quote, follows } : no("already_had_one");
  } catch (err) {
    console.error(JSON.stringify({ event: "phone_offer_check_failed", error: err instanceof Error ? err.message : String(err) }));
    return no("not_known");
  }
}
