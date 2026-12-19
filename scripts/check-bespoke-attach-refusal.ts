/**
 * Booking protection: a quotation's payment page is never handed out once its hold has gone (independent audit
 * 18 Dec 2026, G-h; fixed 19 Dec 2026). "Accept and pay" holds the time, makes the Stripe page, then ties the
 * hold to the page. If the hold was released while the page was being made (here: the owner adds his own journey
 * over that time, which closes unpaid holds there), the page used to be handed out anyway: the customer could pay
 * for a time nothing held any more, and the owner was double-booked.
 *
 * Now, under enforcement, that page is closed at once (the Stripe session is expired), the attempt is let go (the
 * quotation is open again) and the customer is told the time is no longer available, as for a Smart Journey page.
 * Watch-only never refuses.
 *
 * Real Worker code (request → owner's quotation → "Accept and pay"), real reservation ledger class, real owner
 * journey sync, mock Stripe API, in-memory KV. Fictional customers; no network.
 *
 * Run: npx tsx scripts/check-bespoke-attach-refusal.ts
 */
import assert from "node:assert/strict";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";
import { handleBespokeQuoteRoute, type BespokeQuoteEnv } from "../workers/addresses/src/bespoke-quote-handlers";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { syncManualJourneys } from "../workers/addresses/src/booking-reservations-wiring";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { configureStripe } from "../shared/stripe-payments";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
const realNow = Date.now();
const isoDate = (daysAhead: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow + daysAhead * 86_400_000));

// ── Fakes: KV, Durable Objects ─────────────────────────────────────────────────────────────────────
const kv = new Map<string, string>();
const KV = {
  async get(key: string, type?: unknown) {
    const value = kv.get(key) ?? null;
    const json = type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json");
    return value !== null && json ? JSON.parse(value) : value;
  },
  async getWithMetadata(key: string, type?: unknown) {
    return { value: await KV.get(key, type), metadata: null };
  },
  async put(key: string, value: string) {
    kv.set(key, value);
  },
  async delete(key: string) {
    kv.delete(key);
  },
  async list(opts: { prefix?: string; limit?: number } = {}) {
    const keys = [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
    const limit = opts.limit ?? 1000;
    return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit, cursor: "" };
  },
} as unknown as KVNamespace;
function fakeState(): DurableObjectState {
  const data = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    storage: {
      async get<T>(key: string) {
        const v = data.get(key);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(key: string, value: unknown) {
        data.set(key, structuredClone(value));
      },
      async delete(key: string) {
        return data.delete(key);
      },
      async deleteAll() {
        data.clear();
      },
      async setAlarm() {},
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  } as unknown as DurableObjectState;
}
function namespace<T extends { fetch(r: Request): Promise<Response> }>(make: () => T): DurableObjectNamespace {
  const instances = new Map<string, T>();
  return {
    idFromName: (name: string) => name,
    get: (id: string) => {
      if (!instances.has(id)) instances.set(id, make());
      const inst = instances.get(id)!;
      return { fetch: (url: string, init?: RequestInit) => inst.fetch(new Request(url, init)) };
    },
  } as unknown as DurableObjectNamespace;
}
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

// ── Mock Stripe (checkout sessions) ────────────────────────────────────────────────────────────────
type Session = {
  id: string;
  object: "checkout.session";
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  amount_total: number;
  currency: string;
  client_reference_id: string;
  created: number;
  expires_at: number;
  client_secret: string;
  url: string;
  metadata: Record<string, string>;
  payment_intent: null;
};
const sessions = new Map<string, Session>();
const idempotency = new Map<string, string>();
const unmocked: string[] = [];
let sessionCounter = 0;
/** Runs while Stripe is making the page (between the hold and tying it to the page). */
let whileThePageIsMade: ((checkoutReference: string) => Promise<void>) | null = null;
const formValue = (body: string, key: string) => new URLSearchParams(body).get(key);
(globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init.method ?? "GET").toUpperCase();
  if (url === "https://api.resend.com/emails") return Response.json({ id: "re_test" });
  if (/^https:\/\/(places|routes|maps)\.googleapis\.com\//.test(url)) return Response.json({}, { status: 404 });
  if (!url.startsWith("https://api.stripe.com/v1")) {
    unmocked.push(`${method} ${url}`);
    return new Response(JSON.stringify({ error: "blocked in test" }), { status: 599 });
  }
  const path = url.slice("https://api.stripe.com/v1".length).split("?")[0];
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : "";
  if (method === "POST" && path === "/checkout/sessions") {
    const key = headers.get("Idempotency-Key") ?? "";
    let session = key && idempotency.has(key) ? sessions.get(idempotency.get(key)!)! : undefined;
    if (!session) {
      sessionCounter += 1;
      const id = `cs_test_bar${sessionCounter}`;
      session = {
        id,
        object: "checkout.session",
        status: "open",
        payment_status: "unpaid",
        amount_total: Number(formValue(body, "line_items[0][price_data][unit_amount]")),
        currency: "gbp",
        client_reference_id: formValue(body, "client_reference_id") ?? "",
        created: Math.floor(Date.now() / 1000),
        expires_at: Number(formValue(body, "expires_at") ?? Math.floor(Date.now() / 1000) + 23 * 3600),
        client_secret: `secret_${sessionCounter}`,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        metadata: { checkout_reference: formValue(body, "metadata[checkout_reference]") ?? "", bespoke_reference: formValue(body, "metadata[bespoke_reference]") ?? "" },
        payment_intent: null,
      };
      sessions.set(session.id, session);
      if (key) idempotency.set(key, session.id);
      if (whileThePageIsMade) await whileThePageIsMade(session.metadata.checkout_reference || session.client_reference_id);
    }
    return Response.json(session);
  }
  const expire = /^\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
  if (method === "POST" && expire) {
    const s = sessions.get(expire[1]);
    if (!s || s.status !== "open") return Response.json({ error: { message: "Only open sessions can be expired" } }, { status: 400 });
    s.status = "expired";
    return Response.json(s);
  }
  const get = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
  if (method === "GET" && get) {
    const s = sessions.get(get[1]);
    return s ? Response.json(s) : Response.json({ error: { message: "No such session" } }, { status: 404 });
  }
  unmocked.push(`${method} stripe ${path}`);
  return Response.json({ error: { message: `unmocked ${method} ${path}` } }, { status: 400 });
}) as typeof fetch;

