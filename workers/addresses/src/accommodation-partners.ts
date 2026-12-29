/**
 * Accommodation Partner Programme — Worker routes and the server-side discount decision.
 *
 *   POST /accommodation-partners/apply      public application form (stored, then emailed to the bookings inbox)
 *   GET  /accommodation-partners/listings   public listings (their own website only; never the booking link)
 *   GET  /accommodation-partners/photo/:id  a listed property's photograph
 *   POST /accommodation-partners/link       is this guest link working, and whose is it?
 *   POST /accommodation-partners/check      may this quote have the discount? Also records the quotation
 *   *    /owner/accommodation-partners...   owner key only
 *
 * checkPartnerForWebsiteBooking() is called again when the guest pays. The browser never sends a discount, a rate or a
 * partner's name: only the link's key.
 */
import { corsHeaders, resolvePlaceFromAddressLabel } from "../shared/google-places";
import {
  cleanApplication, cleanWebsite, findPartnerLinks, journeyMatchesPartner, partnerBookingLink, partnerDiscountWorks,
  PARTNER_DISCOUNT_RATE, PARTNER_REJECT_MESSAGE, PARTNER_TOKEN, publicWebHost,
  type Partner, type PartnerBooking, type PartnerQuote, type PartnerRejectReason, type PartnerSettings, type PartnerWebsiteCheck,
} from "../shared/accommodation-partners";
import { netAmountRetainedOf } from "../shared/paid-booking-record";
import { DEFAULT_PROMO_SETTINGS, promoBlackoutFor } from "../shared/promo-code";
import { matchServedAirportCode } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { canonicalVehicleType, ESTATE_VEHICLE, SALOON_VEHICLE, vehicleShortLabel } from "../../../src/lib/vehicle-selection";
import { ownerAuthorized } from "./driver-auth";
import { MAX_PARTNER_PHOTO_BYTES, PARTNER_STORE, type PartnerOp, type PartnerStep } from "./accommodation-partners-do";
import { notifyOwnerPush } from "./owner-push";
import { ownerPricingEngineOptions } from "../shared/owner-pricing-config";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { getPaidBookingRecord } from "./paid-booking-store";
import { getPromoSettings, promoDb, sha256Hex } from "./promo-store";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import { verifyQuoteReceipt, type QuoteReceiptClaims } from "./quote-receipt";
import { resolveWorkerTripRouteMetricsForPayment } from "./resolve-route-metrics";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";

export type AccommodationPartnersEnv = WorkerEmailEnv & {
  ACCOMMODATION_PARTNERS?: DurableObjectNamespace;
  TRACKING_STORE?: KVNamespace;
  DRIVER_DB?: unknown;
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
  QUOTE_RECEIPT_SECRET?: string;
  OWNER_ACCESS_KEY?: string;
  DRIVER_ACCESS_KEY?: string;
  BOOKING_TO_EMAIL?: string;
};

const PUBLIC = "/accommodation-partners";
const OWNER = "/owner/accommodation-partners";
export const isAccommodationPartnersPath = (path: string) =>
  path === PUBLIC || path.startsWith(`${PUBLIC}/`) || path === OWNER || path.startsWith(`${OWNER}/`);

