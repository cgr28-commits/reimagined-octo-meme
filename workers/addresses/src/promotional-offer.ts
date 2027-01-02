/**
 * The website's 10% saved-quote offer (issue #1407): what the quote page is told, issuing it, and the
 * checks at payment. The rules are in shared/promotional-offer.ts and the claims in
 * promotional-offer-store.ts, both written for the WhatsApp price-objection offer (#1398) to use too.
 *
 *   GET  /owner/saved-quote-offer   settings and totals (owner key)
 *   POST /owner/saved-quote-offer   save { settings: { website, minutes, minimumVehicleFareGbp, endsAt } }
 *
 * The offer is a second fixed-price quotation beside the ordinary one. It is paid through the same
 * booking page and payment step as every other quotation, so there is no second checkout and no fare,
 * minimum, availability or payment rule is changed. Anything that can't be checked means no offer.
 */
import {
  OFFER_ALREADY_USED_MESSAGE,
  OFFER_CHECK_FAILED_MESSAGE,
  OFFER_CONTACT_BUSY_MESSAGE,
  OFFER_CONTACT_MESSAGE,
  OFFER_ENDED_MESSAGE,
  OFFER_IN_USE_MESSAGE,
  OFFER_NO_WHATSAPP_MESSAGE,
  OFFER_PRICE_CHANGED_MESSAGE,
  OFFER_UNAVAILABLE_MESSAGE,
  promotionalOfferEnd,
  promotionalOfferEnded,
  promotionalOfferExpiresAt,
  promotionalOfferMinutesFor,
  promotionalOfferFor,
  readPromotionalOfferChoices,
  type BookingPromotionalOffer,
  type PromotionalOfferPermission,
  type PromotionalOfferSettings,
  type WebsiteQuoteOffer,
} from "../shared/promotional-offer";
import { destinationEligibleForStandardAirportPickup } from "../shared/airport-pickup-service-area";
import { applyBfsMinimumFare } from "../shared/bfs-minimum-fare";
import { resolveCityCentreSaloonFareGbp } from "../shared/city-centre-fare";
import type { OwnerPricingSettings } from "../shared/owner-pricing-config";
import { canonicalPromoEmail } from "../shared/promo-code";
import { buildQuickQuoteCustomerUrl, formatQuickQuoteAmount, generateQuickQuoteId, quickQuoteStandsAt, type QuickQuoteRecord } from "../shared/quick-quote";
import type { SavedQuoteJourneySnapshot, SavedQuotePromotionalOffer } from "../shared/saved-quote";
import { matchServedAirportCode } from "../shared/served-airports";
import { fareExplanationEligibility } from "./fare-explanation-eligibility";
import { promoExcludedRanges } from "../shared/promo-code";
import { readBelfastDublinOfferSettings } from "./belfast-dublin-offer";
import { getPromoSettings, promoDb, sha256Hex, type PromoDb, type PromoEnv } from "./promo-store";
import {
  attachPromotionalOffer,
  claimPromotionalOffer,
  holdPromotionalOffer,
  notePromotionalOfferDelivery,
  promotionalOfferContact,
  promotionalOfferStats,
  readPromotionalOfferSettings,
  redeemPromotionalOffer,
  releasePromotionalOffer,
  savePromotionalOfferSettings,
  withdrawPromotionalOffer,
} from "./promotional-offer-store";
import { getQuickQuote, saveQuickQuote } from "./quick-quote-store";
import { standardWebsitePayable, type WebsiteQuoteFacts } from "./website-fare-comparison";
import { quoteOfferWhatsAppReady, whatsAppRecipient, type WhatsAppTemplateEnv } from "./whatsapp-templates";

type OfferEnv = PromoEnv & { SAVED_QUOTE_OFFER_HASH_SECRET?: string; TRACKING_STORE?: KVNamespace; SITE_ORIGIN?: string };

