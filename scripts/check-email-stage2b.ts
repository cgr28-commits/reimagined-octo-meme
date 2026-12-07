/**
 * Email migration Stage 2, group 2 part 1 (owner order, 7 Dec 2026): short-notice payment link,
 * alternative pickup time and personalised quote emails via the Email Centre.
 *
 *  P1 same subjects, prices, deadlines, validity, references and the exact payment / accept /
 *     decline links as the existing emails; no phone numbers; "confirmed once paid" wording kept;
 *  P2 routing: Email Centre only for live types; otherwise the existing senders exactly as before;
 *  P3 one email per approval / offer (double click, retries); an owner resend sends one more, once;
 *     a resend while the first is still unconfirmed never makes a second copy;
 *  P4 held emails re-check before sending: paid, expired, cancelled, declined or superseded
 *     quotes / offers never generate a payment or offer email; still payable → sent once;
 *  P5 never sent after the payment deadline / quote expiry (time limit as a second guard);
 *  P6 alternative pickup time: cutoff = the offered pickup time in Europe/London (GMT and BST);
 *     a held offer still valid is sent once; the same offer still marked open but past its pickup
 *     time is skipped;
 *  P7 removing a type from the live list moves NEW emails back to the old sender but does not
 *     pause an email already queued in the Email Centre (it is still sent once, after its checks).
 *
 * Run: npx tsx scripts/check-email-stage2b.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { alternativeOfferNotAfter, sendAlternativeOfferEmail, sendPaymentLinkEmail } from "../workers/addresses/src/short-notice-handlers";
import { sendA2aPaymentEmail } from "../workers/addresses/src/a2a-quote-handlers";
import { saveShortNoticeBooking } from "../workers/addresses/src/short-notice-store";
import { saveA2aQuoteRequest } from "../workers/addresses/src/a2a-quote-store";
import { buildShortNoticePaymentLinkEmail } from "../shared/short-notice-payment-email";
import { buildShortNoticeAlternativeOfferEmail } from "../shared/short-notice-alternative-email";
import { buildA2aQuotePaymentLinkEmail } from "../shared/a2a-quote-payment-email";
import {
  buildPersonalQuoteBrandedEmail,
  buildShortNoticeAlternativeOfferBrandedEmail,
  buildShortNoticePaymentLinkBrandedEmail,
} from "../shared/payment-link-emails-branded";
import type { EmailRelevance } from "../workers/addresses/src/email-ledger-do";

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
const kv = new Map<string, string>();
const KV = {
  async get(k: string, type?: string) { const v = kv.get(k) ?? null; return v !== null && type === "json" ? JSON.parse(v) : v; },
  async put(k: string, v: string) { kv.set(k, v); },
  async delete(k: string) { kv.delete(k); },
  async list(o: { prefix?: string } = {}) { return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" }; },
} as unknown as KVNamespace;

// One mock for both senders: the Email Centre's requests carry its tag.
const centre: { key: string; subject: string }[] = [];
const old: { subject: string }[] = [];
let busy = false;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!String(url).includes("api.resend.com")) throw new Error(`unexpected fetch ${url}`);
  const body = JSON.parse(String(init?.body ?? "{}")) as { subject: string; tags?: { name: string; value: string }[] };
  const tagged = (body.tags ?? []).some((t) => t.value === "email_centre");
  if (tagged && busy) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  if (tagged) centre.push({ key: new Headers(init?.headers).get("Idempotency-Key") ?? "", subject: body.subject });
  else old.push({ subject: body.subject });
  return Response.json({ id: `re_${centre.length + old.length}` });
}) as typeof fetch;

const LIVE = "short_notice_payment,short_notice_alternative,personal_quote";
const env = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: LIVE,
  RESEND_API_KEY: "re_test_never_sent",
  OWNER_ACCESS_KEY: "owner-key",
  BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk",
  TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" };
const sweepDeps = { now, alertOwner: async () => undefined, stillRelevant: (e: EmailCentreEnv, r: EmailRelevance) => emailStillRelevant(e as never, r, now()) };
const PHONE = /028 ?9602|07549|07377|\+44 ?7549|\+44 ?28/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&rsquo;|&#39;/g, "’").replace(/\s+/g, " ");
const keep = (oldHtml: string, newHtml: string, what: string) => {
  for (const u of hrefs(oldHtml).filter((u) => !/^mailto:|myairporttaxini\.co\.uk\/?$|wa\.me/.test(u))) assert.ok(hrefs(newHtml).includes(u), `${what}: keeps link ${u}`);
};

const inHours = (h: number) => new Date(now().getTime() + h * 3600_000).toISOString();
function snRecord(over: Record<string, unknown> = {}) {
  return {
    reference: "MAT-9500",
    paymentToken: "p".repeat(40),
    status: "SHORT_NOTICE_APPROVED",
    approvedAt: "2026-12-07T21:00:00.000Z",
    paymentExpiresAt: inHours(2),
    amount: 45,
    approvedAmount: 45,
    booking: { customerName: "Aoife Kelly", customerEmail: "aoife@example.com", pickupLabel: "Europa Hotel, Belfast", dropoffLabel: "Belfast International Airport", tripDate: "2026-12-08", tripTime: "06:30" },
    history: [],
    createdAt: now().toISOString(),
    updatedAt: now().toISOString(),
    ...over,
  } as never;
}
function aqRecord(over: Record<string, unknown> = {}) {
  return {
    reference: "MATNI-AQ-0001",
    paymentToken: "q".repeat(40),
    status: "QUOTE_APPROVED_AWAITING_PAYMENT",
    quotedPrice: 185,
    quoteApprovedAt: "2026-12-07T21:00:00.000Z",
    quoteValidityMinutes: 120,
    quoteExpiresAt: inHours(2),
    booking: { customerName: "Sam Murphy", customerEmail: "sam@example.com", pickupLabel: "Newry", dropoffLabel: "Dublin Airport", tripDate: "2026-12-20", tripTime: "05:00", passengers: 2, suitcases: 2 },
    createdAt: now().toISOString(),
    updatedAt: now().toISOString(),
    ...over,
  } as never;
}
const PAY = "https://www.myairporttaxini.co.uk/pay/short-notice/?t=" + "p".repeat(40);
const ACCEPT = "https://www.myairporttaxini.co.uk/short-notice/respond/?t=" + "a".repeat(40);
const AQPAY = "https://www.myairporttaxini.co.uk/pay/quote/?t=" + "q".repeat(40);

async function main() {
  // P1 — content parity.
  const snD = { customerName: "Aoife Kelly", customerEmail: "a@example.com", pickupLabel: "Europa Hotel, Belfast", dropoffLabel: "Belfast International Airport", tripDate: "2026-12-08", tripTime: "06:30", amountLabel: "£45.00", reference: "MAT-9500", payUrl: PAY, paymentExpiresAt: "2026-12-08T03:00:00.000Z" };
  const a = buildShortNoticePaymentLinkEmail(snD), b = buildShortNoticePaymentLinkBrandedEmail(snD);
  assert.equal(b.subject, a.subject);
  keep(a.html, b.html, "payment link");
  for (const s of ["Good news — we have availability for your requested journey.", "accepted at the quoted price of £45.00", "MAT-9500", "reserved for you", "will expire automatically", "Your booking will be confirmed once payment has been successfully completed."]) assert.ok(visible(b.html).includes(s), s);
  const altD = { customerName: "Aoife Kelly", customerEmail: "a@example.com", pickupLabel: "Europa Hotel, Belfast", dropoffLabel: "BFS", originalDate: "2026-12-08", originalTime: "06:30", offeredDate: "2026-12-08", offeredTime: "07:15", amountLabel: "£45.00", reference: "MAT-9500", acceptUrl: ACCEPT, ownerNote: "Earliest we can do." };
  const c = buildShortNoticeAlternativeOfferEmail(altD), d = buildShortNoticeAlternativeOfferBrandedEmail(altD);
  assert.equal(d.subject, c.subject);
  keep(c.html, d.html, "alternative");
  for (const s of ["unable to accommodate your original requested pickup time", "Accept alternative time", "Decline alternative", "No payment has been taken.", "Earliest we can do.", "£45.00"]) assert.ok(visible(d.html).includes(s), s);
  for (const counter of [false, true]) {
    const qd = { customerName: "Sam Murphy", customerEmail: "s@example.com", pickupLabel: "Newry", dropoffLabel: "Dublin Airport", tripDate: "2026-12-20", tripTime: "05:00", returnJourney: false, returnDate: "", returnTime: "", passengers: 2, suitcases: 2, amountLabel: "£185.00", reference: "MATNI-AQ-0001", payUrl: AQPAY, validityMinutes: 120, isCounterOffer: counter, originalPickupLabel: "Newry", originalDropoffLabel: counter ? "Dublin Airport T2" : "Dublin Airport", originalTripDate: "2026-12-20", originalTripTime: counter ? "04:00" : "05:00", originalReturnJourney: false, originalReturnDate: "", originalReturnTime: "", originalPassengers: 2, originalSuitcases: 2 };
    const e = buildA2aQuotePaymentLinkEmail(qd), f = buildPersonalQuoteBrandedEmail(qd);
    assert.equal(f.subject, e.subject, `quote counter=${counter}`);
    keep(e.html, f.html, `quote counter=${counter}`);
    assert.ok(visible(f.html).includes("only confirmed once payment has been completed"));
    if (counter) assert.ok(visible(f.html).includes("Your original request") && visible(f.html).includes("Accept Changes & Pay Securely"));
  }
  for (const x of [b, d]) assert.ok(!PHONE.test(x.html + x.text), "no phone numbers");
  console.log("OK  P1 same subjects, prices, deadlines, validity, references and payment / response links; no phone numbers");

  // P2 — routing.
  await saveShortNoticeBooking(KV, snRecord());
  await sendPaymentLinkEmail(offEnv as never, snRecord(), PAY);
  await sendA2aPaymentEmail(offEnv as never, aqRecord(), AQPAY);
  assert.equal(old.length, 2, "not live → existing senders");
  assert.equal(centre.length, 0);
  console.log("OK  P2 not live → the existing senders exactly as before");

  // P3 — one per approval / offer; owner resend once more.
  await Promise.all([sendPaymentLinkEmail(env as never, snRecord(), PAY), sendPaymentLinkEmail(env as never, snRecord(), PAY)]);
  await sendPaymentLinkEmail(env as never, snRecord(), PAY);
  assert.equal(centre.length, 1, "approval: one email despite double click / retries");
  await sendPaymentLinkEmail(env as never, snRecord(), PAY, { resend: true }); // still unconfirmed in the record (no sent time): same key
  assert.equal(centre.length, 1, "resend before the first is recorded → no second copy");
  const sentRec = snRecord({ paymentLinkEmailSentAt: "2026-12-07T21:00:05.000Z" });
  await sendPaymentLinkEmail(env as never, sentRec, PAY, { resend: true });
  await sendPaymentLinkEmail(env as never, sentRec, PAY, { resend: true });
  assert.equal(centre.length, 2, "deliberate resend: exactly one more");
  const aq = aqRecord();
  await saveA2aQuoteRequest(KV, aq);
  await sendA2aPaymentEmail(env as never, aq, AQPAY);
  await sendA2aPaymentEmail(env as never, aq, AQPAY);
  assert.equal(centre.length, 3, "personalised quote: one per approval");
  const reapproved = aqRecord({ quoteApprovedAt: "2026-12-07T22:00:00.000Z", quotedPrice: 175 });
  await sendA2aPaymentEmail(env as never, reapproved, AQPAY);
  assert.equal(centre.length, 4, "a new approval (new price) is a new email");
  console.log("OK  P3 one email per approval / offer; a resend adds exactly one; never two from a double click");

  // P4 — held, then paid / expired / superseded / declined.
  busy = true;
  const held1 = snRecord({ reference: "MAT-9601", approvedAt: "2026-12-07T21:10:00.000Z" });
  await saveShortNoticeBooking(KV, held1);
  await sendPaymentLinkEmail(env as never, held1, PAY);
  const held2 = snRecord({ reference: "MAT-9602", approvedAt: "2026-12-07T21:10:00.000Z" });
  await saveShortNoticeBooking(KV, held2);
  await sendPaymentLinkEmail(env as never, held2, PAY);
  const alt = snRecord({ reference: "MAT-9603", status: "SHORT_NOTICE_ALTERNATIVE_OFFERED", offeredAt: "2026-12-07T21:12:00.000Z", offeredDate: "2026-12-08", offeredTime: "07:15", acceptToken: "a".repeat(40) });
  await saveShortNoticeBooking(KV, alt);
  await sendAlternativeOfferEmail(env as never, alt, ACCEPT);
  const aqHeld = aqRecord({ reference: "MATNI-AQ-0002", quoteApprovedAt: "2026-12-07T21:15:00.000Z" });
  await saveA2aQuoteRequest(KV, aqHeld);
  await sendA2aPaymentEmail(env as never, aqHeld, AQPAY);
  const aqStill = aqRecord({ reference: "MATNI-AQ-0003", quoteApprovedAt: "2026-12-07T21:15:00.000Z" });
  await saveA2aQuoteRequest(KV, aqStill);
  await sendA2aPaymentEmail(env as never, aqStill, AQPAY);
  busy = false;
  const before = centre.length;
  // Meanwhile: 9601 paid; 9602 still payable; 9603 offer declined; AQ-0002 re-quoted (superseded); AQ-0003 still payable.
  await saveShortNoticeBooking(KV, { ...(held1 as object), status: "SHORT_NOTICE_PAID", paidAt: now().toISOString() } as never);
  await saveShortNoticeBooking(KV, { ...(alt as object), status: "SHORT_NOTICE_ALTERNATIVE_DECLINED" } as never);
  await saveA2aQuoteRequest(KV, { ...(aqHeld as object), quoteApprovedAt: "2026-12-07T21:30:00.000Z" } as never);
  clock.offsetMs += 20 * 60_000;
  await runEmailCentreSweep(env, sweepDeps);
  clock.offsetMs += 20 * 60_000;
  await runEmailCentreSweep(env, sweepDeps);
  const sentNow = centre.slice(before).map((c) => c.key);
  assert.ok(!sentNow.some((k) => /9601|9603|AQ-0002/.test(k)), `nothing for paid / declined / superseded: ${sentNow}`);
  assert.equal(sentNow.filter((k) => /9602/.test(k)).length, 1, "still payable → sent once");
  assert.equal(sentNow.filter((k) => /AQ-0003/.test(k)).length, 1, "still payable quote → sent once");
  console.log("OK  P4 held: paid / declined / superseded never emailed; still payable → sent once");

  // P5 — expired.
  busy = true;
  const exp = aqRecord({ reference: "MATNI-AQ-0004", quoteApprovedAt: "2026-12-07T21:40:00.000Z", quoteExpiresAt: inHours(0.25) });
  await saveA2aQuoteRequest(KV, exp);
  await sendA2aPaymentEmail(env as never, exp, AQPAY);
  busy = false;
  clock.offsetMs += 30 * 60_000;
  await runEmailCentreSweep(env, sweepDeps);
  assert.equal(centre.filter((c) => c.key.includes("AQ-0004")).length, 0, "expired quote → never emailed");
  const s = await centralEmailStatus(env, "aq-MATNI-AQ-0004-2026-12-07T21-40-00-000Z");
  assert.equal(s, "skipped");
  console.log("OK  P5 never sent after the payment deadline / quote expiry");

  // P6 — alternative pickup time cutoff (Europe/London).
  assert.equal(alternativeOfferNotAfter({ offeredDate: "2026-12-08", offeredTime: "07:15" }), "2026-12-08T07:15:00.000Z", "winter: GMT");
  assert.equal(alternativeOfferNotAfter({ offeredDate: "2027-07-08", offeredTime: "07:15" }), "2027-07-08T06:15:00.000Z", "summer: BST");
  const london = (ms: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  };
  const soon = london(now().getTime() + 45 * 60_000);
  const later2 = london(now().getTime() + 5 * 3600_000);
  busy = true;
  const altValid = snRecord({ reference: "MAT-9701", status: "SHORT_NOTICE_ALTERNATIVE_OFFERED", offeredAt: "o1", offeredDate: later2.date, offeredTime: later2.time, acceptToken: "a".repeat(40) });
  const altPast = snRecord({ reference: "MAT-9702", status: "SHORT_NOTICE_ALTERNATIVE_OFFERED", offeredAt: "o2", offeredDate: soon.date, offeredTime: soon.time, acceptToken: "a".repeat(40) });
  for (const r of [altValid, altPast]) {
    await saveShortNoticeBooking(KV, r);
    await sendAlternativeOfferEmail(env as never, r, ACCEPT);
  }
  busy = false;
  // An hour later: both offers are STILL marked open; MAT-9702's offered pickup has passed.
  clock.offsetMs += 60 * 60_000;
  await runEmailCentreSweep(env, sweepDeps);
  await runEmailCentreSweep(env, sweepDeps);
  assert.equal(centre.filter((c) => c.key.includes("MAT-9701")).length, 1, "still valid → sent once");
  assert.equal(centre.filter((c) => c.key.includes("MAT-9702")).length, 0, "pickup passed → never sent");
  assert.equal(await centralEmailStatus(env, "sn-MAT-9702-alt-o2"), "skipped");
  // The status check alone also refuses it (in case of no time limit, e.g. an older record).
  assert.equal((await emailStillRelevant(env as never, { kind: "short_notice_alternative", ref: "MAT-9702|o2" }, now())).ok, false);
  assert.equal((await emailStillRelevant(env as never, { kind: "short_notice_alternative", ref: "MAT-9701|o1" }, now())).ok, true);
  console.log("OK  P6 alternative offer: cutoff = offered pickup (Europe/London, GMT/BST); valid → sent once; open but past pickup → skipped");

  // P7 — rollback does not pause already-queued emails.
  busy = true;
  const q7 = aqRecord({ reference: "MATNI-AQ-0007", quoteApprovedAt: "2026-12-07T23:00:00.000Z", quoteExpiresAt: inHours(3) });
  await saveA2aQuoteRequest(KV, q7);
  await sendA2aPaymentEmail(env as never, q7, AQPAY);
  busy = false;
  const rolledBack = { ...env, EMAIL_CENTRE_LIVE_TYPES: "short_notice_payment,short_notice_alternative" }; // personal_quote removed
  const oldBefore = old.length;
  await sendA2aPaymentEmail(rolledBack as never, aqRecord({ reference: "MATNI-AQ-0008", quoteApprovedAt: "x" }), AQPAY);
  assert.equal(old.length, oldBefore + 1, "a NEW personalised quote now uses the old sender");
  clock.offsetMs += 20 * 60_000;
  await runEmailCentreSweep(rolledBack, sweepDeps);
  await runEmailCentreSweep(rolledBack, sweepDeps);
  assert.equal(centre.filter((c) => c.key.includes("AQ-0007")).length, 1, "the already-queued one is NOT paused: still sent once by the Email Centre");
  assert.equal(old.length, oldBefore + 1, "and never a second copy from the old sender");
  console.log("OK  P7 removing a type: new emails → old sender; already-queued emails are not paused (sent once, after their checks)");

  console.log("\nAll Stage 2 group 2 part 1 checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
