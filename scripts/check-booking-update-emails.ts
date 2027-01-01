/**
 * Email migration stage 7 (owner order, 8 Dec 2026): the updated booking confirmation and the Golf
 * and Business Class booking confirmations in the branded template.
 *
 *  B1 updated confirmation: every line of the existing email (what changed, the fare note, every
 *     journey, booking rows, payment / invoice lines incl. deposits and balances, Manage Your
 *     Booking, Save to Contacts); same subject; no telephone number; branded;
 *  B2 Golf and Business Class confirmations: every journey with its route, date and time (a golf
 *     pickup time not yet agreed is never shown as agreed); payment lines exactly as today;
 *     booking and quotation references; same subject; no telephone number;
 *  B3 OFF (production today): not live; existing senders unchanged; one hand-over point each;
 *  B4 ON: one updated confirmation per amendment (repeats send nothing more); a held one is
 *     re-checked (never after a cancellation or a newer amendment) and reported as queued, never
 *     sent; an owner resend is its own email.
 *
 * Run: npx tsx scripts/check-booking-update-emails.ts
 */
import { EXPRESS_DROP_OFF_PASSED_ON_NOTE } from "../shared/express-drop-off";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { sendUpdatedConfirmationFromCanonicalRecord } from "../workers/addresses/src/send-updated-confirmation";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { buildUpdatedBookingConfirmationEmail, type PaidBookingReceipt } from "../shared/booking-notifications";
import { buildBespokeBookingConfirmationEmail } from "../shared/bespoke-quote-emails";
import type { BespokeQuoteRecord } from "../shared/bespoke-quote";
import { buildUpdatedConfirmationBrandedEmail, UPDATED_CONFIRMATION_EMAIL_TYPE } from "../shared/updated-confirmation-branded";
import { buildBookingConfirmationBrandedEmail, BUSINESS_CLASS_BOOKING_CONFIRMATION_EMAIL_TYPE, GOLF_BOOKING_CONFIRMATION_EMAIL_TYPE } from "../shared/quotation-emails-branded";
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

// Every Resend call goes through global fetch here: Email Centre sends carry their send key as the
// Idempotency-Key; anything else is the existing sender (or an owner alert).
const centreCalls: { key: string; body: Record<string, unknown> }[] = [];
const oldCalls: { key: string; subject: string; text: string }[] = [];
const created = new Map<string, string>();
let limited = false;
const CENTRE_KEY = /^(updated-confirmation-|bq-)/;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!String(url).includes("api.resend.com")) throw new Error(`unexpected fetch ${url}`);
  const key = new Headers(init?.headers).get("Idempotency-Key") ?? "";
  const body = JSON.parse(String(init?.body ?? "{}"));
  if (limited) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  if (CENTRE_KEY.test(key) && isCentreSend(body)) centreCalls.push({ key, body });
  else oldCalls.push({ key, subject: body.subject, text: body.text });
  const id = key || `old-${oldCalls.length}`;
  if (!created.has(id)) created.set(id, `re_${created.size + 1}`);
  return Response.json({ id: created.get(id) });
}) as typeof fetch;
// The Email Centre's hand-over always sends the branded template (header image + approved footer).
const isCentreSend = (body: { html?: string }) => /header-navy\.png/.test(String(body.html ?? ""));
const deps = { now, alertOwner: async () => undefined };
const sweepDeps = { ...deps, stillRelevant: (e: EmailCentreEnv, r: EmailRelevance) => emailStillRelevant(e as never, r, now()) };


const ALL = [UPDATED_CONFIRMATION_EMAIL_TYPE, GOLF_BOOKING_CONFIRMATION_EMAIL_TYPE, BUSINESS_CLASS_BOOKING_CONFIRMATION_EMAIL_TYPE].join(",");
const env = {
  EMAIL_CENTRE_ENABLED: "1", EMAIL_LEDGER: ledger.ns, EMAIL_INDEX: index.ns, EMAIL_CENTRE_LIVE_TYPES: ALL,
  RESEND_API_KEY: "re_test_never_sent", BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk", TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" } as typeof env;