/**
 * The highest of the owner's minimum vehicle fares for this vehicle and these airports. An Estate's includes its uplift.
 *
 * None for a journey at his own Belfast city centre price (owner, 31 Dec 2026: "I want to allow them to get the 10% off").
 * That price already stands in place of the minimums, so they would refuse the offer on it every time. It is found
 * exactly as the calculator finds it, by where the server placed the two ends, never by typed words.
 */
export function offerFareFloorGbp(
  pricing: OwnerPricingSettings,
  vehicleType: string,
  airportCodes: readonly (string | null | undefined)[],
  trip?: { airportCode?: string | null; fromAirport?: boolean; ends: { pickup: { lat: number; lng: number } | null; dropoff: { lat: number; lng: number } | null } },
): number {
  if (trip && resolveCityCentreSaloonFareGbp({ settings: pricing, vehicle: vehicleType, airportCode: trip.airportCode, fromAirport: trip.fromAirport, ...trip.ends }) !== null) return 0;
  const saloon = pricing.saloonFormula?.enabled ? pricing.saloonFormula.minimumFareGbp : pricing.saloon.minimumFareGbp;
  const general = saloon + (/estate/i.test(vehicleType) ? pricing.estate.upliftGbp : 0);
  return Math.max(general, applyBfsMinimumFare(0, vehicleType, airportCodes, pricing));
}

/** The database, and only with the key that keeps contacts and journeys unreadable in it. Without that there is no offer. */
export function offerDb(env: OfferEnv): PromoDb | null {
  return secretOf(env) ? promoDb(env) : null;
}

/** The road distance behind a price this server worked out, or null. */
export function quoteRouteKm(quote: object): number | null {
  const km = (quote as { diagnostics?: { distanceKm?: unknown } }).diagnostics?.distanceKm;
  return typeof km === "number" && Number.isFinite(km) && km > 0 ? km : null;
}

/** What a channel may offer once the whole promotion has ended: nothing, on any route. */
export const NO_OFFERS: PromotionalOfferPermission = { general: false, belfastDublinPercent: null };

/** What the owner has on for the website: the general 10% offer, and Belfast ⇄ Dublin's own. Neither turns the other on; the promotion's end stops both. */
async function websitePermission(env: OfferEnv, settings: PromotionalOfferSettings, now: Date): Promise<PromotionalOfferPermission> {
  if (promotionalOfferEnded(settings, now)) return NO_OFFERS;
  const route = await readBelfastDublinOfferSettings(env.TRACKING_STORE);
  return { general: settings.website === "on", belfastDublinPercent: route.website === "on" ? route.percent : null };
}
export const anyOffer = (permission: PromotionalOfferPermission): boolean => permission.general || permission.belfastDublinPercent !== null;

/**
 * The vehicle fare the 10% is taken off: the price payable less the airport charges and tolls in it. The quote page and
 * the claim both use this, after any rounding to whole pounds, so the offer shown is the offer given to the penny.
 */
export function offerVehicleFareGbp(totalGbp: number, chargesGbp: readonly (number | null | undefined)[]): number {
  return Math.round((totalGbp - chargesGbp.reduce<number>((sum, charge) => sum + (charge ?? 0), 0)) * 100) / 100;
}

