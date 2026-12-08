/**
 * Email migration stage 3 (owner order, 8 Dec 2026): the paid airport booking confirmation and
 * receipt ("Invoice & booking confirmed") in the branded template, through the Email Centre.
 *
 *  C1 every line of the existing confirmation is kept: journey details, payment / invoice lines
 *     (full payment, deposit + cash, deposit + card balance), booking references, inclusions,
 *     airport access, child seats, the Manage Your Booking and Save to Contacts links, and the
 *     cancellation terms; same subject; no telephone number; navy / emerald / white branding;
 *  C2 OFF: the existing confirmation by the existing sender (finalize-paid-checkout.ts has exactly
 *     one customer send, behind one routing hook);
 *  C3 ON: one confirmation per payment; a repeat finalize or retry never sends a second copy;
 *  C4 a held confirmation is re-checked (never after a cancellation) and never sent after pickup.
 *
 * Run: npx tsx scripts/check-paid-confirmation.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { PAID_BOOKING_ACTIVE_RELEVANCE, sendPaidConfirmationViaEmailCentre } from "../workers/addresses/src/paid-confirmation-email";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { buildCustomerConfirmationEmail, type PaidBookingReceipt } from "../shared/booking-notifications";
import { buildPaidConfirmationBrandedEmail, PAID_CONFIRMATION_EMAIL_TYPE } from "../shared/paid-confirmation-branded";
import { CONFIRMATION_EMAIL_CANCELLATION_POLICY } from "../shared/cancellation-policy";
import { PAYMENT_METHOD_DEPOSIT_CASH } from "../shared/deposit-cash";
import { PAYMENT_METHOD_DEPOSIT_CARD_BALANCE } from "../shared/deposit-card-balance";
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

const env = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: "paid_confirmation",
  RESEND_API_KEY: "re_test_never_sent",
  BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk",
  TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" };
const sweepDeps = { ...deps, stillRelevant: (e: EmailCentreEnv, r: EmailRelevance) => emailStillRelevant(e as never, r, now()) };
const PHONE = /028 ?9602|07549|07377|\+44 ?7549|\+44 ?28/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const MANAGE = "https://www.myairporttaxini.co.uk/manage-booking/?token=abc123";

const base: PaidBookingReceipt = {
  customerName: "Alex Example", customerEmail: "alex@example.com", mobileNumber: "07700900123",
  tripLabel: "Ballyclare → Belfast International (BFS)", pickupLabel: "249 Rashee Road, Ballyclare", dropoffLabel: "Belfast International Airport (BFS)",
  returnJourney: false, tripDate: "2027-01-15", tripTime: "10:00", returnDate: "", returnTime: "", flightNumber: "EZY123",
  passengers: 2, suitcases: 2, vehicle: "Estate Car (1–4 passengers)", isAirportTrip: true, airportCode: "BFS",
  amountPaid: "£45.00", paymentReference: "T3TESTREF", checkoutReference: "matni-test-ref", customerReference: "MAT-9100",
} as PaidBookingReceipt;
const fixtures: Array<[string, PaidBookingReceipt, string | undefined]> = [
  ["one way, paid in full", base, MANAGE],
  ["return, flights, child seat, access, no manage link", { ...base, returnJourney: true, returnDate: "2027-01-22", returnTime: "18:30", returnFlightNumber: "EZY124", amountPaid: "£85.00", childSeats: 1, childSeatNotes: "rear-facing", journeyDuration: "35 mins" } as PaidBookingReceipt, undefined],
  ["deposit + cash", { ...base, amountPaid: "£15.00", paymentMethod: PAYMENT_METHOD_DEPOSIT_CASH, totalFare: 50.1, onlineAmountPaid: 15, cashBalanceDue: 35.1 } as PaidBookingReceipt, MANAGE],
  ["deposit + card balance", { ...base, amountPaid: "£20.00", paymentMethod: PAYMENT_METHOD_DEPOSIT_CARD_BALANCE, totalFare: 120, onlineAmountPaid: 20, cardBalanceDue: 100 } as PaidBookingReceipt, MANAGE],
  ["Dublin, address-to-airport, no customer reference", { ...base, customerReference: undefined, airportCode: "DUB", dropoffLabel: "Dublin Airport Terminal 1", tripLabel: "Belfast → Dublin Airport", amountPaid: "£241.00" } as PaidBookingReceipt, MANAGE],
];

async function main() {
  console.log("=== C1. Every line of the existing confirmation is kept; branded; no phone number ===");
  for (const [name, receipt, manageUrl] of fixtures) {
    const old = buildCustomerConfirmationEmail(receipt, "My Airport Taxi NI", manageUrl ? { manageUrl } : {});
    const b = buildPaidConfirmationBrandedEmail(receipt, "My Airport Taxi NI", manageUrl ? { manageUrl } : {});
    assert.equal(b.subject, old.subject, `${name}: same subject`);
    const bt = b.text;
    for (const raw of old.text.split("\n")) {
      const line = raw.trim();
      if (!line || /^=+$/.test(line) || /^[A-Z][A-Z /]+$/.test(line)) continue; // section headings
      if (/^(Dear |https:\/\/www\.myairporttaxini\.co\.uk\/?$|Call: |Email: bookings@|My Airport Taxi NI$|Includes:$|Manage Your Booking:$|Save My Airport Taxi NI to Contacts:$|Need to change |Keep My Airport Taxi NI in your contacts|If you have questions)/.test(line)) continue;
      if (/^[A-Z][A-Za-z ]+:$/.test(line)) { assert.ok(bt.includes(`${line.slice(0, -1)}: `), `${name}: includes group ${line}`); continue; }
      if (line.startsWith("•")) { assert.ok(bt.includes(line.replace(/^•\s*/, "")), `${name}: includes ${line}`); continue; }
      if (/^Approx\. /.test(line)) { assert.ok(bt.includes(`Estimated journey time: ${line.slice(8)}`), `${name}: ${line}`); continue; }
      if (/^https:\/\//.test(line)) { assert.ok(hrefs(b.html).includes(line) && bt.includes(line), `${name}: link ${line}`); continue; }
      const kv = /^([^:]{2,60}): (.+)$/.exec(line);
      if (kv && /^(Pickup|Drop-off)$/.test(kv[1])) { assert.ok(bt.includes(kv[2]), `${name}: ${line}`); continue; }
      if (kv && /date|time|Date|Time$/.test(kv[1])) { assert.ok(bt.includes(kv[2].replace(/ \(UK local time\)$/, "")), `${name}: ${line}`); continue; }
      if (kv && /^Flight number for (going|collection)$/.test(kv[1])) { assert.ok(bt.includes(`flight ${kv[2]}`), `${name}: ${line}`); continue; }
      assert.ok(bt.includes(line), `${name}: keeps "${line}"`);
    }
    assert.ok(bt.includes(CONFIRMATION_EMAIL_CANCELLATION_POLICY), `${name}: cancellation terms`);
    assert.ok(hrefs(b.html).includes("https://www.myairporttaxini.co.uk/My-Airport-Taxi-NI.vcf"), "Save to Contacts link");
    if (manageUrl) assert.ok(hrefs(b.html).includes(manageUrl) && /Manage Your Booking/.test(b.html), `${name}: Manage Your Booking button`);
    else assert.ok(!/Manage Your Booking/.test(b.text), `${name}: no manage link when there is none`);
    const fixedText = bt.replace(/07700900123/g, "");
    assert.ok(!PHONE.test(fixedText) && !PHONE.test(b.html.replace(/07700900123/g, "")), `${name}: no telephone number`);
    assert.ok(/#071C38/i.test(b.html) && /#2FBF4A/i.test(b.html) && /header-navy\.png/.test(b.html), "navy / emerald branding with the logo header");
    assert.ok(b.html.includes("@belfasttaxi"));
  }
  const ret = buildPaidConfirmationBrandedEmail(fixtures[1][1]);
  assert.match(ret.text, /Journey 1 · 15-01-2027 at 10:00.*249 Rashee Road, Ballyclare → Belfast International Airport \(BFS\) \(Outbound · flight EZY123\)/);
  assert.match(ret.text, /Journey 2 · 22-01-2027 at 18:30.*Belfast International Airport \(BFS\) → 249 Rashee Road, Ballyclare \(Return · flight EZY124\)/);
  assert.match(buildPaidConfirmationBrandedEmail(fixtures[2][1]).text, /Booking confirmed — cash balance due/);
  console.log("OK  C1 every existing line kept (5 payment / journey variants); links, references, cancellation terms; branded; no phone");

  console.log("=== C2. OFF: existing sender; one routing hook in finalize ===");
  assert.equal(routeToEmailCentre(offEnv, PAID_CONFIRMATION_EMAIL_TYPE, { to: "a@example.com", isTest: false }), false);
  const finalize = readFileSync("workers/addresses/src/finalize-paid-checkout.ts", "utf8");
  assert.equal(finalize.match(/await trySendBrandedCustomerEmail/g)?.length, 1, "still exactly one existing customer send");
  assert.equal(finalize.match(/paidConfirmationRoutesToEmailCentre\(/g)?.length, 1, "one routing hook");
  assert.match(finalize, /paidConfirmationRoutesToEmailCentre\(env, booking\.customerEmail\)\s*\?\s*await sendPaidConfirmationViaEmailCentre[\s\S]{0,200}:\s*await trySendBrandedCustomerEmail\(env, \{\s*to: booking\.customerEmail,/, "either the Email Centre or the existing sender, never both");
  console.log("OK  C2 off: existing sender unchanged; exactly one customer send behind one hook");

  console.log("=== C3. ON: one confirmation per payment ===");
  {
    const receipt = fixtures[0][1];
    await savePaidBookingRecord(KV, { paymentReference: "PAYREF1", customerEmail: "alex@example.com", tripDate: receipt.tripDate, tripTime: receipt.tripTime, createdAt: new Date().toISOString() } as never);
    const input = { receipt, manageUrl: MANAGE, paymentReference: "PAYREF1", to: "alex@example.com", toName: "Alex Example" };
    const r1 = await sendPaidConfirmationViaEmailCentre(env, input, deps);
    const r2 = await sendPaidConfirmationViaEmailCentre(env, input, deps);
    assert.equal(r1.sent, true);
    assert.equal(r2.sent, true, "repeat reports it was sent");
    assert.equal(centreCalls.length, 1, "exactly one provider call");
    assert.equal(centreCalls[0].body.subject, "Invoice & booking confirmed — MAT-9100");
    assert.deepEqual(centreCalls[0].body.bcc, ["bookings@myairporttaxini.co.uk"], "hidden mailbox copy as today");
    assert.equal(await centralEmailStatus(env, "paid-confirmation-PAYREF1"), "accepted");
  }
  console.log("OK  C3 one confirmation per payment; repeats send nothing more; mailbox copy kept");

  console.log("=== C4. Held: never after a cancellation; never after pickup ===");
  {
    quota = true;
    await savePaidBookingRecord(KV, { paymentReference: "PAYREF2", customerEmail: "b@example.com", tripDate: "2027-01-15", tripTime: "10:00", createdAt: new Date().toISOString() } as never);
    await savePaidBookingRecord(KV, { paymentReference: "PAYREF3", customerEmail: "c@example.com", tripDate: "2027-01-15", tripTime: "10:00", createdAt: new Date().toISOString() } as never);
    const r2 = await sendPaidConfirmationViaEmailCentre(env, { receipt: { ...fixtures[0][1], customerEmail: "b@example.com" }, paymentReference: "PAYREF2", to: "b@example.com" }, deps);
    await sendPaidConfirmationViaEmailCentre(env, { receipt: { ...fixtures[0][1], customerEmail: "c@example.com" }, paymentReference: "PAYREF3", to: "c@example.com" }, deps);
    quota = false;
    assert.equal(r2.sent, false, "held: outcome not yet known");
    assert.match(String(r2.error), /check the Email Centre before resending/);
    await savePaidBookingRecord(KV, { paymentReference: "PAYREF2", customerEmail: "b@example.com", tripDate: "2027-01-15", tripTime: "10:00", createdAt: new Date().toISOString(), cancelledAt: new Date().toISOString() } as never);
    const nowD = now();
    clock.offsetMs += Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth(), nowD.getUTCDate() + 1, 0, 5) - nowD.getTime();
    await runEmailCentreSweep(env, sweepDeps as never);
    await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "paid-confirmation-PAYREF2"), "skipped", "cancelled meanwhile → never sent");
    assert.equal(await centralEmailStatus(env, "paid-confirmation-PAYREF3"), "accepted", "still booked → sent once");
    assert.equal(centreCalls.filter((c) => c.key === "paid-confirmation-PAYREF3").length, 1);
    assert.deepEqual(await emailStillRelevant(env as never, { kind: PAID_BOOKING_ACTIVE_RELEVANCE, ref: "NOPE" }, now()), { ok: false, reason: "booking not found" });
    // Never after pickup: a pickup already passed → skipped.
    quota = true;
    await savePaidBookingRecord(KV, { paymentReference: "PAYREF4", customerEmail: "d@example.com", tripDate: "2027-01-15", tripTime: "10:00", createdAt: new Date().toISOString() } as never);
    const soon = new Date(now().getTime() + 20 * 60_000);
    const d = soon.toLocaleString("en-CA", { timeZone: "Europe/London", hour12: false }).replace(",", "");
    await sendPaidConfirmationViaEmailCentre(env, { receipt: { ...fixtures[0][1], tripDate: d.slice(0, 10), tripTime: d.slice(11, 16) }, paymentReference: "PAYREF4", to: "d@example.com" }, deps);
    quota = false;
    clock.offsetMs += Date.UTC(soon.getUTCFullYear(), soon.getUTCMonth(), soon.getUTCDate() + 1, 0, 5) - soon.getTime();
    await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "paid-confirmation-PAYREF4"), "skipped", "after pickup → never sent");
  }
  console.log("OK  C4 held: cancelled → never sent; pickup passed → never sent; still booked → once");
  console.log("\nAll paid confirmation checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
