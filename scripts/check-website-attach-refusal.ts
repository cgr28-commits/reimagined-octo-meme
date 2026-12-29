/**
 * Booking protection: a website payment page whose hold was released while the page was being made is closed, never
 * handed out (independent review of #1246, 19 Dec 2026). The website checkout holds the driver's time, asks Stripe for
 * the page, then ties the hold to it. If the hold was released in between (time paid for by another booking, or an
 * owner's journey added over it, closes the unpaid holds there), the page used to be handed out anyway, so it could be
 * paid with nothing holding the time. Now, enforced, the page is expired at once, the hold released, and the customer
 * told the time is no longer available (409), as for a quotation's page. Watch-only never refuses or closes a page.
 *
 * Real Worker route (/payments) with the real quote, receipt and reservation ledger class; Stripe, the route lookup
 * and email are mocked; in-memory storage. Fictional customers; no network; no fares printed.
 *
 * Run: npx tsx scripts/check-website-attach-refusal.ts
 */
import assert from "node:assert/strict";
import reviewed from "./fixtures/reviewed-airport-routes.json";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import worker from "../workers/addresses/src/index";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { RESERVATION_TAKEN_MESSAGE, syncManualJourneys } from "../workers/addresses/src/booking-reservations-wiring";

const ORIGIN = "https://www.myairporttaxini.co.uk";
// A month ahead: well outside the short-notice rules, and inside the 60 days the owner's own journeys are protected for.
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 30 * 86_400_000));
const SALOON = "Standard Saloon (1–4 passengers)";
const DUB = SERVED_AIRPORTS.find((airport) => airport.code === "DUB")!;

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
// The Worker logs every quote it calculates, with its fare; this check prints no fares.
const realLog = console.log;
console.log = (...args: unknown[]) => {
  if (String(args[0] ?? "").startsWith('{"event"')) return;
  realLog(...args);
};

// ── Stand-ins: the ledger's Durable Object and KV ─────────────────────────────────────────────────
function ledgerNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return {
    idFromName: (n: string) => n,
    get: () => ({ fetch: async (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
  } as unknown as DurableObjectNamespace;
}
const RES_NS = ledgerNamespace();
const ledger = reservationLedger(RES_NS);
const store = new Map<string, string>();
const kv = {
  async get(key: string, type?: unknown) {
    const value = store.get(key);
    const json = type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json");
    return value == null ? null : json ? JSON.parse(value) : value;
  },
  async put(key: string, value: string) {
    store.set(key, value);
  },
  async delete(key: string) {
    store.delete(key);
  },
  async list(opts: { prefix?: string; limit?: number } = {}) {
    const keys = [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
    const limit = opts.limit ?? 1000;
    return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit, cursor: "" };
  },
} as unknown as KVNamespace;

// ── Mocked outside services: the route lookup, Stripe and email ───────────────────────────────────
type Session = { id: string; status: "open" | "complete" | "expired"; expires_at: number; client_reference_id: string };
const sessions = new Map<string, Session>();
/** Runs while Stripe is making the page (between the hold and tying it to the page). */
let whileThePageIsMade: ((checkoutReference: string) => Promise<void>) | null = null;
const unexpected: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname === "places.googleapis.com") {
    return Response.json({
      id: reviewed.placeId,
      formattedAddress: reviewed.address,
      displayName: { text: "152-154 Holywood Road" },
      types: ["street_address"],
      location: { latitude: reviewed.lat, longitude: reviewed.lng },
      addressComponents: [
        { longText: "152-154", types: ["street_number"] },
        { longText: "Holywood Road", types: ["route"] },
        { longText: "BT4 1NY", types: ["postal_code"] },
        { longText: "United Kingdom", shortText: "GB", types: ["country"] },
      ],
    });
  }
  if (url.pathname.includes("/route/v1/driving/")) {
    const coords = decodeURIComponent(url.pathname).split("/driving/")[1]!;
    const address = `${reviewed.lng},${reviewed.lat}`;
    const airport = SERVED_AIRPORTS.find((item) => coords.includes(`${item.lng},${item.lat}`));
    if (!airport || !coords.includes(address)) return Response.json({ code: "NoRoute" }, { status: 400 });
    const direction = coords.startsWith(address) ? "dropoff" : "pickup";
    const route = reviewed.routes.find((item) => item.airport === airport.code && item.direction === direction)!;
    return Response.json({ code: "Ok", routes: [{ distance: route.distanceMetres, duration: route.durationSeconds }] });
  }
  if (url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const form = new URLSearchParams(await request.text());
    const session: Session = {
      id: `cs_test_websiteattach${sessions.size + 1}`,
      status: "open",
      expires_at: Number(form.get("expires_at")),
      client_reference_id: form.get("client_reference_id") ?? "",
    };
    sessions.set(session.id, session);
    if (whileThePageIsMade) await whileThePageIsMade(session.client_reference_id);
    return Response.json({ ...session, object: "checkout.session", created: Math.floor(Date.now() / 1000), payment_status: "unpaid", client_secret: `${session.id}_secret_fixture`, currency: "gbp" });
  }
  const expire = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
  if (url.hostname === "api.stripe.com" && request.method === "POST" && expire) {
    const s = sessions.get(expire[1]!);
    if (!s || s.status !== "open") return Response.json({ error: { message: "Only open sessions can be expired" } }, { status: 400 });
    s.status = "expired";
    return Response.json({ ...s, object: "checkout.session" });
  }
  if (url.hostname === "api.resend.com") return Response.json({ id: "mock-email" });
  unexpected.push(`${request.method} ${url.origin}${url.pathname}`);
  return new Response(JSON.stringify({ error: "no network in this check" }), { status: 503 });
}) as typeof fetch;