// ── Environment and helpers ────────────────────────────────────────────────────────────────────────
const OWNER_KEY = "owner-key-attach-refusal";
const env: BespokeQuoteEnv & Record<string, unknown> = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: namespace(() => new BespokeQuoteCoordinator(fakeState())),
  QUOTE_LEAD_COORDINATOR: namespace(() => new QuoteLeadCoordinator(fakeState())),
  BESPOKE_QUOTES_ENABLED: "1",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: OWNER_KEY,
  DRIVER_ACCESS_KEY: "driver-key-attach-refusal",
  PAYMENT_PROVIDER: "stripe",
  STRIPE_SECRET_KEY: "sk_live_mock_never_sent",
  GOOGLE_PLACES_API_KEY: "x",
  RESEND_API_KEY: "re_test_mock",
  BOOKING_RESERVATIONS: RES_NS,
  BOOKING_RESERVATIONS_MODE: "enforce",
};
configureStripe({ STRIPE_SECRET_KEY: "sk_live_mock_never_sent" });
const deps = {
  fetchImpl: (async () => Response.json({ success: true, hostname: "www.myairporttaxini.co.uk", action: "bespoke_quote_request" })) as typeof fetch,
  sendCustomerEmail: async () => ({ sent: true, provider: "resend", resendId: "re_c" }),
  sendOwnerEmail: async () => ({ sent: true, provider: "resend", resendId: "re_o" }),
  sleep: async () => undefined,
};
let ip = 0;
async function call(path: string, body: unknown, opts: { owner?: boolean; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.9.${Math.floor(++ip / 250)}.${ip % 250}` };
  if (opts.owner) headers["X-Owner-Key"] = OWNER_KEY;
  const res = await handleBespokeQuoteRoute(
    new Request(`https://worker.example${path}`, { method: opts.method ?? "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    env,
    "https://www.myairporttaxini.co.uk",
    deps as never,
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
const detail = async (ref: string) => (await call(`/owner/bespoke-quotes/detail?reference=${ref}`, undefined, { owner: true, method: "GET" })).json;
let keyCounter = 0;
async function owner(ref: string, action: Record<string, unknown>) {
  const d = await detail(ref);
  return call("/owner/bespoke-quotes/action", { reference: ref, expectedVersion: d.request.version, idempotencyKey: `k-bar-${++keyCounter}-xx`, action }, { owner: true });
}
let customerCounter = 0;
/** A one-journey event quotation, quoted by the owner. Returns the quotation reference and the customer's token. */
async function quoted(day: number, time: string) {
  customerCounter += 1;
  const req = await call("/bespoke-quotes/request", {
    category: "event",
    customerName: "Ciara Customer",
    customerEmail: `attach-refusal-${customerCounter}@example.com`,
    customerPhone: "07700 900321",
    pickupAddress: `${customerCounter} Market Square, Lisburn BT28 1AG`,
    destinationAddress: "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ",
    date: isoDate(day),
    time,
    passengers: 2,
    eventTitle: "Example Arena Show",
    eventDate: isoDate(day),
    eventVenue: "The SSE Arena, Belfast",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
  });
  assert.ok([200, 201].includes(req.status), req.text);
  const ref: string = req.json.reference;
  const q = await owner(ref, { type: "owner_issue_quote", amountGbp: 95, validityHours: 48 });
  assert.equal(q.status, 200, q.text);
  return { ref, token: decodeURIComponent(q.json.customerLink.split("#t=")[1]) };
}
const live = async (prefix: string) =>
  (await ledger.list(0, 9e15)).reservations.filter((r) => r.idempotencyKey.startsWith(prefix) && r.stage !== "released" && r.stage !== "invalidated");
/** The owner adds his own appointment at that time (it reaches the ledger through the owner-journey sync). */
const ownerAppointment = (day: number, time: string) => async () => {
  await syncManualJourneys(
    env as never,
    [{ id: `personal-${day}-${time}`, kind: "personal", label: "Dentist", date: isoDate(day), time, from: { label: "Lisburn" }, to: { label: "Belfast" }, durationMinutes: 120 } as never],
    Date.now(),
    () => undefined,
  );
};

async function main() {
  // ── 1. The hold is closed while the page is being made: the page is closed and never handed out ─────
  const a = await quoted(30, "18:30");
  {
    let checkoutReference = "";
    whileThePageIsMade = async (reference) => {
      checkoutReference = reference;
      assert.equal((await live(`chk:${reference}:`)).length, 1, "the time was held before the page was made");
      await ownerAppointment(30, "18:00")();
      assert.equal((await live(`chk:${reference}:`)).length, 0, "the owner's own journey closed the unpaid hold");
    };
    const before = sessionCounter;
    const ck = await call("/bespoke-quotes/checkout", { token: a.token });
    whileThePageIsMade = null;
    assert.equal(sessionCounter, before + 1, "one Stripe page was made");
    const page = sessions.get(`cs_test_bar${sessionCounter}`)!;
    assert.equal(ck.status, 409, `the customer is refused rather than handed a page nothing holds: ${ck.text}`);
    assert.equal(ck.json.code, "reservation_unavailable");
    assert.equal(ck.json.paymentUrl, undefined, "no payment page is handed out");
    assert.equal(page.status, "expired", "that Stripe page is closed at once, so it can never be paid");
    assert.equal(await getPendingCheckout(KV, page.id), null, "no pending payment is recorded for the closed page");
    assert.equal((await live(`chk:${checkoutReference}:`)).length, 0, "nothing is left held for it");
    assert.equal((await live("manual:")).length, 1, "the owner's own journey keeps its time");
    const d = await detail(a.ref);
    assert.equal(d.request.status, "QUOTED", "the attempt is let go: the quotation is open again");
    assert.equal(d.request.paymentAttempt ?? null, null);
    ok("1. a hold closed while its payment page is made: the page is expired at once and the customer is refused (409)");
  }

  // ── 2. Trying again: refused before any page while the owner's journey holds the time; elsewhere fine ─
  {
    const before = sessionCounter;
    const again = await call("/bespoke-quotes/checkout", { token: a.token });
    assert.equal(again.status, 409, again.text);
    assert.equal(again.json.code, "reservation_unavailable");
    assert.equal(sessionCounter, before, "no new page while the time is taken");

    const b = await quoted(31, "14:00");
    const ck = await call("/bespoke-quotes/checkout", { token: b.token });
    assert.equal(ck.status, 200, ck.text);
    assert.ok(String(ck.json.paymentUrl).startsWith("https://"), "the payment page is handed out");
    assert.equal(sessions.get(ck.json.checkoutId)!.status, "open");
    const holds = (await ledger.list(0, 9e15)).reservations.filter((r) => r.stage === "held" && r.checkoutId === ck.json.checkoutId);
    assert.equal(holds.length, 1, "the hold is tied to the page");
    assert.ok(await getPendingCheckout(KV, ck.json.checkoutId), "the pending payment is recorded");
    ok("2. trying again is refused before any page while the time is taken; an untouched hold gets its page as before");
  }

  // ── 3. Watch-only never refuses ───────────────────────────────────────────────────────────────────────
  {
    env.BOOKING_RESERVATIONS_MODE = "shadow";
    const c = await quoted(33, "11:00");
    whileThePageIsMade = async (reference) => {
      // Watch-only never closes pages for the owner's journeys, so release the hold directly.
      await ledger.release({ idempotencyKey: `chk:${reference}:outbound` }, "test: released while the page was made");
    };
    const ck = await call("/bespoke-quotes/checkout", { token: c.token });
    whileThePageIsMade = null;
    assert.equal(ck.status, 200, ck.text);
    assert.equal(sessions.get(ck.json.checkoutId)!.status, "open", "watch-only leaves the page open");
    env.BOOKING_RESERVATIONS_MODE = "enforce";
    ok("3. watch-only never refuses or closes a page");
  }

  assert.deepEqual(unmocked, [], `no unexpected network calls: ${unmocked.join(", ")}`);
  console.log(`\nAll quotation payment-page hold checks passed (${passed}). Fictional customers; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