type StoreReply = { status: number; body: Record<string, any> };
async function store(env: AccommodationPartnersEnv, op: PartnerOp): Promise<StoreReply> {
  const ns = env.ACCOMMODATION_PARTNERS;
  if (!ns) return { status: 503, body: { error: "The partner programme isn’t available just now." } };
  const r = await ns.get(ns.idFromName(PARTNER_STORE)).fetch("https://accommodation-partners.invalid/", { method: "POST", body: JSON.stringify(op) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}

/* ------------------------------------------------------------------ the discount decision */

export type PartnerDecision =
  | { ok: true; partner: Partner; discountRate: number }
  | { ok: false; reason: PartnerRejectReason; message: string };
const no = (reason: PartnerRejectReason): PartnerDecision => ({ ok: false, reason, message: PARTNER_REJECT_MESSAGE[reason] });
type Point = { lat: number; lng: number } | null | undefined;

export type PartnerJourney = {
  token: unknown;
  pickupLabel: string;
  dropoffLabel: string;
  vehicle: string;
  journeyDates: Array<string | null | undefined>;
  otherOfferApplied: boolean;
  /** Resolved by the Worker from the chosen places. Never the browser's own coordinates. */
  resolveEnds: () => Promise<{ pickup: Point; dropoff: Point }>;
};

/** Anything uncertain (store down, address not resolved) means no discount. */
export async function checkPartnerForWebsiteBooking(env: AccommodationPartnersEnv, j: PartnerJourney): Promise<PartnerDecision> {
  const token = String(j.token ?? "").trim();
  if (!PARTNER_TOKEN.test(token)) return no("unavailable");
  try {
    const r = await store(env, { op: "by-token", token });
    const partner = (r.body.partner ?? null) as Partner | null;
    const settings = r.body.settings as PartnerSettings | undefined;
    if (r.status !== 200 || !partner || !settings) return no("unavailable");
    if (!partnerDiscountWorks(partner, settings)) return no(partner.status === "suspended" ? "unavailable" : "not_live");
    if (j.otherOfferApplied) return no("not_combinable");
    const vehicle = canonicalVehicleType(j.vehicle);
    if (vehicle !== SALOON_VEHICLE && vehicle !== ESTATE_VEHICLE) return no("vehicle");
    if (settings.useExcludedDates && promoBlackoutFor(j.journeyDates, await excludedDates(env))) return no("date");
    // The written address first (no lookup needed), then the place it resolves to.
    const { pickup, dropoff } = await j.resolveEnds();
    const matches = journeyMatchesPartner(partner, [
      { label: j.pickupLabel, point: pickup },
      { label: j.dropoffLabel, point: dropoff },
    ]);
    return matches ? { ok: true, partner, discountRate: PARTNER_DISCOUNT_RATE } : no("address");
  } catch (error) {
    console.error("Partner check failed", error instanceof Error ? error.message : "");
    return no("unavailable");
  }
}

/** The owner's excluded travel dates from Promo Codes; the built-in list if they can't be read. */
async function excludedDates(env: AccommodationPartnersEnv) {
  const db = promoDb(env);
  if (!db) return DEFAULT_PROMO_SETTINGS.blackoutDates;
  try {
    return (await getPromoSettings(db)).blackoutDates;
  } catch {
    return DEFAULT_PROMO_SETTINGS.blackoutDates;
  }
}

/**
 * A paid booking (or an authorised card hold) made through a partner's link. Recorded once per payment. Never blocks or
 * fails the guest's confirmation; the owner is told if it could not be recorded.
 */
export async function recordPartnerBooking(
  env: AccommodationPartnersEnv,
  input: {
    booking: { accommodationPartnerId?: string; accommodationPartnerName?: string; partnerDiscountSavingGbp?: number; finalAmountPayableGbp?: number; tripDate?: string };
    paymentReference: string;
    bookingReference: string;
    amountGbp: number;
  },
): Promise<"none" | "recorded" | "already" | "failed"> {
  const partnerId = input.booking.accommodationPartnerId?.trim();
  if (!partnerId) return "none";
  const total = Number(input.booking.finalAmountPayableGbp ?? input.amountGbp) || 0;
  const discount = Number(input.booking.partnerDiscountSavingGbp) || 0;
  try {
    const booking: PartnerBooking = {
      paymentReference: input.paymentReference, bookingReference: input.bookingReference, partnerId, at: "", tripDate: input.booking.tripDate ?? "",
      standardGbp: Math.round((total + discount) * 100) / 100, discountGbp: discount, totalGbp: total,
    };
    const r = await store(env, { op: "booking", booking });
    if (r.status !== 200) throw new Error(String(r.body.error ?? r.status));
    return r.body.recorded ? "recorded" : "already";
  } catch (error) {
    console.error("Partner booking not recorded", error instanceof Error ? error.message : "");
    await trySendOwnerOperationalEmail(env, {
      to: env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk",
      subject: `Partner booking not recorded — ${input.bookingReference}`,
      body: `Booking ${input.bookingReference} was paid through the ${input.booking.accommodationPartnerName || "accommodation partner"} link, but it could not be added to the partner's record.\n\nThe booking and the payment are fine. Only the partner report is missing it.`,
    }).catch(() => undefined);
    return "failed";
  }
}

/* ------------------------------------------------------------------ checking a partner's website */

const MAX_PAGE_BYTES = 2_000_000;
async function readPublicPage(address: string): Promise<{ html: string; page: string } | { error: string }> {
  let url = new URL(address);
  for (let hop = 0; hop < 5; hop++) {
    // Every step is checked, so a redirect can't lead anywhere but an ordinary public website.
    if (!publicWebHost(url)) return { error: "That isn’t a public website address." };
    const res = await fetch(url.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(9000),
      headers: { "User-Agent": "MyAirportTaxiNI-PartnerCheck/1.0 (+https://www.myairporttaxini.co.uk)", Accept: "text/html" },
    });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("Location") : null;
    if (next) {
      await res.body?.cancel().catch(() => undefined);
      url = new URL(next, url);
      continue;
    }
    if (!res.ok) return { error: `Their website answered with an error (${res.status}). It may block automatic checks.` };
    if (!/html/i.test(res.headers.get("Content-Type") ?? "")) return { error: "That address isn’t a web page." };
    const reader = res.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    while (reader && size < MAX_PAGE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.byteLength;
    }
    await reader?.cancel().catch(() => undefined);
    const all = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.byteLength;
    }
    return { html: new TextDecoder().decode(all), page: url.href };
  }
  return { error: "Their website redirected too many times." };
}