// ── Environment and helpers ─────────────────────────────────────────────────────────────────────
let customer = 0;
const env: Record<string, unknown> = {
  TRACKING_STORE: kv,
  GOOGLE_PLACES_API_KEY: "mock-google",
  SUMUP_API_KEY: "mock-sumup",
  SUMUP_MERCHANT_CODE: "mock-merchant",
  QUOTE_RECEIPT_SECRET: "isolated-receipt-secret",
  PUBLIC_SITE_ORIGIN: ORIGIN,
  RESEND_API_KEY: "mock-email",
  BOOKING_TO_EMAIL: "owner@example.invalid",
  BOOKING_FROM_EMAIL: "bookings@example.invalid",
  PAYMENT_PROVIDER: "stripe-test",
  STRIPE_SECRET_KEY: "sk_test_isolated_fixture_only",
  BOOKING_RESERVATIONS: RES_NS,
  BOOKING_RESERVATIONS_MODE: "enforce",
};

async function quote(time: string): Promise<Record<string, unknown>> {
  const response = await handleQuoteCalculateRequest(
    new Request("https://worker.invalid/quote/calculate", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({
        pickupAddress: reviewed.address,
        dropoffAddress: DUB.formattedAddress,
        pickupPlaceId: reviewed.placeId,
        dropoffPlaceId: DUB.placeId,
        returnJourney: false,
        journeyMode: "one-way",
        outboundDate: DAY,
        outboundTime: time,
        returnDate: "",
        returnTime: "",
        passengers: 1,
        suitcases: 1,
        vehicleType: SALOON,
        quoteProtocol: "optional-terminal-access-v4",
      }),
    }),
    ORIGIN,
    env as never,
  );
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.ok, true, "the quote is calculated");
  return body;
}

/** The website checkout for a Dublin Airport drop-off at `time`, through the real /payments route. */
async function checkout(time: string) {
  customer += 1;
  const email = `website-attach-${customer}@example.invalid`;
  env.STRIPE_TEST_EMAILS = email;
  const q = await quote(time);
  const booking = {
    customerName: `Fictional Customer ${customer}`,
    customerEmail: email,
    mobileNumber: "07700900123",
    pickupLabel: reviewed.address,
    dropoffLabel: DUB.formattedAddress,
    tripLabel: "Airport drop-off",
    tripDate: DAY,
    tripTime: time,
    returnDate: "",
    returnTime: "",
    returnJourney: false,
    passengers: 1,
    suitcases: 1,
    vehicle: SALOON,
    isAirportTrip: true,
    isFromAirport: false,
    airportCode: "DUB",
    flightNumber: "EI123",
    returnFlightNumber: "",
    termsAcceptedAt: new Date().toISOString(),
  };
  const pay = async (acceptedFinalAmountGbp: number) => {
    const response = await worker.fetch(
      new Request("https://worker.invalid/payments", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          booking,
          pickupPlaceId: reviewed.placeId,
          dropoffPlaceId: DUB.placeId,
          quoteReceipt: q.quoteReceipt,
          quoteProtocol: "optional-terminal-access-v4",
          amount: q.amount,
          acceptedFinalAmountGbp,
          journeyFareGbp: q.journeyFareGbp,
          airportFixedCostsGbp: q.airportFixedCostsGbp,
          description: "Isolated website attach test",
          redirectUrl: `${ORIGIN}/booking-confirmed/`,
        }),
      }),
      env as never,
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  // The amount the server charges, read from its own "price changed" answer (never printed).
  const probe = await pay(1);
  assert.equal(probe.status, 409, "an amount the customer did not see is refused");
  assert.equal(probe.body.code, "fare_mismatch");
  return pay(Number(probe.body.serverAmountGbp));
}