/** For the quote page, beside an ordinary price the server has just routed and signed. Null on any doubt. */
export async function websiteQuoteOffer(
  env: OfferEnv,
  facts: Pick<WebsiteQuoteFacts, "pricing" | "quote" | "journey" | "airports"> & {
    ends: { pickup: { lat: number; lng: number } | null; dropoff: { lat: number; lng: number } | null };
    noticeHours: number;
    now?: Date;
  },
): Promise<WebsiteQuoteOffer | null> {
  const db = offerDb(env);
  if (!db) return null;
  try {
    const { quote, journey, airports, pricing, ends } = facts;
    // The cheap reasons first: most quotes then cost no read at all.
    if (journey.returnJourney) return null;
    // The claim places an airport pickup's destination by its written address alone, never by the browser's position
    // (#1438). When the words don't show it is in the area, a claim would be refused, so the offer isn't shown.
    if (!airports.isAirportToAirport && airports.fromAirport &&
      !destinationEligibleForStandardAirportPickup({ airportCode: airports.airportCode, addressText: journey.dropoffAddress })) return null;
    const settings = await readPromotionalOfferSettings(db);
    const now = facts.now ?? new Date(Date.now());
    const permission = await websitePermission(env, settings, now);
    if (!anyOffer(permission)) return null;
    const { access, breakdown } = standardWebsitePayable(facts);
    const offer = promotionalOfferFor(
      {
        returnJourney: journey.returnJourney,
        vehicleType: quote.vehicleType,
        alreadyDiscounted: breakdown.totalPromotionalSavingGbp > 0,
        heldAtMinimum: quote.preserveBfsMinimumPence === true,
        pickupDate: journey.outboundDate,
        excludedDates: promoExcludedRanges(await getPromoSettings(db)),
        pickup: { label: journey.pickupAddress, airportCode: airports.pickupAirportCode ?? (airports.fromAirport ? airports.airportCode : null), ...ends.pickup },
        dropoff: { label: journey.dropoffAddress, airportCode: airports.dropoffAirportCode ?? (airports.fromAirport ? null : airports.airportCode), ...ends.dropoff },
        routeKm: quoteRouteKm(quote),
        totalGbp: breakdown.finalAmountPayableGbp,
        vehicleFareGbp: offerVehicleFareGbp(breakdown.finalAmountPayableGbp, [quote.airportFixedCostsGbp, access.airportAccessChargeGbp, quote.dublinTollsGbp]),
        fareFloorGbp: offerFareFloorGbp(pricing, quote.vehicleType, [airports.airportCode, airports.pickupAirportCode, airports.dropoffAirportCode], { airportCode: airports.airportCode, fromAirport: airports.fromAirport, ends }),
      },
      settings,
      permission,
    );
    if (!offer.ok) return null;
    // Not shown when there wouldn't be time to use it.
    if (!promotionalOfferExpiresAt({
      now, minutes: settings.minutes, fullPriceUntil: new Date(now.getTime() + 86_400_000).toISOString(),
      pickupDate: journey.outboundDate, pickupTime: journey.outboundTime, noticeHours: facts.noticeHours,
    })) return null;
    // The length said on the quote screen is the one this journey would really get.
    const minutes = promotionalOfferMinutesFor({ now, minutes: settings.minutes, pickupDate: journey.outboundDate, pickupTime: journey.outboundTime });
    return { ...offer.amounts, minutes, whatsapp: await quoteOfferWhatsAppReady(env as WhatsAppTemplateEnv), ...(settings.endsAt ? { promotionEndsAt: settings.endsAt } : {}) };
  } catch (error) {
    // Before migration 0010, or while the database can't be read, there is no offer.
    console.warn("[promotional-offer] not shown", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * The same journey, whichever channel asked and however the address was written: both exact addresses and the
 * day. Not the time, vehicle or passengers, so changing one of those never earns a second offer.
 * `journeyKey` is by postcode and door, `placeKey` by position and door, for an address written without its
 * postcode. Null: an end isn't precise enough, and there is no offer (see promotionalOfferEnd).
 */
export async function promotionalOfferJourneyKeys(
  input: { pickup: Parameters<typeof promotionalOfferEnd>[0]; dropoff: Parameters<typeof promotionalOfferEnd>[0]; date: string },
  secret: string,
): Promise<{ journeyKey: string; placeKey: string | null } | null> {
  const from = promotionalOfferEnd(input.pickup), to = promotionalOfferEnd(input.dropoff), date = input.date.trim();
  if (!from || !to) return null;
  return {
    journeyKey: await sha256Hex(`offer-journey:${secret}:${from.written}>${to.written}@${date}`),
    placeKey: from.placed && to.placed ? await sha256Hex(`offer-place:${secret}:${from.placed}>${to.placed}@${date}`) : null,
  };
}
export async function promotionalOfferContactHash(channel: "email" | "whatsapp", contact: string, secret: string): Promise<string> {
  const value = channel === "email" ? canonicalPromoEmail(contact) : whatsAppRecipient(contact);
  return value ? sha256Hex(`offer-contact:${secret}:${channel}:${value}`) : "";
}
/**
 * The offer's own key, for both channels: with it the contacts and journeys in the table can't be worked back to a
 * person. Used for nothing else, and never swapped for the promo code or quote receipt key: a missing or short key
 * means no offer. Keep it for good. If it ever has to change, switch the offers off, wait 24 hours for open ones
 * to end, change it, then switch them on: offers sent before are no longer recognised, so a journey or customer
 * from before could be offered once more. Bookings already paid keep their own note of the offer.
 */
const OFFER_KEY_MIN_LENGTH = 32;
export const secretOf = (env: OfferEnv) => {
  const key = env.SAVED_QUOTE_OFFER_HASH_SECRET?.trim() ?? "";
  return key.length >= OFFER_KEY_MIN_LENGTH ? key : "";
};

export type IssuedWebsiteOffer = {
  claimId: string;
  quote: QuickQuoteRecord;
  saved: SavedQuotePromotionalOffer;
};
export type OfferIssueRefusal = { ok: false; status: number; code: "offer_unavailable" | "offer_used" | "offer_price_changed" | "offer_check_failed"; message: string; reason: string };
const refuse = (code: OfferIssueRefusal["code"], message: string, reason: string, status = 409): OfferIssueRefusal => ({ ok: false, status, code, message, reason });

/** Is the switch on? Asked before anything is priced or stored, so a stale page costs nothing. */
export async function websiteOfferOpen(env: OfferEnv, channel: "email" | "whatsapp"): Promise<true | OfferIssueRefusal> {
  const db = offerDb(env);
  if (!db) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "no_database");
  try {
    const settings = await readPromotionalOfferSettings(db), now = new Date(Date.now());
    if (!anyOffer(await websitePermission(env, settings, now))) return promotionalOfferEnded(settings, now) ? refuse("offer_unavailable", OFFER_ENDED_MESSAGE, "promotion_ended") : refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "switched_off");
    if (channel === "whatsapp" && !(await quoteOfferWhatsAppReady(env as WhatsAppTemplateEnv))) return refuse("offer_unavailable", OFFER_NO_WHATSAPP_MESSAGE, "no_approved_message");
    return true;
  } catch (error) {
    // Before migration 0010 the offer doesn't exist yet, which is simply "off".
    if (/no such table/i.test(error instanceof Error ? error.message : "")) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "not_set_up");
    return refuse("offer_check_failed", OFFER_CHECK_FAILED_MESSAGE, "settings_unread", 503);
  }
}

