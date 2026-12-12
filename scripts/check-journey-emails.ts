/**
 * Email migration stage 4 (owner order, 8 Dec 2026): journey reminders and operational
 * notifications in the branded template, through the Email Centre.
 *
 *  J1 every line of each existing email is kept (journey reminder: one way, return, cash to pay;
 *     driver details: with / without Meet & Greet, no name; driver on the way; driver arrived at an
 *     address and at each airport pick-up); same subject; no business phone number; branding;
 *  J2 live in production (owner approval, 8 Dec 2026); removed from the list (rollback), the
 *     existing senders run unchanged;
 *  J3 ON: one email per reminder / driver / stage; repeats never send a second copy;
 *  J4 held emails are re-checked before sending and are never reported as sent: a reminder is
 *     skipped if the pickup changed, the booking was cancelled or the pickup time passed; driver
 *     details are skipped once another driver is assigned; "on the way" / "arrived" are skipped
 *     once the journey moved on, and never after 30 minutes; held status emails show as "queued"
 *     (awaiting delivery) on the dashboard, never "sent" or "failed";
 *  J5 rollback while held sends one copy.
 *
 * Run: npx tsx scripts/check-journey-emails.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { processDueJourneyReminders } from "../workers/addresses/src/journey-reminder-handlers";
import { sendCustomerDriverDetailsOnAccept } from "../workers/addresses/src/customer-driver-details";
import { sendArrivalNotificationIfNeeded, sendOnTheWayNotificationIfNeeded } from "../workers/addresses/src/journey-handlers";
import { evaluateJourneyReminder } from "../shared/journey-reminder";
import { buildCustomerDriverDetailsEmail, type BookingJobRecord } from "../shared/booking-job";
import { buildDriverArrivedPickupEmail, buildDriverOnTheWayEmail } from "../shared/booking-notifications";
import { paidBookingRefKey } from "../shared/paid-booking-record";
import {
  buildDriverDetailsBrandedEmail, buildDriverStatusBrandedEmail, buildJourneyReminderBrandedEmail,
  DRIVER_ARRIVED_EMAIL_TYPE, DRIVER_DETAILS_EMAIL_TYPE, DRIVER_ON_THE_WAY_EMAIL_TYPE, JOURNEY_REMINDER_EMAIL_TYPE,
} from "../shared/journey-emails-branded";
import type { EmailRelevance } from "../workers/addresses/src/email-ledger-do";
import type { TrackingJobRecord } from "../shared/tracking";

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
const CENTRE_KEY = /^(journey-reminder-|driver-details-|driver-on_the_way-|driver-arrived-)/;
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

const ALL = [JOURNEY_REMINDER_EMAIL_TYPE, DRIVER_DETAILS_EMAIL_TYPE, DRIVER_ON_THE_WAY_EMAIL_TYPE, DRIVER_ARRIVED_EMAIL_TYPE].join(",");
const env = {
  EMAIL_CENTRE_ENABLED: "1", EMAIL_LEDGER: ledger.ns, EMAIL_INDEX: index.ns, EMAIL_CENTRE_LIVE_TYPES: ALL,
  RESEND_API_KEY: "re_test_never_sent", BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk", TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" } as typeof env;
const PHONE = /028 ?9602|07549|\+44 ?7549|\+44 ?28|447549/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const branded = (html: string) => /#071C38/i.test(html) && /#2FBF4A/i.test(html) && /header-navy\.png/.test(html) && html.includes("@belfasttaxi");
// Footer / contact lines of the existing emails; the approved template has its own footer.
const FOOTER = /^(My Airport Taxi NI|https:\/\/www\.myairporttaxini\.co\.uk\/?|https:\/\/www\.myairporttaxini\.co\.uk\/contact\/|Questions\? Email us at .+|Need help\? .+|Or reply to this email\.?|If you need to change anything, reply to this email or WhatsApp us\.)$/;

function london(at: Date) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}` };
}
const paidBase = {
  customerName: "Sarah Johnson", customerEmail: "sarah@example.com", mobileNumber: "07700 900123", tripLabel: "Belfast to Belfast City Airport",
  pickupLabel: "12 High Street, Belfast", dropoffLabel: "George Best Belfast City Airport (BHD)", returnJourney: false, flightNumber: "",
  passengers: 2, suitcases: 2, vehicle: "Estate Car (1–4 passengers)", isAirportTrip: true, airportCode: "BHD", isFromAirport: false,
  amountPaid: "£40.00", status: "confirmed", customerReference: "MAT-4100",
};
function addJourney(token: string, ref: string, at: Date, patch: Record<string, unknown> = {}, jobPatch: Record<string, unknown> = {}) {
  const { date, time } = london(at);
  const job = { token, createdAt: new Date().toISOString(), customerName: "Sarah Johnson", customerEmail: "sarah@example.com", customerMobile: "",
    pickupLabel: paidBase.pickupLabel, dropoffLabel: paidBase.dropoffLabel, tripDate: date, tripTime: time, pickupAt: `${date}T${time}`, paymentReference: ref, sharingActive: false, ...jobPatch };
  kv.set(`track:job:${token}`, JSON.stringify(job));
  const day = JSON.parse(kv.get(`track:day:${date}`) ?? "[]") as string[];
  kv.set(`track:day:${date}`, JSON.stringify([...day, token]));
  kv.set(paidBookingRefKey(ref), JSON.stringify({ ...paidBase, paymentReference: ref, tripDate: date, tripTime: time, ...patch }));
  return job;
}
const setPaid = (ref: string, patch: Record<string, unknown>) => kv.set(paidBookingRefKey(ref), JSON.stringify({ ...JSON.parse(kv.get(paidBookingRefKey(ref))!), ...patch }));
const clearDays = () => { for (const k of [...kv.keys()]) if (k.startsWith("track:day:")) kv.delete(k); };
const jumpMinutes = async (m: number, e = env) => { clock.offsetMs += m * 60_000; await runEmailCentreSweep(e, sweepDeps as never); };

function keepsEveryLine(name: string, oldText: string, newText: string, skip: RegExp[] = []) {
  for (const raw of oldText.split("\n")) {
    const line = raw.trim();
    if (!line || FOOTER.test(line) || /^Hi [^,]+,$/.test(line) || /^(JOURNEY|RETURN JOURNEY)$/.test(line) || skip.some((r) => r.test(line))) continue;
    const pair = /^([^:]{2,40}): (.+)$/.exec(line);
    if (pair && ["Pickup", "Drop-off", "Date", "Pickup time"].includes(pair[1])) { assert.ok(newText.includes(pair[2].replace(/ \(UK local time\)$/, "")), `${name}: keeps ${line}`); continue; }
    assert.ok(newText.includes(line), `${name}: keeps "${line}"`);
  }
}

async function main() {
  console.log("=== J1. Every line of each existing email is kept; branded; no business phone ===");
  {
    const at = new Date(Date.now() + 2 * 3600_000);
    const { date, time } = london(at);
    const input = { customerName: "Sarah Johnson", customerEmail: "sarah@example.com", customerReference: "MAT-4100", bookingStatus: "confirmed",
      pickupLabel: paidBase.pickupLabel, dropoffLabel: paidBase.dropoffLabel, tripDate: date, tripTime: time, passengers: 2, suitcases: 2, suitcasesExact: true, vehicle: paidBase.vehicle } as never;
    const variants: Array<[string, Record<string, unknown>]> = [["one way", {}], ["return leg", { journeyLeg: "return" }], ["cash to pay", { cashDueGbp: 36 }], ["5+ cases, no reference", { suitcases: 5, suitcasesExact: false, customerReference: "" }]];
    for (const [name, patch] of variants) {
      const old = evaluateJourneyReminder({ ...(input as object), ...patch } as never, new Date());
      assert.ok(old.eligible, name);
      const b = buildJourneyReminderBrandedEmail(old);
      assert.equal(b.subject, old.subject, `${name}: same subject`);
      keepsEveryLine(`reminder ${name}`, old.text, b.text, [/^https:\/\/(wa\.me|api\.whatsapp)/, /^If you need help, message us on WhatsApp:$/]);
      const wa = /^https:\/\/wa\.me\/\S+/m.exec(old.text)?.[0];
      assert.ok(wa, `${name}: existing reminder has its WhatsApp help link`);
      assert.ok(hrefs(b.html).includes(wa!.replace(/'/g, "%27")) && /Message us on WhatsApp/.test(b.html), `${name}: the same WhatsApp help link (booking reference prefilled) as the button`);
      assert.match(b.text, /If you need help, use the WhatsApp button above, or reply to this email\./);
      assert.ok(branded(b.html), `${name}: branded`);
      assert.ok(!PHONE.test(b.text) && !PHONE.test(b.html.replace(/wa\.me\/447549815538/g, "")), `${name}: no business phone number`);
      if (patch.cashDueGbp) assert.ok(b.text.includes("Please have £36.00 in cash ready for your driver."), "cash line kept");
      if (patch.journeyLeg) assert.match(b.text, /Your return journey/);
    }
    const jobBase = { customerName: "Sarah Johnson", tripDate: "2027-01-15", tripTime: "10:00", pickupLabel: "Belfast International Airport (BFS)", dropoffLabel: "12 High Street, Belfast",
      driverFirstName: "Mark", driverMobile: "07700 900456", driverCarMake: "Skoda", driverCarModel: "Superb", driverCarColour: "Black", driverReg: "CR66ABC" } as BookingJobRecord;
    for (const [name, job, meetGreet] of [["full", jobBase, false], ["meet & greet", jobBase, true], ["no name, no vehicle", { ...jobBase, customerName: "", driverCarMake: "", driverCarModel: "", driverCarColour: "", driverReg: "" } as BookingJobRecord, false]] as const) {
      const old = buildCustomerDriverDetailsEmail({ job, meetGreet });
      const b = buildDriverDetailsBrandedEmail(old);
      assert.equal(b.subject, old.subject);
      keepsEveryLine(`driver details ${name}`, old.text, b.text);
      assert.ok(branded(b.html), `${name}: branded`);
      assert.ok(b.text.includes("07700 900456"), "driver's own mobile kept (customer needs it on the day)");
      assert.ok(!PHONE.test(b.text) && !PHONE.test(b.html.replace(/wa\.me\/447549815538/g, "")), `${name}: no business phone`);
      assert.ok(!/CR66ABC/.test(b.text + b.html), "never the full registration");
    }
    const status = { trackUrl: "https://www.myairporttaxini.co.uk/track/?t=abc", customerName: "Sarah", bookedPickupTime: "10:00", pickupLabel: "12 High Street, Belfast", isAirportPickup: false };
    const cases: Array<[string, { subject: string; text: string; html: string }, "on_the_way" | "arrived"]> = [
      ["on the way", buildDriverOnTheWayEmail(status as never, "My Airport Taxi NI"), "on_the_way"],
      ["arrived at an address", buildDriverArrivedPickupEmail(status as never, "My Airport Taxi NI"), "arrived"],
    ];
    for (const [code, access] of [["BFS", "express"], ["BFS", "free"], ["BFS", "meet_greet"], ["BHD", "express"], ["DUB", "meet_greet"]] as const) {
      cases.push([`arrived ${code} ${access}`, buildDriverArrivedPickupEmail({ ...status, isAirportPickup: true, airportCode: code, airportAccessOption: access, pickupLabel: `${code} airport`, dublinArrivalTerminal: "T1" } as never, "My Airport Taxi NI"), "arrived"]);
    }
    for (const [name, old, kind] of cases) {
      const b = buildDriverStatusBrandedEmail(old, kind);
      assert.equal(b.subject, old.subject);
      keepsEveryLine(name, old.text, b.text);
      assert.ok(branded(b.html), `${name}: branded`);
      assert.ok(!PHONE.test(b.text) && !PHONE.test(b.html.replace(/wa\.me\/447549815538/g, "")), `${name}: no business phone`);
      assert.doesNotMatch(b.text + b.html, /Mark|Skoda|07700 900456/, `${name}: company voice, never driver identity`);
    }
    {
      // Owner, 12 Dec 2026: the company name and website appear only in the footer, not mid-email.
      const b = buildDriverStatusBrandedEmail(cases[0][1], "on_the_way");
      const lines = b.text.split("\n").map((l) => l.trim());
      const signoff = lines.indexOf("Kind regards,");
      assert.ok(signoff > 0, "on the way: sign-off present");
      assert.ok(!lines.slice(0, signoff).some((l) => /^(My Airport Taxi NI|https:\/\/www\.myairporttaxini\.co\.uk\/?)$/.test(l)), "on the way: no company name/website block in the body");
      assert.doesNotMatch(b.html, />My Airport Taxi NI<br\s*\/?>\s*https:\/\/www\.myairporttaxini\.co\.uk/, "on the way: no name + URL paragraph in the HTML body");
      assert.match(b.html, /WhatsApp @belfasttaxi/, "on the way: WhatsApp link kept");
      assert.ok(b.text.includes("Thank you for choosing My Airport Taxi NI."), "on the way: message wording kept");
    }
  }
  console.log("OK  J1 reminder (4 variants), driver details (3), on the way, arrived (address + 5 airport pick-ups): every line kept, same subjects, branded, no business phone");

  console.log("=== J2. Live in production; OFF (rollback): existing senders unchanged ===");
  {
    const live = (/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))?.[1] ?? "").split(",");
    for (const t of ALL.split(",")) {
      assert.ok(live.includes(t), `${t} is live in production (owner approval, 8 Dec 2026)`);
      assert.equal(routeToEmailCentre(offEnv, t, { to: "sarah@example.com", isTest: false }), false, `${t}: off when not listed (rollback)`);
    }
    clearDays();
    addJourney("off-1", "OFF-REF-1", new Date(Date.now() + 2 * 3600_000));
    const r = await processDueJourneyReminders(offEnv as never, new Date(), deps);
    assert.deepEqual([r.sent, r.held, r.errors], [1, 0, 0]);
    assert.equal(oldCalls.length, 1, "existing sender used");
    assert.ok(oldCalls[0].key.startsWith("journey-reminder-off-1-"), "existing idempotency key unchanged");
    assert.equal(centreCalls.length, 0);
    const d = await sendCustomerDriverDetailsOnAccept(offEnv as never, { jobKey: "OFF-REF-1", customerEmail: "sarah@example.com", customerName: "Sarah", driverName: "Mark", driverMobile: "07700 900456", tripDate: "2027-01-15", tripTime: "10:00", pickupLabel: "A", dropoffLabel: "B" });
    assert.equal(d.sent, true);
    const job = JSON.parse(kv.get("track:job:off-1")!) as TrackingJobRecord;
    const otw = await sendOnTheWayNotificationIfNeeded(offEnv as never, { ...job, journeyStatus: "tracking", trackingStartedAt: new Date().toISOString() });
    assert.equal(otw.onTheWayNotificationStatus, "sent");
    assert.equal(oldCalls.length, 3, "driver details and on the way by the existing sender");
    assert.equal(centreCalls.length, 0);
    const handlers = readFileSync("workers/addresses/src/journey-handlers.ts", "utf8");
    assert.equal(handlers.match(/sendDriverStatusEmail\(env, job, "(arrived|on_the_way)"/g)?.length, 2, "one hand-over per status email");
    assert.equal(handlers.match(/trySendBrandedCustomerEmail\(env, \{\s*to,\s*toName: job\.customerName,/g)?.length, 1, "the existing sender stays the off path");
  }
  console.log("OK  J2 off: existing reminder (same idempotency key), driver details and status emails unchanged; nothing through the Email Centre");

  console.log("=== J3. ON: one email per reminder / driver / stage ===");
  {
    clearDays();
    addJourney("on-1", "ON-REF-1", new Date(Date.now() + 2 * 3600_000));
    const r1 = await processDueJourneyReminders(env as never, now(), deps);
    const r2 = await processDueJourneyReminders(env as never, now(), deps);
    assert.deepEqual([r1.sent, r1.held, r2.sent, r2.eligible], [1, 0, 0, 0]);
    const rem = centreCalls.filter((c) => c.key.startsWith("journey-reminder-on-1-"));
    assert.equal(rem.length, 1, "one reminder");
    assert.equal(rem[0].body.subject, "Journey reminder — MAT-4100");
    assert.deepEqual(rem[0].body.bcc, ["bookings@myairporttaxini.co.uk"], "hidden mailbox copy");
    const driver = { jobKey: "ON-REF-1", customerEmail: "sarah@example.com", customerName: "Sarah", driverName: "Mark", driverMobile: "07700 900456", tripDate: "2027-01-15", tripTime: "10:00", pickupLabel: "A", dropoffLabel: "B", paymentReference: "ON-REF-1" };
    assert.equal((await sendCustomerDriverDetailsOnAccept(env as never, driver)).sent, true);
    assert.equal((await sendCustomerDriverDetailsOnAccept(env as never, driver)).sent, false, "already sent");
    assert.equal(centreCalls.filter((c) => c.key.startsWith("driver-details-")).length, 1, "one driver details email");
    const job = JSON.parse(kv.get("track:job:on-1")!) as TrackingJobRecord;
    const startedAt = now().toISOString();
    const o1 = await sendOnTheWayNotificationIfNeeded(env as never, { ...job, journeyStatus: "tracking", trackingStartedAt: startedAt });
    assert.equal(o1.onTheWayNotificationStatus, "sent");
    const o2 = await sendOnTheWayNotificationIfNeeded(env as never, { ...o1, journeyStatus: "tracking" }, { forceRetry: true });
    assert.equal(o2.onTheWayNotificationStatus, "sent");
    assert.equal(centreCalls.filter((c) => c.key.startsWith("driver-on_the_way-on-1")).length, 1, "a forced retry never sends a second copy");
    const a1 = await sendArrivalNotificationIfNeeded(env as never, { ...job, journeyStatus: "arrived_pickup", arrivedPickupAt: now().toISOString() });
    assert.equal(a1.arrivalNotificationStatus, "sent");
    assert.equal(centreCalls.filter((c) => c.key.startsWith("driver-arrived-on-1")).length, 1);
    assert.equal(oldCalls.length, 3, "no existing-sender email while live");
  }
  console.log("OK  J3 on: one reminder, one driver details email per driver, one on-the-way and one arrived; repeats and forced retries send nothing more");

  console.log("=== J4. Held: re-checked, never reported as sent ===");
  {
    clearDays();
    const pickup = new Date(now().getTime() + 2 * 3600_000);
    addJourney("held-same", "HELD-1", pickup);
    addJourney("held-moved", "HELD-2", pickup);
    addJourney("held-cancelled", "HELD-3", pickup);
    limited = true;
    const r = await processDueJourneyReminders(env as never, now(), deps);
    assert.deepEqual([r.sent, r.held, r.errors], [0, 3, 0], "held reminders are counted as held, never as sent");
    assert.ok(JSON.parse(kv.get("track:job:held-same")!).journeyReminderSentAt, "never offered a second reminder");
    // Driver details held for Mark, then the job is reassigned to Ann (also held).
    const d = { jobKey: "HELD-1", customerEmail: "sarah@example.com", customerName: "Sarah", tripDate: london(pickup).date, tripTime: london(pickup).time, pickupLabel: "A", dropoffLabel: "B" };
    const mark = await sendCustomerDriverDetailsOnAccept(env as never, { ...d, driverName: "Mark", driverEmail: "mark@example.com" });
    const ann = await sendCustomerDriverDetailsOnAccept(env as never, { ...d, driverName: "Ann", driverEmail: "ann@example.com" });
    assert.equal(mark.sent, false); assert.equal(ann.sent, false, "held: not reported as sent");
    assert.equal(ann.sent === false && ann.reason, "queued", "held driver details: queued, not failed");
    assert.equal((await sendCustomerDriverDetailsOnAccept(env as never, { ...d, driverName: "Ann", driverEmail: "ann@example.com" })).reason, "already_sent", "held counts as handed over: no second copy");
    // Status emails held: one stays at that stage, one moves on.
    const base = JSON.parse(kv.get("track:job:held-same")!) as TrackingJobRecord;
    const stay = await sendArrivalNotificationIfNeeded(env as never, { ...base, journeyStatus: "arrived_pickup", arrivedPickupAt: now().toISOString() });
    assert.equal(stay.arrivalNotificationStatus, "queued", "held: shown as queued (awaiting delivery), never as sent or failed");
    assert.match(String(stay.arrivalNotificationError), /Queued — awaiting delivery/);
    assert.equal(stay.arrivalNotificationSentAt, undefined, "no sent time while queued");
    kv.set("track:job:held-same", JSON.stringify({ ...base, journeyStatus: "arrived_pickup" }));
    const moved = JSON.parse(kv.get("track:job:held-moved")!) as TrackingJobRecord;
    await sendOnTheWayNotificationIfNeeded(env as never, { ...moved, journeyStatus: "tracking", trackingStartedAt: now().toISOString() });
    kv.set("track:job:held-moved", JSON.stringify({ ...moved, journeyStatus: "arrived_pickup" }));
    // Meanwhile: HELD-2's pickup time changes; HELD-3 is cancelled.
    setPaid("HELD-2", { tripTime: london(new Date(pickup.getTime() + 3600_000)).time });
    setPaid("HELD-3", { cancelledAt: new Date().toISOString(), status: "cancelled" });
    limited = false;
    await jumpMinutes(10); await jumpMinutes(10);
    const st = async (prefix: string) => {
      const k = centreSendKey(prefix);
      return k ? centralEmailStatus(env, k) : "none";
    };
    assert.equal(await st("journey-reminder-held-same-"), "accepted", "unchanged journey: reminder sent once");
    assert.equal(await st("journey-reminder-held-moved-"), "skipped", "pickup time changed: old reminder never sent");
    assert.equal(await st("journey-reminder-held-cancelled-"), "skipped", "cancelled: never sent");
    const mk = await driverKey("HELD-1", "mark@example.com"); const ak = await driverKey("HELD-1", "ann@example.com");
    assert.equal(await centralEmailStatus(env, mk), "skipped", "reassigned: the earlier driver's details are never sent");
    assert.equal(await centralEmailStatus(env, ak), "accepted", "the current driver's details are sent once");
    assert.equal(await st("driver-arrived-held-same"), "accepted", "still at the pickup: arrived sent once");
    assert.equal(await st("driver-on_the_way-held-moved"), "skipped", "journey moved on: 'on the way' never sent late");
    const upgraded = await sendArrivalNotificationIfNeeded(env as never, stay);
    assert.equal(upgraded.arrivalNotificationStatus, "sent", "once delivered to the provider, a repeat check shows sent");
    for (const p of ["journey-reminder-held-same-", "driver-arrived-held-same"]) assert.equal(centreCalls.filter((c) => c.key.startsWith(p)).length, 1, `${p}: one copy`);
    // Never after 30 minutes, and never after the pickup time.
    clearDays();
    const soon = new Date(now().getTime() + 25 * 60_000);
    addJourney("late", "LATE-1", soon);
    limited = true;
    await processDueJourneyReminders(env as never, now(), deps);
    const late = JSON.parse(kv.get("track:job:late")!) as TrackingJobRecord;
    await sendArrivalNotificationIfNeeded(env as never, { ...late, journeyStatus: "arrived_pickup", arrivedPickupAt: now().toISOString() });
    kv.set("track:job:late", JSON.stringify({ ...late, journeyStatus: "arrived_pickup" }));
    clock.offsetMs += 40 * 60_000; // past the pickup time and the 30-minute limit, still rate limited
    limited = false;
    await runEmailCentreSweep(env, sweepDeps as never);
    const lr = await centralEmailStatus(env, centreSendKey("journey-reminder-late-")!);
    const la = await centralEmailStatus(env, centreSendKey("driver-arrived-late")!);
    assert.ok(lr !== "accepted" && la !== "accepted", `never sent late (reminder ${lr}, arrived ${la})`);
    assert.equal(centreCalls.filter((c) => /^(journey-reminder-late-|driver-arrived-late)/.test(c.key)).length, 0);
  }
  console.log("OK  J4 held: counted as held, never sent; unchanged → sent once; pickup moved / cancelled / reassigned / journey moved on / too late → never sent");

  console.log("=== J5. Rollback while held: one copy ===");
  {
    clearDays();
    addJourney("rb-1", "RB-1", new Date(now().getTime() + 2 * 3600_000));
    limited = true;
    const r = await processDueJourneyReminders(env as never, now(), deps);
    assert.equal(r.held, 1);
    limited = false;
    await jumpMinutes(10, offEnv); await jumpMinutes(10, offEnv);
    assert.equal(centreCalls.filter((c) => c.key.startsWith("journey-reminder-rb-1-")).length, 1, "held reminder sent once after rollback");
    const again = await processDueJourneyReminders(offEnv as never, now(), deps);
    assert.equal(again.eligible, 0, "the existing sender never sends a second copy after rollback");
  }
  console.log("OK  J5 rollback while held: one copy, no second copy from the existing sender");
  console.log("\nAll journey email checks passed.");
}

// Send keys as the senders make them (prefix + content fingerprint / timestamp): found from the attempts made.
const attempted: string[] = [];
const centreSendKey = (prefix: string) => attempted.find((k) => k.startsWith(prefix)) ?? null;
async function driverKey(jobKey: string, email: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${jobKey}|${email}`));
  return `driver-details-${Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const key = new Headers(init?.headers).get("Idempotency-Key") ?? "";
  if (CENTRE_KEY.test(key) && !attempted.includes(key)) attempted.push(key);
  return realFetch(url as never, init);
}) as typeof fetch;

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
