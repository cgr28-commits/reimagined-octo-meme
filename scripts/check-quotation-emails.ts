/**
 * Email migration Stage 2, group 2 part 2 (owner order, 8 Dec 2026): Business Class and Golf
 * quotation and quotation-expired emails in the branded template, through the Email Centre.
 *
 * Real bespoke-quote handler + coordinator, real Email Centre ledger/index on fake storage, mock
 * Resend and mock existing sender (nothing real is sent):
 *  Q1 same subject, price, validity date, reference, every itinerary detail, payment wording and
 *     quotation link as the existing emails; no telephone number; golf never mentions card payment;
 *  Q2 OFF (production until approved): the existing emails, byte-for-byte, by the existing sender;
 *  Q3 ON: one branded quotation through the Email Centre, never by the old sender too; repeats,
 *     double clicks and revised quotations make no duplicate (a revision is its own single email);
 *  Q4 held quotation re-checks: expired, superseded, cancelled or paid → never sent;
 *  Q5 expiry: one branded expiry notice per expired quotation (sweep reruns send nothing more);
 *     a held notice is skipped once the request is re-quoted or no longer expired;
 *  Q6 Concerts & Events keep their own templates; golf / BC never use the event ones;
 *  Q7 golf online card payments stay off in production; the four types are live (owner, 8 Dec 2026).
 *
 * Run: npx tsx scripts/check-quotation-emails.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import {
  BESPOKE_QUOTE_EXPIRED_RELEVANCE,
  BESPOKE_QUOTE_OPEN_RELEVANCE,
  eventQuotationHandover,
  handleBespokeQuoteRoute,
  quotationExpiredHandover,
  quotationHandover,
  runBespokeExpirySweep,
  sendOnce,
  type BespokeQuoteEnv,
} from "../workers/addresses/src/bespoke-quote-handlers";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { routeToEmailCentre, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import type { EmailRecord } from "../shared/email-ledger";
import { PHONE_NUMBER_PATTERN } from "../shared/branded-email-template";
import type { BespokeQuoteRecord } from "../shared/bespoke-quote";
import { bespokeQuotationUrl, buildBespokeQuotationEmail, buildBespokeQuotationExpiredEmail, journeyLines } from "../shared/bespoke-quote-emails";
import {
  BUSINESS_CLASS_QUOTATION_EMAIL_TYPE,
  BUSINESS_CLASS_QUOTATION_EXPIRED_EMAIL_TYPE,
  GOLF_QUOTATION_EMAIL_TYPE,
  GOLF_QUOTATION_EXPIRED_EMAIL_TYPE,
  buildQuotationBrandedEmail,
  buildQuotationExpiredBrandedEmail,
} from "../shared/quotation-emails-branded";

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

const OWNER_KEY = "owner-key-quotation-emails";
// Production today: the Email Centre is on, with the owner-approved live types only.
const PROD_LIVE = /^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))![1];
// "Off" = production without the four new types (the rollback state).
const OFF_LIVE = PROD_LIVE.split(",").filter((t) => !["golf_quotation", "business_class_quotation", "golf_quotation_expired", "business_class_quotation_expired"].includes(t)).join(",");
const offEnv = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: bespokeNs,
  BESPOKE_QUOTES_ENABLED: "1",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: OWNER_KEY,
  DRIVER_ACCESS_KEY: "driver-key-quotation-emails",
  GOLF_ENQUIRIES_ENABLED: "1",
  RESEND_API_KEY: "re_test_never_sent",
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledgerNs,
  EMAIL_INDEX: indexNs,
  EMAIL_CENTRE_LIVE_TYPES: OFF_LIVE,
  GOLF_TEST_EMAILS: "bookings@myairporttaxini.co.uk",
} as unknown as BespokeQuoteEnv & EmailCentreEnv & Record<string, unknown>;
const NEW_TYPES = [GOLF_QUOTATION_EMAIL_TYPE, BUSINESS_CLASS_QUOTATION_EMAIL_TYPE, GOLF_QUOTATION_EXPIRED_EMAIL_TYPE, BUSINESS_CLASS_QUOTATION_EXPIRED_EMAIL_TYPE];
const onEnv = { ...offEnv, EMAIL_CENTRE_LIVE_TYPES: PROD_LIVE };

let ip = 0;
async function call(env: typeof offEnv, path: string, body: unknown, opts: { owner?: boolean; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.8.${Math.floor(++ip / 250)}.${ip % 250}` };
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
  return call(env, "/owner/bespoke-quotes/action", { reference: ref, expectedVersion: d.request.version, idempotencyKey: `k-qe-${++keyCounter}-xx`, action }, { owner: true });
}
async function centreRecord(sendKey: string): Promise<EmailRecord | null> {
  const r = await ledgerNs.get(ledgerNs.idFromName(`email:${sendKey}`) as never).fetch("https://x/get", { method: "POST", body: "{}" });
  return ((await r.json()) as { record?: EmailRecord | null }).record ?? null;
}
const sendKeyFor = (ref: string, key: string) => `bq-${ref}-${key}`.replace(/[^A-Za-z0-9_-]/g, "-");
const customerOld = (email: string) => oldSends.filter((s) => s.audience === "customer" && s.to === email);
const centreTo = (email: string) => resendCalls.filter((c) => c.body.to.some((t) => t.includes(email)));

let counter = 0;
function bcBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  counter += 1;
  return {
    category: "business_class",
    serviceType: "corporate",
    customerName: "Alex Smith",
    customerEmail: `bc-quote-${counter}@example.com`,
    customerPhone: "+44 7700 900456",
    pickupAddress: "Belfast International Airport, BT29 4AB",
    destinationAddress: "Merrion Hotel, Upper Merrion Street, Dublin 2",
    date: isoDate(14),
    time: "09:30",
    passengers: 3,
    flightNumber: "EZY 1234",
    luggage: "2 cabin bags",
    returnJourney: true,
    returnDate: isoDate(16),
    returnTime: "17:15",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...over,
  };
}
function golfBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  counter += 1;
  return {
    category: "golf",
    golfRequestType: "several_days",
    arrivalDate: isoDate(40),
    departureDate: isoDate(43),
    arrivalAirport: "dub",
    arrivalFlightNumber: "EI 105",
    accommodations: [{ name: "Bushmills Inn", address: "9 Dunluce Road, Bushmills BT57 8QG" }],
    rounds: [
      { courseId: "royal-portrush", date: isoDate(41), teeOffTime: "09:10", returnCollectionTime: "14:30" },
      { courseId: "portstewart", date: isoDate(42), teeOffTime: "10:00" },
    ],
    itineraryNotes: "Four golfers, early flight home.",
    golfers: 4,
    otherPassengers: 0,
    golfBags: 4,
    suitcases: 4,
    vehiclePreference: "business_class",
    customerName: "Chris Golfer",
    customerEmail: `golf-quote-${counter}@example.com`,
    phoneRegion: "US",
    phoneNumber: "(212) 555-0147",
    referralSource: "hotel",
    referredBy: "Bushmills Inn concierge",
    termsAccepted: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...over,
  };
}
async function request(env: typeof offEnv, body: Record<string, unknown>) {
  const r = await call(env, "/bespoke-quotes/request", body);
  assert.ok([200, 201].includes(r.status), r.text);
  const ref: string = r.json.reference;
  if (body.category === "golf") {
    const d = await detail(env, ref);
    const journeys = d.request.golf.journeys.map((j: { time: string; kind: string }) => ({ ...j, time: j.time || (j.kind === "airport_pickup" ? "08:40" : j.kind === "airport_dropoff" ? "06:00" : "08:15") }));
    const t = await owner(env, ref, { type: "owner_update_golf_journeys", journeys });
    assert.equal(t.status, 200, t.text);
  }
  return ref;
}
async function quote(env: typeof offEnv, ref: string, amountGbp: number, validityHours = 72, customerMessage?: string) {
  const q = await owner(env, ref, { type: "owner_issue_quote", amountGbp, validityHours, ...(customerMessage ? { customerMessage } : {}) });
  assert.equal(q.status, 200, q.text);
  return decodeURIComponent(q.json.customerLink.split("#t=")[1]);
}
const URL = "https://www.myairporttaxini.co.uk/quotation/#t=abc.def";
const fixedOnly = (text: string, record: BespokeQuoteRecord) =>
  text.replace(/BT\d+ \d\w\w/g, "").split(record.customer.phone ?? "\u0000").join("").replace(/EZY 1234|EI 105/g, "");

async function main() {
  console.log("=== Q1. Same content as the existing emails, branded; no phone number; golf never mentions card payment ===");
  {
    for (const body of [bcBody(), golfBody()]) {
      const ref = await request(offEnv, body);
      await quote(offEnv, ref, 425, 72, "Includes waiting time at the course.");
      const record = (await detail(offEnv, ref)).request as BespokeQuoteRecord;
      const full = { ...record, customer: { ...record.customer, email: String(body.customerEmail) } } as BespokeQuoteRecord;
      const old = buildBespokeQuotationEmail(full, URL);
      const b = buildQuotationBrandedEmail(full, URL);
      assert.equal(b.subject, old.subject, "same subject");
      for (const part of [b.text, b.html.replace(/&amp;/g, "&").replace(/&rsquo;/g, "’").replace(/&#39;/g, "'")]) {
        for (const must of ["£425.00", record.reference, "Includes waiting time at the course.", "Your booking is only confirmed once payment has been completed and we have confirmed it.", "Please keep this link private"]) {
          assert.ok(part.includes(must), `${body.category}: ${must}`);
        }
        // Validity date and time exactly as the existing email states it.
        const validUntil = /valid until (.+?)\./.exec(old.text)![1];
        assert.ok(part.includes(validUntil), `${body.category}: valid until ${validUntil}`);
        // Every itinerary detail of the existing email, word for word (route lines split into from / to).
        for (const [k, v] of journeyLines(full)) {
          if (/^Journey \d+$/.test(k)) {
            const m = /^(.+?): (.+) → (.+?)(?: · flight (.+?))?(?: \((.+)\))?$/.exec(v)!;
            for (const piece of [m[1], m[2], m[3], m[4], m[5]].filter(Boolean)) assert.ok(part.includes(piece), `${k} piece "${piece}"`);
          } else if (k === "Pickup" || k === "Destination") {
            assert.ok(part.includes(v), `${k}: ${v}`);
          } else if (k === "Date and time") {
            assert.ok(part.includes(v), `${k}: ${v}`);
          } else {
            assert.ok(part.includes(v), `${body.category} ${k}: ${v}`);
          }
        }
      }
      assert.ok(b.html.includes('href="https://www.myairporttaxini.co.uk/quotation/#t=abc.def"'), "quotation link is the button");
      assert.ok(b.text.includes(`View your quotation: ${URL}`));
      assert.ok(!PHONE_NUMBER_PATTERN.test(fixedOnly(b.text, full)), `${body.category}: no telephone number`);
      assert.ok(b.html.includes("@belfasttaxi"), "WhatsApp shown as @belfasttaxi");
      assert.ok(!/card|stripe|apple pay|google pay|pay online/i.test(b.text), `${body.category}: no card-payment wording`);
      assert.ok(!/owner note|availability note|profit|cost/i.test(b.text), "nothing private");
      const e = buildQuotationExpiredBrandedEmail(full);
      const oldE = buildBespokeQuotationExpiredEmail(full);
      assert.equal(e.subject, oldE.subject, "same expiry subject");
      if (full.golf?.arrivalDate && full.golf.departureDate) {
        // Several-day golf: the full trip date range (owner correction, 8 Dec 2026).
        const range = `${full.golf.arrivalDate.split("-").reverse().join("-")} to ${full.golf.departureDate.split("-").reverse().join("-")}`;
        assert.ok(e.text.includes(`Your quotation for Golf Transfer for ${range} has now expired, so it can no longer be paid.`), e.text);
        assert.ok(e.text.includes(`Trip dates: ${range}`));
      } else {
        const sentence = /Your quotation for .+? has now expired, so it can no longer be paid\./.exec(oldE.text)![0];
        assert.ok(e.text.includes(sentence), `same expiry sentence: ${sentence}`);
      }
      assert.ok(e.text.includes("Quotation expired · no longer valid") && !e.text.includes("can no longer be paid ·"), "expired status label");
      assert.ok(b.text.includes("Quotation · awaiting acceptance") && !b.text.includes("confirmed once paid"), "status label");
      if (full.golf) {
        assert.ok(!/7-seater/i.test(b.text + b.html), "golf: no 7-seater wording");
        assert.ok(b.text.includes("All golf transportation remains subject to vehicle availability and luggage capacity."));
        assert.equal((b.text.match(/^Journey \d+ · /gm) ?? []).length, full.golf.journeys.length, "golf: every journey shown");
      } else {
        // Business Class return: both journeys, each with its full route, date and time.
        const j = full.journey;
        const ddmmyyyy = (d: string) => d.split("-").reverse().join("-");
        assert.match(b.text, new RegExp(`Journey 1 · ${ddmmyyyy(j.date)} at ${j.time}: ${j.pickupAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} → ${j.destinationAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
        assert.match(b.text, new RegExp(`Journey 2 · ${ddmmyyyy(j.returnDate!)} at ${j.returnTime}: ${j.destinationAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} → ${j.pickupAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      }
      assert.ok(e.text.includes("If you would still like to travel, just reply to this email or contact us and we'll check availability again."));
      assert.ok(e.text.includes(record.reference));
      assert.ok(!PHONE_NUMBER_PATTERN.test(e.text), "no telephone number in the expiry notice");
    }
  }

  console.log("=== Q1b. Golf pickup times not yet agreed are never shown as agreed; notes only when entered ===");
  {
    const ref = await call(offEnv, "/bespoke-quotes/request", golfBody());
    const record = (await detail(offEnv, ref.json.reference)).request as BespokeQuoteRecord;
    const blanks = record.golf!.journeys.filter((j) => !j.time).length;
    assert.ok(blanks > 0, "the enquiry leaves some pickup times for the owner to set");
    const q = { ...record, status: "QUOTED", quote: { version: 1, amountGbp: 500, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(), tokenHash: "x" } } as BespokeQuoteRecord;
    const b = buildQuotationBrandedEmail(q, URL);
    assert.equal((b.text.match(/Pickup time to be agreed/g) ?? []).length, blanks, "each unset time says it is to be agreed");
    for (const j of record.golf!.journeys.filter((x) => !x.time)) assert.ok(!b.text.includes(`${j.date} at`), "no time shown for an unset pickup");
    // No personalised note unless the owner entered one.
    const plainParas = b.text.split("\n").filter((l) => l.trim());
    assert.ok(!plainParas.some((l) => /Includes waiting time/.test(l)));
    const withMsg = buildQuotationBrandedEmail({ ...q, quote: { ...q.quote!, customerMessage: "   " } } as BespokeQuoteRecord, URL);
    assert.equal(withMsg.text, b.text, "a blank note adds nothing");
  }

  console.log("=== Q2. OFF (rollback: types removed): the existing emails, byte-for-byte, by the existing sender ===");
  {
    for (const t of NEW_TYPES) assert.equal(routeToEmailCentre(offEnv, t, { to: "anyone@example.com", isTest: false }), false, `${t} off`);
    for (const body of [bcBody(), golfBody()]) {
      const email = String(body.customerEmail);
      const ref = await request(offEnv, body);
      const before = resendCalls.length;
      const token = await quote(offEnv, ref, 300);
      const sent = customerOld(email).filter((s) => /^Your quotation /.test(s.subject));
      assert.equal(sent.length, 1, "existing sender sent the quotation");
      const record = (await detail(offEnv, ref)).request as BespokeQuoteRecord;
      const expected = buildBespokeQuotationEmail({ ...record, customer: { ...record.customer, email } } as BespokeQuoteRecord, bespokeQuotationUrl(token, "https://www.myairporttaxini.co.uk"));
      assert.equal(sent[0].body, expected.text, "existing text unchanged");
      assert.equal(sent[0].html, expected.html, "existing HTML unchanged");
      assert.equal(resendCalls.length - before, 0, "Email Centre not used");
    }
  }

  console.log("=== Q3. ON: one branded quotation through the Email Centre; no duplicates; a revision is its own email ===");
  const onRefs: Record<string, { ref: string; email: string }> = {};
  {
    for (const body of [bcBody(), golfBody()]) {
      const email = String(body.customerEmail);
      const ref = await request(onEnv, body);
      onRefs[String(body.category)] = { ref, email };
      await quote(onEnv, ref, 410);
      assert.equal(customerOld(email).filter((s) => /^Your quotation /.test(s.subject)).length, 0, "old sender not used");
      const viaCentre = centreTo(email).filter((c) => /^Your quotation £410\.00 — /.test(c.body.subject));
      assert.equal(viaCentre.length, 1, `${body.category}: exactly one branded quotation`);
      assert.equal(viaCentre[0].key, sendKeyFor(ref, "quote:v1"));
      const rec = await centreRecord(sendKeyFor(ref, "quote:v1"));
      assert.equal(rec!.type, body.category === "golf" ? GOLF_QUOTATION_EMAIL_TYPE : BUSINESS_CLASS_QUOTATION_EMAIL_TYPE);
      assert.equal(rec!.ref, ref);
      const record = (await detail(onEnv, ref)).request as BespokeQuoteRecord;
      const again = await sendOnce(onEnv as never, deps as never, ref, "quote:v1", "quotation", "customer", () => ({ subject: "x", text: "x", html: "x", to: email }), quotationHandover(onEnv, record, URL));
      assert.equal(again.status, "already_claimed", "repeat / double click sends nothing");
      await quote(onEnv, ref, 395);
      assert.equal(centreTo(email).filter((c) => /^Your quotation £395\.00 — /.test(c.body.subject)).length, 1, "revised quotation: one email");
      assert.equal(centreTo(email).filter((c) => /^Your quotation /.test(c.body.subject)).length, 2);
    }
  }

  console.log("=== Q4. Held quotation re-checks: expired, superseded, cancelled → never sent ===");
  {
    const rel = (kind: string, ref: string, at = now()) => emailStillRelevant(onEnv as never, { kind, ref }, at);
    for (const { ref } of Object.values(onRefs)) {
      assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${ref}|1`), { ok: false, reason: "superseded by a newer quotation" });
      assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${ref}|2`), { ok: true });
      assert.deepEqual(await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${ref}|2`, new Date(now().getTime() + 80 * 3600_000)), { ok: false, reason: "quotation expired" });
      const record = (await detail(onEnv, ref)).request as BespokeQuoteRecord;
      const h = quotationHandover(onEnv, record, URL)!;
      assert.deepEqual(h.relevance, { kind: BESPOKE_QUOTE_OPEN_RELEVANCE, ref: `${ref}|2` });
      assert.equal(h.notAfter, record.quote!.expiresAt, "never sent after the quotation expires");
    }
    const c = await owner(onEnv, onRefs.business_class.ref, { type: "owner_cancel", reason: "Customer no longer needs transport" });
    assert.equal(c.status, 200, c.text);
    const cancelled = await rel(BESPOKE_QUOTE_OPEN_RELEVANCE, `${onRefs.business_class.ref}|2`);
    assert.equal(cancelled.ok, false);
  }

  console.log("=== Q5. Expiry: one branded notice per expired quotation; held notices re-check ===");
  {
    const short: Array<{ ref: string; email: string; category: string }> = [];
    for (const body of [bcBody(), golfBody()]) {
      const ref = await request(onEnv, body);
      await quote(onEnv, ref, 250, 1);
      short.push({ ref, email: String(body.customerEmail), category: String(body.category) });
    }
    clock.offsetMs += 2 * 3600_000;
    const sweep = await runBespokeExpirySweep(onEnv as never, deps as never, { now: now() });
    assert.ok(sweep.expired >= 2, JSON.stringify(sweep));
    for (const s of short) {
      assert.equal((await detail(onEnv, s.ref)).request.status, "EXPIRED");
      const notices = centreTo(s.email).filter((c) => /^Your quotation has expired — /.test(c.body.subject));
      assert.equal(notices.length, 1, `${s.category}: one branded expiry notice`);
      assert.equal(customerOld(s.email).filter((x) => /expired/i.test(x.subject)).length, 0, "old sender not used for the notice");
      const rec = await centreRecord(sendKeyFor(s.ref, "quote:v1:expired"));
      assert.equal(rec!.type, s.category === "golf" ? GOLF_QUOTATION_EXPIRED_EMAIL_TYPE : BUSINESS_CLASS_QUOTATION_EXPIRED_EMAIL_TYPE);
    }
    await runBespokeExpirySweep(onEnv as never, deps as never, { now: now() });
    for (const s of short) assert.equal(centreTo(s.email).filter((c) => /expired/.test(c.body.subject)).length, 1, "sweep rerun: no duplicate");
    // Held notice: still expired with the same quotation → ok; re-quoted → skipped.
    const rel = (ref: string) => emailStillRelevant(onEnv as never, { kind: BESPOKE_QUOTE_EXPIRED_RELEVANCE, ref }, now());
    assert.deepEqual(await rel(`${short[0].ref}|1`), { ok: true });
    await quote(onEnv, short[0].ref, 260);
    const after = await rel(`${short[0].ref}|1`);
    assert.equal(after.ok, false, `re-quoted → held expiry notice skipped: ${JSON.stringify(after)}`);
    const h = quotationExpiredHandover(onEnv, (await detail(onEnv, short[1].ref)).request)!;
    assert.ok(Date.parse(h.notAfter!) - Date.now() <= 24 * 3600_000 + 60_000, "an expiry notice is never more than a day late");
    // OFF: the existing expiry notice, unchanged, by the existing sender.
    const offRef = await request(offEnv, bcBody());
    await quote(offEnv, offRef, 200, 1);
    clock.offsetMs += 2 * 3600_000;
    await runBespokeExpirySweep(offEnv as never, deps as never, { now: now() });
    const offRecord = (await detail(offEnv, offRef)).request as BespokeQuoteRecord;
    const offEmail = `bc-quote-${counter}@example.com`;
    const oldNotice = customerOld(offEmail).filter((x) => /^Your quotation has expired/.test(x.subject));
    assert.equal(oldNotice.length, 1, "existing sender sent the existing notice");
    assert.equal(oldNotice[0].body, buildBespokeQuotationExpiredEmail({ ...offRecord, customer: { ...offRecord.customer, email: offEmail } } as BespokeQuoteRecord).text);
  }

  console.log("=== Q6. Concerts & Events keep their own templates ===");
  {
    const record = (await detail(onEnv, onRefs.golf.ref)).request as BespokeQuoteRecord;
    const event = { ...record, golf: undefined, category: "event" } as unknown as BespokeQuoteRecord;
    assert.equal(quotationHandover(onEnv, event, URL), undefined);
    assert.equal(quotationExpiredHandover(onEnv, event), undefined);
    assert.throws(() => buildQuotationBrandedEmail(event, URL));
    assert.equal(eventQuotationHandover(onEnv, record, URL), undefined, "golf never uses the event template");
  }

  console.log("=== Q7. Golf online card payments stay off; the four types are live (owner go-live, 8 Dec 2026) ===");
  {
    const wrangler = read("workers/addresses/wrangler.toml");
    assert.doesNotMatch(wrangler, /^GOLF_PAYMENTS_ENABLED = "1"/m, "golf online card payments stay off");
    const live = PROD_LIVE.split(",");
    for (const t of NEW_TYPES) assert.ok(live.includes(t), `${t} is live (owner go-live, 8 Dec 2026)`);
    // Concerts & Events have their own types (live from stage 8, owner approval 8 Dec 2026) and templates (Q6).
    assert.ok(live.includes("event_quotation") && live.includes("event_confirmation"), "Concerts & Events use their own live types");
    const branded = read("shared/quotation-emails-branded.ts");
    assert.ok(!/BUSINESS_LANDLINE|BUSINESS_PHONE_DISPLAY|028 ?9602|07549/.test(branded), "no telephone number in the templates");
  }

  console.log(`\nAll quotation email checks passed. (${resendCalls.length} through the mock Email Centre, ${oldSends.length} through the mock existing sender — nothing real was sent)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