/**
 * Issue the offer for a quote being saved. `fullPriceQuoteId` is the ordinary fixed-price quotation
 * just made for the same journey: it is left exactly as it is, and the offer is a copy of it with
 * the saving taken off and a shorter life. Everything is checked again here; the page only says what
 * price it was showing.
 */
export async function issueWebsiteOffer(
  env: OfferEnv & { TRACKING_STORE: KVNamespace },
  input: {
    journey: SavedQuoteJourneySnapshot;
    /** Where the server placed the two ends. The positions in `journey` are the browser's, so they decide nothing here. */
    ends: { pickup: { lat: number; lng: number } | null; dropoff: { lat: number; lng: number } | null };
    /** The passenger's journey by road, as this server measured it for this price. */
    routeKm: number | null;
    vehicleFareGbp: number;
    totalGbp: number;
    heldAtMinimum: boolean;
    pricing: OwnerPricingSettings;
    fullPriceQuoteId: string | undefined;
    channel: "email" | "whatsapp";
    contact: string;
    shownTotalPence: unknown;
    noticeHours: number;
    now: Date;
  },
): Promise<{ ok: true; offer: IssuedWebsiteOffer } | OfferIssueRefusal> {
  const db = offerDb(env);
  if (!db) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "no_database");
  try {
    const settings = await readPromotionalOfferSettings(db);
    const permission = await websitePermission(env, settings, input.now);
    if (promotionalOfferEnded(settings, input.now)) return refuse("offer_unavailable", OFFER_ENDED_MESSAGE, "promotion_ended");
    if (!anyOffer(permission)) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "switched_off");
    const { journey, now } = input;
    const full = input.fullPriceQuoteId ? await getQuickQuote(env.TRACKING_STORE, input.fullPriceQuoteId) : null;
    if (!full?.expiresAt) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "no_fixed_price");
    const fromAirport = full.journey.fromAirport === true;
    const decided = promotionalOfferFor(
      {
        returnJourney: Boolean(journey.returnJourney) || full.journey.returnJourney,
        vehicleType: String(full.journey.vehicleType ?? ""),
        eventTransfer: Boolean(journey.eventTransfer || full.journey.eventTransfer || full.journey.eventName),
        alreadyDiscounted: (full.discountType ?? "none") !== "none" || full.emptyRun != null || full.createdByOwner === true || full.pricingSource !== "website-pricing-engine",
        heldAtMinimum: input.heldAtMinimum,
        pickupDate: full.journey.outboundDate,
        excludedDates: promoExcludedRanges(await getPromoSettings(db)),
        pickup: { label: full.journey.pickupAddress, airportCode: fromAirport ? full.journey.airportCode : null, ...input.ends.pickup },
        dropoff: { label: full.journey.dropoffAddress, airportCode: fromAirport ? null : full.journey.airportCode, ...input.ends.dropoff },
        routeKm: input.routeKm,
        totalGbp: input.totalGbp,
        vehicleFareGbp: input.vehicleFareGbp,
        fareFloorGbp: offerFareFloorGbp(input.pricing, String(full.journey.vehicleType ?? ""), [full.journey.airportCode, matchServedAirportCode(full.journey.pickupAddress), matchServedAirportCode(full.journey.dropoffAddress)], { airportCode: full.journey.airportCode, fromAirport, ends: input.ends }),
      },
      settings,
      permission,
    );
    if (!decided.ok) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, decided.reason);
    const { amounts } = decided;
    // The quotation being copied must be the price the offer was worked out from, and the one on their screen.
    if (Math.round(full.quotedAmount * 100) !== amounts.originalPence || typeof full.calculatedAmount !== "number") {
      return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "price_mismatch");
    }
    if (input.shownTotalPence !== amounts.totalPence) return refuse("offer_price_changed", OFFER_PRICE_CHANGED_MESSAGE, "shown_price");
    const expiresAt = promotionalOfferExpiresAt({
      now, minutes: settings.minutes, fullPriceUntil: full.expiresAt,
      pickupDate: full.journey.outboundDate, pickupTime: full.journey.outboundTime, noticeHours: input.noticeHours,
    });
    if (!expiresAt) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "no_time_left");
    // The payment step's own checks: open, free at that time, and paid straight away rather than a request.
    const bookable = await fareExplanationEligibility(env, env.TRACKING_STORE, full, now);
    if (!bookable.ok || bookable.basis !== "instant") return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, bookable.ok ? "not_instant" : bookable.reason);

    const secret = secretOf(env);
    const contactHash = await promotionalOfferContactHash(input.channel, input.contact, secret);
    if (!contactHash) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "no_contact");
    const keys = await promotionalOfferJourneyKeys({
      pickup: { label: full.journey.pickupAddress, ...input.ends.pickup },
      dropoff: { label: full.journey.dropoffAddress, ...input.ends.dropoff },
      date: full.journey.outboundDate,
    }, secret);
    if (!keys) return refuse("offer_unavailable", OFFER_UNAVAILABLE_MESSAGE, "address_unclear");
    const claimId = crypto.randomUUID();
    const claimed = await claimPromotionalOffer(
      db,
      {
        id: claimId, source: "website", channel: input.channel, contactHash, amounts, expiresAt,
        ...keys,
        pickupDate: full.journey.outboundDate.trim(),
      },
      now,
    );
    if (claimed === "journey_used") return refuse("offer_used", OFFER_ALREADY_USED_MESSAGE, claimed);
    if (claimed === "contact_busy") return refuse("offer_used", OFFER_CONTACT_BUSY_MESSAGE, claimed);
    if (claimed === "promotion_ended") return refuse("offer_unavailable", OFFER_ENDED_MESSAGE, claimed);

    try {
      const { id: _id, createdAt: _createdAt, expiresAt: _expiresAt, status: _status, checkoutId: _c, checkoutReference: _r, paymentUrl: _p, ...same } = full;
      const total = amounts.totalPence / 100, saving = amounts.savingPence / 100;
      // One deadline everywhere: the quotation ends at the very instant the claim does.
      const quote: QuickQuoteRecord = {
        ...same,
        id: generateQuickQuoteId(),
        createdAt: now.toISOString(),
        expiresAt,
        status: "open",
        quotedAmount: total,
        quotedAmountLabel: formatQuickQuoteAmount(total),
        discountType: "fixed",
        discountValue: saving,
        discountAmount: saving,
        promotionalOffer: { claimId, source: "website", channel: input.channel, amounts, fullPriceQuoteId: full.id },
      };
      await saveQuickQuote(env.TRACKING_STORE, quote);
      return {
        ok: true,
        offer: {
          claimId,
          quote,
          saved: {
            quickQuoteId: quote.id,
            bookingUrl: buildQuickQuoteCustomerUrl(quote.id, env.SITE_ORIGIN?.trim() || undefined),
            channel: input.channel,
            expiresAt,
            ...amounts,
          },
        },
      };
    } catch (error) {
      await withdrawPromotionalOffer(db, claimId).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    console.error("[promotional-offer] not issued", error instanceof Error ? error.message : error);
    return refuse("offer_check_failed", OFFER_CHECK_FAILED_MESSAGE, "error", 503);
  }
}

