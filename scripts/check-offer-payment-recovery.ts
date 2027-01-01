/**
 * A 10% offer lasts longer than a payment page (#1449): what happens when the customer comes back after the page closed.
 *
 *   npm run test:safe -- scripts/check-offer-payment-recovery.ts
 *
 * The Worker's real payment route, with Stripe as in production and reservations enforced. Stripe itself is a stand-in
 * that answers exactly what each check says: nothing is charged or sent. Fictional customers only.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { alex, casey, DUB, taylor } from "./lib/fare-explanation-harness";
import { clock, installOfferStandIns, offerEnv, ON, OWNER_KEY, type OfferEnv } from "./lib/offer-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { configureStripe } from "../shared/stripe-payments";
import { isStripeSessionClosedUnpaid } from "../shared/sumup-checkout";
import { PROMOTIONAL_OFFER_DEFAULT_MINUTES, type WebsiteQuoteOffer } from "../shared/promotional-offer";
import worker from "../workers/addresses/src/index";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { releaseExpiredCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { claimPromotionalOffer, readPromotionalOfferSettings, redeemPromotionalOffer } from "../workers/addresses/src/promotional-offer-store";
import { getQuickQuote } from "../workers/addresses/src/quick-quote-store";

installOfferStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = console.error = () => {};
const MINUTE = 60_000, SITE = "https://www.myairporttaxini.co.uk";

type Session = Record<string, any>;
const pages: Session[] = [];
/** The next answers to "what became of this page": a status refuses, "network" gives no answer. */
const lookups: Array<number | "network"> = [];
const creations: number[] = [];
const outside = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input), method = init.method ?? "GET";
  if (!url.startsWith("https://api.stripe.com/v1")) return outside(input as never, init);
  const path = new URL(url).pathname.slice(3), form = new URLSearchParams(String(init.body ?? ""));
  if (method === "POST" && path === "/checkout/sessions") {
    const refused = creations.shift();
    if (refused) return Response.json({ error: { message: "refused" } }, { status: refused });
    const page = {
      id: `cs_live_recovery${pages.length + 1}`, object: "checkout.session", status: "open", payment_status: "unpaid", currency: "gbp",
      amount_total: Number(form.get("line_items[0][price_data][unit_amount]")), client_reference_id: form.get("client_reference_id"),
      created: Math.floor(Date.now() / 1000), expires_at: Number(form.get("expires_at")), client_secret: "secret", metadata: {}, payment_intent: null,
    };
    pages.push(page);
    return Response.json(page);
  }
  const page = pages.find((p) => path.startsWith(`/checkout/sessions/${p.id}`));
  if (page && method === "GET") {
    const next = lookups.shift();
    if (next === "network") throw new Error("socket closed");
    if (next) return Response.json({ error: { message: "try later" } }, { status: next });
    return Response.json(page);
  }
  throw new Error(`not mocked: ${method} ${path}`);
}) as typeof fetch;

function ledgerNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      list: async ({ prefix }: { prefix: string }) => new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
      get: async (key: string) => (storage.has(key) ? structuredClone(storage.get(key)) : undefined),
      put: async (entries: Record<string, unknown>) => { for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v)); },
      delete: async (keys: string[]) => { for (const k of keys) storage.delete(k); },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => { alarm = at; },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> { const next = chain.then(fn, fn); chain = next.catch(() => undefined); return next; },
  };
  const instance = new BookingReservations(state as never, {});
  return { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
}

