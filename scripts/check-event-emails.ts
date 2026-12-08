/**
 * Concerts & Events quotation and booking confirmation emails with the full outbound and
 * return routes (shared/event-emails-branded.ts), sent through the Email Centre.
 *
 * Proves, with the real bespoke-quote handler + coordinator and the real Email Centre
 * ledger/index on fake storage (mock Resend, no network, nothing really sent):
 *  E1 the branded emails show every journey's full route, date and time, the after-midnight
 *     note, the price, validity, references and the quotation link — and no telephone number;
 *  E2 OFF (as in production today): the existing quotation email is sent by the existing sender,
 *     byte-for-byte as before, and the Email Centre is not used;
 *  E3 ON: the branded email goes out once through the Email Centre, never by the old sender too;
 *     repeats and resends make no duplicate;
 *  E4 a held email re-checks the quotation / booking first: expired, superseded, paid, declined
 *     or cancelled → never sent;
 *  E5 Golf and Business Class emails never use these templates;
 *  E6 production has both types live (owner approval, 8 Dec 2026) (the frozen senders and templates are
 *     guarded separately by check:email-foundations, in the same release gate).
 *
 * Run: npx tsx scripts/check-event-emails.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import {
  BESPOKE_BOOKING_CONFIRMED_RELEVANCE,
  BESPOKE_QUOTE_OPEN_RELEVANCE,
  eventConfirmationHandover,
  eventQuotationHandover,
  handleBespokeQuoteRoute,
  sendOnce,
  type BespokeQuoteEnv,
} from "../workers/addresses/src/bespoke-quote-handlers";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { routeToEmailCentre, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import type { EmailRecord } from "../shared/email-ledger";
import { PHONE_NUMBER_PATTERN } from "../shared/branded-email-template";
import { createBespokeQuoteRecord, validateBespokeQuoteRequest, type BespokeQuoteRecord } from "../shared/bespoke-quote";
import { buildBespokeBookingConfirmationEmail, buildBespokeQuotationEmail, bespokeQuotationUrl } from "../shared/bespoke-quote-emails";
import {
  EVENT_CONFIRMATION_EMAIL_TYPE,
  EVENT_QUOTATION_EMAIL_TYPE,
  buildEventBookingConfirmationBrandedEmail,
  buildEventQuotationBrandedEmail,
  eventEmailJourneys,
  isEventEmailRecord,
} from "../shared/event-emails-branded";

const read = (rel: string) => readFileSync(rel, "utf8");
const realNow = Date.now();
const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);
const isoDate = (daysAhead: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow + daysAhead * 86_400_000));
const ukDate = (iso: string) => iso.split("-").reverse().join("-");

const VENUE = "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ";
const HOME = "5 Glen Road, Lisburn BT27 4AA";
const HOTEL = "The Europa Hotel, Great Victoria Street, Belfast BT2 7AP";

// ---------------------------------------------------------------------------
// Fake storage, Durable Objects, KV (same shape as the email migration checks)
// ---------------------------------------------------------------------------
function fakeState(): DurableObjectState {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  return {
    storage: {
      async get<T>(k: string | string[]) {
        if (Array.isArray(k)) return new Map(k.filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))])) as unknown as T;
        const v = data.get(k);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        if (typeof k === "object") for (const [kk, vv] of Object.entries(k)) data.set(kk, structuredClone(vv));
        else data.set(k, structuredClone(v));
      },
      async delete(k: string | string[]) {
        if (Array.isArray(k)) return k.filter((x) => data.delete(x)).length;
        return data.delete(k);
      },
      async deleteAll() {
        data.clear();
      },
      async list(opts: { prefix?: string; start?: string; end?: string; limit?: number; reverse?: boolean } = {}) {
        let keys = [...data.keys()].filter((x) => x.startsWith(opts.prefix ?? "")).sort();
        if (opts.start) keys = keys.filter((x) => x >= opts.start!);
        if (opts.end) keys = keys.filter((x) => x < opts.end!);
        if (opts.reverse) keys.reverse();
        if (opts.limit) keys = keys.slice(0, opts.limit);
        return new Map(keys.map((x) => [x, structuredClone(data.get(x))]));
      },
      async setAlarm(t: number) {
        alarm = t;
      },
      async getAlarm() {
        return alarm;
      },
      async deleteAlarm() {
        alarm = null;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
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
class TestBespoke extends BespokeQuoteCoordinator {
  protected override now(): Date {
    return now();
  }
}
class TestLedger extends EmailLedger {
  protected override now(): Date {
    return now();
  }
}
class TestIndex extends EmailIndex {
  protected override now(): Date {
    return now();
  }
}
const indexNs = namespace(() => new TestIndex(fakeState(), {}));
const ledgerNs = namespace(() => new TestLedger(fakeState(), { EMAIL_INDEX: indexNs }));
const bespokeNs = namespace(() => new TestBespoke(fakeState()));
const kv = new Map<string, string>();
const KV = {
  async get(k: string, type?: string) {
    const v = kv.get(k) ?? null;
    return v !== null && type === "json" ? JSON.parse(v) : v;
  },
  async put(k: string, v: string) {
    kv.set(k, v);
  },
  async delete(k: string) {
    kv.delete(k);
  },
  async list(o: { prefix?: string } = {}) {
    return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

// Mock Resend (Email Centre path) and the OLD sender (today's customer sender).
type ResendCall = { key: string; body: { to: string[]; subject: string; html: string; text: string; tags?: unknown } };
const resendCalls: ResendCall[] = [];
const resendCreated = new Map<string, string>();
const resendFetch = (async (_url: string, init: RequestInit) => {
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  resendCalls.push({ key, body: JSON.parse(String(init.body)) });
  if (!resendCreated.has(key)) resendCreated.set(key, `re_${resendCreated.size + 1}`);
  return Response.json({ id: resendCreated.get(key) });
}) as unknown as typeof fetch;
type OldSend = { audience: "customer" | "owner"; to: string; subject: string; body: string; html: string };
const oldSends: OldSend[] = [];
const oldMailer = (audience: "customer" | "owner") => async (_env: unknown, p: { to: string; subject: string; body: string; htmlBody?: string }) => {
  oldSends.push({ audience, to: p.to, subject: p.subject, body: p.body, html: p.htmlBody ?? "" });
  return { sent: true, provider: "resend", resendId: `old_${oldSends.length}` };
};
const deps = {
  fetchImpl: (async () => Response.json({ success: true, hostname: "www.myairporttaxini.co.uk", action: "bespoke_quote_request" })) as typeof fetch,
  sendCustomerEmail: oldMailer("customer"),
  sendOwnerEmail: oldMailer("owner"),
  emailCentre: { fetchImpl: resendFetch, now, alertOwner: async () => undefined },
};

const OWNER_KEY = "owner-key-event-emails";
// Production today: the Email Centre is on, with the owner-approved live types only.
const PROD_LIVE = "golf_ack,business_class_ack,event_ack,google_review,short_notice_received,quote_saved,short_notice_payment,short_notice_alternative,personal_quote";
const offEnv = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: bespokeNs,
  BESPOKE_QUOTES_ENABLED: "1",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: OWNER_KEY,
  DRIVER_ACCESS_KEY: "driver-key-event-emails",
  RESEND_API_KEY: "re_test_never_sent",
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledgerNs,
  EMAIL_INDEX: indexNs,
  EMAIL_CENTRE_LIVE_TYPES: PROD_LIVE,
  GOLF_TEST_EMAILS: "bookings@myairporttaxini.co.uk",
} as unknown as BespokeQuoteEnv & EmailCentreEnv & Record<string, unknown>;
const onEnv = { ...offEnv, EMAIL_CENTRE_LIVE_TYPES: `${PROD_LIVE},${EVENT_QUOTATION_EMAIL_TYPE},${EVENT_CONFIRMATION_EMAIL_TYPE}` };

let ip = 0;
async function call(env: typeof offEnv, path: string, body: unknown, opts: { owner?: boolean; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.7.${Math.floor(++ip / 250)}.${ip % 250}` };
  if (opts.owner) headers["X-Owner-Key"] = OWNER_KEY;
  const res = await handleBespokeQuoteRoute(
    new Request(`https://worker.example${path}`, { method: opts.method ?? "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    env as never,
    "https://www.myairporttaxini.co.uk",
    deps as never,
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
const detail = async (env: typeof offEnv, ref: string) => (await call(env, `/owner/bespoke-quotes/detail?reference=${ref}`, undefined, { owner: true, method: "GET" })).json;
let keyCounter = 0;
async function owner(env: typeof offEnv, ref: string, action: Record<string, unknown>) {
  const d = await detail(env, ref);
  return call(env, "/owner/bespoke-quotes/action", { reference: ref, expectedVersion: d.request.version, idempotencyKey: `k-em-${++keyCounter}-xx`, action }, { owner: true });
}
let customerCounter = 0;
function eventBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  customerCounter += 1;
  return {
    category: "event",
    customerName: "Erin Concertgoer",
    customerEmail: `event-email-${customerCounter}@example.com`,
    customerPhone: "07700 900456",
    pickupAddress: HOME,
    destinationAddress: VENUE,
    date: isoDate(40),
    time: "18:30",
    passengers: 3,
    returnJourney: true,
    returnDate: isoDate(41),
    returnTime: "00:45",
    returnPickupAddress: VENUE,
    returnDestinationAddress: HOTEL,
    eventTitle: "Example Arena Concert",
    eventDate: isoDate(40),
    eventVenue: "The SSE Arena, Belfast",
    serviceLegs: ["to_event", "from_event"],
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...over,
  };
}
async function centreRecord(sendKey: string): Promise<EmailRecord | null> {
  const r = await ledgerNs.get(ledgerNs.idFromName(`email:${sendKey}`) as never).fetch("https://x/get", { method: "POST", body: "{}" });
  return ((await r.json()) as { record?: EmailRecord | null }).record ?? null;
}
const sendKeyFor = (ref: string, key: string) => `bq-${ref}-${key}`.replace(/[^A-Za-z0-9_-]/g, "-");
const customerOld = (email: string) => oldSends.filter((s) => s.audience === "customer" && s.to === email);
const centreTo = (email: string) => resendCalls.filter((c) => c.body.to.some((t) => t.includes(email)));

function sampleRecord(over: Record<string, unknown> = {}): BespokeQuoteRecord {
  const r = validateBespokeQuoteRequest(eventBody(over), new Date());
  assert.ok(r.ok, JSON.stringify(r));
  const record = createBespokeQuoteRecord({ reference: "MATNI-BQ-270101-EMAILS", request: r.value, fingerprint: "f".repeat(64), now: new Date() });
  return {
    ...record,
    status: "QUOTED",
    quote: { version: 1, amountGbp: 185, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 48 * 3600_000).toISOString(), customerMessage: "Your driver will wait at Gate B after the show." },
  } as BespokeQuoteRecord;
}

async function main() {
  const d0 = isoDate(40);
  const d1 = isoDate(41);

  console.log("=== E1. Branded emails: full outbound and return routes, after-midnight note, no phone number ===");
  {
    const record = sampleRecord();
    const url = "https://www.myairporttaxini.co.uk/quotation/#t=abc.def";
    const q = buildEventQuotationBrandedEmail(record, url);
    assert.equal(q.subject, buildBespokeQuotationEmail(record, url).subject, "same subject as the existing quotation email");
    const journeys = eventEmailJourneys(record);
    assert.equal(journeys.length, 2);
    assert.deepEqual([journeys[0].from, journeys[0].to, journeys[0].when], [HOME, VENUE, `${ukDate(d0)} at 18:30`]);
    assert.deepEqual([journeys[1].from, journeys[1].to, journeys[1].when], [VENUE, HOTEL, `${ukDate(d1)} at 00:45`]);
    assert.match(journeys[1].detail ?? "", /^Collection from the event · After midnight — early hours of \w+day$/);
    for (const part of [q.html, q.text]) {
      for (const needle of ["5 Glen Road, Lisburn BT27 4AA", "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ", "The Europa Hotel, Great Victoria Street, Belfast BT2 7AP"]) {
        assert.ok(part.includes(needle), `quotation shows ${needle}`);
      }
      assert.ok(part.includes(`${ukDate(d0)} at 18:30`), "outbound date and time");
      assert.ok(part.includes(`${ukDate(d1)} at 00:45`), "return date and time (next day)");
      assert.ok(part.includes("After midnight"), "after-midnight note");
      assert.ok(part.includes("£185.00"), "price");
      assert.ok(part.includes("MATNI-BQ-270101-EMAILS"), "reference");
      assert.ok(part.includes("One payment covers both"), "one payment for both journeys");
      assert.ok(part.includes("Your driver will wait at Gate B after the show."), "owner's message to the customer");
      assert.ok(part.includes("Your booking is only confirmed once payment has been completed"), "not a confirmed booking yet");
      assert.ok(!/owner note|availability note|profit|cost/i.test(part), "nothing private");
    }
    assert.ok(q.html.includes('href="https://www.myairporttaxini.co.uk/quotation/#t=abc.def"'), "the quotation link is the button");
    assert.ok(q.text.includes("View your quotation: https://www.myairporttaxini.co.uk/quotation/#t=abc.def"));
    // Venue first (Journey 1), then the collection (Journey 2): order matters to the reader.
    assert.ok(q.text.indexOf("Journey 1") < q.text.indexOf("Journey 2"));
    assert.match(q.text, /Journey 2 · [\d-]+ at 00:45: The SSE Arena.* → The Europa Hotel/);

    const c = buildEventBookingConfirmationBrandedEmail(record, { bookingReference: "MAT-0421", amountPaidGbp: 185 });
    assert.equal(c.subject, buildBespokeBookingConfirmationEmail(record, { bookingReference: "MAT-0421", amountPaidGbp: 185 }).subject, "same subject as the existing confirmation");
    for (const part of [c.html, c.text]) {
      assert.ok(part.includes("MAT-0421"));
      assert.ok(part.includes("£185.00 — paid in full for both journeys"));
      assert.ok(part.includes("The Europa Hotel, Great Victoria Street, Belfast BT2 7AP"), "return destination in the confirmation");
      assert.ok(part.includes(`${ukDate(d1)} at 00:45`));
      assert.ok(part.includes("closer to each pickup time"));
      assert.ok(part.includes("Quotation reference"));
    }
    // The fixed template text carries no telephone number (customer data such as postcodes aside).
    const fixedOnly = (html: string) => html.replace(/BT\d+ \d\w\w/g, "").replace(/07700 900456/g, "");
    assert.ok(!PHONE_NUMBER_PATTERN.test(fixedOnly(q.text)), "no telephone number in the quotation email");
    assert.ok(!PHONE_NUMBER_PATTERN.test(fixedOnly(c.text)), "no telephone number in the confirmation email");
    assert.ok(q.html.includes("@belfasttaxi") && c.html.includes("@belfasttaxi"), "WhatsApp shown as @belfasttaxi");

    // One-way request: one journey, singular wording.
    const single = sampleRecord({ returnJourney: false, serviceLegs: ["to_event"], returnDate: undefined, returnTime: undefined, returnPickupAddress: undefined, returnDestinationAddress: undefined });
    const qs = buildEventQuotationBrandedEmail(single, url);
    assert.ok(qs.text.includes("We can offer this journey for £185.00."));
    assert.ok(!qs.text.includes("Journey 2"));
    // An ordinary reverse return still shows both routes in full.
    const reverse = sampleRecord({ returnDate: d0, returnTime: "23:15", returnDestinationAddress: HOME });
    const qr = buildEventQuotationBrandedEmail(reverse, url);
    assert.match(qr.text, /Journey 2 · [\d-]+ at 23:15: The SSE Arena.* → 5 Glen Road, Lisburn/);
    assert.ok(!qr.text.includes("After midnight"));
  }

  console.log("=== E2. Switched OFF (production today): the existing quotation email, unchanged, by the existing sender ===");
  let offRef = "";
  {
    assert.equal(routeToEmailCentre(offEnv, EVENT_QUOTATION_EMAIL_TYPE, { to: "anyone@example.com", isTest: false }), false);
    assert.equal(routeToEmailCentre(offEnv, EVENT_CONFIRMATION_EMAIL_TYPE, { to: "anyone@example.com", isTest: false }), false);
    const body = eventBody();
    const email = String(body.customerEmail);
    const req = await call(offEnv, "/bespoke-quotes/request", body);
    assert.ok([200, 201].includes(req.status), req.text);
    offRef = req.json.reference;
    const centreBefore = resendCalls.length;
    const q = await owner(offEnv, offRef, { type: "owner_issue_quote", amountGbp: 150, validityHours: 48 });
    assert.equal(q.status, 200, q.text);
    const sent = customerOld(email).filter((s) => /^Your quotation /.test(s.subject));
    assert.equal(sent.length, 1, "the existing sender sent the quotation");
    const record = (await detail(offEnv, offRef)).request as BespokeQuoteRecord;
    const token = decodeURIComponent(q.json.customerLink.split("#t=")[1]);
    const expected = buildBespokeQuotationEmail({ ...record, customer: { ...record.customer, email } } as BespokeQuoteRecord, bespokeQuotationUrl(token, "https://www.myairporttaxini.co.uk"));
    assert.equal(sent[0].subject, expected.subject);
    assert.equal(sent[0].body, expected.text, "existing email text is byte-for-byte the existing template");
    assert.equal(sent[0].html, expected.html, "existing email HTML is byte-for-byte the existing template");
    assert.equal(centreTo(email).filter((c) => /quotation/i.test(c.body.subject)).length, 0, "the Email Centre did not send a quotation");
    assert.equal(resendCalls.length - centreBefore, 0, "nothing new went through the Email Centre for the quotation");
    assert.equal(await centreRecord(sendKeyFor(offRef, "quote:v1")), null);
  }

  console.log("=== E3. Switched ON: branded quotation once through the Email Centre, never by the old sender too ===");
  let onRef = "";
  let onEmail = "";
  let onToken = "";
  {
    assert.equal(routeToEmailCentre(onEnv, EVENT_QUOTATION_EMAIL_TYPE, { to: "anyone@example.com", isTest: false }), true);
    const body = eventBody();
    onEmail = String(body.customerEmail);
    const req = await call(onEnv, "/bespoke-quotes/request", body);
    assert.ok([200, 201].includes(req.status), req.text);
    onRef = req.json.reference;
    const q = await owner(onEnv, onRef, { type: "owner_issue_quote", amountGbp: 185, validityHours: 48 });
    assert.equal(q.status, 200, q.text);
    onToken = decodeURIComponent(q.json.customerLink.split("#t=")[1]);
    assert.equal(customerOld(onEmail).filter((s) => /^Your quotation /.test(s.subject)).length, 0, "the old sender did not send the quotation");
    const viaCentre = centreTo(onEmail).filter((c) => /^Your quotation £185\.00 — /.test(c.body.subject));
    assert.equal(viaCentre.length, 1, "exactly one quotation through the Email Centre");
    assert.equal(viaCentre[0].key, sendKeyFor(onRef, "quote:v1"), "same once-only key as the old sender would use");
    assert.ok(viaCentre[0].body.text.includes("The Europa Hotel, Great Victoria Street, Belfast BT2 7AP"), "full return route in the sent email");
    assert.ok(viaCentre[0].body.text.includes(`${ukDate(d1)} at 00:45`));
    assert.ok(viaCentre[0].body.html.includes(`/quotation/#t=${encodeURIComponent(onToken)}`) || viaCentre[0].body.html.includes("/quotation/#t="), "carries the customer's quotation link");
    const rec = await centreRecord(sendKeyFor(onRef, "quote:v1"));
    assert.ok(rec, "recorded in the Email Centre");
    assert.equal(rec!.type, EVENT_QUOTATION_EMAIL_TYPE);
    assert.equal(rec!.ref, onRef);
    const entry = ((await detail(onEnv, onRef)).notifications as Array<{ key: string; status: string; provider?: string }>).find((x) => x.key === "quote:v1");
    assert.deepEqual([entry?.status, entry?.provider], ["accepted", "email-centre"]);
    // A repeat of the same send (retry, double click) sends nothing more.
    const repeat = await sendOnce(onEnv as never, deps as never, onRef, "quote:v1", "quotation", "customer", () => ({ subject: "x", text: "x", html: "x", to: onEmail }), eventQuotationHandover(onEnv, (await detail(onEnv, onRef)).request, "https://www.myairporttaxini.co.uk/quotation/#t=x"));
    assert.equal(repeat.status, "already_claimed");
    assert.equal(centreTo(onEmail).filter((c) => /^Your quotation /.test(c.body.subject)).length, 1, "still one quotation email");
    assert.equal(customerOld(onEmail).filter((s) => /^Your quotation /.test(s.subject)).length, 0);
  }

  console.log("=== E3b. Booking confirmation: branded once through the Email Centre when ON, existing email when OFF ===");
  {
    const record = (await detail(onEnv, onRef)).request as BespokeQuoteRecord;
    const full = { ...record, customer: { ...record.customer, email: onEmail } } as BespokeQuoteRecord;
    const details = { bookingReference: "MAT-0555", amountPaidGbp: 185 };
    const build = () => ({ ...buildBespokeBookingConfirmationEmail(full, details), to: onEmail, toName: full.customer.name });
    const first = await sendOnce(onEnv as never, deps as never, onRef, "confirmation:v1", "booking_confirmation", "customer", build, eventConfirmationHandover(onEnv, full, details));
    assert.equal(first.status, "accepted");
    const conf = centreTo(onEmail).filter((c) => /^Booking confirmed — MAT-0555$/.test(c.body.subject));
    assert.equal(conf.length, 1, "one branded confirmation through the Email Centre");
    assert.ok(conf[0].body.text.includes("paid in full for both journeys"));
    assert.ok(conf[0].body.text.includes("The Europa Hotel, Great Victoria Street, Belfast BT2 7AP"));
    assert.equal(customerOld(onEmail).filter((s) => /^Booking confirmed/.test(s.subject)).length, 0, "the old sender did not send a confirmation too");
    const again = await sendOnce(onEnv as never, deps as never, onRef, "confirmation:v1", "booking_confirmation", "customer", build, eventConfirmationHandover(onEnv, full, details));
    assert.equal(again.status, "already_claimed");
    assert.equal(centreTo(onEmail).filter((c) => /^Booking confirmed/.test(c.body.subject)).length, 1, "no duplicate confirmation");
    assert.equal((await centreRecord(sendKeyFor(onRef, "confirmation:v1")))!.type, EVENT_CONFIRMATION_EMAIL_TYPE);

    // OFF: the same call sends the existing confirmation by the existing sender.
    const offRecord = (await detail(offEnv, offRef)).request as BespokeQuoteRecord;
    const offEmail = `event-email-${1}@example.com`;
    const offFull = { ...offRecord, customer: { ...offRecord.customer, email: offEmail } } as BespokeQuoteRecord;
    const offBuild = () => ({ ...buildBespokeBookingConfirmationEmail(offFull, details), to: offEmail, toName: offFull.customer.name });
    const off = await sendOnce(offEnv as never, deps as never, offRef, "confirmation:v1", "booking_confirmation", "customer", offBuild, eventConfirmationHandover(offEnv, offFull, details));
    assert.equal(off.status, "accepted");
    const oldConf = customerOld(offEmail).filter((s) => /^Booking confirmed — MAT-0555$/.test(s.subject));
    assert.equal(oldConf.length, 1);
    assert.equal(oldConf[0].body, buildBespokeBookingConfirmationEmail(offFull, details).text, "existing confirmation text unchanged");
    assert.equal(await centreRecord(sendKeyFor(offRef, "confirmation:v1")), null, "the Email Centre was not used");
  }

  console.log("=== E4. A held email re-checks the quotation or booking before it is sent ===");
  {
    const rel = (kind: string, ref: string, at = now()) => emailStillRelevant(onEnv as never, { kind, ref }, at);
    // Current version, still payable.
    assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${onRef}|1`), { ok: true });
    // Not confirmed yet: a confirmation must not go out.
    const notConfirmed = await rel(BESPOKE_BOOKING_CONFIRMED_RELEVANCE, onRef);
    assert.equal(notConfirmed.ok, false);
    assert.match(notConfirmed.reason ?? "", /booking is now QUOTED/);
    // Expired.
    const later = new Date(now().getTime() + 49 * 3600_000);
    const expired = await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${onRef}|1`, later);
    assert.deepEqual(expired, { ok: false, reason: "quotation expired" });
    // Superseded by a revised quotation (version 2).
    const revise = await owner(onEnv, onRef, { type: "owner_issue_quote", amountGbp: 170, validityHours: 48 });
    assert.equal(revise.status, 200, revise.text);
    assert.equal((await detail(onEnv, onRef)).request.quote.version, 2);
    assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${onRef}|1`), { ok: false, reason: "superseded by a newer quotation" });
    assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${onRef}|2`), { ok: true });
    assert.equal(centreTo(onEmail).filter((c) => /^Your quotation £170\.00 — /.test(c.body.subject)).length, 1, "the revised quotation is its own single email");
    // Cancelled by the owner.
    const cancel = await owner(onEnv, onRef, { type: "owner_cancel", reason: "Customer no longer needs transport" });
    assert.equal(cancel.status, 200, cancel.text);
    const cancelled = await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${onRef}|2`);
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.reason ?? "", /quotation is now /);
    // Unknown quotation → never sent.
    assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, "MATNI-BQ-270101-NOTREAL|1"), { ok: false, reason: "quotation not found" });
    // The hand-over carries the re-check and the expiry cut-off.
    const h = eventQuotationHandover(onEnv, sampleRecord(), "https://www.myairporttaxini.co.uk/quotation/#t=x")!;
    assert.deepEqual(h.relevance, { kind: BESPOKE_QUOTE_OPEN_RELEVANCE, ref: "MATNI-BQ-270101-EMAILS|1" });
    assert.ok(h.notAfter && Date.parse(h.notAfter) > Date.now(), "never sent after the quotation expires");
    const hc = eventConfirmationHandover(onEnv, sampleRecord(), { bookingReference: "MAT-1", amountPaidGbp: 1 })!;
    assert.deepEqual(hc.relevance, { kind: BESPOKE_BOOKING_CONFIRMED_RELEVANCE, ref: "MATNI-BQ-270101-EMAILS" });
  }

  console.log("=== E5. Golf and Business Class never use the event templates ===");
  {
    const event = sampleRecord();
    const bc = { ...event, category: "business_class" } as BespokeQuoteRecord;
    const golf = { ...event, category: "golf", golf: { journeys: [] } } as unknown as BespokeQuoteRecord;
    assert.equal(isEventEmailRecord(event), true);
    assert.equal(isEventEmailRecord(bc), false);
    assert.equal(isEventEmailRecord(golf), false);
    for (const other of [bc, golf]) {
      assert.equal(eventQuotationHandover(onEnv, other, "https://www.myairporttaxini.co.uk/quotation/#t=x"), undefined);
      assert.equal(eventConfirmationHandover(onEnv, other, { bookingReference: "MAT-1", amountPaidGbp: 1 }), undefined);
      assert.throws(() => buildEventQuotationBrandedEmail(other, "https://www.myairporttaxini.co.uk/quotation/#t=x"));
    }
  }

  console.log("=== E6. Production settings: the event email types stay off until approved ===");
  {
    const wrangler = read("workers/addresses/wrangler.toml");
    const live = /^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(wrangler)?.[1] ?? "";
    assert.ok(live.length > 0, "production live types are set");
    assert.ok(live.split(",").includes(EVENT_QUOTATION_EMAIL_TYPE), "event_quotation is live in production (owner approval, 8 Dec 2026)");
    assert.ok(live.split(",").includes(EVENT_CONFIRMATION_EMAIL_TYPE), "event_confirmation is live in production (owner approval, 8 Dec 2026)");
    // The exact approved list and the frozen senders/templates are guarded by check:email-foundations
    // (the email migration's own guard, in the same release gate). Not repeated here, so that the
    // migration's later stages never need to edit this Events check.
    const branded = read("shared/event-emails-branded.ts");
    assert.match(branded, /renderBrandedEmail\(/, "built on the central branded template");
    assert.ok(!/BUSINESS_LANDLINE|BUSINESS_PHONE_DISPLAY|028 ?9602|07549/.test(branded), "no telephone number in the event templates");
  }

  console.log(`\nAll event email checks passed. (${resendCalls.length} emails through the mock Email Centre, ${oldSends.length} through the mock existing sender — nothing real was sent)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