/**
 * What became of the one message. Certainly not sent: the offer is withdrawn and its link closed, so
 * the customer can try again. Not known: the offer stands, because they may well have received it.
 */
export async function settleWebsiteOffer(env: OfferEnv & { TRACKING_STORE: KVNamespace }, offer: IssuedWebsiteOffer, outcome: "accepted" | "uncertain" | "not_sent"): Promise<void> {
  const db = promoDb(env);
  if (!db) return;
  if (outcome !== "not_sent") {
    await notePromotionalOfferDelivery(db, offer.claimId, outcome).catch(() => undefined);
    return;
  }
  // Payment always asks the claim, so withdrawing it is what closes the link. Marking the quotation is tidying up.
  await withdrawPromotionalOffer(db, offer.claimId);
  await saveQuickQuote(env.TRACKING_STORE, { ...offer.quote, status: "cancelled" }).catch(() => undefined);
}

/* ------------------------------------------------------------------ payment */

export type OfferCheckout = { db: PromoDb; id: string; key: string };
type Refused = { ok: false; status: number; error: string; code: string };
const stop = (error: string, code: string, status = 409): Refused => ({ ok: false, status, error, code });

/** Before payment: right customer, not spent. The price itself was agreed when it was issued. */
export async function checkOfferForPayment(
  env: OfferEnv,
  record: QuickQuoteRecord,
  booking: { customerEmail?: string; mobileNumber?: string },
): Promise<{ ok: true } | Refused> {
  const offer = record.promotionalOffer;
  if (!offer) return { ok: true };
  const db = offerDb(env);
  if (!db) return stop(OFFER_CHECK_FAILED_MESSAGE, "offer_check_failed", 503);
  try {
    const claim = await promotionalOfferContact(db, offer.claimId);
    if (!claim || claim.status === "withdrawn") return stop(OFFER_ENDED_MESSAGE, "offer_ended", 410);
    if (claim.status === "redeemed") return stop(OFFER_IN_USE_MESSAGE, "offer_in_use");
    const given = await promotionalOfferContactHash(offer.channel, String((offer.channel === "email" ? booking.customerEmail : booking.mobileNumber) ?? ""), secretOf(env));
    if (!given || given !== claim.contactHash) return stop(OFFER_CONTACT_MESSAGE[offer.channel], "offer_contact");
    return { ok: true };
  } catch (error) {
    console.error("[promotional-offer] not checked at payment", error instanceof Error ? error.message : error);
    return stop(OFFER_CHECK_FAILED_MESSAGE, "offer_check_failed", 503);
  }
}