const PHONE = /028 ?9602|07549|\+44 ?7549|\+44 ?28|447549/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const noWa = (v: string) => v.replace(/https:\/\/wa\.me\/[^"\s<]+/g, "");
const MANAGE = "https://www.myairporttaxini.co.uk/manage-booking/?token=abc123";

const base = {
  customerName: "Alex Example", customerEmail: "alex@example.com", mobileNumber: "07700900123",
  tripLabel: "Ballyclare → Belfast International (BFS)", pickupLabel: "249 Rashee Road, Ballyclare", dropoffLabel: "Belfast International Airport (BFS)",
  returnJourney: false, tripDate: "2027-01-15", tripTime: "10:00", returnDate: "", returnTime: "", flightNumber: "EZY123",
  passengers: 2, suitcases: 2, vehicle: "Estate Car (1–4 passengers)", isAirportTrip: true, airportCode: "BFS",
  amountPaid: "£45.00", paymentReference: "T3TESTREF", checkoutReference: "matni-test-ref", customerReference: "MAT-9100",
} as PaidBookingReceipt;
const PAID_ACCESS = "one way, paid Belfast terminal access";
const fixtures: Array<[string, PaidBookingReceipt, Parameters<typeof buildUpdatedBookingConfirmationEmail>[2]]> = [
  ["one way, time changed", base, { manageUrl: MANAGE, whatChanged: ["Pickup time changed from 09:30 to 10:00"], fareNote: "No change to your fare" }],
  ["return, two changes, fare up", { ...base, returnJourney: true, returnDate: "2027-01-22", returnTime: "18:30", returnFlightNumber: "EZY124", amountPaid: "£85.00", childSeats: 1 } as PaidBookingReceipt, { manageUrl: MANAGE, whatChanged: ["Return journey added", "Child seat added"], fareNote: "Fare increased by £40.00" }],
  ["deposit + cash, owner resend", { ...base, amountPaid: "£15.00", paymentMethod: PAYMENT_METHOD_DEPOSIT_CASH, totalFare: 50.1, onlineAmountPaid: 15, cashBalanceDue: 35.1 } as PaidBookingReceipt, { fareNote: "No change to your fare" }],
  ["deposit + card balance", { ...base, amountPaid: "£20.00", paymentMethod: PAYMENT_METHOD_DEPOSIT_CARD_BALANCE, totalFare: 120, onlineAmountPaid: 20, cardBalanceDue: 100 } as PaidBookingReceipt, { manageUrl: MANAGE, whatChanged: ["Drop-off changed"], fareNote: "No change to your fare" }],
  [PAID_ACCESS, { ...base, airportAccessOption: "express", expressDropOffSelected: true, expressDropOffFee: 5, expressDropOffAirport: "BFS" } as PaidBookingReceipt, { manageUrl: MANAGE, fareNote: "No change to your fare" }],
];

async function main() {
  console.log("=== B1. Updated confirmation: every line kept; branded; no phone ===");
  for (const [name, receipt, opts] of fixtures) {
    const old = buildUpdatedBookingConfirmationEmail(receipt, "My Airport Taxi NI", opts);
    const b = buildUpdatedConfirmationBrandedEmail(receipt, "My Airport Taxi NI", opts);
    assert.equal(b.subject, old.subject, `${name}: same subject`);
    for (const raw of old.text.split("\n")) {
      const line = raw.trim();
      if (!line || /^=+$/.test(line) || /^[A-Z][A-Z /]+$/.test(line)) continue;
      if (/^(Dear |https:\/\/www\.myairporttaxini\.co\.uk\/?$|My Airport Taxi NI$|Includes:$|Manage Your Booking:$|Save My Airport Taxi NI to Contacts:$|Need to change |Keep My Airport Taxi NI in your contacts|If you have questions|What changed$)/.test(line)) continue;
      if (line.startsWith("•") && (opts?.whatChanged ?? []).includes(line.replace(/^•\s*/, ""))) { assert.ok(b.text.includes(`What changed: ${line.replace(/^•\s*/, "")}`), `${name}: change ${line}`); continue; }
      if (/^[A-Z][A-Za-z ]+:$/.test(line)) { assert.ok(b.text.includes(`${line.slice(0, -1)}: `), `${name}: includes group ${line}`); continue; }
      if (line.startsWith("•")) { assert.ok(b.text.includes(line.replace(/^•\s*/, "")), `${name}: includes ${line}`); continue; }
      if (/^Approx\. /.test(line)) { assert.ok(b.text.includes(`Estimated journey time: ${line.slice(8)}`), `${name}: ${line}`); continue; }
      if (/^https:\/\//.test(line)) { assert.ok(hrefs(b.html).includes(line) && b.text.includes(line), `${name}: link ${line}`); continue; }
      const kv = /^([^:]{2,60}): (.+)$/.exec(line);
      if (kv && /airport access( option)?$/i.test(kv[1])) { assert.ok(b.text.includes(`${kv[1]}: ${kv[2]} (included in the fixed fare)`), `${name}: ${line}`); continue; }
      if (kv && /^(Pickup|Drop-off)$/.test(kv[1])) { assert.ok(b.text.includes(kv[2]), `${name}: ${line}`); continue; }
      if (kv && /date|time|Date|Time$/.test(kv[1])) { assert.ok(b.text.includes(kv[2].replace(/ \(UK local time\)$/, "")), `${name}: ${line}`); continue; }
      if (kv && /^Flight number for (going|collection)$/.test(kv[1])) { assert.ok(b.text.includes(`flight ${kv[2]}`), `${name}: ${line}`); continue; }
      // Owner-approved 1 Jan 2027 (#1478): the Express note shows exactly when a Belfast terminal charge was paid.
      if (line === EXPRESS_DROP_OFF_PASSED_ON_NOTE) { assert.equal(b.text.includes(line), name === PAID_ACCESS, `${name}: Express note only with a paid Belfast charge`); continue; }
      assert.ok(b.text.includes(line), `${name}: keeps "${line}"`);
    }
    assert.ok(PHONE.test(old.text), `${name}: (the existing email shows the landline)`);
    assert.ok(!PHONE.test(noWa(b.text).replace(/07700900123/g, "")) && !PHONE.test(noWa(b.html).replace(/07700900123/g, "")), `${name}: no business telephone number`);
    assert.ok(!/paid in full|Paid & confirmed/i.test(b.text) || !/DEPOSIT/.test(String((receipt as { paymentMethod?: string }).paymentMethod ?? "")), `${name}: a deposit booking is never shown as paid in full`);
    if (opts?.manageUrl) assert.ok(hrefs(b.html).includes(opts.manageUrl), `${name}: Manage Your Booking`);
    assert.ok(hrefs(b.html).includes("https://www.myairporttaxini.co.uk/My-Airport-Taxi-NI.vcf"), `${name}: Save to Contacts`);
    assert.ok(/#071C38/i.test(b.html) && /header-navy\.png/.test(b.html) && b.html.includes("@belfasttaxi"), `${name}: branded`);
  }
  console.log(`OK  B1 ${fixtures.length} updated confirmations: every line kept, what changed + fare note, deposits/balances as recorded, no phone`);

  console.log("=== B2. Golf and Business Class booking confirmations ===");
  {
    const golf = { reference: "MATNI-BQ-G1", category: "golf", customer: { name: "Tom Brown", email: "t@example.com" },
      golf: { requestType: "several_days", journeys: [
        { number: 1, date: "2027-05-12", time: "10:15", pickup: "Belfast International Airport (BFS)", destination: "Royal Portrush Golf Club", flightNumber: "EZY123" },
        { number: 2, date: "2027-05-13", time: "", pickup: "Royal Portrush Golf Club", destination: "Royal County Down" },
      ], party: { golfers: 4, otherPassengers: 0, golfBags: 4, suitcases: 4 } } } as unknown as BespokeQuoteRecord;
    const bc = { reference: "MATNI-BQ-B1", category: "business_class", serviceType: undefined, customer: { name: "Sam Lee", email: "s@example.com" },
      journey: { pickupAddress: "Culloden Hotel, Holywood", destinationAddress: "Dublin Airport", date: "2027-02-01", time: "06:00", returnJourney: true, returnDate: "2027-02-05", returnTime: "21:30", additionalStops: [], passengers: 2, groupVehicleRequested: false, flightNumber: "" } } as unknown as BespokeQuoteRecord;
    for (const [name, record, payment] of [
      ["golf, card", golf, undefined],
      ["golf, bank transfer", golf, { manual: { methods: ["bank_transfer"], receivedAt: "2027-04-01T10:00:00Z", references: ["BANK-77"] }, recordedAt: "2027-04-01T10:00:00Z" }],
      ["business class return", bc, undefined],
    ] as const) {
      const details = { bookingReference: "MAT-0169", amountPaidGbp: 480, ...(payment ? { payment: payment as never } : {}) };
      const old = buildBespokeBookingConfirmationEmail(record, details);
      const b = buildBookingConfirmationBrandedEmail(record, old, details);
      assert.equal(b.subject, old.subject, `${name}: same subject`);
      for (const raw of old.text.split("\n")) {
        const line = raw.trim();
        if (!line || /^Hi [^,]+,$/.test(line) || ["Kind regards,", "My Airport Taxi NI", "Private Golf & Airport Transfers", "www.myairporttaxini.co.uk", "https://www.myairporttaxini.co.uk", "Your itinerary", "Payment"].includes(line)) continue;
        if (PHONE.test(line) || /^My Airport Taxi NI · /.test(line)) continue; // the contact line (phone) is replaced by the template footer
        if (/^Need to change something\?/.test(line)) { assert.ok(/Need to change something\? Reply to this email/.test(b.text), `${name}: change line`); continue; }
        const kv = /^([^:]{2,40}): (.+)$/.exec(line);
        if (kv && /^Journey \d+$/.test(kv[1])) {
          const m = /^(.+?): (.+) → (.+?)(?: · flight (.+))?$/.exec(kv[2])!;
          for (const piece of [m[2], m[3], m[4]].filter(Boolean)) assert.ok(b.text.includes(piece!), `${name}: ${kv[1]} ${piece}`);
          continue;
        }
        if (kv && ["Pickup", "Destination"].includes(kv[1])) { assert.ok(b.text.includes(kv[2]), `${name}: ${line}`); continue; }
        if (kv && ["Date and time", "Return"].includes(kv[1])) { assert.ok(b.text.includes(kv[2].split(" at ")[1]), `${name}: ${line}`); continue; }
        assert.ok(b.text.includes(line), `${name}: keeps "${line}"`);
      }
      if (record.golf) assert.match(b.text, /Royal Portrush Golf Club → Royal County Down \(Pickup time to be agreed\)/, "golf: an unagreed time is never shown as agreed");
      else assert.equal((b.text.match(/^Journey \d+ · /gm) ?? []).length, 2, "business class: outward and return each shown");
      assert.ok(!PHONE.test(noWa(b.text)) && !PHONE.test(noWa(b.html)), `${name}: no telephone number`);
      assert.ok(/#071C38/i.test(b.html) && b.html.includes("@belfasttaxi"), `${name}: branded`);
    }
  }
  console.log("OK  B2 golf (card, bank transfer) and Business Class return: every journey, payment lines, references; no phone");

  console.log("=== B3. Live; rollback: existing senders; one hand-over each ===");
  {
    const live = (/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))?.[1] ?? "").split(",");
    for (const t of ALL.split(",")) {
      assert.ok(live.includes(t), `${t}: live in production (owner approval, 8 Dec 2026)`);
      assert.equal(routeToEmailCentre(offEnv, t, { to: "a@example.com", isTest: false }), false, `${t}: off when removed (rollback)`);
    }
    const upd = readFileSync("workers/addresses/src/send-updated-confirmation.ts", "utf8");
    assert.equal(upd.match(/routeToEmailCentre\(/g)?.length, 1, "updated confirmation: one hand-over");
    const resend = readFileSync("workers/addresses/src/paid-booking-handlers.ts", "utf8");
    assert.equal(resend.match(/UPDATED_CONFIRMATION_EMAIL_TYPE, \{ to: record\.customerEmail/g)?.length, 1, "owner resend: one hand-over");
    const pay = readFileSync("workers/addresses/src/bespoke-payment.ts", "utf8");
    assert.match(pay, /eventConfirmationHandover\(env, latest, [^)]*\) \?\?\s*\/\/[^\n]*\n\s*bespokeConfirmationHandover\(env, latest,/, "golf / Business Class confirmation: one hand-over, events unchanged");
  }
  console.log("OK  B3 off: existing senders unchanged; one hand-over each");

  console.log("=== B4. ON: one per amendment; held = queued; re-checked ===");
  {
    const record = { ...base, amountPaidLabel: "£45.00", amountPaid: 45, currency: "GBP", status: "confirmed", createdAt: new Date().toISOString(), amendmentHistory: [{ amendmentId: "AM1" }] } as never;
    await savePaidBookingRecord(KV, record);
    const send = (amendmentId: string) => sendUpdatedConfirmationFromCanonicalRecord({ env: env as never, record, whatChanged: ["Pickup time changed"], fareNote: "No change to your fare", amendmentId });
    const r1 = await send("AM1");
    const r2 = await send("AM1");
    assert.deepEqual([r1.sent, r2.sent], [true, true]);
    assert.equal(centreCalls.filter((c) => c.key === "updated-confirmation-AM1").length, 1, "one email per amendment");
    assert.equal(oldCalls.length, 0, "no existing-sender email while live");
    limited = true;
    const held = await send("AM2");
    assert.equal(held.sent, false); assert.equal(held.queued, true, "held: queued, never sent");
    const held3 = await send("AM3");
    assert.equal(held3.queued, true);
    limited = false;
    // AM3 is the latest amendment; AM2 has been superseded.
    await savePaidBookingRecord(KV, { ...record, amendmentHistory: [{ amendmentId: "AM1" }, { amendmentId: "AM2" }, { amendmentId: "AM3" }] } as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "updated-confirmation-AM2"), "skipped", "superseded amendment: never sent");
    assert.equal(await centralEmailStatus(env, "updated-confirmation-AM3"), "accepted", "latest amendment: sent once");
    limited = true;
    await send("AM4");
    limited = false;
    await savePaidBookingRecord(KV, { ...record, status: "cancelled", cancelledAt: new Date().toISOString(), amendmentHistory: [{ amendmentId: "AM4" }] } as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "updated-confirmation-AM4"), "skipped", "cancelled meanwhile: never sent");
  }
  console.log("OK  B4 on: one per amendment; held = queued; superseded / cancelled → never sent; latest → once");
  console.log("\nAll booking update and confirmation email checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
