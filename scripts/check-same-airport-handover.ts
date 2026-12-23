/**
 * Same-airport gap (owner, 23 Dec 2026): a job that ends at the airport the next customer lands at needs ONE gap, 15 minutes
 * from drop-off to landing, in the availability check, the reservation ledger, Smart Journey and onward fares alike, and
 * genuine clashes are still refused. The real engine, ledger and settings handler; fictional bookings; no network.
 *   npx tsx scripts/check-same-airport-handover.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { attachCheckout, bookingChanged, confirmPaid, recordMissingHandovers, reserveAmendment, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { enforceCustomerSmartAvailabilityGate, handleOwnerSaveSmartOps } from "../workers/addresses/src/smart-ops-handlers";
import { getSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { decideHold, decideConfirm, emptyLedger, isLive, overlaps, handsOverAtSameAirport, type LedgerState } from "../shared/booking-reservations";
import { handoverAirport, normalizeSameAirportGap } from "../shared/same-airport-handover";
import { evaluateSmartAvailability, type SmartOccupiedJob } from "../shared/smart-conflict";
import { DEFAULT_SMART_OPS_CONFIG, normalizeSmartOpsConfig } from "../shared/smart-ops-config";
import { buildSmartJourneyDiary } from "../shared/smart-journey-diary";
import { DEFAULT_SMART_JOURNEY_SETTINGS } from "../shared/smart-journey-core";
import { matchSmartJourneyEnquiry } from "../shared/smart-journey-match";
import { matchOnwardJourney } from "../shared/smart-journey-onward";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

function fakeNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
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
  return {
    ns: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
    } as unknown as DurableObjectNamespace,
    storage,
  };
}

function fakeKv() {
  const data = new Map<string, string>();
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


const P = {
  newcastle: { label: "Fictional House, Main Street, Newcastle BT33 0AD, UK", lat: 54.21, lng: -5.89 },
  bfs: { label: "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK", lat: 54.6575, lng: -6.2158 },
  bhd: { label: "George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH, UK", lat: 54.6181, lng: -5.8725 },
  dub: { label: "Dublin Airport, Co. Dublin, Ireland", lat: 53.4264, lng: -6.2499 },
  dublin: { label: "Fictional Hotel, O'Connell Street, Dublin 1, Ireland", lat: 53.35, lng: -6.26 },
  antrim: { label: "Fictional House, Ballyrobin Road, Antrim BT41 4TF, UK", lat: 54.67, lng: -6.2 },
};
type Place = (typeof P)["bfs"];
const SALOON = "Standard Saloon (1–4 passengers)";
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 20 * 86_400_000));
const NOW = new Date();
const airportOf = (p: Place) => handoverAirport(p.label);
const trip = (from: Place, to: Place, tripTime: string, minutes: number, over: Record<string, unknown> = {}) => ({
  pickupLabel: from.label, dropoffLabel: to.label, tripDate: DAY, tripTime, returnJourney: false, vehicle: SALOON,
  airportCode: airportOf(from) ?? airportOf(to), isFromAirport: airportOf(from) !== null, routeDurationMinutes: minutes,
  pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng, ...over,
});
/** Colin's day: Newcastle 14:45, 55 minutes, dropped off at Belfast International at 15:40. */
const JOB = trip(P.newcastle, P.bfs, "14:45", 55);
const job = (t: ReturnType<typeof trip>, id = "FICTIONAL-JOB"): SmartOccupiedJob => ({
  id, pickupLabel: t.pickupLabel, dropoffLabel: t.dropoffLabel, pickup: { lat: t.pickupLat, lng: t.pickupLng }, dropoff: { lat: t.dropoffLat, lng: t.dropoffLng },
  tripDate: t.tripDate, tripTime: t.tripTime, durationMinutes: t.routeDurationMinutes, routeDurationMinutes: t.routeDurationMinutes, airportCode: t.airportCode, isFromAirport: t.isFromAirport, vehicle: SALOON, resource: "owner",
});
const config = normalizeSmartOpsConfig(structuredClone(DEFAULT_SMART_OPS_CONFIG));
const free = (t: ReturnType<typeof trip>, jobs: SmartOccupiedJob[] = [job(JOB)], c = config) =>
  evaluateSmartAvailability({
    requested: { ...t, pickup: { lat: t.pickupLat, lng: t.pickupLng }, dropoff: { lat: t.dropoffLat, lng: t.dropoffLng }, durationMinutes: t.routeDurationMinutes } as never,
    occupied: jobs, config: c, searchAlternatives: false, now: NOW,
  }).available;

