/**
 * Email migration stage 4b (owner approval, 8 Dec 2026): "Important information about your airport
 * collection" in the branded template, through the Email Centre ("airport_collection").
 *
 *  A1 every line of the existing email is kept for every collection option (Belfast International
 *     and Belfast City: Express, Free Long Stay, Meet & Greet; Dublin: Arrivals, Meet & Greet; a
 *     return leg whose option differs from the outbound), apart from the Business Line, which is
 *     replaced by clickable WhatsApp @belfasttaxi; the same prefilled WhatsApp message; the same
 *     airport maps exactly where the existing email has them; same subject; company voice whoever
 *     drives; no business phone number;
 *  A2 live in production (owner approval, 8 Dec 2026); rollback: existing sender; WhatsApp copy unchanged;
 *  A3 ON: one email per collection, repeats send nothing more;
 *  A4 held: counted as held, never sent; re-checked (collection option changed / cancelled →
 *     never sent; unchanged → sent once); never after the pickup time;
 *  A5 rollback while held: one copy.
 *
 * Run: npx tsx scripts/check-airport-collection-email.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { processDueAirportPickupReminders } from "../workers/addresses/src/airport-pickup-reminder-handlers";
import { airportPickupReminderUsesCompanyVoice, evaluateAirportPickupReminder } from "../shared/airport-pickup-reminder";
import { AIRPORT_COLLECTION_EMAIL_TYPE, buildAirportCollectionBrandedEmail, existingAirportMaps } from "../shared/airport-collection-branded";
import { paidBookingRefKey } from "../shared/paid-booking-record";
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
const CENTRE_KEY = /^airport-collection-/;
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


const env = {
  EMAIL_CENTRE_ENABLED: "1", EMAIL_LEDGER: ledger.ns, EMAIL_INDEX: index.ns, EMAIL_CENTRE_LIVE_TYPES: AIRPORT_COLLECTION_EMAIL_TYPE,
  RESEND_API_KEY: "re_test_never_sent", BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk", TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" } as typeof env;
const PHONE = /028 ?9602|07549|\+44 ?7549|\+44 ?28|Business Line/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const srcs = (html: string) => [...html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&")).filter((u) => /\/maps\//.test(u));
const noWa = (v: string) => v.replace(/https:\/\/wa\.me\/[^"\s<]+/g, "");

function london(at: Date) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}` };
}
const LABEL: Record<string, string> = { BFS: "Belfast International Airport (BFS)", BHD: "George Best Belfast City Airport (BHD)", DUB: "Dublin Airport" };
// The existing rules never send between 22:00 and 07:00 London: run the scenarios at 12:00 UTC
// tomorrow (12:00 or 13:00 London), so the result never depends on when the test runs.
{
  const t = new Date();
  clock.offsetMs = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 12, 0) - t.getTime();
}
const pickupSoon = () => new Date(now().getTime() + 60 * 60_000);

function input(code: string, option: string, patch: Record<string, unknown> = {}) {
  const { date, time } = london(pickupSoon());
  return { customerName: "Sarah Johnson", customerEmail: "sarah@example.com", customerReference: "MAT-4100", bookingStatus: "confirmed",
    tripDate: date, tripTime: time, isFromAirport: true, airportCode: code, pickupLabel: LABEL[code], dropoffLabel: "12 High Street, Belfast",
    airportAccessOption: option, outboundAirportAccessOption: option, ...patch };
}

async function main() {
  console.log("=== A1. Every line kept for every collection option; landline → WhatsApp @belfasttaxi; maps kept ===");
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["BFS express", input("BFS", "express"), "Express Pickup Included"],
    ["BFS free", input("BFS", "free"), "Free Pickup"],
    ["BFS meet & greet", input("BFS", "meet-greet"), "Meet & Greet"],
    ["BHD express", input("BHD", "express"), "Express Pickup Included"],
    ["BHD free", input("BHD", "free"), "Free Pickup"],
    ["BHD meet & greet", input("BHD", "meet-greet"), "Meet & Greet"],
    ["DUB arrivals", input("DUB", "standard"), "Meet in Arrivals"],
    ["DUB meet & greet", input("DUB", "meet-greet"), "Meet & Greet"],
    ["return leg: outbound express, collection meet & greet", input("BFS", "express", { journeyLeg: "return", returnAirportAccessOption: "meet-greet" }), "Meet & Greet"],
    ["no booking reference", input("BHD", "express", { customerReference: "" }), "Express Pickup Included"],
  ];
  let eligibleCases = 0;
  for (const [name, inp, option] of cases) {
    const old = evaluateAirportPickupReminder(inp as never, now());
    assert.ok(old.eligible, `${name}: due by the existing rules (${old.eligible ? "" : old.reason})`);
    eligibleCases++;
    const b = buildAirportCollectionBrandedEmail(old as never, (inp as { customerReference?: string }).customerReference);
    assert.equal(b.subject, old.subject, `${name}: same subject`);
    assert.ok(old.message!.includes(`Collection option: ${option}`), `${name}: existing email states the booked option`);
    assert.ok(b.text.includes(`Collection option: ${option}`), `${name}: branded email states the customer's booked option (${option})`);
    for (const raw of old.message!.split("\n")) {
      const line = raw.trim();
      if (!line || /^Hi [^,]+,$/.test(line) || line === "My Airport Taxi NI") continue;
      if (/^(YOUR COLLECTION|WHERE TO GO|WHEN YOU ARE READY|IF YOU CAN'T SEE YOUR DRIVER)$/.test(line)) {
        assert.ok(b.text.toLowerCase().includes(line.toLowerCase()), `${name}: section ${line}`); continue;
      }
      if (line === "MESSAGE US ON WHATSAPP") continue;
      if (/^https:\/\/wa\.me\//.test(line)) { assert.ok(hrefs(b.html).includes(line.replace(/'/g, "%27")), `${name}: same prefilled WhatsApp message as the button`); continue; }
      if (line === "Or call our Business Line:" || /^028 ?9602 ?2952$/.test(line)) continue; // removed (owner, 8 Dec 2026)
      if (/please contact us:$/.test(line)) { assert.ok(b.text.includes(line.replace(/:$/, ".")), `${name}: ${line}`); continue; }
      assert.ok(b.text.includes(line), `${name}: keeps "${line}"`);
    }
    assert.ok(!PHONE.test(noWa(b.text)) && !PHONE.test(noWa(b.html)), `${name}: no Business Line or business number`);
    assert.ok(PHONE.test(old.message!), `${name}: (the existing email had the Business Line)`);
    assert.ok(/WhatsApp @belfasttaxi/.test(b.text) && hrefs(b.html).some((h) => /^https:\/\/wa\.me\//.test(h)) && />WhatsApp @belfasttaxi</.test(b.html), `${name}: clickable WhatsApp @belfasttaxi`);
    assert.deepEqual(srcs(b.html), srcs(old.html), `${name}: exactly the existing map images`);
    for (const m of existingAirportMaps(old.html)) assert.ok(b.html.includes(m.alt.replace(/&/g, "&amp;")) || b.html.includes(m.alt), `${name}: map alt text kept`);
    if ((inp as { customerReference?: string }).customerReference) assert.ok(b.text.includes("Booking reference: MAT-4100"), `${name}: booking reference (as in the existing header)`);
    assert.ok(airportPickupReminderUsesCompanyVoice(b.text), `${name}: company voice`);
    // Same email whether the owner or another driver has the job.
    const other = evaluateAirportPickupReminder({ ...(inp as object), assignedDriverMobile: "07700 900456" } as never, now());
    assert.equal(buildAirportCollectionBrandedEmail(other as never, (inp as { customerReference?: string }).customerReference).html, b.html, `${name}: identical whoever drives`);
    assert.ok(/#071C38/i.test(b.html) && /#2FBF4A/i.test(b.html) && /header-navy\.png/.test(b.html), `${name}: branded`);
  }
  assert.equal(eligibleCases, cases.length);
  console.log(`OK  A1 ${eligibleCases} collection options: every line kept, booked option stated, landline removed, WhatsApp @belfasttaxi, same maps, company voice`);

  console.log("=== A2. OFF: existing sender and WhatsApp copy unchanged ===");
  {
    const live = (/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))?.[1] ?? "").split(",");
    assert.ok(live.includes(AIRPORT_COLLECTION_EMAIL_TYPE), "live in production (owner approval, 8 Dec 2026)");
    assert.equal(routeToEmailCentre(offEnv, AIRPORT_COLLECTION_EMAIL_TYPE, { to: "sarah@example.com", isTest: false }), false, "off when removed (rollback)");
    const src = readFileSync("workers/addresses/src/airport-pickup-reminder-handlers.ts", "utf8");
    const whatsappBlock = (t: string) => t.slice(t.indexOf("// WhatsApp copy: where to meet the driver"), t.indexOf("  const email = (job.customerEmail"));
    // SHA-256 of this block on main before stage 4b (8 Dec 2026): the WhatsApp copy is unchanged.
    assert.equal(createHash("sha256").update(whatsappBlock(src)).digest("hex"), "79abca530dd53ecfd81e1ca9c721f4742baec357042755ad2e13225063a707eb", "WhatsApp messages, timing and triggers unchanged");
    assert.ok(whatsappBlock(src).length > 200);
    assert.ok(src.indexOf("// WhatsApp copy: where to meet the driver") < src.indexOf("journeyEmailLive(env, AIRPORT_COLLECTION_EMAIL_TYPE"), "WhatsApp still sent first, as today");
  }
  console.log("OK  A2 off: existing sender; WhatsApp copy block identical to main (hash)");

  const addJob = (token: string, ref: string, option: string, at = pickupSoon()) => {
    const { date, time } = london(at);
    kv.set(`track:job:${token}`, JSON.stringify({ token, createdAt: new Date().toISOString(), customerName: "Sarah Johnson", customerEmail: "sarah@example.com", customerMobile: "",
      pickupLabel: LABEL.BHD, dropoffLabel: "12 High Street, Belfast", tripDate: date, tripTime: time, pickupAt: `${date}T${time}`, paymentReference: ref, airportCode: "BHD", sharingActive: false }));
    kv.set(`track:day:${date}`, JSON.stringify([...(JSON.parse(kv.get(`track:day:${date}`) ?? "[]") as string[]), token]));
    kv.set(paidBookingRefKey(ref), JSON.stringify({ customerName: "Sarah Johnson", customerEmail: "sarah@example.com", paymentReference: ref, customerReference: "MAT-4100", status: "confirmed",
      pickupLabel: LABEL.BHD, dropoffLabel: "12 High Street, Belfast", tripDate: date, tripTime: time, isFromAirport: true, airportCode: "BHD", airportAccessOption: option, outboundAirportAccessOption: option }));
  };
  const clearDays = () => { for (const k of [...kv.keys()]) if (k.startsWith("track:day:")) kv.delete(k); };
  const statusOf = async (token: string) => { const k = attempted.find((x) => x.startsWith(`airport-collection-${token}-`)); return k ? centralEmailStatus(env, k) : "none"; };
  console.log("=== A3. ON: one email per collection ===");
  {
    clearDays(); addJob("ac-on", "AC-ON", "express");
    const r1 = await processDueAirportPickupReminders(env as never, now(), deps);
    const r2 = await processDueAirportPickupReminders(env as never, now(), deps);
    assert.deepEqual([r1.sent, r1.held ?? 0, r2.sent, r2.eligible], [1, 0, 0, 0]);
    const c = centreCalls.filter((x) => x.key.startsWith("airport-collection-ac-on-"));
    assert.equal(c.length, 1);
    assert.equal(c[0].body.subject, "Important information about your airport collection");
    assert.deepEqual(c[0].body.bcc, ["bookings@myairporttaxini.co.uk"]);
    assert.ok(String(c[0].body.html).includes("belfast-city-express-pick-up-drop-off.jpg"), "Belfast City map sent");
    assert.equal(oldCalls.length, 0, "no existing-sender email while live");
  }
  console.log("OK  A3 on: one email, map included, repeats send nothing more");

  console.log("=== A4. Held: re-checked, never reported as sent ===");
  {
    clearDays(); addJob("ac-same", "AC-SAME", "express"); addJob("ac-changed", "AC-CHG", "express"); addJob("ac-cancelled", "AC-CAN", "express");
    limited = true;
    const r = await processDueAirportPickupReminders(env as never, now(), deps);
    assert.deepEqual([r.sent, r.held ?? 0, r.errors], [0, 3, 0], "held, never counted as sent");
    kv.set(paidBookingRefKey("AC-CHG"), JSON.stringify({ ...JSON.parse(kv.get(paidBookingRefKey("AC-CHG"))!), airportAccessOption: "meet-greet", outboundAirportAccessOption: "meet-greet" }));
    kv.set(paidBookingRefKey("AC-CAN"), JSON.stringify({ ...JSON.parse(kv.get(paidBookingRefKey("AC-CAN"))!), status: "cancelled" }));
    limited = false;
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await statusOf("ac-same"), "accepted", "unchanged: sent once");
    assert.equal(await statusOf("ac-changed"), "skipped", "collection option changed: old directions never sent");
    assert.equal(await statusOf("ac-cancelled"), "skipped", "cancelled: never sent");
    assert.equal(centreCalls.filter((x) => x.key.startsWith("airport-collection-ac-same-")).length, 1);
    // Never after the pickup time.
    clearDays(); addJob("ac-late", "AC-LATE", "express", new Date(now().getTime() + 15 * 60_000));
    limited = true;
    const late = await processDueAirportPickupReminders(env as never, now(), deps);
    assert.equal(late.held, 1);
    clock.offsetMs += 30 * 60_000; limited = false;
    await runEmailCentreSweep(env, sweepDeps as never);
    assert.notEqual(await statusOf("ac-late"), "accepted", "never sent after the pickup time");
    assert.equal(centreCalls.filter((x) => x.key.startsWith("airport-collection-ac-late-")).length, 0);
    limited = false;
  }
  console.log("OK  A4 held: never counted as sent; unchanged → sent once; option changed / cancelled / too late → never sent");

  console.log("=== A5. Rollback while held: one copy ===");
  {
    clearDays(); addJob("ac-rb", "AC-RB", "express");
    limited = true;
    assert.equal((await processDueAirportPickupReminders(env as never, now(), deps)).held, 1);
    limited = false;
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(offEnv, sweepDeps as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(offEnv, sweepDeps as never);
    assert.equal(centreCalls.filter((x) => x.key.startsWith("airport-collection-ac-rb-")).length, 1);
    assert.equal((await processDueAirportPickupReminders(offEnv as never, now(), deps)).eligible, 0, "no second copy from the existing sender");
  }
  console.log("OK  A5 rollback while held: one copy");
  console.log("\nAll airport collection email checks passed.");
}

const attempted: string[] = [];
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
