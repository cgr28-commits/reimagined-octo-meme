/**
 * Independent test of golf booking protection (#1242) on the whole release (independent test session, 18 Dec 2026).
 * Colin asked for golf protection to be tested "across all journeys" before any deployment approval.
 *
 * A six-journey golf booking (airport pickup, two to the course, two back, airport drop-off), as golf-booking.ts
 * saves it (one paid record per journey, no checkout), is protected the moment it is saved, and stays protected
 * through every change: repeat saves, a moved journey, a cancelled journey, a ledger outage at save time (with
 * the recovery pass), a journey accepted through the owner's own driver profile or by another driver. The
 * self-check finds nothing missing.
 *
 * Runs on review/independent-release-tests (all PRs merged). Real ledger class, in-memory KV, fictional data.
 *
 * Run: npx tsx scripts/check-independent-golf-protection.ts
 */
import assert from "node:assert/strict";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import { bookingChanged, driverAssigned, protectPaidJourneys, reserveForCheckout, scheduledReconcile } from "../workers/addresses/src/booking-reservations-wiring";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { compareBookingsWithLedger } from "../workers/addresses/src/smart-journey-self-check";
import { golfJourneyReference } from "../workers/addresses/src/golf-booking";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
const findings: string[] = [];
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
  const ctl = { down: false };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ctl.down) throw new Error("Durable Object unreachable (simulated outage)");
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  const all = async () => {
    const res = await instance.fetch(new Request("https://booking-reservations/op", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "list", fromMs: 0, toMs: 9e15 }) }));
    return ((await res.json()) as { reservations: Array<{ id: string; stage: string; driver: string; vehicle: string; paymentReference: string | null; startMs: number; endMs: number; idempotencyKey: string; live?: boolean; kind: string; conflict: unknown }> }).reservations;
  };
  return { ns, ctl, all };
}

function fakeKv() {
  const data = new Map<string, string>();
  const kv = {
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
    async list(opts?: { prefix?: string; limit?: number }) {
      const names = [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).sort();
      const limit = opts?.limit ?? 1000;
      return { keys: names.slice(0, limit).map((name) => ({ name })), list_complete: names.length <= limit, cursor: "" };
    },
  } as unknown as KVNamespace;
  return { data, kv };
}

const quiet = () => undefined;
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + n * 86_400_000));
const MASTER = "GOLF-PAY-1";
/** One golf booking, saved the way golf-booking.ts saves it: a paid record per journey, no checkout reference. */
const journeys = [
  { n: 1, date: day(40), time: "09:30", from: "Belfast International Airport (BFS)", to: "Slieve Donard Hotel, Newcastle BT33 0AH", minutes: 75, kind: "airport_pickup" },
  { n: 2, date: day(41), time: "08:00", from: "Slieve Donard Hotel, Newcastle BT33 0AH", to: "Royal County Down Golf Club, Newcastle BT33 0AN", minutes: 10, kind: "to_course" },
  { n: 3, date: day(41), time: "17:30", from: "Royal County Down Golf Club, Newcastle BT33 0AN", to: "Slieve Donard Hotel, Newcastle BT33 0AH", minutes: 10, kind: "from_course" },
  { n: 4, date: day(42), time: "07:30", from: "Slieve Donard Hotel, Newcastle BT33 0AH", to: "Royal Portrush Golf Club, Portrush BT56 8JQ", minutes: 120, kind: "to_course" },
  { n: 5, date: day(42), time: "18:00", from: "Royal Portrush Golf Club, Portrush BT56 8JQ", to: "Slieve Donard Hotel, Newcastle BT33 0AH", minutes: 120, kind: "from_course" },
  { n: 6, date: day(43), time: "11:00", from: "Slieve Donard Hotel, Newcastle BT33 0AH", to: "Belfast City Airport (BHD)", minutes: 60, kind: "airport_dropoff" },
];
const golfRecord = (j: (typeof journeys)[number], extra: Record<string, unknown> = {}) => ({
  paymentReference: golfJourneyReference(MASTER, j.n),
  checkoutId: "",
  tripDate: j.date,
  tripTime: j.time,
  pickupLabel: j.from,
  dropoffLabel: j.to,
  routeDurationMinutes: j.minutes,
  returnJourney: false,
  vehicle: "Golf transfer (as agreed)",
  isAirportTrip: false,
  bookingType: "bespoke",
  status: "confirmed",
  operationalStatus: "confirmed",
  paymentStatus: "paid",
  golfJourneyNumber: j.n,
  golfJourneyCount: journeys.length,
  golfMasterPaymentReference: MASTER,
  ...extra,
});