export async function checkPartnerWebsite(partner: Partner, page: string, now: Date): Promise<PartnerWebsiteCheck> {
  const base = { at: now.toISOString(), method: "automatic" as const, page, siteLinkFound: false, bookingLinkFound: false };
  try {
    const r = await readPublicPage(page);
    if ("error" in r) return { ...base, note: r.error };
    const found = findPartnerLinks(r.html, partner.token);
    return {
      ...base, page: r.page, ...found,
      note: !found.siteLinkFound
        ? "No link to our website was found on that page. If you can see it yourself, confirm it by hand."
        : found.bookingLinkFound ? "Our website link and their guest booking link are both on the page." : "Our website link is on the page. Their guest booking link isn’t there yet.",
    };
  } catch {
    return { ...base, note: "Their website didn’t answer. Try again, or look at it yourself and confirm it by hand." };
  }
}

/* ------------------------------------------------------------------ routes */

const ID = /^[a-f0-9]{12}$/;
const STEPS: PartnerStep[] = ["approve", "decline", "activate", "suspend", "revoke", "new-link", "list", "unlist", "confirm-address"];
const text = (v: unknown, max = 400) => String(v ?? "").trim().slice(0, max);

export async function handleAccommodationPartnersRoute(request: Request, env: AccommodationPartnersEnv, origin: string | null, now = new Date()): Promise<Response> {
  const send = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) } });
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  const owner = path === OWNER || path.startsWith(`${OWNER}/`);
  if (owner && !ownerAuthorized(request, env as Parameters<typeof ownerAuthorized>[1])) return send({ error: "Unauthorized — owner access required." }, 401);

  let b: Record<string, any> = {};
  if (request.method === "POST") {
    const raw = await request.text();
    if (raw.length > MAX_PARTNER_PHOTO_BYTES * 1.4 + 10_000) return send({ error: "That photograph is too large. Please choose a smaller one." }, 413);
    try {
      b = JSON.parse(raw || "{}");
    } catch {
      return send({ error: "Invalid JSON" }, 400);
    }
    if (!b || typeof b !== "object" || Array.isArray(b)) return send({ error: "Invalid JSON" }, 400);
  } else if (request.method !== "GET") return send({ error: "Method not allowed" }, 405);
  const get = request.method === "GET";

  if (!owner) {
    if (get && path === `${PUBLIC}/listings`) {
      const r = await store(env, { op: "listings" });
      return send(r.body, r.status);
    }
    const photo = path.match(/^\/accommodation-partners\/photo\/([a-f0-9]{12})$/);
    if (get && photo) return photoResponse(await store(env, { op: "photo", id: photo[1], publicOnly: true }), "public, max-age=3600");
    if (get) return send({ error: "Not found" }, 404);

    if (path === `${PUBLIC}/apply`) return apply();
    if (path === `${PUBLIC}/link`) {
      const token = text(b.token);
      if (!PARTNER_TOKEN.test(token)) return send({ ok: false, reason: "unavailable", message: PARTNER_REJECT_MESSAGE.unavailable });
      const r = await store(env, { op: "by-token", token });
      const partner = (r.body.partner ?? null) as Partner | null;
      if (r.status !== 200 || !partner || !partnerDiscountWorks(partner, r.body.settings)) {
        const reason: PartnerRejectReason = partner && partner.status !== "suspended" ? "not_live" : "unavailable";
        return send({ ok: false, reason, message: PARTNER_REJECT_MESSAGE[reason] });
      }
      return send({ ok: true, name: partner.businessName, place: partner.location, discountRate: PARTNER_DISCOUNT_RATE });
    }
    if (path === `${PUBLIC}/check`) return check();
    return send({ error: "Not found" }, 404);
  }

  /* owner */
  const pass = async (op: PartnerOp) => {
    const r = await store(env, op);
    return send(r.body, r.status);
  };
  const tail = path.slice(OWNER.length);
  if (get) {
    const photo = tail.match(/^\/photo\/([a-f0-9]{12})$/);
    if (photo) return photoResponse(await store(env, { op: "photo", id: photo[1], publicOnly: false }), "private, no-store");
    if (tail !== "") return send({ error: "Not found" }, 404);
    const r = await store(env, { op: "overview" });
    if (r.status !== 200) return send(r.body, r.status);
    return send({ ...r.body, partners: (r.body.partners as Partner[]).map((p) => ({ ...p, link: p.token ? partnerBookingLink(p.token) : null })), bookings: await currentBookings(r.body.bookings as PartnerBooking[]) });
  }
  if (tail === "/settings") return pass({ op: "settings", settings: { discountsLive: b.discountsLive, useExcludedDates: b.useExcludedDates } });
  const m = tail.match(/^\/([a-f0-9]{12})\/([a-z-]+)$/);
  if (!m || !ID.test(m[1])) return send({ error: "Not found" }, 404);
  const [, id, action] = m;
  const step = STEPS.find((s) => s === action);
  if (step) return pass({ op: "step", id, step });
  if (action === "edit") {
    const c = cleanApplication({ ...b, agreedToFeature: true });
    return c.ok ? pass({ op: "edit", id, application: c.value }) : send({ error: Object.values(c.errors)[0], errors: c.errors }, 422);
  }
  const current = await store(env, { op: "get", id });
  const partner = current.body.partner as Partner | undefined;
  if (current.status !== 200 || !partner) return send(current.body, current.status);
  if (action === "find-address") {
    const query = text(b.address, 260) || `${partner.businessName}, ${partner.address}`;
    const place = await resolvePlaceFromAddressLabel(env.GOOGLE_PLACES_API_KEY?.trim() ?? "", query).catch(() => null);
    if (!place || place.lat == null || place.lng == null || !place.postalCode) return send({ error: "That address couldn’t be found with a postcode. Try the property’s name with its full address." }, 422);
    return pass({
      op: "location", id,
      location: {
        label: place.displayAddress || place.formattedAddress, formattedAddress: place.formattedAddress, placeName: place.placeName, placeId: place.placeId,
        lat: place.lat, lng: place.lng, postcode: place.postalCode, countryCode: place.countryCode, streetNumber: place.streetNumber, route: place.route,
        locality: place.locality, administrativeArea: place.administrativeArea,
      },
    });
  }
  if (action === "check-website" || action === "confirm-website") {
    if (!partner.token) return send({ error: "Approve the application first." }, 409);
    const page = text(b.page) ? cleanWebsite(b.page) : partner.website;
    if (!page) return send({ error: "Enter the web page’s full address." }, 422);
    const result: PartnerWebsiteCheck = action === "check-website"
      ? await checkPartnerWebsite(partner, page, now)
      : { at: now.toISOString(), method: "owner", page, siteLinkFound: true, bookingLinkFound: b.bookingLinkFound === true, note: "You looked at their website and confirmed the link." };
    return pass({ op: "website-check", id, token: partner.token, check: result });
  }
  return send({ error: "Not found" }, 404);

  function photoResponse(r: StoreReply, cache: string): Response {
    if (r.status !== 200) return send(r.body, r.status);
    return new Response(Uint8Array.from(atob(String(r.body.base64)), (c) => c.charCodeAt(0)), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": cache, "X-Content-Type-Options": "nosniff", ...corsHeaders(origin) },
    });
  }

  /** The bookings as they stand now, so a cancellation or refund shows without a second set of books. */
  async function currentBookings(list: PartnerBooking[]) {
    return Promise.all(
      list.map(async (x, i) => {
        const record = env.TRACKING_STORE && i < 200 ? await getPaidBookingRecord(env.TRACKING_STORE, x.paymentReference).catch(() => null) : null;
        return record ? { ...x, status: record.status, keptGbp: netAmountRetainedOf(record) } : x;
      }),
    );
  }

  async function apply(): Promise<Response> {
    // Hidden box that only automatic form-fillers complete.
    if (text(b.company_fax)) return send({ ok: true });
    const c = cleanApplication(b);
    if (!c.ok) return send({ error: "Please check the highlighted answers.", errors: c.errors }, 422);
    const a = c.value;
    const visitor = (await sha256Hex(`partner-apply:${request.headers.get("CF-Connecting-IP") ?? ""}`)).slice(0, 24);
    const r = await store(env, { op: "apply", application: a, photo: typeof b.photo === "string" && b.photo ? b.photo : null, visitor });
    if (r.status !== 200) return send(r.body, r.status);
    if (r.body.duplicate) return send({ ok: true });
    const sent = await trySendOwnerOperationalEmail(env, {
      to: env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk",
      subject: `Accommodation partner application — ${a.businessName}`,
      body:
        `A new accommodation partner application has arrived.\n\n` +
        `Business name: ${a.businessName}\nAccommodation type: ${a.accommodationType}\nAddress: ${a.address}\nWebsite: ${a.website}\n` +
        `Contact name: ${a.contactName}\nEmail: ${a.email}\nTelephone: ${a.phone}\nPhotograph: ${typeof b.photo === "string" && b.photo ? "Yes, in the dashboard" : "Not supplied"}\n` +
        `Agreed to feature My Airport Taxi NI on their website: Yes\n\nDescription:\n${a.description}\n\n` +
        `Nothing has been approved and no discount link has been made. Review it in Owner Dashboard → Accommodation Partners.`,
    }).catch(() => ({ sent: false }));
    if (!sent.sent) console.error("Partner application email not sent");
    // The application is already saved, so a slow email or notification never loses it.
    await notifyOwnerPush(env as never, { category: "quotes", title: "Accommodation partner application", body: a.businessName.slice(0, 120), url: "/owner/?ui=mobile", tag: "partner-application" }).catch(() => undefined);
    return send({ ok: true });
  }

  /**
   * Decides from the signed quote when the website issued one, so a changed browser request can't alter the journey or the
   * fare. Without one (the live pricing settings decide whether quotes are signed) the Worker prices the journey itself.
   * Either way this only tells the page what to show: payment runs its own check.
   */
  async function check(): Promise<Response> {
    const again = { ok: false, reason: "unavailable", message: "We couldn’t check your guest discount. Please get your price again." };
    const secret = env.QUOTE_RECEIPT_SECRET?.trim();
    const signed = b.quoteReceipt && secret ? await verifyQuoteReceipt(b.quoteReceipt, secret, now.getTime()) : null;
    if (b.quoteReceipt && !signed?.ok) return send(again);
    const claims = signed?.ok ? signed.claims : null;
    const j = (b.journey && typeof b.journey === "object" ? b.journey : {}) as Record<string, unknown>;
    const q = claims ?? {
      pickupAddress: text(j.pickupAddress, 300), dropoffAddress: text(j.dropoffAddress, 300), pickupPlaceId: text(j.pickupPlaceId, 300), dropoffPlaceId: text(j.dropoffPlaceId, 300),
      vehicleType: text(j.vehicleType, 60), outboundDate: text(j.outboundDate, 10), outboundTime: text(j.outboundTime, 5), returnJourney: j.returnJourney === true,
      returnDate: text(j.returnDate, 10), returnTime: text(j.returnTime, 5), passengers: Number(j.passengers) || 1, suitcases: Number(j.suitcases) || 0,
    };
    const decision = await checkPartnerForWebsiteBooking(env, {
      token: b.token, pickupLabel: q.pickupAddress, dropoffLabel: q.dropoffAddress, vehicle: q.vehicleType,
      journeyDates: [q.outboundDate, q.returnJourney ? q.returnDate : null], otherOfferApplied: Boolean(claims?.emptyRun),
      resolveEnds: async () => {
        const o = await resolveWorkerTripRouteMetricsForPayment({
          pickupAddress: q.pickupAddress, dropoffAddress: q.dropoffAddress, pickupPlaceId: q.pickupPlaceId || null, dropoffPlaceId: q.dropoffPlaceId || null,
          googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY, getAddressApiKey: env.GETADDRESS_API_KEY,
        });
        return o.ok ? { pickup: o.pickup, dropoff: o.dropoff } : { pickup: null, dropoff: null };
      },
    });
    if (!decision.ok) return send(decision);
    let fare = claims;
    if (!fare) {
      const priced = await priceWithMainQuoteTool(mainQuoteRequestBody(q), env as MainQuoteEnv);
      if (!priced.ok || priced.journeyFareGbp == null) return send(again);
      if (priced.payload.emptyRunSavingGbp !== undefined) return send(no("not_combinable"));
      fare = { journeyFareGbp: priced.journeyFareGbp, airportFixedCostsGbp: priced.airportFixedCostsGbp ?? 0, nightWeekendSurchargeGbp: priced.nightWeekendSurchargeGbp ?? 0, preserveBfsMinimumPence: priced.preserveBfsMinimumPence } as QuoteReceiptClaims;
    }
    const breakdown = composeWebsiteFareBreakdown({
      journeyFareBeforeAirportAccessGbp: fare.journeyFareGbp, airportFixedCostsGbp: fare.airportFixedCostsGbp, nightWeekendSurchargeGbp: fare.nightWeekendSurchargeGbp,
      returnJourney: q.returnJourney, returnDiscountRate: ownerPricingEngineOptions(await loadOwnerPricingOrDefault(env as never)).returnDiscountRate,
      preserveFixedFarePence: fare.preserveBfsMinimumPence, partnerDiscountRate: decision.discountRate,
    });
    const airports = [matchServedAirportCode(q.pickupAddress), matchServedAirportCode(q.dropoffAddress)];
    const quote: PartnerQuote = {
      key: (await sha256Hex([q.pickupAddress, q.dropoffAddress, q.outboundDate, q.returnJourney ? q.returnDate : "", q.vehicleType].join("|"))).slice(0, 24),
      partnerId: decision.partner.id, at: now.toISOString(),
      // The airport is named; a guest's own address never is.
      route: airports[0] && !airports[1] ? `${airports[0]} → property` : airports[1] && !airports[0] ? `Property → ${airports[1]}` : "Local transfer",
      tripDate: q.outboundDate, vehicle: vehicleShortLabel(q.vehicleType), returnJourney: q.returnJourney,
      standardGbp: Math.round((breakdown.finalAmountPayableGbp + breakdown.partnerDiscountSavingGbp) * 100) / 100,
      discountGbp: breakdown.partnerDiscountSavingGbp, totalGbp: breakdown.finalAmountPayableGbp,
    };
    // The guest's price never waits on, or fails because of, the owner's record.
    await store(env, { op: "quote", quote }).catch(() => undefined);
    return send({ ok: true, name: decision.partner.businessName, discountRate: decision.discountRate });
  }
}