const live = async (prefix: string) =>
  (await ledger.list(0, 9e15)).reservations.filter((r) => r.idempotencyKey.startsWith(prefix) && r.stage !== "released" && r.stage !== "invalidated");
/** The owner adds his own appointment over that time (it reaches the ledger through the owner-journey sync). */
const ownerAppointment = (time: string) => () =>
  syncManualJourneys(
    env as never,
    [{ id: `personal-${time}`, kind: "personal", label: "Appointment", date: DAY, time, from: { label: "Belfast" }, to: { label: "Belfast" }, durationMinutes: 120 } as never],
    Date.now(),
    () => undefined,
  ).then(() => undefined);

async function main() {
  // ── 1. An untouched hold gets its page, tied to it, as before ───────────────────────────────────
  {
    const r = await checkout("09:00");
    assert.equal(r.status, 200, JSON.stringify({ code: r.body.code, error: r.body.error }));
    const id = String(r.body.checkoutId);
    assert.ok(String(r.body.paymentUrl).startsWith(ORIGIN), "the payment page is handed out");
    assert.equal(sessions.get(id)?.status, "open");
    const holds = (await ledger.list(0, 9e15)).reservations.filter((h) => h.stage === "held" && h.checkoutId === id);
    assert.equal(holds.length, 1, "the hold is tied to the page");
    assert.ok(await getPendingCheckout(kv, id), "the pending payment is recorded");
    ok("1. a website checkout whose hold is untouched gets its payment page, tied to the hold");
  }

  // ── 2. The hold is closed while the page is made: the page is closed, the customer refused (409) ──
  {
    let reference = "";
    whileThePageIsMade = async (checkoutReference) => {
      reference = checkoutReference;
      assert.equal((await live(`chk:${checkoutReference}:`)).length, 1, "the time was held before the page was made");
      await ownerAppointment("13:30")();
      assert.equal((await live(`chk:${checkoutReference}:`)).length, 0, "the owner's own journey closed the unpaid hold");
    };
    const before = sessions.size;
    const r = await checkout("14:00");
    whileThePageIsMade = null;
    assert.equal(sessions.size, before + 1, "one Stripe page was made");
    const page = [...sessions.values()].at(-1)!;
    assert.equal(r.status, 409, `the customer is refused rather than handed a page nothing holds (${r.status})`);
    assert.equal(r.body.code, "reservation_unavailable");
    assert.equal(r.body.error, RESERVATION_TAKEN_MESSAGE, "the customer is told the time is no longer available");
    assert.equal(r.body.paymentUrl, undefined, "no payment page is handed out");
    assert.equal(page.status, "expired", "that Stripe page is closed at once, so it can never be paid");
    assert.equal(await getPendingCheckout(kv, page.id), null, "no pending payment is recorded for the closed page");
    assert.equal((await live(`chk:${reference}:`)).length, 0, "nothing is left held for it");
    assert.equal((await live("manual:")).length, 1, "the owner's own journey keeps its time");
    ok("2. a website hold closed while its payment page is made: the page is expired at once, the hold released, and the customer refused (409)");
  }

  // ── 3. Watch-only never refuses or closes a page ───────────────────────────────────────────────
  {
    env.BOOKING_RESERVATIONS_MODE = "shadow";
    whileThePageIsMade = async (checkoutReference) => {
      // Watch-only never closes pages for the owner's journeys, so the hold is released directly.
      await ledger.release({ idempotencyKey: `chk:${checkoutReference}:outbound` }, "test: released while the page was made");
    };
    const r = await checkout("17:00");
    whileThePageIsMade = null;
    env.BOOKING_RESERVATIONS_MODE = "enforce";
    assert.equal(r.status, 200, `watch-only hands the page out as before (${r.status})`);
    assert.equal(sessions.get(String(r.body.checkoutId))?.status, "open", "watch-only leaves the page open");
    ok("3. watch-only never refuses or closes a website page");
  }

  assert.deepEqual(unexpected, [], `no unexpected network calls: ${unexpected.join(", ")}`);
  console.log(`\nAll website payment-page hold checks passed (${passed}). Fictional customers; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