async function setUp() {
  const env = Object.assign(await offerEnv(), {
    PAYMENT_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_live_mock_never_sent", STRIPE_PUBLISHABLE_KEY: "pk_live_mock",
    BOOKING_RESERVATIONS: ledgerNamespace(), BOOKING_RESERVATIONS_MODE: "enforce",
  });
  configureStripe(env);
  return env;
}
type Env = Awaited<ReturnType<typeof setUp>>;
async function call(env: OfferEnv, path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await worker.fetch(new Request(`https://internal.invalid${path}`, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}`, ...headers }, body: JSON.stringify(body) }), env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}
let days = 14;
const nextDate = () => { const d = standardFareTestDate(days, "12:00"); days = Math.round((Date.parse(d) - Date.now()) / 86_400_000) + 2; return d; };
const row = (env: Env) => env.sqlite.prepare("SELECT * FROM promotional_offers").get() as Record<string, any>;

/** A customer with the offer, who has opened its payment page once. */
async function opened() {
  clock.shift += 3_600_000; // past the hourly limit on saved quotes
  const env = await setUp(), date = nextDate();
  const quote = await call(env, "/quote/calculate", { pickupAddress: taylor.address, dropoffAddress: DUB, outboundDate: date, outboundTime: "12:00", returnJourney: false, passengers: 2, suitcases: 2, vehicleType: "Saloon", vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4", includeSavedQuoteOffer: true });
  const offer = quote.body.savedQuoteOffer as WebsiteQuoteOffer;
  const claimed = await call(env, "/saved-quotes", {
    channel: "email", customerName: "", customerEmail: alex.email, claimOffer: true, offerTotalPence: offer.totalPence, pricing: { totalAmount: 1 },
    journey: { pickupLabel: taylor.address, dropoffLabel: DUB, airportCode: "DUB", isAirportTrip: true, isFromAirport: false, tripDate: date, tripTime: "12:00", returnJourney: false, passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", tripLabel: "Airport transfer" },
  });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const id = new URL(claimed.body.offer.bookingUrl).searchParams.get("id")!;
  const pay = (who: { name: string; email: string; mobile: string } = alex) => call(env, "/payments", {
    quickQuoteId: id, amount: 1, description: "Test", redirectUrl: `${SITE}/booking-confirmed/`,
    booking: { customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", pickupLabel: taylor.address, dropoffLabel: DUB, tripDate: date, tripTime: "12:00", returnJourney: false, returnDate: "", returnTime: "", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", isAirportTrip: true, isFromAirport: false, airportCode: "DUB", flightNumber: "", returnFlightNumber: "", termsAcceptedAt: new Date().toISOString() },
  });
  pages.length = 0;
  const first = await pay();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(pages.length, 1);
  const holds = async () => (await reservationLedger(env.BOOKING_RESERVATIONS).list(Date.parse(date) - 86_400_000, Date.parse(date) + 2 * 86_400_000)).reservations as Record<string, any>[];
  const live = async () => (await holds()).filter((h) => h.live && h.stage === "held").map((h) => h.checkoutId);
  assert.deepEqual(await live(), [pages[0]!.id], "the page holds the time");
  return { env, id, pay, live, offer, date, page: pages[0]!, expiresAt: claimed.body.offer.expiresAt as string };
}
const close = (page: Session, more: Session = {}) => Object.assign(page, { status: "expired", payment_status: "unpaid", ...more });

let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  clock.shift += 3_600_000;
  lookups.length = creations.length = 0;
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

async function main() {
  await check("the length: 30 minutes until 24 hours is saved, on every channel, and one already sent never moves", async () => {
    const env = await setUp(), db = env.DRIVER_DB;
    env.sqlite.exec("DELETE FROM promotional_offer_settings");
    assert.equal((await readPromotionalOfferSettings(db)).minutes, PROMOTIONAL_OFFER_DEFAULT_MINUTES, "nothing saved");
    assert.equal(PROMOTIONAL_OFFER_DEFAULT_MINUTES, 30);
    for (const json of ["not json", "{}", '{"website":"on","minutes":99999,"minimumVehicleFareGbp":0}', '{"website":"on","minimumVehicleFareGbp":0}']) {
      env.sqlite.prepare("INSERT OR REPLACE INTO promotional_offer_settings (id, json, updated_at) VALUES (1, ?, '2026-12-31')").run(json);
      const read = await readPromotionalOfferSettings(db);
      assert.deepEqual([read.website, read.minutes], ["off", 30], json);
    }
    env.sqlite.prepare("INSERT OR REPLACE INTO promotional_offer_settings (id, json, updated_at) VALUES (1, ?, '2026-12-31')").run('{"website":"on","minutes":30,"minimumVehicleFareGbp":0}');
    assert.deepEqual([(await readPromotionalOfferSettings(db)).website, (await readPromotionalOfferSettings(db)).minutes], ["on", 30], "his present setting is kept as it is");
    const now = new Date(), sent = new Date(now.getTime() + 30 * MINUTE).toISOString();
    await claimPromotionalOffer(db, { id: "sent-before", source: "website", channel: "email", journeyKey: "j", placeKey: null, pickupDate: "2099-01-01", contactHash: "c", amounts: { percent: 10, originalPence: 20000, vehicleFarePence: 20000, savingPence: 2000, totalPence: 18000 }, expiresAt: sent }, now);
    const saved = await worker.fetch(new Request("https://internal.invalid/owner/saved-quote-offer", { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ settings: { ...ON, minutes: 1440 } }) }), env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    assert.equal(saved.status, 200);
    assert.equal((await readPromotionalOfferSettings(db)).minutes, 1440);
    assert.equal(row(env).expires_at, sent);
  });

  await check("only a page Stripe says is expired, unpaid and without a payment under way counts as closed", () => {
    const base = { status: "expired", payment_status: "unpaid", payment_intent: null } as Session;
    const intent = (status: string, more = {}) => ({ id: "pi_1", object: "payment_intent", status, amount: 100, amount_capturable: 0, amount_received: 0, currency: "gbp", created: 1, ...more });
    const closed = (s: Session) => isStripeSessionClosedUnpaid({ ...base, ...s } as never);
    for (const yes of [{}, { payment_intent: intent("requires_payment_method") }, { payment_intent: intent("canceled") }]) assert.equal(closed(yes), true, JSON.stringify(yes));
    for (const no of [
      { status: "open" }, { status: "complete" }, { status: null }, { payment_status: "paid" }, { payment_status: "no_payment_required" }, { payment_intent: "pi_not_expanded" },
      ...["requires_capture", "processing", "succeeded", "requires_action", "requires_confirmation", "something_new"].map((s) => ({ payment_intent: intent(s) })),
      { payment_intent: intent("canceled", { amount_received: 100 }) }, { payment_intent: intent("canceled", { amount_capturable: 100 }) },
      ...[undefined, null, "0", NaN].flatMap((bad) => [{ payment_intent: intent("canceled", { amount_received: bad }) }, { payment_intent: intent("requires_payment_method", { amount_capturable: bad }) }]),
      { payment_intent: {} }, { payment_status: undefined },
      // Only Stripe saying outright that there is no payment (null) will do: missing or malformed is not certain.
      ...[undefined, "", 0, false].map((bad) => ({ payment_intent: bad })),
    ]) assert.equal(closed(no), false, JSON.stringify(no));
  });

  await check("closed unpaid: the old hold is let go, one new page at the same price, however many taps, and the quotation points to it", async () => {
    const c = await opened();
    close(c.page);
    clock.shift += 5 * 60 * MINUTE;
    assert.equal((await c.pay(casey)).body.code, "offer_contact", "still only the customer it was sent to");
    const taps = await Promise.all([c.pay(), c.pay(), c.pay()]);
    assert.equal(taps.filter((r) => r.status === 200).length, 1, JSON.stringify(taps.map((r) => [r.status, r.body])));
    assert.equal(pages.length, 2);
    assert.deepEqual([pages[1]!.amount_total, pages[1]!.amount_total], [c.page.amount_total, c.offer.totalPence]);
    assert.deepEqual(await c.live(), [pages[1]!.id], "only the new page holds the time");
    assert.equal(row(c.env).checkout_key, pages[1]!.id);
    assert.equal((await getQuickQuote(c.env.TRACKING_STORE, c.id))!.checkoutId, pages[1]!.id);
    assert.equal(row(c.env).expires_at, c.expiresAt, "and it still ends when it did");
    assert.equal((await c.pay()).body.checkoutId, pages[1]!.id);
    assert.equal(pages.length, 2);
    // Stripe's late "expired" event for the first page touches nothing of the second.
    assert.equal(await releaseExpiredCheckout(c.env as never, { reference: c.page.client_reference_id, checkoutId: c.page.id }), 0);
    assert.deepEqual(await c.live(), [pages[1]!.id]);
  });

  await check("open, paid, held, going through, not recognised, or Stripe not answering: nothing is released and no second page is made", async () => {
    const intent = (status: string) => ({ id: "pi_1", object: "payment_intent", status, amount: 100, amount_capturable: 0, amount_received: 0, currency: "gbp", created: 1 });
    const cases: Array<[string, Session | number | "network", number]> = [
      ["open", {}, 200],
      ["paid", { status: "complete", payment_status: "paid" }, 409],
      ["a card hold", { status: "complete", payment_intent: intent("requires_capture") }, 409],
      ["going through", { status: "complete", payment_intent: intent("processing") }, 503],
      ["expired but going through", { status: "expired", payment_intent: intent("processing") }, 503],
      ["expired but held", { status: "expired", payment_intent: intent("requires_capture") }, 503],
      ["not recognised", { status: null }, 503],
      ["an error", 500, 503], ["not found", 404, 503], ["too many requests", 429, 503], ["no answer", "network", 503],
    ];
    for (const [name, state, status] of cases) {
      const c = await opened(), before = row(c.env), heldBefore = await c.live();
      if (typeof state === "object") Object.assign(c.page, state); else lookups.push(state);
      const r = await c.pay();
      assert.equal(r.status, status, `${name}: ${JSON.stringify(r.body)}`);
      if (status === 200) assert.equal(r.body.checkoutId, c.page.id, name);
      assert.equal(pages.length, 1, `${name}: no second page`);
      assert.deepEqual(row(c.env), before, `${name}: the offer is untouched`);
      assert.deepEqual(await c.live(), heldBefore, `${name}: the hold is untouched`);
      assert.equal((await getQuickQuote(c.env.TRACKING_STORE, c.id))!.checkoutId, c.page.id, name);
    }
  });

  await check("an open page is handed back after one look: a provider that fails next can't lead to a second page", async () => {
    const c = await opened(), before = row(c.env), held = await c.live();
    lookups.push(0, "network", 500);
    const r = await c.pay();
    assert.deepEqual([r.status, r.body.checkoutId, pages.length], [200, c.page.id, 1], JSON.stringify(r.body));
    assert.equal(lookups.length, 2, "Stripe was asked once");
    assert.deepEqual([row(c.env), await c.live()], [before, held]);
    assert.equal((await c.pay()).status, 503);
    assert.deepEqual([pages.length, row(c.env)], [1, before]);
  });

  await check("Stripe's own signed message about the first page, late, after the offer moved: nothing of the new page is touched", async () => {
    const c = await opened();
    close(c.page);
    assert.equal((await c.pay()).status, 200);
    const before = row(c.env), held = await c.live();
    assert.deepEqual(held, [pages[1]!.id]);
    const tell = async (type: string, session: Session, secret = "whsec_test_only") => {
      const payload = JSON.stringify({ id: "evt_1", object: "event", type, livemode: true, created: Math.floor(Date.now() / 1000), data: { object: session } }), t = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
      return worker.fetch(new Request("https://internal.invalid/payments/stripe-webhook", { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${signature}`, "Content-Type": "application/json" }, body: payload }), Object.assign(c.env, { STRIPE_WEBHOOK_SECRET: "whsec_test_only" }) as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    };
    assert.equal((await tell("checkout.session.expired", c.page, "wrong")).status, 400, "a signature that isn't Stripe's is refused");
    for (let twice = 0; twice < 2; twice += 1) {
      const answer = await tell("checkout.session.expired", c.page), said = await answer.text();
      assert.equal(answer.status, 200, said);
      assert.doesNotMatch(said, /ignored/);
      assert.deepEqual([row(c.env), await c.live(), pages.length], [before, held, 2]);
    }
    assert.equal((await c.pay()).body.checkoutId, pages[1]!.id, "and the new page still opens");
  });

  await check("a failure part way can be tried again: the closed page stays on the quotation until a new one replaces it", async () => {
    // The offers table can't be written after the hold was let go.
    const db = await opened();
    close(db.page);
    clock.shift += 32 * MINUTE; // the page has gone, and its hold has not lapsed by itself yet
    assert.deepEqual(await db.live(), [db.page.id]);
    db.env.sqlite.exec("CREATE TRIGGER no_free BEFORE UPDATE ON promotional_offers WHEN NEW.status = 'issued' BEGIN SELECT RAISE(ABORT, 'down'); END");
    assert.equal((await db.pay()).status, 503);
    assert.equal(pages.length, 1);
    assert.equal(row(db.env).status, "checkout");
    assert.deepEqual(await db.live(), [], "that page's own hold was let go");
    db.env.sqlite.exec("DROP TRIGGER no_free");
    assert.equal((await db.pay()).status, 200);
    assert.deepEqual([pages.length, (await db.live()).length], [2, 1]);

    // Stripe refuses the new page.
    const made = await opened();
    close(made.page);
    creations.push(500);
    assert.equal((await made.pay()).status, 502);
    assert.equal(pages.length, 1);
    assert.equal((await getQuickQuote(made.env.TRACKING_STORE, made.id))!.checkoutId, made.page.id);
    assert.equal(row(made.env).status, "issued");
    assert.deepEqual(await made.live(), []);
    assert.equal((await made.pay()).status, 200);
    assert.deepEqual([pages.length, row(made.env).checkout_key], [2, pages[1]!.id]);
  });

  await check("the time was taken while they were away: no page, and the offer is not spent", async () => {
    const c = await opened();
    const old = (await reservationLedger(c.env.BOOKING_RESERVATIONS).list(Date.parse(c.date) - 86_400_000, Date.parse(c.date) + 2 * 86_400_000)).reservations[0] as Record<string, any>;
    close(c.page);
    await releaseExpiredCheckout(c.env as never, { reference: c.page.client_reference_id, checkoutId: c.page.id });
    const other = await reservationLedger(c.env.BOOKING_RESERVATIONS).hold({ idempotencyKey: "someone-else", kind: "booking", driver: old.driver, vehicle: old.vehicle, startMs: old.startMs, endMs: old.endMs, stage: "held", holdMs: 86_400_000 } as never);
    assert.equal(other.ok, true, JSON.stringify(other));
    const r = await c.pay();
    assert.deepEqual([r.status, r.body.code], [409, "reservation_unavailable"], JSON.stringify(r.body));
    assert.equal(pages.length, 1);
    assert.equal(row(c.env).status, "issued");
  });

  await check("after the deadline no new page; and money that somehow arrives for the first page is recorded, then flagged, never lost", async () => {
    const late = await opened();
    close(late.page);
    clock.shift += Date.parse(late.expiresAt) - Date.now();
    assert.equal((await late.pay()).status, 410);
    assert.equal(pages.length, 1);

    const c = await opened();
    close(c.page);
    assert.equal((await c.pay()).status, 200);
    const claim = { id: row(c.env).id as string, now: new Date() };
    assert.equal(await redeemPromotionalOffer(c.env.DRIVER_DB, { ...claim, bookingReference: "first-page" }), "redeemed");
    assert.equal(await redeemPromotionalOffer(c.env.DRIVER_DB, { ...claim, bookingReference: "second-page" }), "conflict", "the owner is told");
    assert.equal(row(c.env).booking_reference, "first-page");
  });

  realLog(`\nOffer payment recovery: all ${groups} groups passed.`);
}
main().catch((error) => { realLog(error); process.exit(1); });