async function world() {
  const { ns, storage } = fakeNamespace();
  const { kv, data } = fakeKv();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, OWNER_ACCESS_KEY: "handover-owner" } as never;
  const state = await getSmartOpsState(kv);
  await saveSmartOpsState(kv, { ...state, config: { ...state.config, bookingClash: { maxAtSameTime: 1, whenFull: "block" } } });
  const record = (ref: string, t: ReturnType<typeof trip>, over = {}) => ({ ...t, paymentReference: ref, checkoutId: `cs_${ref}`, amount: 60, currency: "GBP", status: "confirmed", createdAt: NOW.toISOString(), customerName: "Fictional Customer", customerEmail: "customer@example.test", ...over });
  const pay = async (ref: string, t: ReturnType<typeof trip>) => {
    await savePaidBookingRecord(kv as never, record(ref, t) as never);
    return confirmPaid(env, { booking: t as never, checkoutReference: "", paymentReference: ref });
  };
  let n = 0;
  const checkout = (t: ReturnType<typeof trip>, more = {}) => reserveForCheckout(env, { booking: t as never, reference: `chk-${++n}`, channel: "test", ...more }, () => undefined);
  const ledger = reservationLedger(ns);
  const live = async () => (await ledger.list(0, 9e15)).reservations.filter((r) => r.live);
  const gate = (booking: ReturnType<typeof trip>) => enforceCustomerSmartAvailabilityGate({ store: kv, booking: booking as never, now: NOW, nextTimeFrom: env });
  const setGap = (minutes: number) => handleOwnerSaveSmartOps(new Request("https://w.invalid/owner/smart-ops", { method: "POST", headers: { "X-Owner-Key": "handover-owner" } }), env, { action: "save_config", config: { buffers: { sameAirportGapMinutes: minutes } } }) as Promise<{ ok?: boolean; error?: string; status?: number }>;
  return { env, kv, data, storage, record, pay, checkout, ledger, live, gate, setGap };
}