function setup() {
  const ledger = fakeNamespace();
  const store = fakeKv();
  const at = new Date().toISOString();
  store.data.set("owner:profile", JSON.stringify({ profileKey: "owner", displayName: "Sam", email: "owner@example.test", mobile: "07700 900123", make: "Skoda", model: "Superb", colour: "Grey", registration: "AB12 CDE", updatedAt: at }));
  store.data.set("driver:vehicle:sam-owner", JSON.stringify({ profileKey: "sam-owner", displayName: "Sam Owner", email: "sam.driver@example.test", mobile: "+44 7700 900123", make: "Skoda", model: "Superb", colour: "Grey", registration: "AB12CDE", updatedAt: at }));
  const records = journeys.map((j) => golfRecord(j));
  for (const r of records) store.data.set(`booking:ref:${r.paymentReference}`, JSON.stringify(r));
  const e = { BOOKING_RESERVATIONS: ledger.ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: store.kv } as never;
  return { e, ledger, store, records };
}
const live = <T extends { stage: string }>(list: T[]) => list.filter((r) => r.stage !== "released" && r.stage !== "invalidated");
const website = (ref: string, date: string, time: string) => ({ paymentReference: ref, tripDate: date, tripTime: time, pickupLabel: "Lisburn BT28", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", routeDurationMinutes: 30, vehicle: "Standard Saloon (1–4 passengers)", status: "confirmed" });
const minus = (time: string, minutes: number) => {
  const [h, m] = time.split(":").map(Number);
  const t = h * 60 + m - minutes;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

async function main() {
  // G1–G3: every journey protected when saved; clashes refused; a repeat save adds nothing.
  {
    const { e, ledger, records } = setup();
    const out = await protectPaidJourneys(e, records as never, Date.now(), quiet);
    assert.ok(out && out.retrying.length === 0, "nothing left to retry");
    const entries = live(await ledger.all());
    for (const r of records) {
      const mine = entries.filter((x) => x.paymentReference === r.paymentReference && x.stage === "confirmed");
      assert.equal(mine.length, 1, `${r.paymentReference}: exactly one confirmed entry`);
      const [claim] = occupancyClaimsForBooking(r as never, { reference: r.paymentReference });
      assert.equal(mine[0].startMs, claim.startMs, `${r.paymentReference}: starts 30 minutes before pickup`);
      assert.ok(mine[0].endMs >= claim.endMs, `${r.paymentReference}: covers the whole journey`);
      assert.equal(mine[0].driver, "owner");
    }
    for (const j of journeys) {
      const clash = await reserveForCheckout(e, { booking: website(`W-${j.n}`, j.date, minus(j.time, 10)), reference: `chk-w-${j.n}`, channel: "website" }, quiet);
      assert.equal(clash.ok, false, `journey ${j.n} (${j.kind}): a clashing website checkout is refused`);
    }
    const clear = await reserveForCheckout(e, { booking: website("W-CLEAR", day(41), "12:30"), reference: "chk-w-clear", channel: "website" }, quiet);
    assert.equal(clear.ok, true, "a clear time between the golf journeys is bookable");
    await protectPaidJourneys(e, records as never, Date.now(), quiet);
    assert.equal(live(await ledger.all()).filter((x) => String(x.paymentReference).startsWith(MASTER)).length, journeys.length, "saving again adds no duplicates");
    ok("G1–G3. all six golf journeys (airport pickup, course transfers, airport drop-off) hold the owner's time when saved; clashing checkouts refused on each; a clear time stays bookable; repeat saves add nothing");
  }

  // G4–G5: a moved journey and a cancelled journey.
  {
    const { e, ledger, records } = setup();
    await protectPaidJourneys(e, records as never, Date.now(), quiet);
    const before = records[3];
    const after = { ...before, tripTime: "06:30" };
    await bookingChanged(e, before as never, after as never, quiet);
    const j4 = live(await ledger.all()).filter((x) => x.paymentReference === before.paymentReference);
    assert.equal(j4.length, 1);
    const [claim] = occupancyClaimsForBooking(after as never, { reference: after.paymentReference });
    assert.equal(j4[0].startMs, claim.startMs, "the moved journey is protected at its new time");
    // Moved from 07:30 to 06:30 (2-hour drive): now held 06:00–09:00 instead of 07:00–10:00.
    const newSlot = await reserveForCheckout(e, { booking: website("W-NEW", before.tripDate, "07:00"), reference: "chk-new", channel: "website" }, quiet);
    assert.equal(newSlot.ok, false, "a checkout in the journey's new time is refused");
    const oldSlot = await reserveForCheckout(e, { booking: website("W-OLD", before.tripDate, "09:30"), reference: "chk-old", channel: "website" }, quiet);
    assert.equal(oldSlot.ok, true, "the part of the old time it no longer needs is free again");
    const cancelled = { ...records[1], operationalStatus: "cancelled", status: "cancelled" };
    await bookingChanged(e, records[1] as never, cancelled as never, quiet);
    assert.equal(live(await ledger.all()).filter((x) => x.paymentReference === records[1].paymentReference).length, 0, "the cancelled journey holds no time");
    const freed = await reserveForCheckout(e, { booking: website("W-FREED", records[1].tripDate, minus(records[1].tripTime, 10)), reference: "chk-freed", channel: "website" }, quiet);
    assert.equal(freed.ok, true, "its time can be booked again");
    assert.equal(live(await ledger.all()).filter((x) => String(x.paymentReference).startsWith(MASTER)).length, journeys.length - 1, "the other journeys keep their protection");
    ok("G4–G5. a golf journey moved to a new time is protected there; a cancelled journey frees only its own time");
  }

  // G6: the ledger is unreachable when the golf booking is saved.
  {
    const { e, ledger, store, records } = setup();
    ledger.ctl.down = true;
    const out = await protectPaidJourneys(e, records as never, Date.now(), quiet);
    assert.equal(out?.retrying.length, journeys.length, "every journey goes on the retry list");
    const during = await reserveForCheckout(e, { booking: website("W-DOWN", day(50), "12:00"), reference: "chk-down", channel: "website" }, quiet);
    assert.equal(during.ok, false, "while it is down, payments are refused");
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(live(await ledger.all()).filter((x) => String(x.paymentReference).startsWith(MASTER) && x.stage === "confirmed").length, journeys.length, "the 5-minute pass protects every journey");
    assert.equal([...store.data.keys()].filter((k) => k.startsWith("reservations:reconcile:")).length, 0);
    const clash = await reserveForCheckout(e, { booking: website("W-AFTER", journeys[0].date, minus(journeys[0].time, 10)), reference: "chk-after", channel: "website" }, quiet);
    assert.equal(clash.ok, false);
    ok("G6. golf booking saved during a ledger outage: payments refused meanwhile; the scheduled pass protects all six journeys afterwards");
  }

  // G7: a golf journey accepted through the owner's own driver profile, or by another driver.
  {
    const { e, ledger, records } = setup();
    await protectPaidJourneys(e, records as never, Date.now(), quiet);
    await driverAssigned(e, records[2] as never, "outbound", { name: "Sam Owner", profileKey: "sam-owner", mobile: "07700900123" }, quiet);
    assert.equal(live(await ledger.all()).find((x) => x.paymentReference === records[2].paymentReference)!.driver, "owner", "his own profile: still his time");
    await driverAssigned(e, records[4] as never, "outbound", { name: "Dan Driver", mobile: "07700900456" }, quiet);
    assert.equal(live(await ledger.all()).find((x) => x.paymentReference === records[4].paymentReference)!.driver, "dan-driver", "another driver: moves");
    ok("G7. a golf journey accepted through the owner's own driver profile stays his; one accepted by another driver moves to them");
  }

  // G8: the self-check sees every golf journey as protected.
  {
    const { e, ledger, records } = setup();
    await protectPaidJourneys(e, records as never, Date.now(), quiet);
    const report = compareBookingsWithLedger({ nowMs: Date.now(), mode: "enforce", expectedMode: "enforce", offers: { enabled: false, allowed: false }, bookings: records as never, ledger: (await ledger.all()) as never, acceptedDrivers: new Map() });
    const bad = report.issues.filter((i) => ["missing", "duplicate", "stale_time", "wrong_driver", "unknown", "cancelled"].includes(i.type));
    assert.deepEqual(bad, [], "no golf journey is reported missing, duplicated, at the wrong time or on the wrong driver");
    assert.equal(report.counts.legsChecked, journeys.length);
    ok("G8. the self-check finds all six golf journeys protected (nothing missing, duplicated or at the wrong time)");
  }

  // Finding (reported, not a failure): golf airport pickups are protected without the usual airport waiting time.
  {
    const golfPickup = golfRecord(journeys[0]);
    const websiteCollection = { ...golfPickup, paymentReference: "WEB-BFS", isFromAirport: true, airportCode: "BFS" };
    const [g] = occupancyClaimsForBooking(golfPickup as never, { reference: golfPickup.paymentReference });
    const [w] = occupancyClaimsForBooking(websiteCollection as never, { reference: "WEB-BFS" });
    const gap = Math.round((w.endMs - w.startMs - (g.endMs - g.startMs)) / 60_000);
    if (gap > 0) findings.push(`golf airport pickups hold ${gap} minutes less than a website airport collection: the golf journey record has no isFromAirport/airportCode, so the 60-minute airport wait isn't reserved`);
  }

  console.log(`\nAll independent golf protection checks passed (${passed}). Fictional data; no network.`);
  if (findings.length) console.log(`Findings for review:\n- ${findings.join("\n- ")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
