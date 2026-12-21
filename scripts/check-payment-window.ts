/**
 * 30-minute payment window (owner request, 21 Dec 2026), on top of the double-booking protection live since 21 Dec:
 *   W1. A payment page made while reservations are enforced asks Stripe for a 30-minute page (sent as 31 minutes:
 *       Stripe refuses anything under 30 minutes from its own clock), within Stripe's 30 min to 24 h limits.
 *   W2. Its reservation is held for the whole time the page can be paid, plus 15 minutes' grace, so a payment that
 *       succeeds at the last moment never lands on unprotected time.
 *   W3. The page reports "reserved" only when its own reservation is genuinely held: every leg of a return, attached
 *       to this very page, not paid yet, not lapsed or released; never in watch-only mode or if the ledger can't answer.
 *   W4. Stripe's "expired" (the page can no longer be paid) lets the page's unpaid holds go at once, both legs of a
 *       return, and nothing else: not a paid page (a delayed or out-of-order event), not another page's hold, not
 *       twice; a newcomer can then book that time.
 *   W5. Wiring and wording: the webhook releases only for a session Stripe reports expired AND unpaid; the session
 *       lookup skips short-notice card holds and refund tests; the payment page shows the owner's exact wording
 *       immediately above the pay button, only when the server says the journey is reserved, keeps the Stripe
 *       reassurance, and no longer promises a 24-hour link.
 *   W6. A failed card payment can be tried again on the same page while it is payable: the hold stays put and the
 *       page still reports it reserved; a rival customer can't take that time meanwhile.
 * Runs the real ledger class with an in-process Durable Object stand-in. Fictional bookings, no network.
 *
 * Run: npx tsx scripts/check-payment-window.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import {
  attachCheckoutChecked,
  CHECKOUT_PAGE_MINUTES,
  checkoutReservationStatus,
  confirmPaid,
  RESERVATION_GRACE_MINUTES,
  expiredPageFromStripeEvent,
  releaseExpiredCheckout,
  reservedUntilForPage,
  reserveForCheckout,
} from "../workers/addresses/src/booking-reservations-wiring";
import { configureStripe, createStripeCheckoutSession } from "../shared/stripe-payments";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

function fakeNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  let down = false;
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
    ns: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: (url: string, init: RequestInit) => (down ? Promise.resolve(new Response("down", { status: 503 })) : instance.fetch(new Request(url, init))),
      }),
    } as unknown as DurableObjectNamespace,
    setDown: (v: boolean) => {
      down = v;
    },
  };
}

const quiet = () => undefined;
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 30 * 86_400_000));
const RET = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 37 * 86_400_000));
const booking = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: time,
  pickupLabel: "Lisburn BT28",
  dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
  routeDurationMinutes: 30,
  vehicle: "Standard Saloon (1–4 passengers)",
  status: "confirmed",
  ...extra,
});
const set = (mode = "enforce") => {
  const { ns, setDown } = fakeNamespace();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: mode };
  return { env: env as never, ledger: reservationLedger(ns as never), setDown };
};
type Entry = { stage: string; checkoutId?: string | null; expiresAtMs?: number | null; payableUntilMs?: number | null; idempotencyKey?: string };
const entries = async (ledger: ReturnType<typeof reservationLedger>, ref: string) =>
  ((await ledger.list(Date.now() - 86_400_000, Date.now() + 90 * 86_400_000)).reservations as Entry[]).filter((r) => String(r.idempotencyKey ?? "").startsWith(`chk:${ref}:`));
const live = (list: Entry[]) => list.filter((r) => r.stage !== "released" && r.stage !== "invalidated");

/** A payment page as /payments makes it: reserve, then attach the Stripe page with its real expiry. */
async function openPage(env: never, b: Record<string, unknown>, ref: string, checkoutId: string, payableUntilMs = Date.now() + 31 * 60_000) {
  const r = await reserveForCheckout(env, { booking: b as never, reference: ref, channel: "website" }, quiet);
  if (!r.ok) return { ok: false as const, r };
  const attached = await attachCheckoutChecked(env, r, checkoutId, payableUntilMs);
  return { ok: true as const, r, attached, payableUntilMs };
}

