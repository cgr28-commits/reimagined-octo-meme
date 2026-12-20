/**
 * The emergency stop for discounted (Smart Journey) checkouts, kept in the reservation ledger (owner request,
 * 17 Dec 2026). Fictional journeys, no network, no Stripe. The real ledger class and the real checkout wiring.
 *
 * Why: the pilot's stop used to live only in a KV setting, which other Cloudflare locations can serve from cache
 * for up to a minute. The ledger is one Durable Object: one place, the same everywhere at once.
 *
 * "Locations" here are separate Worker environments that share the one ledger but each have their OWN copy of the
 * KV settings, so a location can be made to hold an out-of-date copy, exactly as KV allows.
 *
 * Run: npx tsx scripts/check-pilot-emergency-stop.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { attachCheckout, confirmPaid, readDiscountStop, reserveForCheckout, setDiscountPageOpsForTests, setDiscountStop } from "../workers/addresses/src/booking-reservations-wiring";
import { decideConfirm, decideDiscountStop, decideHold, decideProcessing, decideRelease, decideSourceChanged, decideSourceRestored, emptyLedger, sweepLedger, type HoldInput, type LedgerState } from "../shared/booking-reservations";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, verifyQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, setOffersSwitch } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { handleOwnerCorridorPilot, PILOT_KEY, readCorridorPilot } from "../workers/addresses/src/smart-journey-pilot";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
const quiet = () => undefined;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

// ── Stand-ins ────────────────────────────────────────────────────────────────────────────────────
type Processed = { op: string; kind?: string; key?: string; ok?: boolean; code?: string; stopped?: boolean };

/** The real ledger class over in-memory storage. `processed` is every operation in the order the ledger ran it. */
function fakeLedger(storage = new Map<string, unknown>()) {
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const processed: Processed[] = [];
  let down = false;
  let failNext = 0;
  let attempts = 0;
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
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        attempts++;
        if (down) throw new Error("ledger unreachable");
        if (failNext > 0) {
          failNext--;
          throw new Error("ledger hiccup");
        }
        const body = JSON.parse(String(init.body)) as { op: string; kind?: string; idempotencyKey?: string };
        const response = await instance.fetch(new Request(url, init));
        // Responses resolve in the order the ledger ran the operations (it runs one at a time).
        const result = (await response.clone().json()) as { ok?: boolean; code?: string; stopped?: boolean };
        processed.push({ op: body.op, kind: body.kind, key: body.idempotencyKey, ok: result.ok, code: result.code, stopped: result.stopped });
        return response;
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, storage, processed, setDown: (v: boolean) => { down = v; }, failNextCalls: (n: number) => { failNext = n; }, attempts: () => attempts };
}

