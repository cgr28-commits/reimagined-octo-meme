/**
 * Email migration Stage 2, group 3 (owner order, 8 Dec 2026): the saved-quote reminders and the
 * quote follow-up in the central branded template, through the Email Centre.
 *
 *  R1 same subjects, wording, price, held-until / saved-until / expires-on, quote reference and the
 *     exact booking / saved-quote / add-date links as the existing emails; never a booking; the
 *     follow-up keeps its wording without a telephone number (reply or WhatsApp @belfasttaxi);
 *  R2 OFF: the existing emails by the existing senders, exactly as before;
 *  R3 ON: one email per saved quote and stage, and per follow-up (repeats, cron reruns: no second copy);
 *  R4 held emails: never sent late (one hour, held price, quote expiry); re-checked before sending:
 *     booked or expired quotes, lapsed held prices, customers who booked or reached payment, or a
 *     pickup too close → never sent;
 *  R5 rollback while held: no second copy from either sender;
 *  R6 owner rules: both saved-quote reminders stay off (the "no follow-up messages" promise) and are
 *     not live; the follow-up is live, PECR: only customers who ticked the offers box, never after
 *     an unsubscribe, with an unsubscribe link in every email.
 *
 * Run: npx tsx scripts/check-quote-reminders.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { sendSavedQuoteReminderEmail } from "../workers/addresses/src/saved-quote-handlers";
import { recordMarketingOptIn, unsubscribeMarketingEmail } from "../workers/addresses/src/marketing-store";
import { saveSavedQuoteRecord as saveSavedQuote } from "../workers/addresses/src/saved-quote-store";
import { buildQuoteFollowUpEmail, processQuoteContactFollowUps, QUOTE_FOLLOWUP_QUEUE_KEY, QUOTE_FOLLOWUP_RELEVANCE } from "../workers/addresses/src/quote-contact-followup";
import { buildSavedQuoteFinalReminderEmail, buildSavedQuoteFirstReminderEmail } from "../shared/saved-quote-emails";
import {
  buildQuoteFollowUpBrandedEmail,
  buildSavedQuoteFinalReminderBrandedEmail,
  buildSavedQuoteFirstReminderBrandedEmail,
  QUOTE_FOLLOWUP_EMAIL_TYPE,
  QUOTE_REMINDER_FINAL_EMAIL_TYPE,
  QUOTE_REMINDER_FIRST_EMAIL_TYPE,
} from "../shared/quote-reminders-branded";
import { computeSavedQuoteExpiresAt, shouldSendFinalReminder, shouldSendFirstReminder, type SavedQuoteRecord } from "../shared/saved-quote";
import { readFileSync } from "node:fs";
import type { EmailRelevance } from "../workers/addresses/src/email-ledger-do";

const kv = new Map<string, string>();
const KV = {
  async get(k: string, type?: string) { const v = kv.get(k) ?? null; return v !== null && type === "json" ? JSON.parse(v) : v; },
  async put(k: string, v: string) { kv.set(k, v); },
  async delete(k: string) { kv.delete(k); },
  async list(o: { prefix?: string } = {}) { return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" }; },
} as unknown as KVNamespace;
const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);
const doUse = { requests: 0, writes: 0 };
function fakeState(): DurableObjectState & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const st = {
    data,
    storage: {
      async get<T>(k: string | string[]) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        if (Array.isArray(k)) return new Map(k.filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))])) as unknown as T;
        const v = data.get(k);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        doUse.writes += 1;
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
  };
  return st as unknown as DurableObjectState & { data: Map<string, unknown> };
}
function namespace<T extends { fetch(r: Request): Promise<Response> }>(make: () => T, opts: { failOn?: () => string | null } = {}) {
  const instances = new Map<string, T>();
  return {
    instances,
    ns: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        if (!instances.has(id)) instances.set(id, make());
        const inst = instances.get(id)!;
        return {
          fetch: async (url: string, init?: RequestInit) => {
            doUse.requests += 1;
            const fail = opts.failOn?.();
            if (fail && String(url).endsWith(`/${fail}`)) throw new Error("simulated Cloudflare storage outage");
            return inst.fetch(new Request(url, init));
          },
        };
      },
    } as unknown as DurableObjectNamespace,
  };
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
const index = namespace(() => new TestIndex(fakeState(), {}));
const ledger = namespace(() => new TestLedger(fakeState(), { EMAIL_INDEX: index.ns }));

const centreCalls: { key: string; body: Record<string, unknown> }[] = [];
const created = new Map<string, string>();
let quota = false;
const resendFetch = (async (_url: string, init: RequestInit) => {
  // "Held" here = an ordinary rate limit (short backoff), so the sweep retries within minutes.
  if (quota) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  centreCalls.push({ key, body: JSON.parse(String(init.body)) });
  if (!created.has(key)) created.set(key, `re_${created.size + 1}`);
  return Response.json({ id: created.get(key) });
}) as unknown as typeof fetch;
const deps = { fetchImpl: resendFetch, now, alertOwner: async () => undefined };

// The existing sender posts to Resend through global fetch: count those calls separately.
const oldCalls: { subject: string; to: unknown }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (String(url).includes("api.resend.com")) {
    const b = JSON.parse(String(init?.body ?? "{}")) as { subject: string; to: unknown };
    oldCalls.push({ subject: b.subject, to: b.to });
    return Response.json({ id: `old_${oldCalls.length}` });
  }
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;

const LIVE = "quote_saved,quote_reminder_first,quote_reminder_final,quote_followup";
const baseEnv = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: LIVE,
  RESEND_API_KEY: "re_test_never_sent",
  OWNER_ACCESS_KEY: "owner-key",
  DRIVER_ACCESS_KEY: "driver-key",
  BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk",
  TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...baseEnv, EMAIL_CENTRE_LIVE_TYPES: "quote_saved" };
const env = baseEnv;

const PHONE = /028 ?9602|07549|07377|\+44 ?7549|\+44 ?28/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#8203;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "’").replace(/\s+/g, " ");

// Dates follow the real clock (the checks below use it): a fixed 7 Dec 2026 quote's held price
// ended on 14 Dec 2026 and broke R3 from then on. Trip 13 days after saving, return a week later.
const FIXTURE_SAVED_AT = new Date(Math.floor((Date.now() - 60 * 60_000) / 60_000) * 60_000);
const fixtureDay = (days: number) => new Date(FIXTURE_SAVED_AT.getTime() + days * 86_400_000).toISOString().slice(0, 10);

function savedRecord(over: Partial<SavedQuoteRecord> = {}): SavedQuoteRecord {
  const t = FIXTURE_SAVED_AT;
  const heldUntil = new Date(t.getTime() + 7 * 86_400_000).toISOString();
  return {
    id: "1".repeat(24),
    reference: "MAT-261207-1000-ABCD",
    token: "b".repeat(48),
    customerName: "Sam Test",
    customerEmail: "sam@example.com",
    journey: {
      pickupLabel: "1 Main St, Belfast",
      dropoffLabel: "Dublin Airport Terminal 1",
      isAirportTrip: true,
      airportCode: "DUB",
      tripDate: fixtureDay(13),
      tripTime: "09:00",
      returnJourney: false,
      passengers: 2,
      suitcases: 2,
      vehicle: "Standard Saloon (1–4 passengers)",
      tripLabel: "Airport drop-off",
    },
    pricing: { totalAmount: 235, currency: "GBP", amountLabel: "£235.00", airportChargesGbp: 5 },
    status: "saved",
    createdAt: t.toISOString(),
    expiresAt: computeSavedQuoteExpiresAt(t),
    heldPrice: {
      quickQuoteId: "c".repeat(48),
      bookingUrl: `https://www.myairporttaxini.co.uk/book-quote/?id=${"c".repeat(48)}&utm_source=saved_quote`,
      amount: 235,
      amountLabel: "£235",
      heldUntil,
    },
    ...over,
  } as SavedQuoteRecord;
}

const sweepDeps = { ...deps, stillRelevant: (e: EmailCentreEnv, r: EmailRelevance) => emailStillRelevant(e as never, r, now()) };

async function main() {
  console.log("=== R1. Same content as the existing emails; never a booking; no telephone number ===");
  {
    const at = new Date();
    const variants: Array<[string, SavedQuoteRecord]> = [
      ["held", savedRecord()],
      ["recalculated", savedRecord({ heldPrice: undefined })],
      ["add-schedule", savedRecord({ heldPrice: undefined, journey: { ...savedRecord().journey, tripDate: "", tripTime: "" } })],
      ["return", savedRecord({ journey: { ...savedRecord().journey, returnJourney: true, returnDate: fixtureDay(20), returnTime: "15:00" } })],
    ];
    for (const [name, r] of variants) {
      for (const [oldB, newB] of [
        [buildSavedQuoteFirstReminderEmail, buildSavedQuoteFirstReminderBrandedEmail],
        [buildSavedQuoteFinalReminderEmail, buildSavedQuoteFinalReminderBrandedEmail],
      ] as const) {
        const old = oldB(r, { now: at });
        const b = newB(r, { now: at });
        assert.equal(b.subject, old.subject, `${name}: same subject`);
        const bv = visible(b.html) + " " + b.text;
        for (const line of old.text.split("\n").map((x) => x.trim()).filter(Boolean)) {
          if (/^(My Airport Taxi NI$|https:\/\/www\.myairporttaxini\.co\.uk\/?$|Hi |From: |To: |Journey: |Return: )/.test(line)) continue;
          if (/^https?:\/\//.test(line)) continue; // links compared below
          if (/^(Your fixed price|Your quote|Fixed price|Quote): /.test(line)) {
            assert.ok(bv.includes(line.split(": ")[1]), `${name}: price ${line}`);
            continue;
          }
          if (/^(Book now at|Book This Journey|Add Your Date and Time)/.test(line)) { assert.ok(bv.includes(line), `${name}: button ${line}`); continue; }
          if (/^To change the date/.test(line)) { assert.ok(bv.includes("View or change your quote"), `${name}: change link`); continue; }
          assert.ok(bv.includes(line), `${name}: keeps "${line}"`);
        }
        // Journey ends and times.
        assert.ok(bv.includes(r.journey.pickupLabel) && bv.includes(r.journey.dropoffLabel));
        // Every link of the existing email, exactly (attribution kept).
        for (const u of hrefs(old.html).filter((u) => !/^mailto:|myairporttaxini\.co\.uk\/?$|wa\.me/.test(u))) assert.ok(hrefs(b.html).includes(u), `${name}: keeps link ${u}`);
        assert.ok(!PHONE.test(b.html + b.text), `${name}: no phone numbers`);
        assert.ok(bv.includes("not yet booked"), "never a booking");
      }
    }
    const entry = { txn: "quote_abc123", email: "jo@example.com", name: "Jo Bloggs", createdAt: at.toISOString(), dueAt: at.toISOString(), journey: { pickupLabel: "1 Main St, Belfast", dropoffLabel: "Belfast City Airport", tripDate: "2026-12-20", tripTime: "09:00", estimatedPrice: "£35" } };
    const url = "https://www.myairporttaxini.co.uk/book-quote/?id=abc&utm_source=quote_followup";
    const oldF = buildQuoteFollowUpEmail({ entry: entry as never, url, priceLabel: "£35" });
    const f = buildQuoteFollowUpBrandedEmail({ name: entry.name, journey: entry.journey, url, priceLabel: "£35" });
    assert.equal(f.subject, oldF.subject);
    const fv = visible(f.html) + " " + f.text;
    for (const s of ["Hi Jo, your quote is waiting", "Thanks for getting a quote from My Airport Taxi NI. Your journey isn't booked yet, so here are the details in case you'd like to go ahead.", "Your fixed price of £35 is ready to book.", "Fixed price, a pre-booked local driver and free cancellation up to 24 hours before pickup.", "Any questions? Just reply to this email, or WhatsApp us at @belfasttaxi.", "1 Main St, Belfast", "Belfast City Airport", "Book my transfer"]) assert.ok(fv.includes(s.replace(/'/g, "'")) || fv.includes(s.replace(/'/g, "’")), `follow-up keeps: ${s}`);
    assert.ok(fv.includes(/Pickup: (.+)/.exec(oldF.text)![1]), "same pickup date and time");
    assert.ok(hrefs(f.html).includes(url), "same booking link");
    assert.ok(!PHONE.test(f.html + f.text), "follow-up: no phone number (the old one named the landline)");
    assert.ok(PHONE.test(oldF.text), "(the existing follow-up did include a phone number)");
  }
  console.log("OK  R1 same subjects, wording, prices, terms, references and links; never a booking; no phone numbers");

  console.log("=== R2. OFF: the existing emails by the existing senders ===");
  {
    for (const t of [QUOTE_REMINDER_FIRST_EMAIL_TYPE, QUOTE_REMINDER_FINAL_EMAIL_TYPE, QUOTE_FOLLOWUP_EMAIL_TYPE]) assert.equal(routeToEmailCentre(offEnv, t, { to: "x@example.com", isTest: false }), false);
    const before = { c: centreCalls.length, o: oldCalls.length };
    const r = savedRecord({ reference: "MAT-261208-OFF1" });
    const old = buildSavedQuoteFirstReminderEmail(r);
    const res = await sendSavedQuoteReminderEmail(offEnv as never, r, "first", old, deps as never);
    assert.equal(res.sent, true);
    assert.equal(centreCalls.length, before.c, "Email Centre not used");
    assert.equal(oldCalls.length, before.o + 1, "existing sender used");
    assert.equal(oldCalls.at(-1)!.subject, old.subject);
  }
  console.log("OK  R2 off: existing senders, unchanged");

  console.log("=== R3. ON: one email per saved quote and stage; repeats send nothing more ===");
  {
    for (const stage of ["first", "final"] as const) {
      const r = savedRecord({ reference: `MAT-261208-ON${stage === "first" ? "1" : "2"}` });
      await saveSavedQuote(KV, r);
      const old = (stage === "first" ? buildSavedQuoteFirstReminderEmail : buildSavedQuoteFinalReminderEmail)(r);
      const before = { c: centreCalls.length, o: oldCalls.length };
      assert.equal((await sendSavedQuoteReminderEmail(env as never, r, stage, old, deps as never)).sent, true);
      assert.equal((await sendSavedQuoteReminderEmail(env as never, r, stage, old, deps as never)).sent, true, "repeat reports handed over");
      assert.equal(centreCalls.length - before.c, 1, `${stage}: exactly one provider call`);
      assert.equal(oldCalls.length, before.o, "old sender not used");
      const sent = centreCalls.at(-1)!;
      assert.equal(sent.body.subject, old.subject);
      assert.deepEqual(sent.body.bcc, ["bookings@myairporttaxini.co.uk"], "owner copy as today");
      assert.equal(await centralEmailStatus(env, `quote-reminder-${stage}-${r.reference}`), "accepted");
    }
    // Follow-up through the cron.
    const tripDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const entry = { txn: "quote_on_001", email: "lee@example.com", name: "Lee Park", createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(), dueAt: new Date(Date.now() - 60_000).toISOString(), journey: { pickupLabel: "Lisburn", dropoffLabel: "Belfast International Airport", tripDate, tripTime: "10:00", estimatedPrice: "£40", returnJourney: false } };
    await recordMarketingOptIn(KV, { email: "lee@example.com", name: "Lee Park", source: "booking-request" });
    // A second customer who never ticked the offers box: queued, but never emailed (PECR).
    const noConsent = { ...entry, txn: "quote_on_002", email: "pat@example.com", name: "Pat" };
    await KV.put(QUOTE_FOLLOWUP_QUEUE_KEY, JSON.stringify([entry, noConsent]));
    const fenv = { ...env, QUOTE_HOLD_SECRET: undefined } as never;
    const before = centreCalls.length;
    const run1 = await processQuoteContactFollowUps(fenv, new Date(), deps as never);
    assert.equal(run1.sent, 1, JSON.stringify(run1));
    const run2 = await processQuoteContactFollowUps(fenv, new Date(), deps as never);
    assert.equal(run2.sent, 0, "cron rerun sends nothing more");
    const fu = centreCalls.slice(before);
    assert.equal(fu.length, 1, "one follow-up");
    assert.equal(fu[0].body.subject, "Your transfer quote is waiting — My Airport Taxi NI");
    assert.ok(!centreCalls.some((c) => JSON.stringify(c.body.to).includes("pat@example.com")), "no consent → no follow-up");
    assert.match(String(fu[0].body.text), /Unsubscribe: https:\/\/www\.myairporttaxini\.co\.uk\/unsubscribe\/\?t=[a-f0-9]{20,}/, "unsubscribe link in every follow-up");
    assert.match(String(fu[0].body.html), /href="https:\/\/www\.myairporttaxini\.co\.uk\/unsubscribe\/\?t=[a-f0-9]{20,}"/);
    assert.ok(!PHONE.test(String(fu[0].body.text) + String(fu[0].body.html)), "no landline in the sent follow-up");
    assert.equal(await centralEmailStatus(env, "quote-followup-quote_on_001"), "accepted");
  }
  console.log("OK  R3 one email per saved quote and stage, and per follow-up; repeats and reruns send nothing more");

  console.log("=== R4. Held emails: never late, re-checked before sending ===");
  {
    // Booked meanwhile → skipped.
    quota = true;
    const r = savedRecord({ reference: "MAT-261208-HELD1", token: "d".repeat(48) });
    await saveSavedQuote(KV, r);
    await sendSavedQuoteReminderEmail(env as never, r, "first", buildSavedQuoteFirstReminderEmail(r), deps as never);
    const r2 = savedRecord({ reference: "MAT-261208-HELD2", token: "e".repeat(48) });
    await saveSavedQuote(KV, r2);
    await sendSavedQuoteReminderEmail(env as never, r2, "final", buildSavedQuoteFinalReminderEmail(r2), deps as never);
    quota = false;
    assert.equal(await centralEmailStatus(env, "quote-reminder-first-MAT-261208-HELD1"), "queued");
    await saveSavedQuote(KV, { ...r, status: "booked" } as SavedQuoteRecord);
    clock.offsetMs += 10 * 60_000;
    await runEmailCentreSweep(env, sweepDeps as never);
    clock.offsetMs += 10 * 60_000;
    await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "quote-reminder-first-MAT-261208-HELD1"), "skipped", "booked meanwhile → never sent");
    { const st = await centralEmailStatus(env, "quote-reminder-final-MAT-261208-HELD2"); const rr = await emailStillRelevant(env as never, { kind: "saved_quote_open", ref: `${"e".repeat(48)}|held` }, now()); assert.equal(st, "accepted", `still open → sent once (${st}; relevance ${JSON.stringify(rr)})`); }
    assert.equal(centreCalls.filter((c) => c.key === "quote-reminder-final-MAT-261208-HELD2").length, 1);
    // Never late: held price lapses → notAfter caps the send.
    const soon = new Date(Date.now() + clock.offsetMs + 10 * 60_000).toISOString();
    const r3 = savedRecord({ reference: "MAT-261208-HELD3", token: "f".repeat(48), heldPrice: { ...savedRecord().heldPrice!, heldUntil: soon } });
    await saveSavedQuote(KV, r3);
    quota = true;
    await sendSavedQuoteReminderEmail(env as never, r3, "first", buildSavedQuoteFirstReminderEmail(r3), deps as never);
    quota = false;
    clock.offsetMs += 30 * 60_000;
    await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "quote-reminder-first-MAT-261208-HELD3"), "skipped", "held price lapsed → never advertised");
    // Follow-up relevance: booked or reached payment or pickup too close → not current.
    const rel = (ref: string) => emailStillRelevant(env as never, { kind: QUOTE_FOLLOWUP_RELEVANCE, ref }, now());
    const future = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    assert.deepEqual(await rel(`nobody@example.com|${new Date().toISOString()}|${future}|10:00`), { ok: false, reason: "no marketing consent" }, "no consent → never sent");
    await recordMarketingOptIn(KV, { email: "kim@example.com", source: "booking-request" });
    assert.deepEqual(await rel(`kim@example.com|${new Date().toISOString()}|${future}|10:00`), { ok: true });
    await unsubscribeMarketingEmail(KV, "kim@example.com");
    assert.deepEqual(await rel(`kim@example.com|${new Date().toISOString()}|${future}|10:00`), { ok: false, reason: "no marketing consent" }, "unsubscribed while held → never sent");
    const close = new Date(Date.now() + clock.offsetMs + 60 * 60_000);
    const near = await rel(`lee@example.com|${new Date().toISOString()}|${close.toISOString().slice(0, 10)}|${close.toISOString().slice(11, 16)}`);
    assert.equal(near.ok, false, "pickup too close → never sent");
  }
  console.log("OK  R4 held emails: booked / lapsed price / pickup too close → never sent; still open → sent once");

  console.log("=== R5. Rollback while held: no second copy from either sender ===");
  {
    quota = true;
    const r = savedRecord({ reference: "MAT-261208-RB1", token: "a".repeat(48) });
    await saveSavedQuote(KV, r);
    await sendSavedQuoteReminderEmail(env as never, r, "first", buildSavedQuoteFirstReminderEmail(r), deps as never);
    quota = false;
    const beforeOld = oldCalls.length;
    // The reminder claim is held by the caller after a hand-over, so the old sender is never asked again.
    assert.equal(await centralEmailStatus(env, "quote-reminder-first-MAT-261208-RB1"), "queued");
    clock.offsetMs += 10 * 60_000;
    await runEmailCentreSweep(offEnv, sweepDeps as never);
    clock.offsetMs += 10 * 60_000;
    await runEmailCentreSweep(offEnv, sweepDeps as never);
    assert.equal(centreCalls.filter((c) => c.key === "quote-reminder-first-MAT-261208-RB1").length, 1, "the held email is sent once after its checks");
    assert.equal(oldCalls.length, beforeOld, "old sender not used for it");
  }
  console.log("OK  R5 rollback while held: one copy only");

  console.log("=== R6. Owner rules (8 Dec 2026): saved-quote reminders stay off; nothing live without approval ===");
  {
    // "No follow-up messages" is promised in the Quote saved email: both reminders stay switched off.
    for (const days of [0, 1, 3, 6, 13, 29]) {
      const at = new Date(Date.now() + days * 86_400_000);
      assert.equal(shouldSendFirstReminder(savedRecord(), at), false, "first reminder never due");
      assert.equal(shouldSendFinalReminder(savedRecord(), at), false, "final reminder never due");
    }
    const live = (/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))?.[1] ?? "").split(",");
    for (const t of [QUOTE_REMINDER_FIRST_EMAIL_TYPE, QUOTE_REMINDER_FINAL_EMAIL_TYPE]) assert.ok(!live.includes(t), `${t} is not live (needs the owner's explicit approval)`);
    assert.ok(live.includes(QUOTE_FOLLOWUP_EMAIL_TYPE), "quote_followup is live (owner go-live, 8 Dec 2026: consented customers only)");
    const saved = readFileSync("shared/saved-quote-branded.ts", "utf8");
    assert.match(saved, /No marketing subscription or follow-up messages\./, "the Quote saved email still promises no follow-up messages");
  }
  console.log("OK  R6 saved-quote reminders stay off; quote_followup live for consented customers only");
  console.log("\nAll quote reminder checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
