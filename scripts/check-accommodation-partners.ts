/**
 * Accommodation Partner Programme: application → approval → website check → activation → quote → payment → record, through
 * the real Worker, plus attempts to get the discount without being entitled to it.
 * Outside services are mocked and all people and places are invented.
 * Run: npm run test:safe -- scripts/check-accommodation-partners.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  activationBlockers, addressNamesPartner, cleanApplication, cleanWebsite, findPartnerLinks, journeyMatchesPartner, newPartnerToken, publicListing,
  type Partner,
} from "../shared/accommodation-partners";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { DEFAULT_PROMO_SETTINGS } from "../shared/promo-code";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import type { SumUpCheckoutDetails } from "../shared/sumup-checkout";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { formatCustomerPromoPricingLines } from "../shared/website-promo-pricing";
import { createPaymentCheckout, isPaymentFareMismatchError } from "../src/lib/create-payment";
import { calculateServerQuote } from "../src/lib/quick-quote-api";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { AccommodationPartners } from "../workers/addresses/src/accommodation-partners-do";
import { finalizePaidCheckout } from "../workers/addresses/src/finalize-paid-checkout";
import worker from "../workers/addresses/src/index";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { savePromoSettings, type PromoDb } from "../workers/addresses/src/promo-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";

const SITE = "https://www.myairporttaxini.co.uk";
const OWNER = "invented-owner-key";
const HOTEL = { placeId: "ChIJsample-hotel", name: "The Sample Hotel", address: "20 Example Quay, Belfast BT1 3AA, UK", postcode: "BT1 3AA", lat: 54.6021, lng: -5.9219, number: "20", route: "Example Quay" };
const HOME = { placeId: "ChIJsample-home", name: "", address: "12 Example Avenue, Belfast BT4 1AA, UK", postcode: "BT4 1AA", lat: 54.6063, lng: -5.8711, number: "12", route: "Example Avenue" };
const HOTEL_LABEL = `${HOTEL.name}, ${HOTEL.address}`;

function durableObject() {
  const data = new Map<string, unknown>();
  const storage = {
    get: async (k: string) => structuredClone(data.get(k)),
    put: async (k: string | Record<string, unknown>, v?: unknown) => { for (const [a, b] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) data.set(a, structuredClone(b)); },
    delete: async (k: string | string[]) => { for (const x of [k].flat()) data.delete(x); },
    list: async ({ prefix }: { prefix: string }) => new Map([...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)])),
  };
  const object = new AccommodationPartners({ storage, blockConcurrencyWhile: (f: () => unknown) => f() } as never, {});
  return { data, ns: { idFromName: (n: string) => n, get: () => ({ fetch: (u: string, i: RequestInit) => object.fetch(new Request(u, i)) }) } };
}

/** Live pricing settings decide whether quotes are signed (Derry corridor or drive charge on), so everything runs both ways. */
async function main(signed: boolean) {
  const realFetch = globalThis.fetch;
  const RealDate = Date;
  let now = RealDate.parse(signed ? "2027-01-12T12:00:00Z" : "2027-01-11T12:00:00Z"); // a day apart: the Worker keeps settings for a few seconds
  (globalThis as { Date: unknown }).Date = class extends RealDate {
    constructor(...a: unknown[]) { super(...((a.length ? a : [now]) as [number])); }
    static now() { return now; }
  };

  const map = new Map<string, string>();
  const kv = {
    get: async (k: string, t?: string) => { const v = map.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v; },
    put: async (k: string, v: string) => void map.set(k, v),
    delete: async (k: string) => void map.delete(k),
    list: async () => ({ keys: [], list_complete: true }),
  } as unknown as KVNamespace;
  const sqlite = new DatabaseSync(":memory:");
  for (const f of ["0001_stage1_driver_accounts", "0002_stage1_alerts_priority", "0003_stage1_booking_review_items", "0004_stage2_offers_jobs", "0005_promo_codes"]) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${f}.sql`, "utf8"));
  const stmt = (sql: string, v: unknown[] = []): unknown => ({
    bind: (...x: unknown[]) => stmt(sql, x),
    first: async () => sqlite.prepare(sql).get(...(v as never[])) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...(v as never[])) }),
    run: async () => sqlite.prepare(sql).run(...(v as never[])),
  });
  const db = { prepare: (sql: string) => stmt(sql), batch: async () => [] } as unknown as PromoDb;
  const partners = durableObject();
  const env = {
    ACCOMMODATION_PARTNERS: partners.ns, TRACKING_STORE: kv, DRIVER_DB: db, OWNER_ACCESS_KEY: OWNER, GOOGLE_PLACES_API_KEY: "mock", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
    QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", PUBLIC_SITE_ORIGIN: SITE, RESEND_API_KEY: "mock", BOOKING_TO_EMAIL: "bookings@myairporttaxini.co.uk", BOOKING_FROM_EMAIL: "bookings@example.invalid",
  };

  const emails: Array<{ to: string | string[]; subject: string; text: string }> = [];
  const paid = new Map<string, SumUpCheckoutDetails>();
  const visited: string[] = [];
  let checkouts = 0;
  let charged = 0;
  let theirPage: () => Response = () => new Response("");
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`https://w.example${path}`, { method: body === undefined ? "GET" : "POST", headers: { Origin: SITE, "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env as never, { waitUntil: () => undefined } as never);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/payments" || url.pathname === "/quote/calculate") return worker.fetch(new Request(req, { headers: { ...Object.fromEntries(req.headers), Origin: SITE } }), env as never, { waitUntil: () => undefined } as never);
    if (url.hostname === "places.googleapis.com") {
      const asked = url.pathname.endsWith(":searchText") ? String(((await req.json()) as { textQuery: string }).textQuery) : url.pathname;
      const p = asked.includes(HOTEL.placeId) || asked.includes(HOTEL.route) ? HOTEL : HOME;
      const place = {
        id: p.placeId, formattedAddress: p.address, displayName: { text: p.name || p.address.split(",")[0] }, types: [p.name ? "lodging" : "street_address"], location: { latitude: p.lat, longitude: p.lng },
        addressComponents: [{ longText: p.number, types: ["street_number"] }, { longText: p.route, types: ["route"] }, { longText: "Belfast", types: ["postal_town"] }, { longText: p.postcode, types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }],
      };
      return Response.json(url.pathname.endsWith(":searchText") ? { places: [place] } : place);
    }
    if (url.pathname.includes("/route/v1/driving/")) return Response.json({ code: "Ok", routes: [{ distance: 160000, duration: 7000 }] });
    if (url.hostname === "api.sumup.com" && req.method === "POST") {
      const b = (await req.json()) as { amount: number; checkout_reference: string };
      const id = `isolated-${++checkouts}`;
      charged = b.amount;
      paid.set(id, { id, checkout_reference: b.checkout_reference, status: "PAID", amount: b.amount, currency: "GBP", transactions: [{ id: `t-${id}`, transaction_code: `TEST${id}`, status: "SUCCESSFUL" }] });
      return Response.json({ id, checkout_reference: b.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/x", status: "PENDING", amount: b.amount }, { status: 201 });
    }
    if (url.hostname === "api.sumup.com") return Response.json(paid.get(url.pathname.split("/").at(-1)!));
    if (url.hostname === "api.resend.com") { emails.push(await req.json()); return Response.json({ id: `e-${emails.length}` }); }
    if (url.hostname.endsWith("sample-hotel.co.uk")) { visited.push(url.href); return theirPage(); }
    throw new Error(`Unexpected outside call ${req.method} ${url.href}`);
  }) as typeof fetch;

  const pricing = defaultOwnerPricingSettings();
  pricing.saloonFormula = { enabled: true, startingChargeGbp: 10, ratePerMileGbp: 2.5, minimumFareGbp: 30 };
  pricing.derryCorridor = { ...pricing.derryCorridor!, enabled: signed };
  map.set("owner:pricing-settings", JSON.stringify(pricing));
  await savePromoSettings(db, { ...DEFAULT_PROMO_SETTINGS, enabled: false }, new Date());

  let passed = 0;
  const check = async (name: string, f: () => unknown) => { await f(); passed++; console.log(`✓ ${name}`); now += 60_000; };
  const json = async (r: Response | Promise<Response>) => { const x = await r; return { status: x.status, body: (await x.json()) as Record<string, any> }; };
  const owner = (path: string, body?: unknown) => json(call(`/owner/accommodation-partners${path}`, body, { "X-Owner-Key": OWNER }));
  const application = { businessName: HOTEL.name, accommodationType: "Hotel", address: HOTEL.address, website: "www.sample-hotel.co.uk", contactName: "Robin Sample", email: "hotel@example.com", phone: "07700 900103", description: "An invented hotel used only for testing this programme.", agreedToFeature: true };
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");

  const DUB = SERVED_AIRPORTS.find((a) => a.code === "DUB")!;
  const guest = fictionalCustomer(0);
  let week = 0;
  type Opt = { from?: typeof HOTEL; label?: string; placeId?: string; vehicle?: string; returning?: boolean; date?: string };
  async function quote(o: Opt = {}) {
    week += 7;
    const place = o.from ?? HOTEL;
    const date = o.date ?? new RealDate(RealDate.UTC(2027, 0, 26 + week)).toISOString().slice(0, 10);
    const journey = {
      pickupAddress: o.label ?? (place.name ? `${place.name}, ${place.address}` : place.address), dropoffAddress: DUB.formattedAddress, pickupPlaceId: o.placeId ?? place.placeId, dropoffPlaceId: DUB.placeId,
      returnJourney: o.returning === true, outboundDate: date, outboundTime: "12:00", returnDate: new RealDate(RealDate.parse(`${date}T12:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10), returnTime: "12:00",
      passengers: 1, suitcases: 1, vehicleType: o.vehicle ?? SALOON_VEHICLE,
    };
    const q = await calculateServerQuote(journey as never);
    assert.ok(q.ok, JSON.stringify(q));
    assert.equal(Boolean(q.quoteReceipt), signed);
    const base = { journeyFareBeforeAirportAccessGbp: q.journeyFareGbp!, airportFixedCostsGbp: q.airportFixedCostsGbp, nightWeekendSurchargeGbp: q.nightWeekendSurchargeGbp ?? 0, returnJourney: journey.returnJourney, returnDiscountRate: pricing.returnDiscount?.rate, preserveFixedFarePence: q.preserveBfsMinimumPence };
    return { journey, q, standard: composeWebsiteFareBreakdown(base), offer: composeWebsiteFareBreakdown({ ...base, partnerDiscountRate: 0.1 }) };
  }
  type Q = Awaited<ReturnType<typeof quote>>;
  const pay = (x: Q, amount: number, extra: Record<string, unknown> = {}, booking: Record<string, unknown> = {}) =>
    createPaymentCheckout({
      paymentMethod: "FULL_ONLINE", pickupPlaceId: x.journey.pickupPlaceId, dropoffPlaceId: x.journey.dropoffPlaceId, quoteReceipt: x.q.quoteReceipt, amount: x.q.amount, acceptedFinalAmountGbp: amount,
      journeyFareGbp: x.q.journeyFareGbp, airportFixedCostsGbp: x.q.airportFixedCostsGbp, terminalAccessChoices: {}, description: "Isolated test", redirectUrl: `${SITE}/booking-confirmed/`,
      booking: {
        customerName: guest.name, customerEmail: guest.email, mobileNumber: guest.mobile, pickupLabel: x.journey.pickupAddress, dropoffLabel: x.journey.dropoffAddress, tripLabel: "Airport drop-off", tripDate: x.journey.outboundDate, tripTime: "12:00",
        returnDate: x.journey.returnDate, returnTime: "12:00", returnJourney: x.journey.returnJourney, passengers: 1, suitcases: 1, vehicle: x.journey.vehicleType, isAirportTrip: true, isFromAirport: false, airportCode: "DUB", flightNumber: "BA1234", returnFlightNumber: "BA1234",
        termsAcceptedAt: new Date().toISOString(), estimatedPrice: `£${amount}`, ...booking,
      },
      ...extra,
    } as never);
  const refused = async (p: Promise<unknown>, why?: RegExp) => {
    const before = checkouts;
    await assert.rejects(p, (e: Error & { code?: string }) => e.code === "partner_rejected" && (!why || why.test(e.message)));
    assert.equal(checkouts, before, "no payment page was created");
  };

  const ask = async (x: Q, t: string) => (await json(call("/accommodation-partners/check", { token: t, quoteReceipt: x.q.quoteReceipt, journey: x.journey }))).body;
  let id = "";
  let token = "";
  try {
    await check("rules: application answers, web addresses and address matching", () => {
      assert.equal(cleanApplication({ ...application, agreedToFeature: false }).ok, false);
      assert.equal(cleanApplication({ ...application, email: "one@example.com,two@example.com" }).ok, false);
      for (const bad of ["http://127.0.0.1/", "http://[::1]/", "localhost", "http://metadata.internal/", "https://user:pw@example.co.uk", "https://example.co.uk:8443", "javascript:alert(1)", "http://2130706433/", "ftp://example.co.uk"]) assert.equal(cleanWebsite(bad), "", bad);
      assert.equal(cleanWebsite("www.sample-hotel.co.uk"), "https://www.sample-hotel.co.uk/");
      const p = { businessName: HOTEL.name, location: { label: HOTEL_LABEL, formattedAddress: HOTEL.address, placeName: HOTEL.name, placeId: HOTEL.placeId, lat: HOTEL.lat, lng: HOTEL.lng, postcode: HOTEL.postcode, countryCode: "GB", streetNumber: HOTEL.number, route: HOTEL.route, locality: "Belfast", administrativeArea: null } };
      assert.ok(addressNamesPartner(HOTEL_LABEL, p));
      assert.ok(addressNamesPartner("20 Example Quay, Belfast, BT13AA", p));
      assert.ok(!addressNamesPartner("22 Example Quay, Belfast BT1 3AA", p), "a neighbour on the same postcode");
      assert.ok(!addressNamesPartner("120 Example Quay, Belfast BT1 3AA", p), "a longer number ending the same way");
      assert.ok(!addressNamesPartner("The Sample Hotel, Bangor BT20 3AA", p), "same name in another town");
      assert.ok(!journeyMatchesPartner(p, [{ label: HOTEL_LABEL, point: HOME }]), "the hotel's name over another place on the map");
      assert.ok(!journeyMatchesPartner(p, [{ label: HOME.address, point: HOTEL }]), "the hotel's map reference under another address");
      assert.ok(!journeyMatchesPartner(p, [{ label: HOTEL_LABEL, point: HOME }, { label: HOME.address, point: HOTEL }]), "one end can't supply the name and the other the place");
      assert.ok(!journeyMatchesPartner(p, [{ label: HOTEL_LABEL, point: null }]), "an address that can't be placed");
      const t = new Set(Array.from({ length: 500 }, newPartnerToken));
      assert.ok(t.size === 500 && [...t].every((x) => /^[A-Za-z0-9_-]{32}$/.test(x)));
    });

    await check("rules: only a real link on the partner's page counts", () => {
      const t = "A".repeat(32);
      const link = (h: string) => findPartnerLinks(h, t);
      assert.deepEqual(link(`<a class="x" href="https://www.myairporttaxini.co.uk/">x</a><a href='https://www.myairporttaxini.co.uk/guest-booking/#${t}'>y</a>`), { siteLinkFound: true, bookingLinkFound: true });
      for (const h of ["www.myairporttaxini.co.uk", `<!-- <a href="https://www.myairporttaxini.co.uk">x</a> -->`, `<script>'<a href="https://www.myairporttaxini.co.uk">'</script>`, `<a href="https://myairporttaxini.co.uk.evil.example/">x</a>`, `<a href="https://evil.example/?u=https://www.myairporttaxini.co.uk">x</a>`, `<a data-href="https://www.myairporttaxini.co.uk/">x</a>`]) assert.equal(link(h).siteLinkFound, false, h);
      assert.equal(link(`<a href="https://www.myairporttaxini.co.uk/guest-booking/#${"B".repeat(32)}">x</a>`).bookingLinkFound, false, "another partner's link");
    });

    await check("fare: 10% off the vehicle fare only, replacing (never adding to) the return discount", () => {
      const one = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 100, airportFixedCostsGbp: 13, airportAccessChargeGbp: 5, partnerDiscountRate: 0.1 });
      assert.deepEqual([one.finalAmountPayableGbp, one.partnerDiscountSavingGbp, one.totalPromotionalSavingGbp], [108, 10, 10]);
      const ret = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 190, returnJourney: true, returnDiscountRate: 0.05, partnerDiscountRate: 0.1 });
      assert.deepEqual([ret.finalAmountPayableGbp, ret.partnerDiscountSavingGbp, ret.returnJourneySavingGbp, ret.totalPromotionalSavingGbp], [180, 20, 0, 20]);
      const tolls = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 110, dublinTollsGbp: 10, partnerDiscountRate: 0.1 });
      assert.equal(tolls.finalAmountPayableGbp, 100);
      const promo = { code: "MATNI-AAAA-BBBB", discountRate: 0.1, minimumVehicleFareGbp: 0 };
      for (const other of [{ promoCode: promo }, { returnOfferDiscountRate: 0.05 }]) {
        const base = { journeyFareBeforeAirportAccessGbp: 100, ...other };
        assert.equal(composeWebsiteFareBreakdown({ ...base, partnerDiscountRate: 0.1 }).finalAmountPayableGbp, composeWebsiteFareBreakdown(base).finalAmountPayableGbp);
      }
      for (const rate of [undefined, null, 0, -1, 1, 5, NaN]) assert.deepEqual(composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 77.4, partnerDiscountRate: rate }), composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 77.4 }));
    });

    await check("application: checked, stored, emailed to the bookings inbox, and approves nothing", async () => {
      assert.equal((await json(call("/accommodation-partners/apply", { ...application, email: "no" }))).status, 422);
      const from = emails.length;
      assert.equal((await json(call("/accommodation-partners/apply", { ...application, photo }))).status, 200);
      assert.equal((await json(call("/accommodation-partners/apply", { ...application, photo }))).status, 200);
      assert.equal(emails.length - from, 1, "a double press sends one email");
      const mail = emails.at(-1)!;
      assert.ok(String(mail.to).includes("bookings@myairporttaxini.co.uk") && mail.text.includes("Robin Sample") && mail.text.includes("hotel@example.com"));
      const s = (await owner("")).body;
      assert.equal(s.partners.length, 1);
      const p = s.partners[0] as Partner & { link: string | null };
      id = p.id;
      assert.deepEqual([p.status, p.token, p.link, p.listed, s.settings.discountsLive], ["applied", null, null, false, false]);
      assert.equal((await call(`/accommodation-partners/photo/${p.photoId}`)).status, 404, "an applicant's photograph isn't public");
      assert.equal((await json(call("/accommodation-partners/apply", { ...application, company_fax: "x", businessName: "Bot" }))).status, 200);
      assert.equal((await owner("")).body.partners.length, 1, "automatic form-fillers are dropped");
      assert.equal((await json(call("/accommodation-partners/apply", { ...application, businessName: "Second", photo: Buffer.from("<svg/>").toString("base64") }))).status, 422, "only a photograph is accepted");
      let last = 0;
      for (let i = 0; i < 7; i++) last = (await json(call("/accommodation-partners/apply", { ...application, businessName: `Many ${i}` }))).status;
      assert.equal(last, 429, "one visitor can't flood the form");
    });

    await check("owner routes need the owner key", async () => {
      for (const [p, b] of [["", undefined], [`/${id}/approve`, {}], ["/settings", { discountsLive: true }]] as const) {
        assert.equal((await call(`/owner/accommodation-partners${p}`, b)).status, 401);
        assert.equal((await call(`/owner/accommodation-partners${p}`, b, { "X-Owner-Key": "wrong" })).status, 401);
      }
    });

    await check("a link can't be switched on until it is approved, placed and their website checked", async () => {
      assert.equal((await owner(`/${id}/activate`, {})).status, 409);
      assert.equal((await owner(`/${id}/list`, {})).status, 409);
      const a = await owner(`/${id}/approve`, {});
      token = a.body.partner.token;
      assert.match(token, /^[A-Za-z0-9_-]{32}$/);
      assert.equal((await owner(`/${id}/activate`, {})).status, 409);
      assert.equal((await owner(`/${id}/find-address`, {})).body.partner.location.label, HOTEL_LABEL);
      assert.equal((await owner(`/${id}/activate`, {})).status, 409);
      await owner(`/${id}/confirm-address`, {});
      theirPage = () => new Response("<p>Taxi: www.myairporttaxini.co.uk</p>", { headers: { "Content-Type": "text/html" } });
      assert.equal((await owner(`/${id}/check-website`, {})).body.partner.websiteCheck.siteLinkFound, false, "plain text isn't a link");
      assert.deepEqual((await owner(`/${id}/activate`, {})).body.blockers, ["Check that their website links to ours."]);
      // A redirect can't steer the check to a private address.
      const seen = visited.length;
      theirPage = () => new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest" } });
      assert.equal((await owner(`/${id}/check-website`, {})).body.partner.websiteCheck.siteLinkFound, false);
      assert.equal(visited.length, seen + 1);
      theirPage = () => new Response(`<a href="${SITE}/">Taxi</a>`, { headers: { "Content-Type": "text/html" } });
      const c = (await owner(`/${id}/check-website`, {})).body.partner.websiteCheck;
      assert.deepEqual([c.siteLinkFound, c.bookingLinkFound], [true, false]);
      assert.equal((await owner(`/${id}/activate`, {})).body.partner.status, "active");
    });

    await check("the master switch: an active link gives nothing until guest discounts are on", async () => {
      assert.equal((await json(call("/accommodation-partners/link", { token }))).body.reason, "not_live");
      const x = await quote();
      assert.equal((await ask(x, token)).ok, false);
      await refused(pay(x, x.offer.finalAmountPayableGbp, { partnerToken: token }), /isn’t active yet/);
      await owner("/settings", { discountsLive: true });
      const open = (await json(call("/accommodation-partners/link", { token }))).body;
      assert.deepEqual([open.ok, open.name, open.place.label], [true, HOTEL.name, HOTEL_LABEL]);
    });

    await check("guest booking: the discount is worked out by the server, charged, emailed and recorded", async () => {
      const x = await quote();
      assert.ok(x.offer.partnerDiscountSavingGbp > 0);
      const said = await ask(x, token);
      assert.deepEqual([said.ok, said.discountRate], [true, 0.1], JSON.stringify(said));
      await ask(x, token);
      const r = await pay(x, x.offer.finalAmountPayableGbp, { partnerToken: token });
      assert.equal(charged, x.offer.finalAmountPayableGbp);
      const pending = await getPendingCheckout(kv, r.checkoutId!);
      assert.equal(pending?.booking.accommodationPartnerId, id);
      const mails = emails.length;
      const done = await finalizePaidCheckout({ env: env as never, checkoutId: r.checkoutId!, booking: pending!.booking, logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }) });
      assert.equal(done.ok, true);
      await finalizePaidCheckout({ env: env as never, checkoutId: r.checkoutId!, booking: pending!.booking, logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }) });
      const record = await getPaidBookingRecord(kv, (done as { paymentReference: string }).paymentReference);
      assert.deepEqual([record?.accommodationPartnerId, record?.partnerDiscountSavingGbp], [id, x.offer.partnerDiscountSavingGbp]);
      const mail = emails.slice(mails).find((e) => String(e.to).includes(guest.email));
      assert.ok(mail?.text.includes("Accommodation guest discount (10%)"));
      const s = (await owner("")).body;
      const t = s.totals[id];
      assert.deepEqual([t.quotations, t.bookings, t.discountsGbp, t.revenueGbp], [1, 1, x.offer.partnerDiscountSavingGbp, x.offer.finalAmountPayableGbp]);
      assert.equal(s.quotes[0].route, "Property → DUB");
      assert.ok(s.bookings[0].keptGbp > 0, "shown as the booking stands now");
      const kept = JSON.stringify([...partners.data]);
      for (const secret of [guest.name, guest.email, guest.mobile]) assert.ok(!kept.includes(secret), "no guest details in the partner store");
    });

    await check("return booking: 10% in place of the 5%, never both", async () => {
      const x = await quote({ returning: true });
      await pay(x, x.offer.finalAmountPayableGbp, { partnerToken: token });
      assert.equal(charged, x.offer.finalAmountPayableGbp);
      assert.equal(x.offer.returnJourneySavingGbp, 0);
      const lines = formatCustomerPromoPricingLines({ originalEligibleJourneyPriceGbp: x.offer.originalEligibleJourneyPriceGbp, partnerDiscountRate: 0.1, partnerDiscountSavingGbp: x.offer.partnerDiscountSavingGbp, finalAmountPayableGbp: x.offer.finalAmountPayableGbp, airportFixedCostsGbp: x.offer.airportFixedCostsGbp });
      assert.ok(lines.some((l) => l.startsWith("Accommodation guest discount")) && !lines.some((l) => l.startsWith("Return Booking")));
    });

    await check("the normal website: no link, no discount, and prices unchanged", async () => {
      const x = await quote();
      const before = checkouts;
      await assert.rejects(pay(x, x.offer.finalAmountPayableGbp), (e) => isPaymentFareMismatchError(e));
      // Every field a tampered page might send, without a valid link.
      await assert.rejects(pay(x, x.offer.finalAmountPayableGbp, { partnerDiscountRate: 0.9, discountRate: 0.9 }, { accommodationPartnerId: id, partnerDiscountRate: 0.9, partnerDiscountSavingGbp: 90 }), (e) => isPaymentFareMismatchError(e));
      assert.equal(checkouts, before);
      const r = await pay(x, x.standard.finalAmountPayableGbp, {}, { accommodationPartnerId: id, accommodationPartnerName: "x", partnerDiscountSavingGbp: 90 });
      assert.equal(charged, x.standard.finalAmountPayableGbp);
      assert.equal((await getPendingCheckout(kv, r.checkoutId!))?.booking.accommodationPartnerId, undefined, "a claimed partner is ignored");
    });

    await check("manipulation: made-up links, larger discounts, other addresses, swapped places", async () => {
      const x = await quote();
      const good = x.offer.finalAmountPayableGbp;
      for (const t of ["x", newPartnerToken(), `${token.slice(0, 31)}${token[31] === "A" ? "B" : "A"}`, id]) await refused(pay(x, good, { partnerToken: t }), /no longer available/);
      await assert.rejects(pay(x, good - 20, { partnerToken: token }), (e) => isPaymentFareMismatchError(e));
      const home = await quote({ from: HOME });
      await refused(pay(home, home.offer.finalAmountPayableGbp, { partnerToken: token }), /to or from the accommodation/);
      const named = await quote({ label: HOTEL_LABEL, placeId: HOME.placeId });
      await refused(pay(named, named.offer.finalAmountPayableGbp, { partnerToken: token }), /to or from the accommodation/);
      const placed = await quote({ label: HOME.address, placeId: HOTEL.placeId });
      await refused(pay(placed, placed.offer.finalAmountPayableGbp, { partnerToken: token }), /to or from the accommodation/);
      // Quoted for the hotel, then the address changed before paying: the signed quote no longer matches.
      const before = checkouts;
      await assert.rejects(pay(x, good, { partnerToken: token }, { pickupLabel: HOME.address }));
      await assert.rejects(pay(x, good, { partnerToken: token, quoteReceipt: undefined }, { pickupLabel: HOME.address }));
      assert.equal(checkouts, before);
      assert.equal((await ask(home, token)).reason, "address");
      if (signed) {
        const forged = `${x.q.quoteReceipt!.slice(0, -4)}AAAA`;
        assert.equal((await json(call("/accommodation-partners/check", { token, quoteReceipt: forged, journey: x.journey }))).body.ok, false, "a changed quote is refused");
        assert.equal((await json(call("/accommodation-partners/check", { token, quoteReceipt: home.q.quoteReceipt, journey: x.journey }))).body.ok, false, "the signed journey counts, not the one the page claims");
      }
    });

    await check("not with other offers, other vehicles or excluded dates", async () => {
      const x = await quote();
      for (const other of [{ promoCode: "MATNI-AAAA-BBBB" }, { returnOfferToken: "a".repeat(32) }, { smartJourneyOffer: "x" }]) await refused(pay(x, x.offer.finalAmountPayableGbp, { partnerToken: token, ...other }), /can’t be combined/);
      const estate = await quote({ vehicle: ESTATE_VEHICLE });
      await pay(estate, estate.offer.finalAmountPayableGbp, { partnerToken: token });
      const business = await quote({ vehicle: EXECUTIVE_VEHICLE });
      await refused(pay(business, business.offer.finalAmountPayableGbp, { partnerToken: token }), /Saloon and Estate/);
      await savePromoSettings(db, { blackoutDates: [{ from: "2027-03-23", to: "2027-03-25", label: "Invented busy days" }] }, new Date());
      const busy = await quote({ date: "2027-03-24" });
      await refused(pay(busy, busy.offer.finalAmountPayableGbp, { partnerToken: token }), /travel dates/);
      await owner("/settings", { useExcludedDates: false });
      await pay(busy, busy.offer.finalAmountPayableGbp, { partnerToken: token });
      await owner("/settings", { useExcludedDates: true });
    });

    await check("suspend, replace and revoke take effect on the next request", async () => {
      const x = await quote();
      const good = x.offer.finalAmountPayableGbp;
      await owner(`/${id}/suspend`, {});
      await refused(pay(x, good, { partnerToken: token }), /no longer available/);
      assert.equal((await owner(`/${id}/activate`, {})).body.partner.status, "active");
      const old = token;
      token = (await owner(`/${id}/new-link`, {})).body.partner.token;
      assert.notEqual(token, old);
      await refused(pay(x, good, { partnerToken: old }), /no longer available/);
      await refused(pay(x, good, { partnerToken: token }), /isn’t active yet/);
      assert.equal((await owner(`/${id}/activate`, {})).status, 409, "a new link needs a new website check");
      await owner(`/${id}/confirm-website`, {});
      await owner(`/${id}/activate`, {});
      await pay(x, good, { partnerToken: token });
      assert.equal((await owner(`/${id}/edit`, { ...application, address: "99 Example Quay, Belfast BT1 3AA" })).body.partner.status, "suspended", "a changed address switches the link off");
      await owner(`/${id}/edit`, application);
      await owner(`/${id}/find-address`, {});
      await owner(`/${id}/confirm-address`, {});
      await owner(`/${id}/activate`, {});
      await owner(`/${id}/revoke`, {});
      for (const t of [token, old]) await refused(pay(x, good, { partnerToken: t }), /no longer available/);
      assert.equal((await json(call("/accommodation-partners/link", { token }))).body.reason, "unavailable");
      assert.equal((await owner(`/${id}/activate`, {})).status, 409);
      const again = (await owner(`/${id}/approve`, {})).body.partner;
      assert.ok(again.token !== token && again.status === "approved" && activationBlockers(again).length > 0);
      token = again.token;
    });

    await check("public listing: their own website, never the guest link or contact details", async () => {
      const pub = async () => JSON.stringify((await json(call("/accommodation-partners/listings"))).body);
      assert.ok(!(await pub()).includes(HOTEL.name));
      await owner(`/${id}/list`, {});
      const text = await pub();
      assert.ok(text.includes("https://www.sample-hotel.co.uk/"));
      for (const secret of [token, "guest-booking", application.email, application.phone, application.contactName]) assert.ok(!text.includes(secret), secret);
      const p = (await owner("")).body.partners.find((y: Partner) => y.id === id) as Partner;
      assert.deepEqual(Object.keys(publicListing(p)!).sort(), ["description", "id", "location", "name", "photoId", "type", "website"]);
      assert.equal((await call(`/accommodation-partners/photo/${p.photoId}`)).headers.get("Content-Type"), "image/jpeg");
    });

    await check("the store being down never blocks a normal booking, and never gives a discount", async () => {
      const x = await quote();
      const ns = env.ACCOMMODATION_PARTNERS;
      (env as Record<string, unknown>).ACCOMMODATION_PARTNERS = undefined;
      await refused(pay(x, x.offer.finalAmountPayableGbp, { partnerToken: token }), /no longer available/);
      await pay(x, x.standard.finalAmountPayableGbp);
      env.ACCOMMODATION_PARTNERS = ns;
    });

    await check("pages: hidden from search, no link key in the address bar, nothing shows the discount as running", () => {
      const page = (p: string) => readFileSync(p, "utf8");
      for (const p of ["accommodation-partners", "places-to-stay", "guest-booking"]) assert.match(page(`src/app/${p}/page.tsx`), /robots: \{ index: false/);
      assert.ok(!/accommodation-partners|places-to-stay|guest-booking/.test(page("public/sitemap.xml") + page("scripts/generate-sitemap.mjs")));
      assert.match(page("src/lib/guest-link.ts"), /replaceState/);
      assert.match(page("src/components/accommodation-partners/PartnerLaunchNote.tsx"), /aren’t running yet/);
      assert.match(page("workers/addresses/wrangler.toml"), /tag = "v13-accommodation-partners"\nnew_sqlite_classes = \["AccommodationPartners"\]/);
    });
    console.log(`Accommodation partners, ${signed ? "signed" : "unsigned"} quotes: ${passed} checks passed.\n`);
  } finally {
    globalThis.fetch = realFetch;
    (globalThis as { Date: unknown }).Date = RealDate;
  }
}
main(false).then(() => main(true)).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