async function main() {
  // ── What counts as the airport ─────────────────────────────────────────────────────────
  {
    for (const [label, code] of [
      [P.bfs.label, "BFS"], ["Belfast International", "BFS"], [P.bhd.label, "BHD"], [P.dub.label, "DUB"], ["City of Derry Airport, Airport Road, Eglinton BT47 3GY, UK", "LDY"], ["Dublin Airport Terminal 2", "DUB"],
      ["Airport Road West, Belfast", null], ["Fictional Hotel, Belfast International Airport", null], ["Dublin Airport Business Park", null], ["4 Fictional Lane, Aldergrove, Crumlin", null], ["Rose Cottage, Airport Road, Aldergrove, Crumlin", null], ["Fictional Flats, Dublin Airport Road, Swords", null], ["Fictional Lodge Dublin Airport, Stockhole Lane", null], ["Fictional Blu, Dublin Airport", null], ["Terminal 1, Dublin Airport, Co. Dublin", "DUB"], ["Belfast International Airport (BFS)", "BFS"], ["Dublin", null], ["Belfast", null], ["", null],
    ] as const) assert.equal(handoverAirport(label), code, label);
    assert.equal(normalizeSameAirportGap(undefined), 15);
    assert.equal(normalizeSameAirportGap(0), 15, "never no gap at all");
    assert.equal(normalizeSameAirportGap("15"), 15);
    assert.equal(normalizeSameAirportGap(30), 30);
    ok("only the airport itself counts (not hotels, business parks or roads near it), and the gap is never missing or zero");
  }

  // ── The availability check ─────────────────────────────────────────────────────────────
  {
    assert.equal(free(trip(P.bfs, P.dublin, "16:00", 120)), true, "today's customer: lands 16:00, to Dublin");
    assert.equal(free(trip(P.bfs, P.dublin, "15:55", 120)), true, "exactly 15 minutes after the drop-off");
    assert.equal(free(trip(P.bfs, P.dublin, "15:54", 120)), false, "14 minutes");
    assert.equal(free(trip(P.bfs, P.dublin, "15:30", 120)), false, "lands before the drop-off");
    assert.equal(free(trip(P.bfs, P.dublin, "14:45", 120)), false, "the same time");
    assert.equal(free(trip(P.bfs, P.dublin, "13:00", 120)), false, "still in Dublin when he should be in Newcastle");
    ok("Newcastle job ending 15:40 at Belfast International: landings from 15:55 are free, 15:54 and earlier are refused");

    assert.equal(free(trip(P.bhd, P.dublin, "16:00", 110)), false, "a different airport");
    assert.equal(free(trip(P.antrim, P.dublin, "16:00", 110)), false, "a house near the airport");
    assert.equal(free(trip(P.bfs, P.antrim, "16:55", 20), [job(trip(P.newcastle, P.antrim, "14:45", 55))]), free(trip(P.bfs, P.antrim, "16:55", 20), [job(trip(P.newcastle, P.antrim, "14:45", 55))], normalizeSmartOpsConfig({ ...config, buffers: { ...config.buffers, sameAirportGapMinutes: 60 } })), "the setting changes nothing elsewhere");
    ok("a different airport, or a house beside the airport, keeps every usual buffer");

    // The new job comes first and ends where an existing customer lands.
    const lands1600 = [job(trip(P.bfs, P.dublin, "16:00", 120))];
    assert.equal(free(trip(P.newcastle, P.bfs, "14:50", 55), lands1600), true, "dropped off 15:45");
    assert.equal(free(trip(P.newcastle, P.bfs, "14:51", 55), lands1600), false, "dropped off 15:46");
    ok("the same gap when the new job is the one that ends at the airport");

    // Landing is not collection: a job that starts with a landing is only over after the full wait and the drive.
    const collection = [job(trip(P.bfs, P.dub, "10:00", 120))];
    assert.equal(free(trip(P.dub, P.bfs, "13:15", 120), collection), true, "10:00 landing + 60 waiting + 120 drive + 15");
    assert.equal(free(trip(P.dub, P.bfs, "13:14", 120), collection), false);
    assert.equal(free(trip(P.dub, P.bfs, "12:20", 120), collection), false, "not from the landing time plus the drive");
    ok("an airport collection before it counts its full 60 minutes' waiting (late flights, bags) before the drive");

    const between = [job(JOB, "A"), job(trip(P.antrim, P.newcastle, "18:00", 60), "B")];
    assert.equal(free(trip(P.bfs, P.dublin, "16:00", 120), between), false, "would still be in Dublin for the 18:00 job");
    assert.equal(free(trip(P.bfs, P.dublin, "16:00", 120), [job(JOB, "A"), job(trip(P.newcastle, P.antrim, "15:30", 60), "C")]), false, "another job running at the time");
    const unknown = { ...job(JOB), pickup: null, pickupLabel: "Somewhere", durationMinutes: 0, routeDurationMinutes: undefined };
    assert.equal(free(trip(P.bfs, P.dublin, "16:00", 120), [unknown]), false, "a job whose length isn't known keeps the usual buffers");
    ok("genuine clashes with other jobs, and jobs of unknown length, are still refused");
  }

  // ── The reservation ledger, as every checkout uses it ──────────────────────────────────
  {
    const w = await world();
    await w.pay("pi_test_job", JOB);
    assert.equal((await w.gate(trip(P.bfs, P.dublin, "16:00", 120))).blocked, false);
    const early = await w.checkout(trip(P.bfs, P.dublin, "15:54", 120));
    assert.ok(!early.ok && early.code === "time_taken");
    for (const other of [trip(P.bhd, P.dublin, "16:00", 110), trip(P.antrim, P.dublin, "16:00", 110), trip(P.bfs, P.dublin, "15:00", 120)]) {
      const r = await w.checkout(other);
      assert.ok(!r.ok && r.code === "time_taken", other.pickupLabel);
    }
    // Several customers at once for the same landing.
    const rush = await Promise.all(Array.from({ length: 6 }, (_, i) => w.checkout(trip(P.bfs, P.dublin, i % 2 ? "16:00" : "16:05", 120))));
    const won = rush.filter((r) => r.ok);
    assert.equal(won.length, 1, "exactly one customer gets it");
    assert.ok(rush.every((r) => r.ok || r.code === "time_taken"));
    await attachCheckout(w.env, won[0], "cs_test_page", Date.now() + 30 * 60_000);
    const winner = (await w.live()).find((r) => r.checkoutId === "cs_test_page")!;
    const paid = (await w.ledger.confirm({ idempotencyKey: winner.idempotencyKey, paymentReference: "pi_test_dublin", fallback: { idempotencyKey: "paid:x", kind: "booking", driver: winner.driver, vehicle: winner.vehicle, startMs: winner.startMs, endMs: winner.endMs, handover: winner.handover } })) as { ok: boolean; outcome: string; ownerAlert: boolean; openPagesToClose?: unknown };
    assert.equal(paid.outcome, "confirmed");
    assert.equal(paid.ownerAlert, false, "no false clash alert");
    assert.equal(paid.openPagesToClose, undefined);
    const after = await w.checkout(trip(P.bfs, P.dublin, "17:00", 120));
    assert.ok(!after.ok, "he is on the road to Dublin");
    assert.equal((await w.live()).filter((r) => r.conflict).length, 0);
    ok("checkout: 16:00 landing accepted beside the Newcastle job; of six customers at once exactly one gets it; paid with no false alert; 15:54, other airports and overlaps refused");
  }

  // ── Other drivers and cars ─────────────────────────────────────────────────────────────
  {
    const w = await world();
    await w.pay("pi_test_job", JOB);
    const seven = await w.checkout(trip(P.bfs, P.dublin, "16:00", 120, { vehicle: "Minibus (up to 7 passengers)" }));
    assert.ok(!seven.ok, "the same driver in a different vehicle would have to change cars");
    ok("a different vehicle keeps the usual margins");
  }

  // ── A Smart Journey reserves its drives too: only margins are shared (independent review, 23 Dec 2026) ──
  {
    const at = (t: string) => Date.parse(`${DAY}T${t}:00Z`) - (new Date(`${DAY}T12:00:00Z`).toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit" }) === "13" ? 3_600_000 : 0);
    const sj = async (startMs: number, endMs: number, handover: { from: "BFS" | null; to: "BFS" | null; pickupMs: number; endsByMs: number }) => {
      const w = await world();
      const r = await w.ledger.hold({ idempotencyKey: "sj", kind: "smart_journey", driver: "owner", vehicle: "owner-car", startMs, endMs, holdMs: 3_600_000, opportunityId: "o", sourceRefs: ["s"], handover });
      assert.ok(r.ok);
      return w;
    };
    // Empty drive Dublin to Belfast International from 13:00, landing 15:15.
    const before = await sj(at("13:00"), at("17:30"), { from: "BFS", to: null, pickupMs: at("15:15"), endsByMs: at("17:00") });
    assert.ok(!(await before.checkout(trip(P.newcastle, P.bfs, "13:45", 55))).ok, "he is still driving up from Dublin");
    // Ride ends at Belfast International 11:00, then a drive on until 14:00.
    const after = await sj(at("09:30"), at("14:30"), { from: null, to: "BFS", pickupMs: at("10:00"), endsByMs: at("11:00") });
    assert.ok(!(await after.checkout(trip(P.bfs, P.antrim, "11:15", 20))).ok, "the drive after it is reserved");
    // The ride alone, margins only: shared as for any booking.
    const alone = await sj(at("09:30"), at("11:30"), { from: null, to: "BFS", pickupMs: at("10:00"), endsByMs: at("11:00") });
    assert.ok((await alone.checkout(trip(P.bfs, P.antrim, "11:15", 20))).ok);
    // An entry whose time was changed without its journey (an older version of the site): its time wins.
    const stale = await sj(at("14:15"), at("18:30"), { from: null, to: "BFS", pickupMs: at("14:45"), endsByMs: at("15:40") });
    assert.ok(!(await stale.checkout(trip(P.bfs, P.dublin, "16:00", 120))).ok);
    ok("the empty drives a Smart Journey reserves are never given away, nor any time beyond the recorded journey");
  }

  // ── Bookings made before this rule ─────────────────────────────────────────────────────
  {
    const w = await world();
    await w.pay("pi_test_job", JOB);
    for (const [k, v] of w.storage) if (k.startsWith("r:")) { const { handover: _h, sameAirportGapMinutes: _g, ...old } = v as Record<string, unknown>; w.storage.set(k, old); }
    const before = (await w.live())[0]!;
    assert.equal(before.handover, undefined);
    const strict = await w.checkout(trip(P.bfs, P.dublin, "16:00", 120));
    assert.ok(!strict.ok, "full margins until its journey is recorded");
    const saved = new Map(w.data);
    w.data.clear();
    assert.equal(await recordMissingHandovers(w.env, Date.now(), () => undefined), 0, "booking unreadable: nothing is written");
    for (const [k, v] of saved) w.data.set(k, v);
    assert.equal(await recordMissingHandovers(w.env, Date.now(), () => undefined), 1, "and it is looked at again");
    assert.equal(await recordMissingHandovers(w.env, Date.now(), () => undefined), 0, "once only");
    const now = (await w.live())[0]!;
    assert.deepEqual([now.id, now.stage, now.startMs, now.endMs, now.paymentReference, now.driver, now.vehicle], [before.id, before.stage, before.startMs, before.endMs, before.paymentReference, before.driver, before.vehicle], "nothing else about it changes");
    assert.ok((await w.checkout(trip(P.bfs, P.dublin, "16:00", 120))).ok);
    ok("an existing paid booking keeps its reservation exactly; its airports are filled in once, and only then does the short gap apply");
  }

  // ── The drop-off moves off the airport ─────────────────────────────────────────────────
  {
    const w = await world();
    await w.pay("pi_test_job", JOB);
    await w.pay("pi_test_dublin", trip(P.bfs, P.dublin, "16:00", 120));
    const previous = w.record("pi_test_job", JOB);
    const moved = w.record("pi_test_job", trip(P.newcastle, P.antrim, "14:45", 55));
    const asked = await reserveAmendment(w.env, previous as never, moved as never, {}, () => undefined);
    assert.ok(!asked.ok && asked.code === "time_taken", "a customer can't move the drop-off away: he couldn't be back for the landing");
    const owner = await bookingChanged(w.env, previous as never, moved as never, () => undefined);
    assert.equal(owner.clashes.length, 1, "the owner's own change is accepted and flagged to him");
    const same = await reserveAmendment(w.env, previous as never, w.record("pi_test_job", { ...JOB, dropoffLabel: "Belfast International Airport (BFS)" }) as never, {}, () => undefined);
    assert.ok(same.ok, "the same airport written another way is no change");
    ok("moving the first job's drop-off away from the airport is refused to a customer and flagged to the owner, even at the same time and length");
  }

  // ── The owner's setting ────────────────────────────────────────────────────────────────
  {
    const w = await world();
    await w.pay("pi_test_job", JOB);
    await w.pay("pi_test_dublin", trip(P.bfs, P.dublin, "16:00", 120));
    assert.equal((await w.live()).filter((r) => r.conflict).length, 0);
    assert.equal((await w.setGap(30)).ok, true);
    assert.equal((await getSmartOpsState(w.kv)).config.buffers.sameAirportGapMinutes, 30);
    assert.equal((await getSmartOpsState(w.kv)).config.buffers.longDistanceBufferMinutes, 45, "the other buffers are kept");
    assert.equal((await w.ledger.sameAirportGap()).minutes, 30, "both protections use it");
    const again = await confirmPaid(w.env, { booking: trip(P.bfs, P.dublin, "16:00", 120) as never, checkoutReference: "", paymentReference: "pi_test_dublin" });
    assert.deepEqual(again.conflicts, [], "a pair accepted at 15 minutes isn't turned into a clash");

    const v = await world();
    await v.pay("pi_test_job", JOB);
    await v.setGap(30);
    assert.equal((await v.gate(trip(P.bfs, P.dublin, "16:00", 120))).blocked, true);
    assert.ok(!(await v.checkout(trip(P.bfs, P.dublin, "16:00", 120))).ok);
    assert.equal((await v.gate(trip(P.bfs, P.dublin, "16:10", 120))).blocked, false);
    assert.ok((await v.checkout(trip(P.bfs, P.dublin, "16:10", 120))).ok);
    ok("changed to 30 minutes on the dashboard: 16:00 refused and 16:10 accepted by both protections; earlier bookings untouched");

    const down = await world();
    const broken = { ...(down.env as object), BOOKING_RESERVATIONS: { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("down"); } }) } };
    const r = (await handleOwnerSaveSmartOps(new Request("https://w.invalid/", { method: "POST", headers: { "X-Owner-Key": "handover-owner" } }), broken as never, { action: "save_config", config: { buffers: { sameAirportGapMinutes: 45 } } })) as { error?: string; status?: number };
    assert.equal(r.status, 503);
    assert.equal((await getSmartOpsState(down.kv)).config.buffers.sameAirportGapMinutes, 15, "nothing half-saved");
    assert.equal((await down.setGap(7)).status, 400, "only the listed gaps");
    await down.pay("pi_test_job", JOB);
    const g = await enforceCustomerSmartAvailabilityGate({ store: down.kv, booking: trip(P.bfs, P.dublin, "15:30", 120) as never, now: NOW, nextTimeFrom: broken });
    assert.ok(g.blocked && !g.nextAvailableTime, "reservations unreachable: still refused, with no time promised");
    ok("if the reservations can't be reached the setting isn't saved at all, so the two never disagree");
  }

  // ── The next available time ────────────────────────────────────────────────────────────
  {
    const w = await world();
    await w.pay("pi_test_job", JOB);
    const first = await w.gate(trip(P.bfs, P.dublin, "15:30", 120));
    assert.equal(first.blocked, true);
    assert.equal(first.nextAvailableTime?.tripTime, "15:55");
    assert.ok((await w.checkout(trip(P.bfs, P.dublin, "15:55", 120))).ok, "the time named really can be booked");
    const second = await w.gate(trip(P.bfs, P.dublin, "15:30", 120));
    assert.ok(second.nextAvailableTime && second.nextAvailableTime.tripTime > "18:00", `an open payment page is respected: ${second.nextAvailableTime?.tripTime}`);
    ok(`next available: 15:55, bookable at checkout; with someone paying for that, ${second.nextAvailableTime!.tripTime}`);

    const r = await world();
    await r.pay("pi_test_job", JOB);
    const withReturn = (out: string, back: string) => trip(P.antrim, P.bfs, out, 20, { returnJourney: true, returnDate: DAY, returnTime: back });
    const blocked = await r.gate(withReturn("08:00", "15:30"));
    assert.equal(blocked.blockedLeg, "return");
    assert.equal(blocked.nextAvailableTime?.tripTime, "15:55");
    assert.equal((await r.gate(withReturn("08:00", "15:55"))).blocked, false);
    const outward = await r.gate(trip(P.bfs, P.antrim, "15:30", 20, { returnJourney: true, returnDate: DAY, returnTime: "15:50" }));
    assert.equal(outward.blockedLeg, "outbound");
    assert.equal(outward.nextAvailableTime ?? null, null, "never a time after the journey back");
    ok("a return booking: the journey that can't be done is named, with a time the whole booking fits");
  }

  // ── Smart Journey and onward fares ─────────────────────────────────────────────────────
  {
    const settings = DEFAULT_SMART_JOURNEY_SETTINGS;
    const near = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => Math.abs(a.lat - b.lat) + Math.abs(a.lng - b.lng);
    const routes = async (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => ({ miles: Math.round(near(a, b) * 60), minutes: Math.round(near(a, b) * 75), source: "road" as const });
    const place = (p: Place) => ({ label: p.label, point: { lat: p.lat, lng: p.lng }, airportCode: airportOf(p), area: p === P.dub || p === P.dublin ? ("ROI" as const) : ("NI" as const) });
    const commitment = (id: string, from: Place, to: Place, time: string, minutes: number) => ({ id, kind: "website_booking" as const, date: DAY, time, from: place(from), to: place(to), drivingMinutes: minutes, status: "confirmed" as const, assignment: { status: "owner" as const }, airport: airportOf(from) ? { code: airportOf(from)!, role: "collection" as const } : airportOf(to) ? { code: airportOf(to)!, role: "dropoff" as const } : null });
    const diary = await buildSmartJourneyDiary({ commitments: [commitment("A", P.newcastle, P.bfs, "14:45", 55)], base: { lat: 54.68, lng: -5.95 }, settings, routes });
    const enquiry = (time: string) => ({ from: place(P.bfs), to: place(P.newcastle), date: DAY, time, type: "airport_collection" as const });
    const onward = (time: string, sameAirportGapMinutes?: number) => matchOnwardJourney({ diary, enquiry: enquiry(time), settings, routes, maxWaitMinutes: 180, sameAirportGapMinutes });
    assert.ok((await onward("15:55", 15)).match, (await onward("15:55", 15)).reason);
    assert.equal((await onward("15:54", 15)).match, null);
    assert.equal((await onward("15:55")).match, null, "without the rule: 30 minutes, as before");
    assert.ok((await onward("16:10", 30)).match);
    assert.equal((await onward("16:09", 30)).match, null);

    const homeward = (time: string, gap: number) => matchSmartJourneyEnquiry({ diary, enquiry: { ...enquiry(time), to: place({ ...P.antrim, lat: 54.68, lng: -5.95 }) }, settings, routes, sameAirportGapMinutes: gap });
    const at = async (time: string, gap: number) => (await homeward(time, gap)).matches.find((m) => m.rating !== "no_fit")?.pickupMs ?? null;
    const ms = (time: string) => Date.parse(`${DAY}T${time}:00Z`);
    assert.equal(await at("15:55", 15), ms("15:55"));
    assert.ok((await at("15:45", 15))! >= ms("15:55"), "never met before the gap is up");

    // Dropped off where the next customer lands.
    const next = await buildSmartJourneyDiary({ commitments: [commitment("Z", P.newcastle, P.antrim, "08:00", 50), commitment("N", P.bfs, P.dublin, "13:00", 120)], base: { lat: 54.68, lng: -5.95 }, settings, routes });
    const intoAirport = (time: string, gap?: number) => matchOnwardJourney({ diary: next, enquiry: { from: place(P.antrim), to: place(P.bfs), date: DAY, time, type: "airport_dropoff" }, settings, routes, maxWaitMinutes: 300, sameAirportGapMinutes: gap });
    const ride = (await routes(P.antrim, P.bfs)).minutes;
    const latest = new Date(ms("13:00") - (ride + 15) * 60_000).toISOString().slice(11, 16);
    const tooLate = new Date(ms("13:00") - (ride + 14) * 60_000).toISOString().slice(11, 16);
    assert.ok((await intoAirport(latest, 15)).match, (await intoAirport(latest, 15)).reason);
    assert.equal((await intoAirport(tooLate, 15)).match, null);
    assert.equal((await intoAirport(latest)).match, null, "without the rule: the usual buffer and spare time");
    ok("Smart Journey and onward fares use the same single gap, on both sides of the ride");
  }

  // ── At random: no driver or car is ever in two journeys at once ────────────────────────
  {
    let seed = 20261223;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    let id = 0;
    let shared = 0;
    for (let round = 0; round < 60; round++) {
      let state: LedgerState = { ...emptyLedger(), sameAirportGapMinutes: ([15, 30, 10] as const)[rnd(3)] };
      const base = Date.parse("2027-02-01T00:00:00Z");
      const now0 = base - 10 * 86_400_000;
      for (let i = 0; i < 120; i++) {
        const now = now0 + i * 1000;
        const ends = [null, null, "BFS", "DUB", "BHD"] as const;
        const from = ends[rnd(5)]!;
        const to = ends[rnd(5)]!;
        const pickupMs = base + rnd(24 * 12) * 5 * 60_000;
        const endsByMs = pickupMs + ((from ? 60 : 0) + 20 + rnd(120)) * 60_000;
        const driver = ["owner", "other"][rnd(2)]!;
        const vehicle = ["owner-car", "seven-seater"][rnd(2)]!;
        const handover = from || to ? { from, to, pickupMs, endsByMs } : null;
        const h = decideHold(state, { idempotencyKey: `k${++id}`, kind: "booking", driver, vehicle, startMs: pickupMs - 30 * 60_000, endMs: endsByMs + 30 * 60_000, holdMs: 60 * 60_000, handover }, now, () => `id${id}`);
        state = h.state;
        if (h.result.ok && rnd(2)) {
          const c = decideConfirm(state, { idempotencyKey: `k${id}`, paymentReference: `p${id}` }, now, () => "x");
          state = c.state;
          assert.ok(c.result.ok && !c.result.ownerAlert, "a payment for an accepted pair is never flagged");
        }
        if (rnd(40) === 0) state = { ...state, sameAirportGapMinutes: ([15, 30, 10] as const)[rnd(3)] };
      }
      const live = state.reservations.filter((r) => isLive(r, now0 + 200_000));
      for (const a of live) for (const b of live) {
        if (a.id >= b.id || (a.driver !== b.driver && a.vehicle !== b.vehicle)) continue;
        const core = (r: typeof a) => ({ startMs: r.startMs + 30 * 60_000, endMs: r.endMs - 30 * 60_000 });
        assert.equal(overlaps(core(a), core(b)), false, "two journeys at once");
        if (!overlaps(a, b)) continue;
        shared++;
        assert.ok(handsOverAtSameAirport(a, b));
        const [e, l] = core(a).startMs < core(b).startMs ? [a, b] : [b, a];
        assert.ok(core(l).startMs - core(e).endMs >= 10 * 60_000 && e.handover!.to === l.handover!.from && e.driver === l.driver && e.vehicle === l.vehicle);
      }
    }
    assert.ok(shared > 20, `the rule was exercised (${shared})`);
    ok(`random: 7200 attempts, ${shared} same-airport pairs accepted, never two journeys at once and never less than the gap`);
  }
  console.log(`\n${passed} checks passed`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
