/**
 * Email migration Stage 2, group 1 (owner order, 7 Dec 2026): the short-notice "request received"
 * acknowledgement and the "Quote saved" email in the central branded template via the Email Centre.
 *
 *  G1 short-notice: same subject, wording, journey, price, reference, card-hold and next-step lines;
 *     never reads as a confirmed booking; minibus and luggage variants; no phone numbers;
 *  G2 Quote saved: same subject, price, reference, held-until / valid-until, terms, "not yet booked";
 *     the booking / saved-quote / add-date links are exactly the existing email's (attribution kept);
 *  G3 routing: Email Centre only for live types; otherwise the existing sender exactly as before;
 *  G4 one email per request / saved quote: the card-hold webhook + sweep, or a repeat, never send twice;
 *  G5 tagged, owner copy, one provider call per email;
 *  G6 a held email is skipped, never sent late: at most one hour, never after a held price, quote
 *     or response deadline expires (no expired prices, no outdated acknowledgements);
 *  G7 rollback while held (type moved back to the old sender): no second copy from either sender.
 *
 * Run: npx tsx scripts/check-email-stage2a.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { sendShortNoticeRequestReceivedEmail, shortNoticeAckNotAfter } from "../workers/addresses/src/short-notice-handlers";
import { savedQuoteEmailNotAfter, sendSavedQuoteInitialEmail } from "../workers/addresses/src/saved-quote-handlers";
import { buildShortNoticeRequestReceivedEmail, type ShortNoticeRequestReceivedEmailDetails } from "../shared/short-notice-request-received-email";
import { buildShortNoticeRequestReceivedBrandedEmail, SHORT_NOTICE_RECEIVED_EMAIL_TYPE } from "../shared/short-notice-received-branded";
import { buildSavedQuoteInitialEmail } from "../shared/saved-quote-emails";
import { buildSavedQuoteInitialBrandedEmail, SAVED_QUOTE_EMAIL_TYPE } from "../shared/saved-quote-branded";
import { computeSavedQuoteExpiresAt, SAVED_QUOTE_ADD_SCHEDULE_COPY, type SavedQuoteRecord } from "../shared/saved-quote";
import { MINIBUS_NOTICE_HEADING } from "../shared/availability-resource";
import { LUGGAGE_CAPACITY_RECEIVED_BODY } from "../shared/vehicle-capacity";

// Start the clock at the fixtures' time (7 Dec 2026, 10:05 UTC): their held prices end 14 Dec,
// so the real date would make these checks fail from then on.
const clock = { offsetMs: Date.parse("2026-12-07T10:05:00.000Z") - Date.now() };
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
  if (quota) return new Response('{"name":"daily_quota_exceeded","message":"daily quota"}', { status: 429 });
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

const LIVE = "golf_ack,business_class_ack,event_ack,google_review,short_notice_received,quote_saved";
const baseEnv = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: LIVE,
  RESEND_API_KEY: "re_test_never_sent",
  OWNER_ACCESS_KEY: "owner-key",
  DRIVER_ACCESS_KEY: "driver-key",
  BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk",
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...baseEnv, EMAIL_CENTRE_LIVE_TYPES: "golf_ack,business_class_ack,event_ack,google_review" };

const PHONE = /028 ?9602|07549|07377|\+44 ?7549|\+44 ?28/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#8203;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "’").replace(/\s+/g, " ");

const sn: ShortNoticeRequestReceivedEmailDetails = {
  customerName: "Aoife Kelly",
  customerEmail: "aoife@example.com",
  pickupLabel: "Europa Hotel, Great Victoria St, Belfast",
  dropoffLabel: "Belfast International Airport",
  tripDate: "2026-12-08",
  tripTime: "06:30",
  amountLabel: "£45.00",
  reference: "MAT-9201",
};

function savedRecord(over: Partial<SavedQuoteRecord> = {}): SavedQuoteRecord {
  const t = new Date("2026-12-07T10:00:00.000Z");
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
      tripDate: "2026-12-20",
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
const atNow = new Date("2026-12-07T10:05:00.000Z");

async function main() {
  // G1
  for (const v of [sn, { ...sn, cardHeld: true }, { ...sn, minibusNotice: true }, { ...sn, holdReasons: ["luggage_capacity"] as never }]) {
    const old = buildShortNoticeRequestReceivedEmail(v);
    const b = buildShortNoticeRequestReceivedBrandedEmail(v);
    assert.equal(b.subject, old.subject, "same subject");
    const ov = visible(old.html), bv = visible(b.html);
    for (const line of old.text.split("\n").map((x) => x.trim()).filter(Boolean)) {
      if (/^(Call:|Email:|My Airport Taxi NI$|https:\/\/www|Journey$|Hi )/.test(line)) continue;
      if (line.includes(" → ")) {
        for (const end of line.split(" → ")) assert.ok(bv.includes(end), `branded keeps journey end: ${end}`);
        continue;
      }
      const bits = line.includes(": ") && /^(Quoted price|Request reference)/.test(line) ? line.split(": ") : [line];
      for (const bit of bits) assert.ok(bv.includes(bit) || b.text.includes(bit), `branded keeps: ${bit}`);
    }
    assert.ok(bv.includes("Thank you, Aoife"), "first name");
    assert.ok(!PHONE.test(b.html + b.text), "no phone numbers");
    assert.ok(/not yet confirmed|awaiting confirmation|availability/i.test(bv), "never reads as confirmed");
    assert.doesNotMatch(bv.replace(/once your booking is confirmed/gi, ""), /booking (is )?confirmed\b/i, "never states the booking is confirmed");
    void ov;
  }
  assert.equal(buildShortNoticeRequestReceivedBrandedEmail({ ...sn, minibusNotice: true }).subject, MINIBUS_NOTICE_HEADING);
  assert.ok(visible(buildShortNoticeRequestReceivedBrandedEmail({ ...sn, holdReasons: ["luggage_capacity"] as never }).html).includes(LUGGAGE_CAPACITY_RECEIVED_BODY.slice(0, 40)));
  console.log("OK  G1 short-notice: same subject and wording, all variants, not a confirmation, no phone numbers");

  // G2
  const variants: [string, SavedQuoteRecord][] = [
    ["held", savedRecord()],
    ["recalculated", savedRecord({ heldPrice: undefined })],
    ["add-schedule", savedRecord({ heldPrice: undefined, journey: { ...savedRecord().journey, tripDate: "", tripTime: "" } })],
    ["return", savedRecord({ journey: { ...savedRecord().journey, returnJourney: true, returnDate: "2026-12-27", returnTime: "15:00" } })],
  ];
  for (const [name, rec] of variants) {
    const old = buildSavedQuoteInitialEmail(rec, { now: atNow });
    const b = buildSavedQuoteInitialBrandedEmail(rec, { now: atNow });
    assert.equal(b.subject, old.subject, name);
    const oldLinks = hrefs(old.html).filter((u) => !/^mailto:|myairporttaxini\.co\.uk\/?$/.test(u));
    const newLinks = hrefs(b.html);
    for (const u of oldLinks) assert.ok(newLinks.includes(u), `${name}: keeps link ${u}`);
    const bv = visible(b.html);
    for (const must of [rec.reference, "Your journey has not yet been booked.", "No marketing subscription or follow-up messages.", rec.journey.pickupLabel, rec.journey.dropoffLabel]) {
      assert.ok(bv.includes(must), `${name}: ${must}`);
    }
    if (name === "held") {
      assert.ok(bv.includes("Book now at £235"));
      assert.ok(/held until/i.test(bv));
      assert.ok(bv.includes("Airport charges included"), "price breakdown kept");
    }
    if (name === "add-schedule") assert.ok(bv.includes(SAVED_QUOTE_ADD_SCHEDULE_COPY.slice(0, 30)));
    if (name === "return") assert.ok(bv.includes("Return"));
    assert.ok(!PHONE.test(b.html + b.text), `${name}: no phone numbers`);
    assert.doesNotMatch(bv, /\bconfirmed\b/i, `${name}: never says confirmed`);
  }
  console.log("OK  G2 Quote saved: same subject, price, terms and every link (held / recalculated / add-date / return)");

  // G3
  for (const t of [SHORT_NOTICE_RECEIVED_EMAIL_TYPE, SAVED_QUOTE_EMAIL_TYPE]) {
    assert.equal(routeToEmailCentre(baseEnv, t, { to: "x@example.com", isTest: false }), true, `${t} live`);
    assert.equal(routeToEmailCentre(offEnv, t, { to: "x@example.com", isTest: false }), false, `${t} not live → existing sender`);
    assert.equal(routeToEmailCentre({ ...baseEnv, EMAIL_CENTRE_ENABLED: "0" }, t, { to: "x@example.com", isTest: false }), false);
  }
  const snRecord = {
    reference: "MAT-9201",
    underMinimumNotice: true,
    amountLabel: "£45.00",
    booking: { customerName: sn.customerName, customerEmail: sn.customerEmail, pickupLabel: sn.pickupLabel, dropoffLabel: sn.dropoffLabel, tripDate: sn.tripDate, tripTime: sn.tripTime },
  } as never;
  const offSn = await sendShortNoticeRequestReceivedEmail(offEnv as never, snRecord, deps);
  assert.equal(offSn.sent, true);
  assert.equal(oldCalls.length, 1, "not live → existing sender, once");
  assert.equal(oldCalls[0].subject, "Booking Request Received");
  const offSq = await sendSavedQuoteInitialEmail(offEnv as never, savedRecord(), { to: "sam@example.com", name: "Sam Test" }, buildSavedQuoteInitialEmail(savedRecord(), { now: atNow }), deps);
  assert.equal(offSq.sent, true);
  assert.equal(oldCalls.length, 2);
  assert.equal(centreCalls.length, 0, "Email Centre untouched when not live");
  console.log("OK  G3 routing: live types use the Email Centre; otherwise the existing sender exactly as before");

  // G4 + G5
  const runs = await Promise.all([
    sendShortNoticeRequestReceivedEmail(baseEnv as never, snRecord, deps),
    sendShortNoticeRequestReceivedEmail(baseEnv as never, snRecord, deps), // webhook + sweep together
  ]);
  assert.ok(runs.some((r) => r.sent), JSON.stringify(runs));
  await sendShortNoticeRequestReceivedEmail(baseEnv as never, snRecord, deps);
  const sq = savedRecord({ reference: "MAT-261207-1000-WXYZ" });
  await sendSavedQuoteInitialEmail(baseEnv as never, sq, { to: "sam@example.com", name: "Sam Test" }, buildSavedQuoteInitialEmail(sq), deps);
  await sendSavedQuoteInitialEmail(baseEnv as never, sq, { to: "sam@example.com", name: "Sam Test" }, buildSavedQuoteInitialEmail(sq), deps);
  assert.equal(centreCalls.length, 2, "one email per request and per saved quote");
  assert.equal(oldCalls.length, 2, "existing sender not used for live types");
  for (const c of centreCalls) {
    const body = c.body as { tags: unknown; bcc?: string[]; subject: string };
    assert.deepEqual(body.tags, [{ name: "source", value: "email_centre" }]);
    assert.deepEqual(body.bcc, ["bookings@myairporttaxini.co.uk"], "owner copy as today");
  }
  assert.ok(!centreCalls.some((c) => JSON.stringify(c).includes("b".repeat(48)) && c.key.includes("b".repeat(48))), "send key uses the reference, not the secret quote token");
  // G6 — delayed emails are never sent late (no expired held price, no outdated acknowledgement).
  quota = true;
  const sq2 = savedRecord({ reference: "MAT-261207-1000-QQQQ" });
  const held = await sendSavedQuoteInitialEmail(baseEnv as never, sq2, { to: "sam@example.com", name: "Sam Test" }, buildSavedQuoteInitialEmail(sq2), deps);
  assert.equal(held.sent, false);
  assert.match(held.error ?? "", /queued/);
  const snHeldRecord = { ...(snRecord as object), reference: "MAT-9300", shortNoticeExpiresAt: new Date(now().getTime() + 30 * 60_000).toISOString() } as never;
  const snHeld = await sendShortNoticeRequestReceivedEmail(baseEnv as never, snHeldRecord, deps);
  assert.match(snHeld.error ?? "", /queued/);
  const nA = savedQuoteEmailNotAfter(sq2, now());
  assert.ok(Date.parse(nA) <= now().getTime() + 3_600_000, "Quote saved: at most one hour late");
  const t1 = now();
  const shortExpiry = savedRecord({ heldPrice: { ...savedRecord().heldPrice!, heldUntil: new Date(t1.getTime() + 10 * 60_000).toISOString() } });
  assert.equal(Date.parse(savedQuoteEmailNotAfter(shortExpiry, t1)), Date.parse(shortExpiry.heldPrice!.heldUntil), "never after the held price expires");
  // One clock reading for the whole comparison (reading the real clock twice made this flaky by 1 ms).
  const t0 = now();
  assert.equal(Date.parse(shortNoticeAckNotAfter({ shortNoticeExpiresAt: new Date(t0.getTime() + 30 * 60_000).toISOString() }, t0)), t0.getTime() + 30 * 60_000, "never after the response deadline");
  // G7 — rollback while held: the type is switched back to the old sender; nothing is sent twice.
  const rollbackEnv = offEnv;
  quota = false;
  // Both sides of the deadline, whatever the real time of day: the held emails are still inside
  // their limits now, and the clock then moves to just past the LATEST of them. (This used to jump
  // to 00:05 the next day, which is under an hour away between 23:05 and 24:00 UTC, so the test
  // failed at that time of night although nothing was sent late.)
  const heldLimits = [Date.parse(savedQuoteEmailNotAfter(sq2, now())), Date.parse((snHeldRecord as { shortNoticeExpiresAt: string }).shortNoticeExpiresAt)];
  const lastLimit = Math.max(...heldLimits);
  assert.ok(heldLimits.every((t) => now().getTime() < t), "before the jump both held emails are still inside their limits");
  clock.offsetMs += lastLimit + 5 * 60_000 - now().getTime();
  assert.ok(heldLimits.every((t) => now().getTime() > t), "after the jump both held emails are past their limits");
  await runEmailCentreSweep(rollbackEnv, deps);
  await runEmailCentreSweep(rollbackEnv, deps);
  assert.equal(centreCalls.filter((c) => /QQQQ|9300/.test(c.key)).length, 0, "held past its limit → skipped, never sent late");
  assert.equal(oldCalls.length, 2, "rollback does not make the old sender send it again");
  const statuses = await Promise.all(["quote-saved-MAT-261207-1000-QQQQ", "sn-MAT-9300-received"].map((k) => centralEmailStatus(baseEnv, k)));
  assert.deepEqual(statuses, ["skipped", "skipped"], "Email Centre shows Skipped");
  console.log("OK  G6 held emails are skipped once out of date: never an expired price or a late acknowledgement");
  console.log("OK  G7 rollback while held: no second copy from either sender");
  console.log("OK  G4 one email per request / saved quote, even with webhook + sweep together");
  console.log("OK  G5 tagged, owner copy, existing sender untouched");

  console.log("\nAll Stage 2 group 1 checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