function fakeKv(from?: Map<string, string>) {
  const data = new Map<string, string>(from ?? []);
  return {
    data,
    kv: {
      async get(key: string, type?: string) {
        const v = data.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
      async delete(key: string) {
        data.delete(key);
      },
      async list(opts?: { prefix?: string }) {
        return { keys: [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
      },
    } as unknown as KVNamespace,
  };
}

/** The same settings store reached over a slow connection: every read takes this long. */
const slowReads = (kv: KVNamespace, ms: number) =>
  new Proxy(kv, {
    get: (target, prop) =>
      prop === "get" || prop === "list"
        ? async (...args: unknown[]) => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            return (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[prop](...args);
          }
        : (target as unknown as Record<string | symbol, unknown>)[prop],
  }) as KVNamespace;

const P = {
  cityHall: { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 },
  glengormley: { label: "Glengormley, Newtownabbey", lat: 54.6825, lng: -5.9522 },
  dub: { label: "Dublin Airport", lat: 53.4264, lng: -6.2499 },
};
// A test day at least 10 days ahead and outside the Christmas–New Year surcharge period.
const DAY = (() => {
  for (let i = 10; i < 60; i++) {
    const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + i * 86_400_000));
    const md = d.slice(5);
    if (!(md >= "12-14" || md <= "01-03")) return d;
  }
  throw new Error("no test day");
})();
const NOW = new Date();
const SECRET = "stop-receipt-secret";
const OWNER_KEY = "stop-owner-key";
// The practice checkouts use the day after the offer's day, so the owner's practice journey never gets in their way.
const DAY2 = new Date(Date.parse(`${DAY}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const at = (hhmm: string) => Date.parse(`${DAY2}T${hhmm}:00Z`);
const span = (hhmm: string, minutes = 40) => ({ startMs: at(hhmm), endMs: at(hhmm) + minutes * 60_000 });
const hhmm = (i: number) => `${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;

const booking = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY2,
  tripTime: time,
  pickupLabel: "Lisburn BT28",
  dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
  routeDurationMinutes: 30,
  vehicle: "Standard Saloon (1–4 passengers)",
  ...extra,
});
/** A discounted checkout for its own opportunity at its own time (so only the stop can refuse it). */
const discounted = (env: unknown, ref: string, time: string, minutes = 30) =>
  reserveForCheckout(env as never, { booking: booking(ref, time), reference: ref, channel: "smart-journey", smartJourney: { opportunityId: `opp-${ref}`, sourceRefs: [`src-${ref}`] }, interval: span(time, minutes) }, quiet);
const ordinary = (env: unknown, ref: string, time: string) => reserveForCheckout(env as never, { booking: booking(ref, time), reference: ref, channel: "website" }, quiet);
const envWith = (ns: DurableObjectNamespace | undefined, kv: KVNamespace, mode = "enforce") => ({
  ...(ns ? { BOOKING_RESERVATIONS: ns } : {}),
  BOOKING_RESERVATIONS_MODE: mode,
  TRACKING_STORE: kv,
  SMART_JOURNEY_OFFERS: "1",
  QUOTE_RECEIPT_SECRET: SECRET,
  OWNER_ACCESS_KEY: OWNER_KEY,
});
const pilotCall = (env: unknown, method: string, path: "settings" | "stop", body?: unknown) =>
  handleOwnerCorridorPilot(
    new Request(`https://w.invalid/owner/smart-journey/pilot${path === "settings" ? "" : "/stop"}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }),
    env as never,
    path,
    { offersLive: async () => true },
  );
const sjClaims = async (ns: DurableObjectNamespace) => (await reservationLedger(ns).list(at("00:00") - 86_400_000, at("00:00") + 2 * 86_400_000)).reservations.filter((r) => r.kind === "smart_journey");

async function main() {
  // ── 1. The rule itself ─────────────────────────────────────────────────────────────────────────
  {
    const nowMs = NOW.getTime();
    let n = 0;
    const id = () => `id${++n}`;
    const hold = (state: LedgerState, key: string, kind: "booking" | "smart_journey", time: string) =>
      decideHold(state, { idempotencyKey: key, kind, driver: "owner", vehicle: "standard", ...span(time), holdMs: 45 * 60_000, ...(kind === "smart_journey" ? { opportunityId: `opp-${key}`, sourceRefs: [`src-${key}`] } : {}) } as HoldInput, nowMs, id);

    // Before the stop: a discounted claim, an unpaid one, one being paid and one confirmed.
    let s = emptyLedger();
    for (const [key, time] of [["sj-unpaid", "06:00"], ["sj-processing", "07:00"], ["sj-confirmed", "08:00"]] as const) {
      const h = hold(s, key, "smart_journey", time);
      assert.ok(h.result.ok, key);
      s = h.state;
    }
    s = decideProcessing(s, { idempotencyKey: "sj-processing", paymentReference: "PAY-PROC" }, nowMs, id).state;
    s = decideConfirm(s, { idempotencyKey: "sj-confirmed", paymentReference: "PAY-CONF" }, nowMs, id).state;
    const before = structuredClone(s.reservations);

    const stop = decideDiscountStop(s, true, nowMs, "test");
    assert.deepEqual([stop.result.stopped, stop.result.changed, stop.result.atMs], [true, true, nowMs]);
    assert.deepEqual(stop.state.reservations, before, "stopping changes no claim: nothing released, moved or flagged");
    s = stop.state;
    const again = decideDiscountStop(s, true, nowMs + 5000);
    assert.deepEqual([again.result.changed, again.result.atMs], [false, nowMs], "stopping twice keeps the first time");

    const refused = hold(s, "sj-new", "smart_journey", "10:00");
    assert.ok(!refused.result.ok && refused.result.code === "discounts_stopped", "a NEW discounted claim is refused while stopped");
    assert.equal(refused.state, s, "and nothing is recorded for it");
    const plain = hold(s, "bk-new", "booking", "10:00");
    assert.ok(plain.result.ok, "an ordinary booking is claimed exactly as before");
    s = plain.state;

    // Payments already under way are honoured: the same customer's claim is still theirs, and paying it confirms it.
    const retry = hold(s, "sj-unpaid", "smart_journey", "06:00");
    assert.ok(retry.result.ok && retry.result.reused, "a claim made before the stop is still that customer's");
    const paidLate = decideConfirm(s, { idempotencyKey: "sj-unpaid", paymentReference: "PAY-LATE" }, nowMs, id);
    assert.ok(paidLate.result.ok && paidLate.result.outcome === "confirmed" && paidLate.result.reservation.kind === "smart_journey", "a payment page opened before the stop can still be paid");
    const proc = decideConfirm(s, { idempotencyKey: "sj-processing", paymentReference: "PAY-PROC" }, nowMs, id);
    assert.ok(proc.result.ok && proc.result.reservation.stage === "confirmed", "a payment that was processing completes");
    assert.equal(s.reservations.find((r) => r.idempotencyKey === "sj-confirmed")!.stage, "confirmed", "confirmed bookings stand");

    // Every other rule leaves the stop alone.
    const through = [
      decideRelease(s, { idempotencyKey: "bk-new" }, "test", nowMs).state,
      decideSourceChanged(s, "src-sj-unpaid", "cancelled", nowMs).state,
      decideSourceRestored(s, "src-sj-unpaid"),
      sweepLedger(s, nowMs + 3 * 86_400_000).state,
      proc.state,
      plain.state,
    ];
    for (const [i, st] of through.entries()) assert.equal(st.discountStop?.atMs, nowMs, `rule ${i} keeps the stop`);

    const lifted = decideDiscountStop(s, false, nowMs);
    assert.deepEqual([lifted.result.stopped, lifted.result.changed], [false, true]);
    assert.equal(decideDiscountStop(lifted.state, false, nowMs).result.changed, false, "lifting when not stopped does nothing");
    assert.ok(hold(lifted.state, "sj-after", "smart_journey", "12:00").result.ok, "after a deliberate lift, discounted claims work again");
    ok("1. the rule: while stopped no NEW discounted claim can be made; ordinary bookings are untouched; nothing existing is released or changed; payment pages already open and payments in progress are honoured; every other ledger rule keeps the stop; lifting is its own step");
  }

  // ── 2. In the ledger: stored at once, survives restarts and every other operation ───────────
  {
    const storage = new Map<string, unknown>();
    const a = fakeLedger(storage);
    const env = envWith(a.ns, fakeKv().kv);
    assert.deepEqual(await readDiscountStop(env as never), { stopped: false, atMs: null });
    assert.ok((await discounted(env, "SJ-PRE", "06:00")).ok);
    const set = await setDiscountStop(env as never, true, "test");
    assert.ok(set?.stopped && typeof set.atMs === "number");
    assert.ok(storage.has("discount-stop"), "stored under its own key");
    // Other operations after the stop never remove it.
    assert.ok((await ordinary(env, "BK-1", "09:00")).ok);
    await confirmPaid(env as never, { booking: booking("BK-1", "09:00"), checkoutReference: "BK-1", paymentReference: "PAY-BK-1" } as never, quiet);
    await reservationLedger(a.ns).release({ idempotencyKey: "chk:SJ-PRE:outbound" }, "test");
    // A "restart": a new ledger object over the same storage.
    const b = fakeLedger(storage);
    const envB = envWith(b.ns, fakeKv().kv);
    assert.equal((await readDiscountStop(envB as never))?.stopped, true, "still stopped after a restart");
    assert.equal((await reservationLedger(b.ns).list(0, at("23:59"))).discountStop?.atMs, set!.atMs, "the list every offer lookup reads carries it");
    const r = await discounted(envB, "SJ-POST", "11:00");
    assert.ok(!r.ok && r.code === "offer_changed" && /normal quote is still available/.test(r.message));
    assert.equal((await setDiscountStop(envB as never, false))?.stopped, false);
    assert.ok(!storage.has("discount-stop"));
    assert.ok((await discounted(envB, "SJ-POST-2", "11:00")).ok, "after the lift a discounted checkout can start again");
    ok("2. in the ledger: the stop is stored at once under its own key, survives a restart and every other operation, is returned with the list each offer lookup reads, and is removed only by a deliberate lift");
  }

  // ── 3. A real pilot offer, three locations, one of them with an out-of-date settings copy ───
  const roads: SjRouteProvider = async (a, b) => {
    const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
    return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
  };
  const receipt = (time: string) =>
    signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: P.cityHall.label, dropoffAddress: P.dub.label,
      vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: DAY, outboundTime: time,
      returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 263.8, airportFixedCostsGbp: 4, nightWeekendSurchargeGbp: 32.4,
      transferAmountGbp: 267.8, preserveBfsMinimumPence: false, distanceKm: 158, durationMinutes: 110 }, SECRET, NOW.getTime());
  const deps = { routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: P.cityHall.lat, lng: P.cityHall.lng }, dropoff: { lat: P.dub.lat, lng: P.dub.lng } }) };
  const setUp = async () => {
    const ledger = fakeLedger();
    const home = fakeKv();
    const env = envWith(ledger.ns, home.kv);
    const owner = (method: string, path: string, body?: unknown) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
    await owner("POST", "/owner/smart-journey/settings", { activated: true });
    assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty to Dublin Airport", date: DAY, time: "11:00", from: P.glengormley, to: P.dub })).status, 201);
    await setOffersSwitch(home.kv, true, NOW);
    await home.kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
    const found = await findSmartJourneyOffer(env as never, await receipt("11:15"), deps);
    assert.ok(found.offer, `a pilot offer exists while live (got ${found.reason})`);
    const claims = ((await verifyQuoteReceipt(await receipt("11:15"), SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims }).claims;
    return { ledger, home, env, token: found.offer!.token, claims };
  };

  {
    const { ledger, home, env, token, claims } = await setUp();
    // Two more locations. Each has its own copy of the settings as they were BEFORE the stop (KV may serve
    // exactly that for up to a minute); all three share the one ledger.
    const stale1 = envWith(ledger.ns, fakeKv(home.data).kv);
    const stale2 = envWith(ledger.ns, fakeKv(home.data).kv);
    const live = await decideSmartJourneyCheckout(stale1 as never, { token, receipt: claims, nowMs: NOW.getTime() });
    assert.equal(live.ok, true, "before the stop the offer can be paid from any location");

    const stopped = await pilotCall(env, "POST", "stop", {});
    assert.equal(stopped.status, 200);
    assert.deepEqual((stopped.body as { central: unknown }).central, { verified: true, stopped: true, atMs: (stopped.body as { central: { atMs: number } }).central.atMs, settingsCopyStopped: true }, "the owner is told the stop is confirmed centrally");
    // The other locations' settings copies still say "live".
    for (const e of [stale1, stale2]) assert.equal((await readCorridorPilot(e.TRACKING_STORE)).emergencyStop, false, "this location's settings copy has not caught up");

    for (const [name, e] of [["where the stop was pressed", env], ["a location with an old copy", stale1], ["another location with an old copy", stale2]] as const) {
      const d = await decideSmartJourneyCheckout(e as never, { token, receipt: claims, nowMs: NOW.getTime() });
      assert.deepEqual([d.ok, (d as { reason: string }).reason], [false, "pilot_stopped"], `${name}: the offer can no longer be paid`);
      const f = await findSmartJourneyOffer(e as never, await receipt("11:15"), deps);
      assert.deepEqual([f.offer, f.reason], [null, "pilot_stopped"], `${name}: no new offer is shown`);
      // Even past the first check, the claim itself is refused: no payment page can follow.
      const r = await discounted(e, `SJ-${name.length}`, "13:00");
      assert.ok(!r.ok && r.code === "offer_changed", `${name}: the claim is refused`);
    }
    assert.equal((await sjClaims(ledger.ns)).length, 0, "no discounted claim exists anywhere");
    // The owner's dashboard at a location with an old copy shows the truth, from the ledger.
    const seen = (await pilotCall(stale1, "GET", "settings")).body as { settings: { emergencyStop: boolean }; pilotLive: boolean; offersLive: boolean; central: { verified: boolean; stopped: boolean; settingsCopyStopped: boolean } };
    assert.deepEqual([seen.settings.emergencyStop, seen.pilotLive, seen.offersLive, seen.central.stopped], [true, false, false, true], "the dashboard shows the stop wherever it is opened");
    assert.equal(seen.central.settingsCopyStopped, false, "and it says this location's own settings copy has not caught up (so the lag can be seen, not guessed)");
    // Switching the pilot on again never lifts the stop.
    const on = (await pilotCall(stale1, "POST", "settings", { enabled: true })).body as { pilotLive: boolean; settings: { emergencyStop: boolean } };
    assert.deepEqual([on.pilotLive, on.settings.emergencyStop], [false, true], "switching the pilot on does not lift the stop");
    assert.equal((await readDiscountStop(env as never))?.stopped, true);

    // Lifting: a location still holding the copy that says "stopped" keeps refusing until its copy catches up
    // (never the other way round), and its dashboard says the lift is on its way rather than raising an alarm.
    const late = envWith(ledger.ns, fakeKv(home.data).kv);
    assert.equal((await readCorridorPilot(late.TRACKING_STORE)).emergencyStop, true);
    const lifted = await pilotCall(env, "POST", "stop", { resume: true });
    assert.equal(lifted.status, 200);
    assert.deepEqual([(stopped.body as { pilotLive: boolean }).pilotLive, (lifted.body as { pilotLive: boolean }).pilotLive, (lifted.body as { offersLive: boolean }).offersLive], [false, true, true], "the answer to the stop says not live; the answer to the lift says live again (the pilot is switched on)");
    assert.deepEqual([(lifted.body as { central: { verified: boolean; stopped: boolean } }).central.verified, (lifted.body as { central: { stopped: boolean } }).central.stopped], [true, false]);
    assert.equal((await decideSmartJourneyCheckout(env as never, { token, receipt: claims, nowMs: NOW.getTime() })).ok, true, "where it was lifted, the offer can be paid again");
    const lateDecision = await decideSmartJourneyCheckout(late as never, { token, receipt: claims, nowMs: NOW.getTime() });
    assert.equal(lateDecision.ok, false, "a location whose copy has not caught up still refuses: a late lift only ever refuses a fare");
    const lateDash = (await pilotCall(late, "GET", "settings")).body as { settings: { emergencyStop: boolean }; pilotLive: boolean; central: { verified: boolean; stopped: boolean; settingsCopyStopped: boolean } };
    assert.deepEqual([lateDash.settings.emergencyStop, lateDash.pilotLive, lateDash.central.verified, lateDash.central.stopped, lateDash.central.settingsCopyStopped], [true, false, true, false, true], "its dashboard shows the stop still on here, and that the ledger has lifted it");
    ok("3. different locations: the moment the stop is stored, a location still holding an out-of-date copy of the settings refuses the offer, shows no new offer and cannot make the claim; the dashboard shows the stop wherever it is opened; switching the pilot on does not lift it; a lift works at once where it is pressed and can only ever be late (still refusing) elsewhere");
  }

  // ── 4. Simultaneous requests from different locations, around and straight after the stop ───
  {
    const { ledger, home, env } = await setUp();
    const locations = [env, envWith(ledger.ns, fakeKv(home.data).kv), envWith(ledger.ns, fakeKv(home.data).kv)];
    // 4a. Requests racing the stop itself. Two customers are already at the payment step. Six more arrive in the
    // same instant as the owner presses stop, and others keep arriving, one after another from each location in
    // turn, while the stop is on its way and after it lands. Each has its own time (08:00 to 22:00), so only the
    // stop can refuse it.
    const racing: Array<Promise<{ ref: string; ok: boolean }>> = [];
    const launch = (i: number) => {
      const ref = `RACE-${i}`;
      racing.push(discounted(locations[i % 3], ref, hhmm(8 * 60 + i * 21), 20).then((r) => ({ ref, ok: r.ok })));
    };
    let sent = 0;
    while (sent < 2) launch(sent++);
    await Promise.all(racing);
    while (sent < 8) launch(sent++);
    // Three more customers at a fourth location with a slow connection pressed Pay BEFORE the stop, but their
    // requests have not reached the claim step yet when it lands.
    const slowLocation = envWith(ledger.ns, slowReads(fakeKv(home.data).kv, 40));
    const slow = [37, 38, 39].map((slot, n) => discounted(slowLocation, `SLOW-${n}`, hhmm(8 * 60 + slot * 21), 20));
    let stopLanded = false;
    const stopCall = pilotCall(env, "POST", "stop", {}).then((r) => {
      stopLanded = true;
      return r;
    });
    let sentAfterLanding = 0;
    while (sent < 37 && sentAfterLanding < 6) {
      if (stopLanded) sentAfterLanding++;
      launch(sent++);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const [stopResult, results, slowResults] = await Promise.all([stopCall, Promise.all(racing), Promise.all(slow)]);
    assert.equal(stopResult.status, 200);
    assert.equal(sentAfterLanding, 6, "the stop landed while requests were still arriving");
    const order = ledger.processed.filter((p) => (p.op === "hold" && p.kind === "smart_journey") || p.op === "discount_stop");
    const stopIndex = order.findIndex((p) => p.op === "discount_stop");
    assert.ok(stopIndex >= 0);
    const beforeStop = order.slice(0, stopIndex);
    const afterStop = order.slice(stopIndex + 1);
    assert.equal(beforeStop.length + afterStop.length, sent + 3, "every request reached the ledger");
    const slowAfter = afterStop.filter((p) => p.key!.startsWith("chk:SLOW-"));
    assert.equal(slowAfter.length, 3, "the three slow requests, sent before the stop, reached the ledger after it");
    assert.ok(slowResults.every((r) => !r.ok && r.code === "offer_changed"), "and were refused: sent before the stop is not enough, the claim must have been made before it");
    assert.ok(beforeStop.length >= 2 && afterStop.length >= 6, `the race is real: ${beforeStop.length} reached the ledger before the stop, ${afterStop.length} after`);
    assert.ok(beforeStop.every((p) => p.ok === true), "every request the ledger handled before the stop was allowed (it was already under way)");
    assert.ok(afterStop.every((p) => p.ok === false && p.code === "discounts_stopped"), "every request the ledger handled after the stop was refused, with no exception");
    assert.equal(results.filter((r) => r.ok).length, beforeStop.length, "customers were told exactly what the ledger decided");
    assert.ok(beforeStop.every((p) => p.key!.startsWith("chk:RACE-")));
    assert.equal((await sjClaims(ledger.ns)).length, beforeStop.length, "and only those earlier claims exist");
    assert.equal(new Set(afterStop.filter((p) => p.key!.startsWith("chk:RACE-")).map((p) => Number(p.key!.split(":")[1].split("-")[1]) % 3)).size, 3, "the refused requests came from all three locations");

    // 4b. Immediately after the stop is confirmed: a burst from all three locations at once.
    const claimsBefore = (await sjClaims(ledger.ns)).length;
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => discounted(locations[i % 3], `BURST-${i}`, hhmm(8 * 60 + i * 21), 20)));
    assert.equal(burst.filter((r) => r.ok).length, 0, "0 of 30 simultaneous discounted checkouts started");
    assert.ok(burst.every((r) => !r.ok && r.code === "offer_changed"), "each customer is told the fare has gone and the normal quote stands");
    assert.equal((await sjClaims(ledger.ns)).length, claimsBefore, "no new discounted claim was made");

    // 4c. In the same moment ordinary bookings carry on, from every location.
    const free = ["00:30", "02:30", "04:30", "06:20", "22:45"];
    const normal = await Promise.all(free.map((t, i) => ordinary(locations[i % 3], `ORD-${i}`, t)));
    assert.deepEqual(normal.map((r) => r.ok), [true, true, true, true, true], "ordinary checkouts start as normal while the stop is on");
    ok(`4. simultaneous requests: racing the stop, the ${beforeStop.length} that reached the ledger first were allowed and all ${afterStop.length} that followed were refused (from four locations, including 3 sent before the stop over a slow connection that had not yet made their claim); immediately after it, 0 of 30 at once from three locations started; ${free.length} of ${free.length} ordinary checkouts at the same moment started as normal`);
  }

  // ── 5. Confirmed bookings stand and payments already under way are honoured ─────────────────
  {
    const { ledger, env } = await setUp();
    // Three discounted customers before the stop: one has only opened the payment page, one's payment is processing, one has paid.
    const refs = ["SJ-OPEN", "SJ-PROC", "SJ-PAID"];
    const times = ["06:00", "08:00", "10:00"];
    for (const [i, ref] of refs.entries()) {
      const r = await discounted(env, ref, times[i]);
      assert.ok(r.ok, ref);
      await attachCheckout(env as never, r, `cs_${ref}`, NOW.getTime() + 30 * 60_000, quiet);
    }
    const lg = reservationLedger(ledger.ns);
    assert.ok((await lg.processing({ idempotencyKey: "chk:SJ-PROC:outbound", paymentReference: "PAY-SJ-PROC" })).ok);
    assert.equal((await confirmPaid(env as never, { booking: booking("SJ-PAID", "10:00"), checkoutReference: "SJ-PAID", paymentReference: "PAY-SJ-PAID" } as never, quiet)).confirmed, 1);
    const before = await sjClaims(ledger.ns);

    assert.equal((await pilotCall(env, "POST", "stop", {})).status, 200);
    const after = await sjClaims(ledger.ns);
    const view = (list: typeof before) => list.filter((r) => r.idempotencyKey !== "chk:SJ-OPEN:outbound").map((r) => [r.idempotencyKey, r.stage, r.startMs, r.endMs, r.paymentReference ?? null]);
    assert.deepEqual(view(after), view(before), "the stop changed nothing about a payment under way or a confirmed booking");
    // The page only opened, never paid: closed by the stop (owner decision, 18 Dec 2026; see check 8).
    assert.equal(after.find((r) => r.idempotencyKey === "chk:SJ-OPEN:outbound")?.stage, "released", "the unpaid discounted page is closed");
    // The customer whose payment was processing: it completes.
    const proc = await confirmPaid(env as never, { booking: booking("SJ-PROC", "08:00"), checkoutReference: "SJ-PROC", paymentReference: "PAY-SJ-PROC" } as never, quiet);
    assert.deepEqual([proc.confirmed, proc.conflicts.length], [1, 0], "a payment that was processing is honoured, with no alert");
    const final = (await sjClaims(ledger.ns)).filter((r) => r.stage !== "released");
    assert.deepEqual(final.map((r) => r.stage), ["confirmed", "confirmed"], "both stand as confirmed Smart Journey bookings");
    assert.ok(final.every((r) => r.live && !r.conflict));
    // And they still stand after the stop is lifted.
    assert.equal((await pilotCall(env, "POST", "stop", { resume: true })).status, 200);
    assert.deepEqual((await sjClaims(ledger.ns)).filter((r) => r.stage !== "released").map((r) => r.stage), ["confirmed", "confirmed"]);
    ok("5. existing customers: a confirmed booking stands and a payment that was processing completes, untouched and unflagged; an unpaid discounted page opened before the stop is closed (check 8); all of it unchanged when the stop is lifted");
  }

  // ── 6. If the stop cannot be verified, no discounted checkout starts ────────────────────────
  {
    const { ledger, home, env, token, claims } = await setUp();
    ledger.setDown(true);
    assert.equal(await readDiscountStop(env as never), null, "the stop cannot be read");
    const d = await decideSmartJourneyCheckout(env as never, { token, receipt: claims, nowMs: NOW.getTime() });
    assert.deepEqual([d.ok, (d as { reason: string }).reason], [false, "stop_unverified"], "ledger unreachable: the discounted checkout is refused");
    const r = await discounted(env, "SJ-DOWN", "13:00");
    assert.equal(r.ok, false, "and the claim cannot be made either");
    const f = await findSmartJourneyOffer(env as never, await receipt("11:15"), deps).catch(() => ({ offer: null, reason: "error" }));
    assert.equal(f.offer, null, "no offer is shown");
    // The owner pressing stop while the ledger is unreachable is told plainly it is NOT confirmed. It is tried
    // three times first, and nothing else is changed.
    const triesBefore = ledger.attempts();
    const failed = await pilotCall(env, "POST", "stop", {});
    assert.equal(failed.status, 503);
    assert.match((failed.body as { error: string }).error, /could NOT be confirmed\. Press it again now\./);
    assert.deepEqual((failed.body as { central: unknown }).central, { verified: false, stopped: null, atMs: null, settingsCopyStopped: false });
    assert.equal(ledger.attempts() - triesBefore, 3, "the stop was tried three times before giving up");
    assert.equal((await readCorridorPilot(home.kv)).emergencyStop, false, "nothing else is changed by a stop that was not stored");
    const dash = (await pilotCall(env, "GET", "settings")).body as { pilotLive: boolean; offersLive: boolean; central: { verified: boolean } };
    assert.deepEqual([dash.pilotLive, dash.offersLive, dash.central.verified], [false, false, false], "a stop that cannot be read counts as on");
    // A short hiccup does not cost the owner the stop: it is stored on the next try.
    ledger.setDown(false);
    ledger.failNextCalls(2);
    const hiccup = await pilotCall(env, "POST", "stop", {});
    assert.equal(hiccup.status, 200, "two failed tries, then stored");
    assert.deepEqual([(hiccup.body as { central: { verified: boolean; stopped: boolean } }).central.verified, (hiccup.body as { central: { stopped: boolean } }).central.stopped], [true, true]);
    assert.equal((await readCorridorPilot(home.kv)).emergencyStop, true);
    // A lift that cannot be stored lifts nothing.
    ledger.setDown(true);
    const lift = await pilotCall(env, "POST", "stop", { resume: true });
    assert.equal(lift.status, 503);
    assert.match((lift.body as { error: string }).error, /still on/);
    assert.equal((await readCorridorPilot(home.kv)).emergencyStop, true, "nothing is lifted");
    ledger.setDown(false);
    assert.equal((await readDiscountStop(env as never))?.stopped, true, "and the ledger still holds the stop");

    // No ledger configured at all, or reservations not enforced: a discounted checkout is refused, never waved through.
    const noLedger = envWith(undefined, fakeKv(home.data).kv);
    await noLedger.TRACKING_STORE.put(PILOT_KEY, JSON.stringify({ enabled: true }));
    const d2 = await decideSmartJourneyCheckout(noLedger as never, { token, receipt: claims, nowMs: NOW.getTime() });
    assert.equal(d2.ok, false);
    for (const mode of ["shadow", "off"]) {
      const fresh = fakeLedger();
      const e = envWith(fresh.ns, fakeKv().kv, mode);
      const x = await discounted(e, `SJ-${mode}`, "13:00");
      assert.ok(!x.ok && x.code === "offer_changed", `${mode}: a discounted checkout never passes without its claim`);
      assert.equal((await sjClaims(fresh.ns)).length, 0);
      // Ordinary bookings behave exactly as before in these modes: never stopped.
      assert.equal((await ordinary(e, `BK-${mode}`, "13:00")).ok, true, `${mode}: ordinary checkouts unchanged`);
    }
    // Watch-only with the ledger unreachable: ordinary checkouts still go through (unchanged), discounted ones never.
    const brokenShadow = fakeLedger();
    brokenShadow.setDown(true);
    const es = envWith(brokenShadow.ns, fakeKv().kv, "shadow");
    assert.equal((await ordinary(es, "BK-DOWN", "13:00")).ok, true, "watch-only never stops an ordinary booking");
    assert.equal((await discounted(es, "SJ-DOWN-2", "13:00")).ok, false);
    ok("6. cannot verify: with the ledger unreachable the discounted checkout is refused, no offer is shown, the owner pressing stop is told it is NOT confirmed after three tries (nothing else changes), the dashboard counts an unreadable stop as on, a short hiccup is retried and the stop stored, and a lift that cannot be stored lifts nothing; without enforced reservations a discounted checkout is always refused; ordinary checkouts behave as before");
  }

  // ── 7. Ordinary quotes and payments are unaffected by the stop ──────────────────────────────
  {
    const { ledger, env } = await setUp();
    // The same ordinary booking flow with the stop off and on: identical outcomes.
    const flow = async (tag: string) => {
      const r = await ordinary(env, `ORD-${tag}`, tag === "off" ? "15:00" : "17:00");
      assert.ok(r.ok);
      await attachCheckout(env as never, r, `cs_ord_${tag}`, NOW.getTime() + 30 * 60_000, quiet);
      const c = await confirmPaid(env as never, { booking: booking(`ORD-${tag}`, tag === "off" ? "15:00" : "17:00"), checkoutReference: `ORD-${tag}`, paymentReference: `PAY-ORD-${tag}` } as never, quiet);
      return { ok: r.ok, payableMinutes: r.ok ? r.payableMinutes : null, keys: r.ok ? r.keys.length : 0, confirmed: c.confirmed, late: c.late, conflicts: c.conflicts.length };
    };
    const off = await flow("off");
    assert.equal((await pilotCall(env, "POST", "stop", {})).status, 200);
    const on = await flow("on");
    assert.deepEqual(on, off, "an ordinary checkout and payment are identical with the stop on");
    // An ordinary time already taken is still refused for that reason, and only that reason.
    const clash = await ordinary(env, "ORD-CLASH", "17:10");
    assert.ok(!clash.ok && clash.code === "time_taken");
    // The offer lookup answers "no offer" (never an error), so the quote page simply shows the normal quote.
    const f = await findSmartJourneyOffer(env as never, await receipt("11:15"), deps);
    assert.deepEqual([f.offer, f.reason], [null, "pilot_stopped"]);
    assert.equal((await reservationLedger(ledger.ns).list(0, at("23:59"))).reservations.filter((r) => r.kind === "booking" && r.stage === "confirmed").length, 2);

    // In the code: the normal quote never consults the stop; the discounted page is created only after the claim.
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    const reserveAt = index.indexOf("await reserveForCheckout(env as never, reservationRequest!)");
    const refuseAt = index.indexOf("if (reservation && !reservation.ok) {", reserveAt);
    const pageAt = index.indexOf("createStripeCheckoutSession({", reserveAt);
    assert.ok(reserveAt > 0 && refuseAt > reserveAt && pageAt > refuseAt, "the claim is made, and a refusal returned, before any payment page is created");
    assert.ok(index.indexOf("await decideSmartJourneyCheckout(env as never") < reserveAt, "the Smart Journey decision (which reads the central stop) comes first");
    assert.equal((index.match(/decideSmartJourneyCheckout\(/g) ?? []).length, 1, "there is exactly one way to start a discounted checkout");
    for (const file of ["workers/addresses/src/quote-receipt.ts", "shared/booking-occupancy.ts"]) {
      assert.ok(!/discountStop|readDiscountStop|discounts_stopped/.test(readFileSync(file, "utf8")), `${file} does not know about the stop`);
    }
    const offers = readFileSync("workers/addresses/src/smart-journey-offers.ts", "utf8");
    assert.match(offers, /const central = await readDiscountStop\(/);
    assert.match(offers, /if \(!central\) return gone\("stop_unverified"\)/, "unverifiable: refused");
    assert.match(offers, /if \(listed\.discountStop\) return \{ offer: null, reason: "pilot_stopped" \}/, "the offer lookup follows the ledger");
    const rules = readFileSync("shared/booking-reservations.ts", "utf8");
    assert.match(rules, /if \(kind === "smart_journey" && state\.discountStop\)/, "only discounted claims are refused by the stop");
    assert.equal(readFileSync("workers/addresses/shared/booking-reservations.ts", "utf8"), rules, "the Worker runs the same rules");
    ok("7. ordinary quotes and payments: an ordinary checkout and its payment are identical with the stop on and off; the offer lookup answers 'no offer' so the normal quote is shown; the claim (where the stop is decided) always comes before any payment page; only discounted claims can be refused by the stop");
  }

  // ── 8. The stop closes unpaid discounted pages; payments being made are honoured ─────────────
  {
    const ledger = fakeLedger();
    const home = fakeKv();
    const env = envWith(ledger.ns, home.kv);
    const statuses: Record<string, "open" | "complete" | "expired"> = {};
    const expired: string[] = [];
    setDiscountPageOpsForTests({
      status: async (id) => statuses[id] ?? null,
      expire: async (id) => {
        if (statuses[id] !== "open") throw new Error("not open");
        statuses[id] = "expired";
        expired.push(id);
      },
    });
    const page = async (ref: string, time: string, kind: "sj" | "ord", status: "open" | "complete") => {
      const r = kind === "sj" ? await discounted(env, ref, time) : await ordinary(env, ref, time);
      assert.ok(r.ok, ref);
      statuses[`cs_test_${ref}`] = status;
      assert.equal(await attachCheckout(env as never, r, `cs_test_${ref}`, NOW.getTime() + 30 * 60_000, quiet), true);
      return r;
    };
    await page("SJ-OPEN-1", "06:00", "sj", "open");
    await page("SJ-OPEN-2", "07:00", "sj", "open");
    await page("SJ-PAYING", "08:00", "sj", "complete"); // the customer pressed Pay a moment before the stop
    const noPage = await discounted(env, "SJ-NOPAGE", "09:00"); // its page not made yet
    assert.ok(noPage.ok);
    await page("SJ-CONF", "10:00", "sj", "complete");
    await confirmPaid(env as never, { booking: booking("SJ-CONF", "10:00"), checkoutReference: "SJ-CONF", paymentReference: "PAY-SJ-CONF" } as never, quiet);
    await page("ORD-OPEN", "12:00", "ord", "open");
    await confirmPaid(env as never, { booking: booking("ORD-PAID", "14:00"), checkoutReference: "ORD-PAID", paymentReference: "PAY-ORD-PAID" } as never, quiet);

    const res = await pilotCall(env, "POST", "stop", {});
    assert.equal(res.status, 200);
    const body = res.body as { unpaidDiscountedPages?: { checked: boolean; closed: number; beingPaid: number; notClosed: number } };
    assert.deepEqual(body.unpaidDiscountedPages, { checked: true, closed: 3, beingPaid: 1, notClosed: 0 }, "two open pages and one page-less hold closed; the one being paid honoured");
    assert.deepEqual(expired.sort(), ["cs_test_SJ-OPEN-1", "cs_test_SJ-OPEN-2"], "only unpaid discounted pages are closed at Stripe");
    const all = (await reservationLedger(ledger.ns).list(0, at("23:59") + 86_400_000)).reservations;
    const stageOf = (key: string) => all.find((r) => r.idempotencyKey === `chk:${key}:outbound`)?.stage;
    assert.equal(stageOf("SJ-OPEN-1"), "released");
    assert.equal(stageOf("SJ-OPEN-2"), "released");
    assert.equal(stageOf("SJ-NOPAGE"), "released");
    assert.equal(stageOf("SJ-PAYING"), "held", "a payment under way keeps its time");
    assert.equal(stageOf("SJ-CONF"), "confirmed", "a confirmed discounted booking is untouched");
    assert.equal(stageOf("ORD-OPEN"), "held", "an ordinary unpaid page is untouched");
    assert.equal(statuses["cs_test_ORD-OPEN"], "open");
    assert.equal(all.filter((r) => r.paymentReference === "PAY-ORD-PAID" && r.stage === "confirmed").length, 1, "an ordinary booking is untouched");
    // The payment that was under way completes: honoured and confirmed.
    const late = await confirmPaid(env as never, { booking: booking("SJ-PAYING", "08:00"), checkoutReference: "SJ-PAYING", paymentReference: "PAY-SJ-PAYING" } as never, quiet);
    assert.equal(late.confirmed, 1, "a payment completed during the stop is honoured");
    // A discounted page made in the instant the stop closed its hold can no longer be attached: the checkout
    // route then closes that page at once (index.ts), so it can never be paid.
    const racing = await discounted(env, "SJ-RACE", "16:00");
    assert.equal(racing.ok, false, "a new discounted hold after the stop is refused");
    const { env: env2, ledger: l2 } = (() => { const lg = fakeLedger(); return { env: envWith(lg.ns, fakeKv().kv), ledger: lg }; })();
    const before = await discounted(env2, "SJ-MID", "06:00");
    assert.ok(before.ok);
    assert.equal((await pilotCall(env2, "POST", "stop", {})).status, 200);
    assert.equal(await attachCheckout(env2 as never, before, "cs_test_SJ-MID", NOW.getTime() + 30 * 60_000, quiet), false, "the page made after its hold was released is reported, so it is closed");
    void l2;
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    // Since #1246 the same route closes any page whose hold was released while it was made; a discounted page in any mode.
    assert.match(index, /if \(!pageHeld && reservation\?\.ok && \(reservation\.mode === "enforce" \|\| smartJourneyCheckout\)\) \{[\s\S]{0,400}expireStripeCheckoutSession\(checkout\.checkoutId\)/, "the checkout route closes such a page at once");
    // Lifting closes nothing.
    const lift = await pilotCall(env, "POST", "stop", { resume: true });
    assert.equal((lift.body as { unpaidDiscountedPages?: unknown }).unpaidDiscountedPages, undefined);
    setDiscountPageOpsForTests(undefined);
    ok("8. the stop closes every unpaid discounted payment page (2 open pages closed at Stripe, 1 hold without a page released) and reports it; a payment being made at that moment is honoured and confirmed; confirmed discounted bookings, ordinary pages and ordinary bookings are untouched; a page made in the instant its hold was released is closed by the checkout route; lifting closes nothing");
  }

  console.log(`\n${passed} emergency stop checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