async function main() {
  // ── W1. Stripe is asked for a 30-minute page, inside Stripe's limits ─────────────────────────────
  {
    assert.equal(CHECKOUT_PAGE_MINUTES, 30, "payment pages last 30 minutes while enforced");
    const sent: string[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ id: "cs_test_window1", client_secret: "cs_test_window1_secret", created: Math.floor(Date.now() / 1000), expires_at: Math.floor(Date.now() / 1000) + 31 * 60, url: null }), { status: 200 });
    }) as typeof fetch;
    configureStripe({ STRIPE_SECRET_KEY: "sk_test_fictional", STRIPE_PUBLISHABLE_KEY: "pk_test_fictional" } as never);
    const before = Math.floor(Date.now() / 1000);
    await createStripeCheckoutSession({ amount: 45, description: "Fictional journey", checkoutReference: "PW-W1", returnUrl: "https://example.test/done/", siteOrigin: "https://example.test", expiresInSeconds: CHECKOUT_PAGE_MINUTES * 60 });
    const params = new URLSearchParams(sent[0]);
    const expiresAt = Number(params.get("expires_at"));
    const after = Math.floor(Date.now() / 1000);
    assert.ok(expiresAt - after >= 30 * 60 && expiresAt - before <= 31 * 60 + 1, `page lasts 30-31 minutes (got ${expiresAt - before} s)`);
    assert.ok(expiresAt - before <= 24 * 3600, "within Stripe's 24-hour maximum");
    // Without the enforced window the old 23-hour page is unchanged (watch-only and other payment kinds).
    sent.length = 0;
    await createStripeCheckoutSession({ amount: 45, description: "Fictional journey", checkoutReference: "PW-W1b", returnUrl: "https://example.test/done/", siteOrigin: "https://example.test" });
    const plain = Number(new URLSearchParams(sent[0]).get("expires_at"));
    assert.ok(plain - before > 22 * 3600 && plain - before <= 23 * 3600, "pages without the window keep their 23-hour life");
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      throw new Error(`Unexpected network call ${String(input)}`);
    }) as typeof fetch;
    const src = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(src, /const reservedPageSeconds = reservation\?\.ok && reservation\.payableMinutes \? reservation\.payableMinutes \* 60 : undefined;/, "website payments pass the window to Stripe");
    assert.match(src, /\.\.\.\(reservedPageSeconds \? \{ expiresInSeconds: reservedPageSeconds \} : \{\}\)/, "only when a reservation was made");
    ok("W1. an enforced payment page asks Stripe for 30 minutes (sent as 31, inside Stripe's 30 min to 24 h); other pages unchanged");
  }

  // ── W2. The hold covers the whole payable time plus grace ───────────────────────────────────────
  {
    const { env, ledger } = set();
    const page = await openPage(env, booking("pi_test_w2", "09:00"), "PW-W2", "cs_test_w2");
    assert.ok(page.ok && page.attached, "page made and attached");
    const [e] = live(await entries(ledger, "PW-W2"));
    assert.equal(e.stage, "held");
    assert.equal(e.checkoutId, "cs_test_w2");
    assert.equal(e.payableUntilMs, page.payableUntilMs, "the hold knows when the page stops being payable");
    assert.ok((e.expiresAtMs ?? 0) >= page.payableUntilMs! + RESERVATION_GRACE_MINUTES * 60_000, "held until 15 minutes after the page closes");
    // A rival customer can't take that time while the page can be paid.
    const rival = await reserveForCheckout(env, { booking: booking("pi_test_w2r", "09:10") as never, reference: "PW-W2R", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a rival is refused while the page is payable");
    ok("W2. the reservation is held for the whole payable time plus 15 minutes; a rival is refused meanwhile");
  }

  // ── W3. "Reserved" only when genuinely held ─────────────────────────────────────────────────────
  {
    const { env, setDown } = set();
    const one = booking("pi_test_w3", "09:00");
    const page = await openPage(env, one, "PW-W3", "cs_test_w3");
    assert.ok(page.ok);
    const st = await checkoutReservationStatus(env, { reference: "PW-W3", checkoutId: "cs_test_w3", booking: one }, quiet);
    assert.ok(st.held && st.payableUntilMs === page.payableUntilMs, "held, until the page stops being payable");
    assert.equal((await checkoutReservationStatus(env, { reference: "PW-W3", checkoutId: "cs_test_other", booking: one }, quiet)).held, false, "another page's hold doesn't count");
    assert.equal((await checkoutReservationStatus(env, { reference: "PW-NONE", checkoutId: "cs_test_w3", booking: one }, quiet)).held, false, "no hold, no notice");
    setDown(true);
    assert.equal((await checkoutReservationStatus(env, { reference: "PW-W3", checkoutId: "cs_test_w3", booking: one }, quiet)).held, false, "ledger not answering: no notice");
    setDown(false);
    // Paid: no longer "reserved for 30 minutes" (it's booked).
    await confirmPaid(env, { booking: one as never, checkoutReference: "PW-W3", paymentReference: "pi_test_w3" }, quiet);
    assert.equal((await checkoutReservationStatus(env, { reference: "PW-W3", checkoutId: "cs_test_w3", booking: one }, quiet)).held, false, "a paid page isn't shown as a 30-minute reservation");

    // Return journey: both legs must be held.
    const ret = booking("pi_test_w3ret", "11:00", { returnJourney: true, returnDate: RET, returnTime: "15:00", returnRouteDurationMinutes: 30 });
    const rp = await openPage(env, ret, "PW-W3RET", "cs_test_w3ret");
    assert.ok(rp.ok && rp.attached);
    assert.ok((await checkoutReservationStatus(env, { reference: "PW-W3RET", checkoutId: "cs_test_w3ret", booking: ret }, quiet)).held, "both legs held: reserved");
    const { ledger } = { ledger: reservationLedger((env as { BOOKING_RESERVATIONS: never }).BOOKING_RESERVATIONS) };
    await ledger.release({ idempotencyKey: "chk:PW-W3RET:return" }, "test: return leg gone");
    assert.equal((await checkoutReservationStatus(env, { reference: "PW-W3RET", checkoutId: "cs_test_w3ret", booking: ret }, quiet)).held, false, "one leg missing: not reserved");

    // Watch-only: never shown.
    const shadow = set("shadow");
    const sp = await openPage(shadow.env, booking("pi_test_w3s", "13:00"), "PW-W3S", "cs_test_w3s");
    assert.ok(sp.ok);
    assert.equal((await checkoutReservationStatus(shadow.env, { reference: "PW-W3S", checkoutId: "cs_test_w3s", booking: booking("pi_test_w3s", "13:00") }, quiet)).held, false, "watch-only: no reservation wording");
    ok("W3. the page is 'reserved' only when its own hold is live on every leg (not paid, not another page's, not watch-only, not when the ledger is down)");
  }

  // ── W4. Stripe "expired" lets the unpaid hold go at once, and nothing else ─────────────────────
  {
    const { env, ledger } = set();
    // Return journey, unpaid, expired by Stripe.
    const ret = booking("pi_test_w4", "09:00", { returnJourney: true, returnDate: RET, returnTime: "16:00", returnRouteDurationMinutes: 30 });
    assert.ok((await openPage(env, ret, "PW-W4", "cs_test_w4")).ok);
    assert.equal(live(await entries(ledger, "PW-W4")).length, 2);
    // An event for a different page under that reference releases nothing.
    assert.equal(await releaseExpiredCheckout(env, { reference: "PW-W4", checkoutId: "cs_test_someother" }, quiet), 0, "another page's expiry doesn't touch this hold");
    assert.equal(await releaseExpiredCheckout(env, { reference: "PW-W4", checkoutId: "cs_test_w4" }, quiet), 2, "both legs released when Stripe expires the page");
    assert.equal(live(await entries(ledger, "PW-W4")).length, 0);
    assert.equal(await releaseExpiredCheckout(env, { reference: "PW-W4", checkoutId: "cs_test_w4" }, quiet), 0, "a repeated event does nothing more");
    const newcomer = await reserveForCheckout(env, { booking: booking("pi_test_w4n", "09:10") as never, reference: "PW-W4N", channel: "website" }, quiet);
    assert.ok(newcomer.ok, "the freed time can be booked straight away");

    // Paid page, then a delayed/out-of-order "expired" event: the booking keeps its time.
    const p = booking("pi_test_w4p", "13:00");
    assert.ok((await openPage(env, p, "PW-W4P", "cs_test_w4p")).ok);
    await confirmPaid(env, { booking: p as never, checkoutReference: "PW-W4P", paymentReference: "pi_test_w4p" }, quiet);
    assert.equal(await releaseExpiredCheckout(env, { reference: "PW-W4P", checkoutId: "cs_test_w4p" }, quiet), 0, "a paid booking is never released by an expiry event");
    const kept = live(await entries(ledger, "PW-W4P"));
    assert.equal(kept.length, 1);
    assert.equal(kept[0].stage, "confirmed", "still confirmed");

    // Reservations off: nothing at all.
    const off = set("off");
    assert.equal(await releaseExpiredCheckout(off.env, { reference: "PW-W4", checkoutId: "cs_test_w4" }, quiet), 0);
    ok("W4. Stripe's expiry frees both legs of the unpaid page at once; a paid page, another page, a repeat or reservations off release nothing");
  }

  // ── W5. Wiring and customer wording ─────────────────────────────────────────────────────────────
  {
    const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(idx, /const expiredPage = expiredPageFromStripeEvent\(event as never\);\s*if \(expiredPage && expiredPage\.checkoutId === sessionId\) \{\s*await releaseExpiredCheckout\(env as never, expiredPage\)/, "the webhook uses the tested decision");
    assert.match(idx, /if \(!base\.holdKind && session\.client_reference_id && env\.TRACKING_STORE\)/, "short-notice card holds never get the 30-minute wording");
    assert.match(idx, /pending && !pending\.isRefundTest && pending\.checkoutKind !== "short-notice-hold"/, "nor refund tests");
    assert.match(idx, /const untilMs = reservedUntilForPage\(\{ status: st, stripeExpiresAtMs:/, "the session lookup uses the tested decision");
    const page = readFileSync("src/app/pay/card/StripeCardPayClient.tsx", "utf8");
    const wording =
      "Your journey is reserved for 30 minutes. Please complete your secure payment within this time to confirm\n              your booking. After this time, availability will need to be checked again.";
    assert.ok(page.includes(wording), "the owner's exact wording");
    const noticeAt = page.indexOf("data-pay-reserved-notice");
    const buttonAt = page.indexOf("onClick={() => void confirmPayment()}");
    assert.ok(noticeAt > 0 && buttonAt > noticeAt && buttonAt - noticeAt < 900, "immediately above the pay button");
    assert.match(page, /\{view !== "loading" && elementsReady && info\?\.reservedUntil \? \(\s*<p/, "shown only when the server says the journey is reserved");
    assert.ok(page.includes("Secured by Stripe — we never see your card details."), "the Stripe reassurance stays");
    assert.ok(!page.includes("Payment links last 24 hours"), "no 24-hour promise any more");
    assert.match(page, /else if \(s\.status !== "open"\) setView\(\(v\) => \(v === "ready" \? "expired" : v\)\);\s*else timer = window\.setTimeout\(ask, 30_000\);/, "an ended page shows as expired (asking again every 30 s), never during a payment in progress");
    ok("W5. the webhook, the session lookup and the payment page are wired as intended; the wording is exact, above the button, only when reserved");
  }

  // ── W6. A failed payment can be retried on the same page ───────────────────────────────────────
  {
    const { env, ledger } = set();
    const b = booking("pi_test_w6", "10:00");
    const page = await openPage(env, b, "PW-W6", "cs_test_w6");
    assert.ok(page.ok);
    // A declined card changes nothing in the ledger: the page and its hold stay as they were.
    const before = live(await entries(ledger, "PW-W6"));
    assert.equal(before.length, 1);
    assert.equal(before[0].stage, "held");
    assert.ok((await checkoutReservationStatus(env, { reference: "PW-W6", checkoutId: "cs_test_w6", booking: b }, quiet)).held, "still reserved for the retry");
    const rival = await reserveForCheckout(env, { booking: booking("pi_test_w6r", "10:05") as never, reference: "PW-W6R", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a rival can't take the time during the retry");
    const c = await confirmPaid(env, { booking: b as never, checkoutReference: "PW-W6", paymentReference: "pi_test_w6" }, quiet);
    assert.equal(c.confirmed, 1, "the retry's payment confirms the same reservation once");
    ok("W6. after a declined card the same page stays reserved for a retry; the retry confirms it once");
  }

  // ── W7. Release on expiry never beats a payment: processing, a payment between look-up and release, no page id ──
  {
    const { env, ledger } = set();
    const b = booking("pi_test_w7", "12:00");
    assert.ok((await openPage(env, b, "PW-W7", "cs_test_w7")).ok);
    await ledger.processing({ idempotencyKey: "chk:PW-W7:outbound", paymentReference: "pi_test_w7" } as never);
    assert.equal(await releaseExpiredCheckout(env, { reference: "PW-W7", checkoutId: "cs_test_w7" }, quiet), 0, "a payment in progress keeps its time");
    assert.equal(live(await entries(ledger, "PW-W7"))[0].stage, "processing");
    // A payment confirmed between the look-up and the release: the release must not take it.
    const racy = set();
    const rb = booking("pi_test_w7r", "15:00");
    assert.ok((await openPage(racy.env, rb, "PW-W7R", "cs_test_w7r")).ok);
    const ns = (racy.env as { BOOKING_RESERVATIONS: { get: (id: unknown) => { fetch: (u: string, i: RequestInit) => Promise<Response> }; idFromName: (n: string) => unknown } }).BOOKING_RESERVATIONS;
    const realGet = ns.get.bind(ns);
    let paidInBetween = false;
    ns.get = (id: unknown) => {
      const stub = realGet(id);
      return {
        fetch: async (u: string, init: RequestInit) => {
          const op = JSON.parse(String(init.body ?? "{}")) as { op?: string };
          if (op.op === "release" && !paidInBetween) {
            paidInBetween = true;
            await confirmPaid(racy.env, { booking: rb as never, checkoutReference: "PW-W7R", paymentReference: "pi_test_w7r" }, quiet);
          }
          return stub.fetch(u, init);
        },
      };
    };
    assert.equal(await releaseExpiredCheckout(racy.env, { reference: "PW-W7R", checkoutId: "cs_test_w7r" }, quiet), 0, "paid in between: nothing released");
    assert.ok(paidInBetween);
    ns.get = realGet;
    assert.equal(live(await entries(racy.ledger, "PW-W7R"))[0].stage, "confirmed", "the payment keeps its time");
    // No page named: nothing, and no notice.
    assert.equal(await releaseExpiredCheckout(env, { reference: "PW-W7", checkoutId: "" }, quiet), 0);
    assert.equal((await checkoutReservationStatus(env, { reference: "PW-W7", checkoutId: "", booking: b }, quiet)).held, false);
    ok("W7. an expiry never releases a payment in progress or one confirmed between look-up and release; no page id does nothing");
  }

  // ── W8. The time shown to the customer ──────────────────────────────────────────────────────────
  {
    const now = Date.now();
    const held = (p: number | null) => ({ held: true as const, payableUntilMs: p });
    assert.equal(reservedUntilForPage({ status: held(now + 31 * 60_000), stripeExpiresAtMs: now + 31 * 60_000, nowMs: now }), now + 31 * 60_000, "Stripe's own expiry is shown");
    assert.equal(reservedUntilForPage({ status: { held: false }, stripeExpiresAtMs: now + 31 * 60_000, nowMs: now }), null, "not held: nothing");
    assert.equal(reservedUntilForPage({ status: held(null), stripeExpiresAtMs: now + 31 * 60_000, nowMs: now }), null, "a hold that doesn't know when its page closes: nothing");
    assert.equal(reservedUntilForPage({ status: held(now + 31 * 60_000), stripeExpiresAtMs: now + 23 * 3_600_000, nowMs: now }), null, "a page that outlives its hold: nothing");
    assert.equal(reservedUntilForPage({ status: held(now - 1000), stripeExpiresAtMs: now - 1000, nowMs: now }), null, "already ended: nothing");
    // The review's case: a hold attached in watch-only to a 23-hour page, then enforcement switched on.
    const { env } = set("shadow");
    const sb = booking("pi_test_w8", "08:00");
    const page = await openPage(env, sb, "PW-W8", "cs_test_w8", now + 23 * 3_600_000);
    assert.ok(page.ok);
    (env as { BOOKING_RESERVATIONS_MODE: string }).BOOKING_RESERVATIONS_MODE = "enforce";
    const st = await checkoutReservationStatus(env, { reference: "PW-W8", checkoutId: "cs_test_w8", booking: sb }, quiet);
    assert.equal(reservedUntilForPage({ status: st, stripeExpiresAtMs: now + 23 * 3_600_000, nowMs: now }), null, "a watch-only page's short hold never shows the 30-minute notice");
    ok("W8. the notice time is Stripe's expiry, and only when the hold lasts at least that long");
  }

  // ── W9. Which Stripe events release ─────────────────────────────────────────────────────────────
  {
    const ev = (type: string, o: Record<string, unknown>) => ({ type, data: { object: { object: "checkout.session", id: "cs_test_w9", status: "expired", payment_status: "unpaid", client_reference_id: "PW-W9", ...o } } });
    assert.deepEqual(expiredPageFromStripeEvent(ev("checkout.session.expired", {})), { reference: "PW-W9", checkoutId: "cs_test_w9" });
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.completed", {})), null, "completed: never");
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.async_payment_failed", {})), null, "async failure: not this path");
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.expired", { payment_status: "paid" })), null, "paid: never");
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.expired", { payment_status: "no_payment_required" })), null);
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.expired", { status: "open" })), null, "still open: never");
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.expired", { status: "complete" })), null);
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.expired", { client_reference_id: null })), null, "no reference: nothing");
    assert.equal(expiredPageFromStripeEvent(ev("checkout.session.expired", { id: "not-a-session" })), null, "not a session id: nothing");
    assert.equal(expiredPageFromStripeEvent({ type: "checkout.session.expired", data: { object: { object: "payment_intent", id: "cs_test_x", status: "expired", payment_status: "unpaid", client_reference_id: "X" } } }), null);
    ok("W9. only a session Stripe reports expired AND unpaid, with its reference, lets its holds go");
  }

  console.log(`\nAll ${passed} payment-window checks passed. Fictional bookings; no network.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