/** Taken just before a payment page or request is made. One page at a time can hold an offer. */
export async function holdOfferForPayment(env: OfferEnv, record: QuickQuoteRecord, now: Date = new Date(Date.now())): Promise<{ ok: true; hold: OfferCheckout } | Refused> {
  const db = promoDb(env);
  if (!db || !record.promotionalOffer) return stop(OFFER_CHECK_FAILED_MESSAGE, "offer_check_failed", 503);
  const hold = { db, id: record.promotionalOffer.claimId, key: `making:${crypto.randomUUID()}` };
  try {
    return (await holdPromotionalOffer(db, { ...hold, now })) ? { ok: true, hold } : stop(OFFER_IN_USE_MESSAGE, "offer_in_use");
  } catch (error) {
    console.error("[promotional-offer] not held for payment", error instanceof Error ? error.message : error);
    return stop(OFFER_CHECK_FAILED_MESSAGE, "offer_check_failed", 503);
  }
}
/** False means another request took the offer over while this page was being made: the page must not be used. */
export async function keepOfferForPayment(hold: OfferCheckout, toKey: string): Promise<boolean> {
  return attachPromotionalOffer(hold.db, { id: hold.id, key: hold.key, toKey }).catch(() => false);
}
/**
 * Their payment page closed unpaid (each is open for about half an hour) while the offer still has time: it can go on
 * a new page. Only that exact page's claim is freed, so one already on a newer page, or used, is left alone.
 */
export async function freeOfferFromClosedPage(env: OfferEnv, record: QuickQuoteRecord, closedCheckoutId: string): Promise<void> {
  const db = promoDb(env);
  if (!db) throw new Error("no database");
  if (record.promotionalOffer) await releasePromotionalOffer(db, { id: record.promotionalOffer.claimId, key: closedCheckoutId });
}
export async function letOfferGo(hold: OfferCheckout | null): Promise<void> {
  if (hold) await releasePromotionalOffer(hold.db, hold).catch(() => undefined);
}

export function bookingOfferFields(record: QuickQuoteRecord): { promotionalOffer?: BookingPromotionalOffer } {
  const offer = record.promotionalOffer;
  return offer
    ? { promotionalOffer: { claimId: offer.claimId, source: offer.source, percent: offer.amounts.percent, originalFareGbp: offer.amounts.originalPence / 100, savingGbp: offer.amounts.savingPence / 100 } }
    : {};
}

/** Once the booking is confirmed. Never blocks it: the customer has already agreed and paid this price. */
export async function redeemOfferForBooking(
  env: OfferEnv,
  input: { offer: BookingPromotionalOffer | undefined; bookingReference: string; alertOwner: (subject: string, body: string) => Promise<void>; now?: Date },
): Promise<"none" | "redeemed" | "already" | "conflict" | "failed"> {
  if (!input.offer?.claimId) return "none";
  const tell = (what: string) =>
    input.alertOwner(
      `Offer needs a look: ${input.bookingReference}`,
      `Booking ${input.bookingReference} was paid at its ${input.offer!.percent}% offer price, and the booking stands.\n\n${what}\n\nNothing needs refunding. The offer totals in your dashboard may be out by one.`,
    ).catch(() => undefined);
  const db = promoDb(env);
  try {
    if (!db) throw new Error("no database");
    const outcome = await redeemPromotionalOffer(db, { id: input.offer.claimId, bookingReference: input.bookingReference, now: input.now ?? new Date(Date.now()) });
    if (outcome === "conflict") {
      await tell("The same offer had already been used on another booking.");
      return "conflict";
    }
    if (outcome === "missing") throw new Error("claim not found");
    return outcome;
  } catch (error) {
    console.error("[promotional-offer] use not recorded", error instanceof Error ? error.message : error);
    await tell("The offer could not be marked as used.");
    return "failed";
  }
}

/** An offer that has ended points to the same journey at the full price, while that still stands. */
export async function endedOfferReply(env: OfferEnv, record: QuickQuoteRecord, now: Date = new Date(Date.now())): Promise<{ error: string; expired: true; offerEnded: true; fullPrice?: { url: string; amountLabel: string } } | null> {
  if (!record.promotionalOffer || !env.TRACKING_STORE) return null;
  const full = await getQuickQuote(env.TRACKING_STORE, record.promotionalOffer.fullPriceQuoteId).catch(() => null);
  return {
    error: OFFER_ENDED_MESSAGE,
    expired: true,
    offerEnded: true,
    ...(full && quickQuoteStandsAt(full, now)
      ? { fullPrice: { url: buildQuickQuoteCustomerUrl(full.id, env.SITE_ORIGIN?.trim() || undefined), amountLabel: full.quotedAmountLabel } }
      : {}),
  };
}

/* ------------------------------------------------------------------ owner */

export function isOwnerPromotionalOfferPath(pathname: string): boolean {
  return pathname === "/owner/saved-quote-offer" || pathname === "/api/owner/saved-quote-offer";
}

/** The caller has checked the owner key. Saving never sends, prices or withdraws anything. */
export async function handleOwnerPromotionalOffer(request: Request, env: OfferEnv): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const db = promoDb(env);
  const notReady = () => Response.json({ error: "The offer isn't set up on the server yet (database step 0010)." }, { status: 503, headers });
  if (!db) return notReady();
  if (!secretOf(env)) return Response.json({ error: "The offer isn't set up on the server yet (SAVED_QUOTE_OFFER_HASH_SECRET, which keeps customers' details unreadable)." }, { status: 503, headers });
  const now = new Date(Date.now());
  try {
    if (request.method === "POST") {
      const body = (await request.json().catch(() => null)) as { settings?: unknown } | null;
      const sent = body?.settings;
      // A dashboard opened before there was an end date doesn't mention one. It never clears the one that is set.
      const unsaid = sent !== null && typeof sent === "object" && !("endsAt" in sent);
      const choices = readPromotionalOfferChoices(sent);
      if (!choices) return Response.json({ error: "Choose on or off, 5 minutes to 24 hours, a minimum fare from £0 to £1,000, and a real end date or none" }, { status: 400, headers });
      return Response.json({ ok: true, settings: await savePromotionalOfferSettings(db, choices, now, unsaid ? { keepEnd: true } : {}) }, { headers });
    }
    if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
    const [settings, stats, whatsappReady] = await Promise.all([readPromotionalOfferSettings(db), promotionalOfferStats(db, now), quoteOfferWhatsAppReady(env as WhatsAppTemplateEnv)]);
    return Response.json({ settings, stats, whatsappReady }, { headers });
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return notReady();
    return Response.json({ error: "The saved settings could not be reached. Check them before trying again." }, { status: 503, headers });
  }
}
