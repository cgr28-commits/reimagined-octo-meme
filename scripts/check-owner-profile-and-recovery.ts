/**
 * Booking protection before enforcement (owner decisions, 18 Dec 2026). Independent test session.
 *
 *   A. Jobs the owner accepts through his OWN driver profile stay on his time and his car, by every accept path
 *      (driver portal, emailed accept link, dispatch). A first name alone never makes someone the owner. When it
 *      can't be worked out, the job stays his. The self-check, the quote-time clash check and the Smart Journey
 *      diary use the same rule.
 *   B. Recovery after the ledger is unreachable, refusing rather than risking a double booking: a payment's
 *      confirmation that missed the ledger is retried; a job going back to the owner during an outage is retried;
 *      an unreadable or overflowing recovery list refuses new payments; the owner is told once per stuck booking.
 *   C. Simultaneous checkouts while recovery is pending, running or blocked: none slips through.
 *   R. The independent reviews' scenarios (R1–R6 first round; R7–R17 second round; R18–R23 third round, 19 Dec 2026:
 *      an out-of-date copy of a booking read from KV, a clash kept when a later journey fails, only the journeys that
 *      changed re-judged, and a backlog that can't pause payments for good; R25–R28 fourth round: the out-of-date check
 *      compares whole times and ignores a driver change, a cancellation read from an out-of-date copy is still applied,
 *      and watch-only checkouts do no recovery work). R24: review of #1246, round 2 (a driver profile that can't be read
 *      neither takes a confirmed job from its driver nor raises a false alert). Review of #1246, round 3: R29 (such an
 *      acceptance supersedes a take-back waiting for recovery), and R18 shows payments wait while a record may be out of date.
 *
 * Runs the real ledger class with an in-process Durable Object stand-in and an in-memory KV. Fictional people and
 * bookings; no network. Each part fails on the code before the fix.
 *
 * Run: npx tsx scripts/check-owner-profile-and-recovery.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import {
  attachCheckout,
  confirmPaid,
  driverAssigned,
  jobReturnedToOwner,
  bookingChanged,
  markForReconcile,
  markForReconcileChecked,
  reconcilePending,
  recoverPending,
  reserveAmendment,
  reserveForCheckout,
  scheduledReconcile,
  setAlertHookForTests,
  RESERVATION_TAKEN_MESSAGE,
  RESERVATION_UNAVAILABLE_MESSAGE,
} from "../workers/addresses/src/booking-reservations-wiring";
import { createOwnerDriverCheck, isOwnersOwnDriver, mobileDigits, registrationKey } from "../workers/addresses/src/owner-driver-identity";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { withoutJobsAcceptedByOtherDrivers } from "../workers/addresses/src/smart-ops-handlers";
import { saveTrackingJob } from "../workers/addresses/src/tracking-store";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

// ── Clock: the ledger reads Date.now(), so a lapsing hold can be tested ──────────────────────────
const realNow = Date.now.bind(Date);
let shiftMs = 0;
Date.now = () => realNow() + shiftMs;

// ── Stand-ins ────────────────────────────────────────────────────────────────────────────────
/** The real ledger class in-process. `down` makes every call fail, as an unreachable Durable Object does. */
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
  /** `beforeOp`: runs before a ledger operation reaches the ledger (something happening meanwhile, or a passing fault). */
  const ctl = { down: false, allow: null as number | null, beforeOp: null as null | ((op: string) => Promise<void>) };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ctl.down) throw new Error("Durable Object unreachable (simulated outage)");
        if (ctl.allow !== null) {
          if (ctl.allow <= 0) throw new Error("Durable Object unreachable (simulated outage mid-way)");
          ctl.allow--;
        }
        if (ctl.beforeOp) await ctl.beforeOp(String((JSON.parse(String(init.body)) as { op?: string }).op));
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  const all = async () => {
    const res = await instance.fetch(new Request("https://booking-reservations/op", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "list", fromMs: 0, toMs: 9e15 }) }));
    return ((await res.json()) as { reservations: Array<Record<string, unknown> & { stage: string; driver: string; vehicle: string; paymentReference: string | null; startMs: number; endMs: number; idempotencyKey: string }> }).reservations;
  };
  return { ns, ctl, all };
}

function fakeKv() {
  const data = new Map<string, string>();
  const expiresAt = new Map<string, number>();
  /**
   * `failGet`: reads of one key that fail (a count, or Infinity for every read). Expiry (expirationTtl) is honoured.
   * `lag`: KV is eventually consistent; until `until`, reads of the key return `value`, the copy another location still
   * serves from before a change. `reads`: every key read and every prefix listed ("list:<prefix>"), in order.
   */
  const ctl = { listFails: false, getFails: false, emptyFirstPage: false, failGet: new Map<string, number>(), lag: new Map<string, { value: string | null; until: number }>(), reads: [] as string[] };
  const lapse = () => {
    for (const [k, at] of expiresAt)
      if (at <= Date.now()) {
        data.delete(k);
        expiresAt.delete(k);
      }
  };
  const kv = {
    async get(key: string, type?: string) {
      ctl.reads.push(key);
      if (ctl.getFails) throw new Error("KV unavailable (simulated)");
      const left = ctl.failGet.get(key) ?? 0;
      if (left > 0) {
        ctl.failGet.set(key, left - 1);
        throw new Error("KV read failed (simulated)");
      }
      lapse();
      const lagged = ctl.lag.get(key);
      const v = lagged && Date.now() < lagged.until ? lagged.value : data.get(key);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      data.set(key, value);
      if (opts?.expirationTtl) expiresAt.set(key, Date.now() + opts.expirationTtl * 1000);
      else expiresAt.delete(key);
    },
    async delete(key: string) {
      data.delete(key);
      expiresAt.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
      ctl.reads.push(`list:${opts?.prefix ?? ""}`);
      if (ctl.listFails) throw new Error("KV list unavailable (simulated)");
      lapse();
      if (ctl.emptyFirstPage && !opts?.cursor) return { keys: [], list_complete: false, cursor: "page-2" };
      const names = [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).sort();
      const limit = opts?.limit ?? 1000;
      return { keys: names.slice(0, limit).map((name) => ({ name })), list_complete: names.length <= limit, cursor: "" };
    },
  } as unknown as KVNamespace;
  return { data, kv, ctl };
}

const quiet = () => undefined;
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow() + 20 * 86_400_000));
const booking = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: time,
  pickupLabel: "Lisburn BT28",
  dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
  routeDurationMinutes: 30,
  vehicle: "Standard Saloon (1–4 passengers)",
  status: "confirmed",
  ...extra,
});

/** The owner's account and three driver profiles, all fictional. */
function seedPeople(data: Map<string, string>) {
  const at = new Date(realNow()).toISOString();
  data.set("owner:profile", JSON.stringify({ profileKey: "owner", displayName: "Sam", email: "owner@example.test", mobile: "07700 900123", make: "Skoda", model: "Superb", colour: "Grey", registration: "AB12 CDE", updatedAt: at }));
  // The owner's own driver profile: a different email, but his mobile (written another way) and his car.
  data.set("driver:vehicle:sam-owner", JSON.stringify({ profileKey: "sam-owner", displayName: "Sam Owner", email: "sam.driver@example.test", mobile: "+44 7700 900123", make: "Skoda", model: "Superb", colour: "Grey", registration: "ab12cde", updatedAt: at }));
  // Another driver who shares the owner's first name only.
  data.set("driver:vehicle:sam-other", JSON.stringify({ profileKey: "sam-other", displayName: "Sam Other", email: "sam.other@example.test", mobile: "07700 900999", make: "Ford", model: "Mondeo", colour: "Blue", registration: "XY65 ZZZ", updatedAt: at }));
  data.set("driver:vehicle:dan-driver", JSON.stringify({ profileKey: "dan-driver", displayName: "Dan Driver", email: "dan@example.test", mobile: "07700 900456", make: "Toyota", model: "Prius", colour: "White", registration: "CD34 EFG", updatedAt: at }));
}

function env() {
  const ledger = fakeNamespace();
  const store = fakeKv();
  seedPeople(store.data);
  const e = { BOOKING_RESERVATIONS: ledger.ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: store.kv } as never;
  return { e, ledger, store };
}

/** A paid booking: the checkout hold, then the payment confirms it. */
async function paid(e: never, ref: string, time: string, extra: Record<string, unknown> = {}) {
  const b = booking(ref, time, extra);
  const hold = await reserveForCheckout(e, { booking: b, reference: `chk-${ref}`, channel: "website" }, quiet);
  assert.ok(hold.ok, `hold for ${ref}`);
  await attachCheckout(e, hold, `cs_test_${ref}`, Date.now() + 30 * 60_000, quiet);
  const s = await confirmPaid(e, { booking: b, checkoutReference: `chk-${ref}`, paymentReference: ref }, quiet);
  assert.equal(s.confirmed, 1, `${ref} confirmed`);
  return b;
}
const liveOf = (list: Array<{ stage: string }>) => list.filter((r) => r.stage !== "released" && r.stage !== "invalidated");
const markerKeys = (data: Map<string, string>) => [...data.keys()].filter((k) => k.startsWith("reservations:reconcile:"));
/** A pickup time (London) from a ledger entry or claim: its start plus the 30-minute safety margin. */
const pickupOf = (startMs: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(startMs + 30 * 60_000));
/** A marker's note, or {} if it isn't the JSON note. */
const noteOf = (raw: string | undefined): { windows?: unknown[]; checkoutReference?: string; cancelled?: boolean } => {
  try {
    return JSON.parse(raw ?? "{}") as { windows?: unknown[]; checkoutReference?: string; cancelled?: boolean };
  } catch {
    return {};
  }
};

async function main() {
  // ── A. The owner's own driver profile ─────────────────────────────────────────────────────
  {
    const { store } = env();
    const check = createOwnerDriverCheck(store.kv);
    assert.equal(mobileDigits("+44 7700 900123"), "07700900123");
    assert.equal(mobileDigits("0044 7700 900123"), "07700900123");
    assert.equal(mobileDigits("123"), "");
    assert.equal(registrationKey("ab12 cde"), "AB12CDE");
    assert.equal(await check({ name: "Sam Owner", profileKey: "sam-owner" }), true, "portal: profile shares his mobile and car");
    assert.equal(await check({ name: "Sam", mobile: "07700900123" }), true, "first name plus his mobile");
    assert.equal(await check({ name: "Sam", registration: "AB12CDE" }), true, "first name plus his car");
    assert.equal(await check({ name: "Sam", email: "OWNER@example.test" }), true, "his account email");
    assert.equal(await check({ name: "Sam" }), true, "the owner's first name with nothing else to go on: kept his (can't tell them apart)");
    assert.equal(await check({ name: "Sam", mobile: "07700 900999" }), false, "the owner's first name but a different mobile: another driver");
    assert.equal(await check({ name: "Sam", mobile: "+44 (0)7700 900123" }), true, "his mobile written +44 (0)7700…");
    assert.equal(mobileDigits("+44 (0)7700 900123"), "07700900123");
    assert.equal(await check({ name: "Sam Other" }), false, "another driver who shares his first name");
    assert.equal(await check({ name: "Dan Driver", mobile: "07700 900456" }), false, "another driver");
    assert.equal(await check({ name: "Owner / Primary Driver" }), true, "the dashboard's owner label");
    assert.equal(await check({ name: "owner" }), true, "the owner's key");
    // A profile saved under a bare first name is never looked up by name (it might be another driver's).
    store.data.set("driver:vehicle:sam", JSON.stringify({ profileKey: "sam", displayName: "Sam", email: "", mobile: "07700 900123", make: "", model: "", colour: "", registration: "", updatedAt: "" }));
    assert.equal(await createOwnerDriverCheck(store.kv)({ name: "Sam", email: "sam.someone@example.test" }), false, "a first-name profile key is not used to identify the owner");
    ok("A1. the owner's own profile is recognised by mobile (any UK format), car, email or full name; his first name with nothing else to go on keeps his time; any detail that differs frees it");
  }

  for (const [path, identity] of [
    ["driver portal (full name and profile)", { name: "Sam Owner", profileKey: "sam-owner", email: "sam.driver@example.test", mobile: "+44 7700 900123", registration: "AB12CDE" }],
    ["emailed accept link (first name, email, mobile, car)", { name: "Sam", email: "sam.driver@example.test", mobile: "07700900123", registration: "AB12 CDE" }],
    ["dispatch (first name, mobile, car)", { name: "Sam", mobile: "07700 900123", registration: "ab12cde" }],
  ] as const) {
    const { e, ledger } = env();
    const b = await paid(e, "PAY-OWN-1", "10:00");
    await driverAssigned(e, b as never, "outbound", identity, quiet);
    const entries = liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-OWN-1");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].driver, "owner", `${path}: stays on the owner`);
    assert.equal(entries[0].vehicle, "owner-car", `${path}: stays on his car`);
    const clash = await reserveForCheckout(e, { booking: booking("X", "10:30"), reference: "chk-clash", channel: "website" }, quiet);
    assert.equal(clash.ok, false, `${path}: a clashing checkout is refused`);
    if (!clash.ok) assert.equal(clash.message, RESERVATION_TAKEN_MESSAGE);
    ok(`A2. accepted through his own profile by ${path}: still his time; a clashing checkout is refused`);
  }

  {
    const { e, ledger } = env();
    const b = await paid(e, "PAY-DAN-1", "10:00");
    await driverAssigned(e, b as never, "outbound", { name: "Dan Driver", mobile: "07700 900456", registration: "CD34EFG" }, quiet);
    const entry = liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-DAN-1")!;
    assert.equal(entry.driver, "dan-driver");
    const free = await reserveForCheckout(e, { booking: booking("Y", "10:30"), reference: "chk-free", channel: "website" }, quiet);
    assert.equal(free.ok, true, "another driver's job frees the owner, as before");
    const b2 = await paid(e, "PAY-SAM-OTHER", "15:00");
    await driverAssigned(e, b2 as never, "outbound", "Sam Other", quiet);
    assert.equal(liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-SAM-OTHER")!.driver, "sam-other", "first-name namesake moves");
    ok("A3. a genuine other driver (and one who only shares the owner's first name) still takes the job off the owner");
  }

  {
    const { e, ledger } = env();
    const b = await paid(e, "PAY-OLD", "10:00");
    // Before the fix: the job was moved to his profile as if it were another driver.
    await driverAssigned(e, b as never, "outbound", "Dan Driver", quiet);
    assert.equal(liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-OLD")!.driver, "dan-driver");
    await driverAssigned(e, b as never, "outbound", { name: "Sam Owner", profileKey: "sam-owner" }, quiet);
    const back = liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-OLD")!;
    assert.equal(back.driver, "owner");
    assert.equal(back.vehicle, "owner-car");
    ok("A4. a job already moved off the owner comes back to him when he accepts it through his own profile");
  }

  {
    const { e, ledger, store } = env();
    const b = await paid(e, "PAY-UNKNOWN", "10:00");
    store.ctl.getFails = true;
    await driverAssigned(e, b as never, "outbound", { name: "Dan Driver" }, quiet);
    store.ctl.getFails = false;
    assert.equal(liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-UNKNOWN")!.driver, "owner", "can't tell: stays the owner's");
    assert.equal(await isOwnersOwnDriver(undefined, { name: "Dan Driver" }), false, "no owner account at all: not the owner");
    ok("A5. when it can't be worked out who accepted, the job keeps holding the owner's time");
  }

  {
    const { store } = env();
    const save = (token: string, ref: string, name: string, extra: Record<string, unknown> = {}) =>
      saveTrackingJob(store.kv, { token, paymentReference: ref, tripDate: DAY, tripTime: "10:00", journeyLeg: "outbound", assignmentStatus: "accepted", assignedDriverName: name, ...extra } as never);
    await save("t-own", "REF-OWN", "Sam Owner", { assignedDriverProfileKey: "sam-owner" });
    await save("t-dan", "REF-DAN", "Dan Driver", { assignedDriverProfileKey: "dan-driver" });
    const occupied = [
      { id: "REF-OWN", tripDate: DAY, leg: "outbound" },
      { id: "REF-DAN", tripDate: DAY, leg: "outbound" },
    ];
    const kept = await withoutJobsAcceptedByOtherDrivers(store.kv, occupied as never, DAY);
    assert.deepEqual(kept.map((j) => (j as { id: string }).id), ["REF-OWN"], "the quote-time check keeps the owner's own-profile job");
    const self = readFileSync("workers/addresses/src/smart-journey-self-check-wiring.ts", "utf8");
    assert.match(self, /!\(await isOwner\(j\)\)/, "the self-check expects own-profile jobs on the owner");
    const diary = readFileSync("workers/addresses/src/smart-journey-handlers.ts", "utf8");
    assert.match(diary, /own \? \{ assignmentStatus: j\.assignmentStatus \} : j/, "the Smart Journey diary keeps own-profile jobs in the owner's diary");
    ok("A6. the quote-time clash check, the self-check and the Smart Journey diary treat his own-profile jobs as his");
  }

  // ── B. Recovery when the ledger is unreachable ──────────────────────────────────────────────
  {
    const { e, ledger, store } = env();
    const b = booking("PAY-MISSED", "10:00");
    const hold = await reserveForCheckout(e, { booking: b, reference: "chk-missed", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await attachCheckout(e, hold, "cs_test_missed", Date.now() + 30 * 60_000, quiet);
    // The payment arrives while the ledger is unreachable: the booking is saved, the confirmation misses.
    store.data.set("booking:ref:PAY-MISSED", JSON.stringify(b));
    ledger.ctl.down = true;
    const s = await confirmPaid(e, { booking: b, checkoutReference: "chk-missed", paymentReference: "PAY-MISSED" }, quiet);
    assert.equal(s.confirmed, 0);
    assert.equal(s.retrying, true, "the payment stands and is put on the recovery list");
    assert.deepEqual(markerKeys(store.data), ["reservations:reconcile:PAY-MISSED"]);
    assert.equal(JSON.parse(store.data.get("reservations:reconcile:PAY-MISSED")!).checkoutReference, "chk-missed", "the marker remembers the checkout its hold was made under");
    const during = await reserveForCheckout(e, { booking: booking("Q", "14:00"), reference: "chk-during", channel: "website" }, quiet);
    assert.equal(during.ok, false, "while the ledger is unreachable, new payments are refused");
    if (!during.ok) assert.equal(during.message, RESERVATION_UNAVAILABLE_MESSAGE);
    // The ledger comes back, but only after the checkout hold has lapsed (30-minute page + 15 minutes' grace).
    ledger.ctl.down = false;
    shiftMs += 50 * 60_000;
    const clash = await reserveForCheckout(e, { booking: booking("R", "10:15"), reference: "chk-race", channel: "website" }, quiet);
    assert.equal(clash.ok, false, "after the hold lapsed, a clashing checkout is still refused: recovery ran first");
    const entries = liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-MISSED");
    assert.equal(entries.length, 1, "exactly one entry: the original hold confirmed, not a second one");
    assert.equal(entries[0].stage, "confirmed");
    assert.equal(markerKeys(store.data).length, 0, "the marker is cleared once recovered");
    const clear = await reserveForCheckout(e, { booking: booking("S", "16:00"), reference: "chk-clear", channel: "website" }, quiet);
    assert.equal(clear.ok, true, "a clear time is bookable again");
    shiftMs = 0;
    ok("B1. a payment confirmation that misses the ledger is retried; meanwhile payments are refused; after the hold lapses the paid time is still protected");
  }

  {
    const { e, ledger, store } = env();
    const b = booking("PAY-PASS", "11:00");
    store.data.set("booking:ref:PAY-PASS", JSON.stringify(b));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-PASS" }, quiet);
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    const entries = liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-PASS");
    assert.equal(entries.length, 1, "the 5-minute pass recovers it with nobody checking out");
    assert.equal(markerKeys(store.data).length, 0);
    const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(idx, /scheduledReconcile\(env as never\)/, "the pass runs from the Worker's scheduled handler");
    ok("B2. the scheduled pass recovers a missed confirmation without waiting for the next checkout");
  }

  {
    const { e, ledger, store } = env();
    const b = await paid(e, "PAY-BACK", "12:00");
    await driverAssigned(e, b as never, "outbound", "Dan Driver", quiet);
    store.data.set("booking:ref:PAY-BACK", JSON.stringify(b));
    // The owner takes the job back while the ledger is unreachable.
    ledger.ctl.down = true;
    const r = await jobReturnedToOwner(e, b as never, "outbound", quiet);
    assert.equal(r.moved, 0);
    assert.deepEqual(markerKeys(store.data), ["reservations:reconcile:owner:PAY-BACK:outbound"]);
    ledger.ctl.down = false;
    const clash = await reserveForCheckout(e, { booking: booking("T", "12:15"), reference: "chk-back", channel: "website" }, quiet);
    assert.equal(clash.ok, false, "the job went back to the owner first, so the clashing checkout is refused");
    assert.equal(liveOf(await ledger.all()).find((x) => x.paymentReference === "PAY-BACK")!.driver, "owner");
    assert.equal(markerKeys(store.data).length, 0);
    ok("B3. a job taken back during an outage is moved back to the owner before the next payment can take his time");
  }

  {
    const { e, store } = env();
    store.ctl.listFails = true;
    const r = await reserveForCheckout(e, { booking: booking("U", "09:00"), reference: "chk-unreadable", channel: "website" }, quiet);
    assert.equal(r.ok, false, "an unreadable recovery list refuses (it can't be known whether something is waiting)");
    store.ctl.listFails = false;
    const after = await reserveForCheckout(e, { booking: booking("U", "09:00"), reference: "chk-readable", channel: "website" }, quiet);
    assert.equal(after.ok, true);
    const shadow = { ...(e as object), BOOKING_RESERVATIONS_MODE: "shadow" } as never;
    store.ctl.listFails = true;
    const watch = await reserveForCheckout(shadow, { booking: booking("V", "19:00"), reference: "chk-watch", channel: "website" }, quiet);
    store.ctl.listFails = false;
    assert.equal(watch.ok, true, "watch-only never refuses");
    ok("B4. an unreadable recovery list refuses new payments when enforced (watch-only never refuses)");
  }

  {
    const { e, ledger, store } = env();
    for (let i = 0; i < 25; i++) {
      const ref = `PAY-MANY-${String(i).padStart(2, "0")}`;
      const b = booking(ref, `${String(6 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`, { tripDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow() + (30 + i) * 86_400_000)) });
      store.data.set(`booking:ref:${ref}`, JSON.stringify(b));
      ledger.ctl.down = true;
      await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: ref }, quiet);
      ledger.ctl.down = false;
    }
    assert.equal(markerKeys(store.data).length, 25);
    assert.equal(await reconcilePending(e, Date.now(), quiet), false, "25 waiting, 20 per call: not done yet, so refuse");
    assert.equal(markerKeys(store.data).length, 5);
    assert.equal(await reconcilePending(e, Date.now(), quiet), true, "the rest are done on the next call");
    assert.equal(liveOf(await ledger.all()).filter((r) => String(r.paymentReference).startsWith("PAY-MANY-")).length, 25);
    ok("B5. more waiting than one call works through: payments stay refused until every booking is recovered");
  }

  {
    const { e, ledger, store } = env();
    const b = booking("PAY-STUCK", "13:00");
    store.data.set("booking:ref:PAY-STUCK", JSON.stringify(b));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-STUCK" }, quiet);
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    assert.equal(await reconcilePending(e, Date.now(), quiet), false, "a checkout's recovery attempt refuses while it fails");
    assert.equal(alerts.length, 0, "checkouts never alert");
    await scheduledReconcile(e, Date.now(), quiet);
    const note1 = JSON.parse(store.data.get("reservations:reconcile:PAY-STUCK")!);
    assert.ok(note1.alertedAt, "the scheduled pass tells the owner the first time recovery fails");
    await Promise.all([scheduledReconcile(e, Date.now(), quiet), ...[1, 2, 3, 4].map(() => reconcilePending(e, Date.now(), quiet))]);
    await scheduledReconcile(e, Date.now(), quiet);
    const note2 = JSON.parse(store.data.get("reservations:reconcile:PAY-STUCK")!);
    assert.equal(note2.alertedAt, note1.alertedAt, "told once, not at every retry");
    assert.equal(alerts.length, 1, "one alert across three passes and four checkouts");
    setAlertHookForTests(undefined);
    ledger.ctl.down = false;
    assert.equal(await reconcilePending(e, Date.now(), quiet), true);
    ok("B6. the owner is told once (by the scheduled pass, never by checkouts) when a booking's recovery fails");
  }

  {
    const { e, ledger, store } = env();
    // A ledger refusal that retrying can't change (a different payment already holds that claim) is reported, not
    // retried, so it can never pause every payment indefinitely.
    const b = booking("PAY-A", "17:00");
    const hold = await reserveForCheckout(e, { booking: b, reference: "chk-shared", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await confirmPaid(e, { booking: b, checkoutReference: "chk-shared", paymentReference: "PAY-A" }, quiet);
    const s = await confirmPaid(e, { booking: booking("PAY-B", "17:00"), checkoutReference: "chk-shared", paymentReference: "PAY-B" }, quiet);
    assert.equal(s.retrying, undefined);
    assert.ok(s.conflicts.some((c) => c.includes("could not be recorded")), "reported to the owner instead");
    assert.equal(markerKeys(store.data).length, 0, "no recovery marker for a refusal");
    void ledger;
    ok("B7. a refusal by the ledger itself is reported to the owner, never queued (no indefinite pause)");
  }

  // ── C. Simultaneous checkouts during recovery ────────────────────────────────────────────────
  {
    const { e, ledger, store } = env();
    const b = booking("PAY-REC", "10:00");
    store.data.set("booking:ref:PAY-REC", JSON.stringify(b));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-REC" }, quiet);
    // Five customers at once while the ledger is still unreachable: all refused.
    const down = await Promise.all([1, 2, 3, 4, 5].map((i) => reserveForCheckout(e, { booking: booking(`D${i}`, "10:00"), reference: `chk-down-${i}`, channel: "website" }, quiet)));
    assert.equal(down.filter((r) => r.ok).length, 0, "nothing goes through while recovery can't run");
    ledger.ctl.down = false;
    // Back up: five customers at once for the recovering booking's time, and five for a free time.
    const [same, free] = await Promise.all([
      Promise.all([1, 2, 3, 4, 5].map((i) => reserveForCheckout(e, { booking: booking(`S${i}`, "10:15"), reference: `chk-same-${i}`, channel: "website" }, quiet))),
      Promise.all([1, 2, 3, 4, 5].map((i) => reserveForCheckout(e, { booking: booking(`F${i}`, "15:00"), reference: `chk-free-${i}`, channel: "website" }, quiet))),
    ]);
    // A checkout that ran recovery while another was doing the same may be refused as "unavailable" and asked to
    // try again; what matters is that none takes the paid time and at most one takes the free time.
    assert.equal(same.filter((r) => r.ok).length, 0, "none of the five takes the time being recovered");
    assert.ok(free.filter((r) => r.ok).length <= 1, "at most one of the five takes the free time");
    const entries = liveOf(await ledger.all());
    assert.equal(entries.filter((r) => r.paymentReference === "PAY-REC").length, 1, "the recovering booking has exactly one entry");
    const at15 = entries.filter((r) => r.startMs < Date.parse(`${DAY}T16:00:00Z`) && r.endMs > Date.parse(`${DAY}T14:00:00Z`) && String(r.idempotencyKey).startsWith("chk:chk-free-"));
    assert.ok(at15.length <= 1, "no two holds on the free time");
    // Recovery is finished: one more try for the free time gets it if nobody did (the normal path).
    if (!free.some((r) => r.ok)) {
      const retry = await reserveForCheckout(e, { booking: booking("F9", "15:00"), reference: "chk-free-9", channel: "website" }, quiet);
      assert.equal(retry.ok, true);
    }
    assert.equal(markerKeys(store.data).length, 0);
    ok("C1. simultaneous checkouts: none while the ledger is down, none on the recovering booking's time, at most one on a free time");
  }

  // ── R. Independent review of #1243 (18 Dec 2026): each fails on the code before this round ─────────
  {
    // R1. Recovery must not release the entry it has just moved onto the booking's new time.
    const { e, ledger, store } = env();
    const b = booking("PAY-R1", "10:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
    const hold = await reserveForCheckout(e, { booking: b, reference: "chk-R1", channel: "website" }, quiet);
    assert.ok(hold.ok && hold.keys.length === 2);
    await attachCheckout(e, hold, "cs_test_R1", Date.now() + 30 * 60_000, quiet);
    // The outbound's confirmation lands, then the ledger drops before the return's.
    ledger.ctl.allow = 1;
    const s1 = await confirmPaid(e, { booking: b, checkoutReference: "chk-R1", paymentReference: "PAY-R1" }, quiet);
    ledger.ctl.allow = null;
    assert.equal(s1.confirmed, 1);
    assert.equal(s1.retrying, true);
    // Still in the outage, the owner moves the outbound from 10:00 to 14:00.
    ledger.ctl.down = true;
    const moved = { ...b, tripTime: "14:00" };
    store.data.set("booking:ref:PAY-R1", JSON.stringify(moved));
    await bookingChanged(e, b as never, moved as never, quiet);
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    const mine = liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-R1" && r.stage === "confirmed");
    const [outboundClaim] = (await import("../shared/booking-occupancy")).occupancyClaimsForBooking(moved as never, { reference: "PAY-R1" });
    assert.ok(mine.some((r) => r.startMs <= outboundClaim.startMs && r.endMs >= outboundClaim.endMs), "the outbound is protected at its new time");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL", "14:15"), reference: "chk-rival-R1", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a rival checkout at 14:15 is refused: recovery kept the moved entry");
    const free10 = await reserveForCheckout(e, { booking: booking("FREE", "10:00"), reference: "chk-free-R1", channel: "website" }, quiet);
    assert.equal(free10.ok, true, "the old 10:00 time is free again");
    assert.equal(markerKeys(store.data).length, 0);
    ok("R1. a payment half-confirmed, then moved during the same outage: recovery keeps the entry it moved onto the new time (no double booking)");
  }

  {
    // R2. A Smart Journey booking whose confirmation missed the ledger recovers (its own interval covers its leg).
    const { e, ledger, store } = env();
    const b = booking("PAY-SJ", "11:00");
    const [claim] = (await import("../shared/booking-occupancy")).occupancyClaimsForBooking(b as never, { reference: "PAY-SJ" });
    const interval = { startMs: claim.startMs + 20 * 60_000, endMs: claim.endMs - 40 * 60_000 }; // tighter than the ordinary window
    const hold = await reserveForCheckout(e, { booking: b, reference: "chk-SJ", channel: "smart-journey", smartJourney: { opportunityId: "drive-1@day", sourceRefs: ["SRC-1"] }, interval }, quiet);
    assert.ok(hold.ok && hold.keys.length === 1, "the discounted checkout holds its interval");
    await attachCheckout(e, hold, "cs_test_SJ", Date.now() + 30 * 60_000, quiet);
    store.data.set("booking:ref:PAY-SJ", JSON.stringify(b));
    ledger.ctl.down = true;
    const s2 = await confirmPaid(e, { booking: b, checkoutReference: "chk-SJ", paymentReference: "PAY-SJ" }, quiet);
    assert.equal(s2.retrying, true);
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered: the marker is cleared");
    const sj = liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-SJ");
    assert.equal(sj.length, 1);
    assert.equal(sj[0].stage, "confirmed");
    assert.deepEqual([sj[0].startMs, sj[0].endMs], [interval.startMs, interval.endMs], "its interval is not grown");
    const elsewhere = await reserveForCheckout(e, { booking: booking("ELSE", "17:00"), reference: "chk-else-SJ", channel: "website" }, quiet);
    assert.equal(elsewhere.ok, true, "payments are not paused afterwards");
    ok("R2. a Smart Journey payment whose confirmation missed the ledger recovers: its own interval counts as covering its journey (no 14-day pause)");
  }

  {
    // R3. A recovery list whose first page comes back empty (deleted keys still counted) is followed to the end.
    const { e, store } = env();
    store.ctl.emptyFirstPage = true;
    const r = await reserveForCheckout(e, { booking: booking("R3", "09:00"), reference: "chk-R3", channel: "website" }, quiet);
    store.ctl.emptyFirstPage = false;
    assert.equal(r.ok, true, "nothing waiting: not refused because of an empty first page");
    ok("R3. the recovery list is followed through its cursor: an empty first page doesn't pause payments");
  }

  {
    // R4. Recoveries running at the same moment record one entry, not one each.
    const { e, ledger, store } = env();
    const b = booking("PAY-DUP", "12:30");
    store.data.set("booking:ref:PAY-DUP", JSON.stringify(b));
    await markForReconcile(e, "PAY-DUP", { checkoutReference: "chk-never-held" });
    await Promise.all([recoverPending(e, Date.now(), quiet), recoverPending(e, Date.now(), quiet), scheduledReconcile(e, Date.now(), quiet)]);
    assert.equal(liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-DUP").length, 1, "one entry");
    ok("R4. three recoveries at once (a marker naming a checkout that never held anything): exactly one entry");
  }

  {
    // R5. A paid booking with no booking record yet (a quotation payment held for review) keeps its time held.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const b = booking("PAY-REVIEW", "15:00");
    ledger.ctl.down = true;
    const s5 = await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-REVIEW" }, quiet);
    ledger.ctl.down = false;
    assert.equal(s5.retrying, true);
    await scheduledReconcile(e, Date.now(), quiet);
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 1, "the marker stays until the booking is recorded");
    const clash = await reserveForCheckout(e, { booking: booking("C5", "15:15"), reference: "chk-c5", channel: "website" }, quiet);
    assert.equal(clash.ok, false, "a checkout over its time is refused");
    const other = await reserveForCheckout(e, { booking: booking("O5", "19:00"), reference: "chk-o5", channel: "website" }, quiet);
    assert.equal(other.ok, true, "other times are not paused");
    assert.equal(alerts.length, 1, "the owner is told once");
    // The booking is recorded: the next pass recovers it and the hold is replaced by its entry.
    store.data.set("booking:ref:PAY-REVIEW", JSON.stringify(b));
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0);
    assert.equal(liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-REVIEW").length, 1);
    setAlertHookForTests(undefined);
    ok("R5. a paid booking not recorded yet keeps its time held (only that time refused), the owner is told once, and it recovers when recorded");
  }

  {
    // R6. A recovery that keeps failing although the ledger answers stops pausing every payment after 15 minutes
    // and three tries: from then on only that booking's time is refused, and the owner is told.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const a = booking("PAY-A6", "08:00");
    const hold = await reserveForCheckout(e, { booking: a, reference: "chk-shared-6", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await confirmPaid(e, { booking: a, checkoutReference: "chk-shared-6", paymentReference: "PAY-A6" }, quiet);
    // A second payment wrongly naming the same checkout: recovery can never record it (the ledger refuses it).
    const b6 = booking("PAY-B6", "13:00");
    store.data.set("booking:ref:PAY-B6", JSON.stringify(b6));
    await markForReconcile(e, "PAY-B6", { checkoutReference: "chk-shared-6" });
    for (let i = 0; i < 3; i++) assert.equal(await reconcilePending(e, Date.now(), quiet), false, `try ${i + 1}: still pausing`);
    shiftMs += 16 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    const state = await recoverPending(e, Date.now(), quiet);
    assert.equal(state.done, true, "no longer pausing every payment");
    assert.ok(state.holds.some((h) => h.ref === "PAY-B6"), "its time stays held");
    const over = await reserveForCheckout(e, { booking: booking("X6", "13:15"), reference: "chk-x6", channel: "website" }, quiet);
    assert.equal(over.ok, false, "a checkout over its time is refused");
    const fine = await reserveForCheckout(e, { booking: booking("Y6", "18:00"), reference: "chk-y6", channel: "website" }, quiet);
    assert.equal(fine.ok, true, "others continue");
    assert.ok(alerts.some((l) => l.includes("PAY-B6") && l.includes("can't be recovered automatically")), "the owner is told");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    void ledger;
    ok("R6. a fault a retry can't fix: after 15 minutes and three tries only that booking's time stays refused, others continue, and the owner is told");
  }

  // ── R7–R17. Second independent review of #1243 (19 Dec 2026): each fails on the code before this round ─────
  {
    // R7. The owner reschedules a booking while its recovery is running: the entry for its new time is never released.
    const { e, ledger, store } = env();
    const b10 = booking("PAY-R7", "10:00");
    store.data.set("booking:ref:PAY-R7", JSON.stringify(b10));
    const hold = await reserveForCheckout(e, { booking: b10, reference: "chk-R7", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await attachCheckout(e, hold, "cs_test_R7", Date.now() + 30 * 60_000, quiet);
    ledger.ctl.down = true;
    const s7 = await confirmPaid(e, { booking: b10, checkoutReference: "chk-R7", paymentReference: "PAY-R7" }, quiet);
    ledger.ctl.down = false;
    assert.equal(s7.retrying, true);
    // The 5-minute pass has read the 10:00 record. As it confirms 10:00, the owner moves the booking to 14:00.
    const b14 = { ...b10, tripTime: "14:00" };
    ledger.ctl.beforeOp = async (op) => {
      if (op !== "confirm") return;
      ledger.ctl.beforeOp = null;
      store.data.set("booking:ref:PAY-R7", JSON.stringify(b14));
      await bookingChanged(e, b10 as never, b14 as never, quiet);
    };
    await scheduledReconcile(e, Date.now(), quiet);
    ledger.ctl.beforeOp = null;
    const [c14] = occupancyClaimsForBooking(b14 as never, { reference: "PAY-R7" });
    const entries = async () => liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-R7");
    assert.ok((await entries()).some((r) => r.startMs <= c14.startMs && r.endMs >= c14.endMs), "the entry for the new time is kept");
    assert.equal(markerKeys(store.data).length, 1, "the booking stays on the recovery list: that pass worked from the old record");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL7", "14:15"), reference: "chk-rival-R7", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a rival checkout at 14:15 is refused");
    assert.equal(markerKeys(store.data).length, 0, "the next pass (here, the rival's checkout) finishes the recovery");
    assert.deepEqual((await entries()).map((r) => pickupOf(r.startMs)), ["14:00"], "only the new time is held");
    const free10 = await reserveForCheckout(e, { booking: booking("FREE7", "10:00"), reference: "chk-free-R7", channel: "website" }, quiet);
    assert.equal(free10.ok, true, "the old 10:00 is free again");
    ok("R7. the owner reschedules a booking while its recovery runs: the new time's entry is kept, the booking stays on the list, and the next pass releases only the old time");
  }

  {
    // R8. A Smart Journey booking moved during an outage: its old commitment is not taken as covering the new time.
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    for (const paidDuringOutage of [false, true]) {
      const { e, ledger, store } = env();
      const ref = paidDuringOutage ? "PAY-R8B" : "PAY-R8A";
      const b = booking(ref, "11:00", { routeDurationMinutes: 90 });
      const [claim] = occupancyClaimsForBooking(b as never, { reference: ref });
      const pickup = claim.startMs + 30 * 60_000;
      // The commitment its fare was offered on: from 45 minutes before pickup to the end of the ride plus 15 minutes.
      const interval = { startMs: pickup - 45 * 60_000, endMs: pickup + (90 + 15) * 60_000 };
      const hold = await reserveForCheckout(e, { booking: b, reference: `chk-${ref}`, channel: "smart-journey", smartJourney: { opportunityId: `drive-${ref.toLowerCase()}@day`, sourceRefs: [`SRC-${ref}`] }, interval }, quiet);
      assert.ok(hold.ok);
      await attachCheckout(e, hold, `cs_test_${ref}`, Date.now() + 30 * 60_000, quiet);
      store.data.set(`booking:ref:${ref}`, JSON.stringify(b));
      if (paidDuringOutage) ledger.ctl.down = true;
      const s8 = await confirmPaid(e, { booking: b, checkoutReference: `chk-${ref}`, paymentReference: ref }, quiet);
      assert.equal(s8.retrying, paidDuringOutage ? true : undefined);
      // (Still) during an outage, the owner moves it to 12:00: the ride now runs to 13:30, past the old commitment (12:45).
      const moved = { ...b, tripTime: "12:00" };
      store.data.set(`booking:ref:${ref}`, JSON.stringify(moved));
      ledger.ctl.down = true;
      await bookingChanged(e, b as never, moved as never, quiet);
      ledger.ctl.down = false;
      await scheduledReconcile(e, Date.now(), quiet);
      const label = paidDuringOutage ? "paid and moved during the outage" : "moved during the outage";
      assert.equal(markerKeys(store.data).length, 0, `${label}: recovered`);
      const [now] = occupancyClaimsForBooking(moved as never, { reference: ref });
      const mine = liveOf(await ledger.all()).filter((r) => r.paymentReference === ref);
      assert.equal(mine.length, 1, `${label}: one entry (the old Smart Journey commitment is let go)`);
      assert.ok(mine[0].startMs <= now.startMs && mine[0].endMs >= now.endMs, `${label}: protected for the whole new time`);
      assert.equal(mine[0].conflict, null, `${label}: not flagged as a clash with itself`);
      const rival = await reserveForCheckout(e, { booking: booking(`RIVAL-${ref}`, "13:15"), reference: `chk-rival-${ref}`, channel: "website" }, quiet);
      assert.equal(rival.ok, false, `${label}: a 13:15 pickup is refused (the owner is still driving the moved booking)`);
    }
    assert.deepEqual(alerts, [], "nothing to tell the owner");
    setAlertHookForTests(undefined);
    ok("R8. a Smart Journey booking moved during an outage (paid before it, or during it): its new time is recorded in full and its old commitment let go, not taken as covering it");
  }

  {
    // R9. A marker that can't be read is left exactly as it is: a paid booking not recorded yet keeps its time held.
    const { e, ledger, store } = env();
    ledger.ctl.down = true;
    const s9 = await confirmPaid(e, { booking: booking("PAY-R9", "15:00"), checkoutReference: "", paymentReference: "PAY-R9" }, quiet);
    ledger.ctl.down = false;
    assert.equal(s9.retrying, true);
    const key = "reservations:reconcile:PAY-R9";
    const before = store.data.get(key);
    // One failed read of the marker during a checkout's recovery.
    store.ctl.failGet.set(key, 1);
    const during = await recoverPending(e, Date.now(), quiet);
    assert.equal(during.done, false, "what it holds can't be known at that moment: not done (refuse rather than risk)");
    assert.equal(store.data.get(key), before, "nothing was written over it");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL9", "15:15"), reference: "chk-rival-R9", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "on the next pass its paid time is still held");
    // A later write that can't read the marker never replaces the times it holds with none (e.g. a cancellation mark).
    store.ctl.failGet.set(key, 2);
    assert.equal(await markForReconcile(e, "PAY-R9", {}), false, "not written: it could have replaced the times held");
    assert.equal(store.data.get(key), before);
    ok("R9. a marker that can't be read is never written over: a paid booking not recorded yet keeps its time held");
  }

  {
    // R10. A payment recovered onto time another paid booking holds: the owner is told once, by the scheduled pass.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const a = booking("PAY-R10A", "10:00");
    store.data.set("booking:ref:PAY-R10A", JSON.stringify(a));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: a, checkoutReference: "", paymentReference: "PAY-R10A" }, quiet);
    ledger.ctl.down = false;
    // Before recovery runs, the owner moves another paid booking onto 10:00 (the ledger shows that time free).
    const bOld = booking("PAY-R10B", "17:00");
    await confirmPaid(e, { booking: bOld, checkoutReference: "", paymentReference: "PAY-R10B" }, quiet);
    const bNew = { ...bOld, tripTime: "10:00" };
    store.data.set("booking:ref:PAY-R10B", JSON.stringify(bNew));
    await bookingChanged(e, bOld as never, bNew as never, quiet);
    // A checkout's recovery records the payment (with the clash flagged) but never alerts: it is left for the scheduled pass.
    const other = await reserveForCheckout(e, { booking: booking("O10", "19:00"), reference: "chk-o10", channel: "website" }, quiet);
    assert.equal(other.ok, true, "the payment is recovered: other payments continue");
    assert.ok(liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-R10A")?.conflict, "the clash is flagged on its entry");
    assert.equal(alerts.length, 0, "checkouts never alert");
    assert.equal(markerKeys(store.data).length, 1, "kept for the scheduled pass to tell the owner");
    await scheduledReconcile(e, Date.now(), quiet);
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(alerts.length, 1, "told once");
    assert.ok(alerts[0].includes("PAY-R10A") && alerts[0].includes("clashes"), "about the clash");
    assert.equal(markerKeys(store.data).length, 0);
    setAlertHookForTests(undefined);
    ok("R10. a payment recovered onto time already paid for is flagged and the owner is told once, by the scheduled pass (a checkout's recovery leaves it for that pass)");
  }

  {
    // R11. A return booking whose return was moved during an outage: only the journey that moved is recorded again (the
    // outbound, held under its checkout's key, is not recorded a second time and flagged as a clash with itself).
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const b = booking("PAY-R11", "10:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
    const hold = await reserveForCheckout(e, { booking: b, reference: "chk-R11", channel: "website" }, quiet);
    assert.ok(hold.ok && hold.keys.length === 2);
    await attachCheckout(e, hold, "cs_test_R11", Date.now() + 30 * 60_000, quiet);
    assert.equal((await confirmPaid(e, { booking: b, checkoutReference: "chk-R11", paymentReference: "PAY-R11" }, quiet)).confirmed, 2);
    const moved = { ...b, returnTime: "20:00" };
    store.data.set("booking:ref:PAY-R11", JSON.stringify(moved));
    ledger.ctl.down = true;
    await bookingChanged(e, b as never, moved as never, quiet);
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    const mine = liveOf(await ledger.all()).filter((r) => r.paymentReference === "PAY-R11");
    assert.deepEqual(mine.map((r) => pickupOf(r.startMs)).sort(), ["10:00", "20:00"], "one entry per journey, at its current time");
    assert.ok(mine.every((r) => r.conflict === null), "no clash flagged");
    assert.deepEqual(alerts, [], "no false clash alert");
    assert.equal(markerKeys(store.data).length, 0);
    const free18 = await reserveForCheckout(e, { booking: booking("FREE11", "18:00"), reference: "chk-free-R11", channel: "website" }, quiet);
    assert.equal(free18.ok, true, "the return's old 18:00 is free again");
    setAlertHookForTests(undefined);
    ok("R11. a return moved during an outage: recovery records only the journey that moved (no second outbound entry, no false clash alert)");
  }

  {
    // R12. Each alert is sent once: first "payments are paused, retrying", then "can't be recovered automatically".
    const { e, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const a = booking("PAY-R12A", "08:00");
    const hold = await reserveForCheckout(e, { booking: a, reference: "chk-shared-12", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await confirmPaid(e, { booking: a, checkoutReference: "chk-shared-12", paymentReference: "PAY-R12A" }, quiet);
    const b12 = booking("PAY-R12B", "13:00");
    store.data.set("booking:ref:PAY-R12B", JSON.stringify(b12));
    await markForReconcile(e, "PAY-R12B", { checkoutReference: "chk-shared-12" });
    for (let i = 0; i < 6; i++) {
      await scheduledReconcile(e, Date.now(), quiet);
      shiftMs += 5 * 60_000;
    }
    const told = alerts.filter((l) => l.startsWith("PAY-R12B"));
    assert.equal(told.length, 2, "two different alerts, each once");
    assert.ok(told[0].includes("paused") && told[1].includes("can't be recovered automatically"));
    // A marker with no booking record and no times, reached first by a checkout, is left for the scheduled pass to tell.
    await markForReconcile(e, "PAY-R12C", { checkoutReference: "chk-gone-12" });
    const other = await reserveForCheckout(e, { booking: booking("O12", "19:00"), reference: "chk-o12", channel: "website" }, quiet);
    assert.equal(other.ok, true, "nothing to hold: payments continue");
    assert.ok(markerKeys(store.data).includes("reservations:reconcile:PAY-R12C"), "not cleared by a checkout");
    await scheduledReconcile(e, Date.now(), quiet);
    assert.ok(alerts.some((l) => l.startsWith("PAY-R12C") && l.includes("no booking record")), "the owner is told");
    assert.ok(!markerKeys(store.data).includes("reservations:reconcile:PAY-R12C"), "then cleared");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("R12. each alert is sent once and none is lost: 'payments paused, retrying', then 'can't be recovered automatically'; a marker a checkout reaches first is left for the scheduled pass to report");
  }

  {
    // R13. A marker with no remembered times whose booking record can't be read stops pausing every payment after 15
    // minutes and three tries (its times aren't known, so nothing extra can be held); the owner is told once.
    const { e, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    store.data.set("booking:ref:PAY-R13", JSON.stringify(booking("PAY-R13", "19:00")));
    store.ctl.failGet.set("booking:ref:PAY-R13", Infinity);
    await markForReconcile(e, "PAY-R13", {}); // e.g. a cancellation recorded during an outage
    const first = await reserveForCheckout(e, { booking: booking("X13", "07:00"), reference: "chk-x13-0", channel: "website" }, quiet);
    assert.equal(first.ok, false, "at first every payment waits (refuse rather than risk)");
    for (let i = 0; i < 3; i++) {
      await scheduledReconcile(e, Date.now(), quiet);
      shiftMs += 6 * 60_000;
    }
    const later = await reserveForCheckout(e, { booking: booking("X13", "07:00"), reference: "chk-x13-1", channel: "website" }, quiet);
    assert.equal(later.ok, true, "after 15 minutes and three tries other payments continue");
    await scheduledReconcile(e, Date.now(), quiet);
    await scheduledReconcile(e, Date.now(), quiet);
    const told = alerts.filter((l) => l.startsWith("PAY-R13"));
    assert.equal(told.length, 2, "told it is retrying, then (once) that it can't be recovered");
    assert.ok(told[1].includes("can't be recovered automatically") && told[1].includes("isn't known"));
    assert.equal(markerKeys(store.data).length, 1, "it stays on the list and recovers once its record can be read");
    store.ctl.failGet.delete("booking:ref:PAY-R13");
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0);
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("R13. a marker with no times whose booking can't be read stops pausing every payment after 15 minutes and three tries; the owner is told once; it recovers when readable");
  }

  {
    // R14. Failures while the ledger is unreachable don't count towards "3 tries / 15 minutes".
    const { e, ledger, store } = env();
    const b = booking("PAY-R14", "16:00");
    store.data.set("booking:ref:PAY-R14", JSON.stringify(b));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-R14" }, quiet);
    for (let i = 0; i < 4; i++) {
      await scheduledReconcile(e, Date.now(), quiet); // a 20-minute outage
      shiftMs += 5 * 60_000;
    }
    ledger.ctl.down = false;
    // The first try after the ledger is back hits one passing fault.
    ledger.ctl.beforeOp = async (op) => {
      if (op !== "confirm") return;
      ledger.ctl.beforeOp = null;
      throw new Error("transient fault (simulated)");
    };
    const st = await recoverPending(e, Date.now(), quiet);
    ledger.ctl.beforeOp = null;
    assert.equal(st.done, false, "still not done: one passing fault after an outage is not a fault a retry can't fix");
    assert.equal(st.holds.length, 0);
    assert.equal((await recoverPending(e, Date.now(), quiet)).done, true, "the next try recovers it");
    assert.equal(markerKeys(store.data).length, 0);
    shiftMs = 0;
    ok("R14. tries made while the ledger is unreachable don't count: after a long outage, one passing fault doesn't narrow the refusal");
  }

  {
    // R15. A driver profile that can't be read may be the owner's own: the job keeps his time.
    const { e, ledger, store } = env();
    const b = await paid(e, "PAY-R15", "10:00");
    const who = { name: "Sam Owner", profileKey: "sam-owner", email: "sam.driver@example.test" };
    store.ctl.failGet.set("driver:vehicle:sam-owner", Infinity);
    assert.equal(await createOwnerDriverCheck(store.kv)(who), true, "can't be told apart: his");
    await driverAssigned(e, b as never, "outbound", who, quiet);
    store.ctl.failGet.delete("driver:vehicle:sam-owner");
    const entry = liveOf(await ledger.all()).find((r) => r.paymentReference === "PAY-R15")!;
    assert.equal(entry.driver, "owner");
    assert.equal(entry.vehicle, "owner-car");
    const clash = await reserveForCheckout(e, { booking: booking("X15", "10:30"), reference: "chk-x15", channel: "website" }, quiet);
    assert.equal(clash.ok, false, "a clashing checkout is refused");
    ok("R15. a driver profile that can't be read counts as possibly the owner's own: the job keeps his time and car");
  }

  {
    // R16. Times held for a paid booking not recorded yet don't lapse after 14 days while they are still ahead.
    const { e, ledger, store } = env();
    const far = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow() + 40 * 86_400_000));
    const b = booking("PAY-R16", "15:00", { tripDate: far });
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-R16" }, quiet);
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    shiftMs += 20 * 86_400_000; // 20 days later: still not recorded, nothing written to the marker since
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL16", "15:15", { tripDate: far }), reference: "chk-rival-R16", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "its time is still held");
    assert.ok(await store.kv.get("reservations:reconcile:PAY-R16"), "its marker has not lapsed");
    shiftMs = 0;
    ok("R16. times held for a paid booking not recorded yet last until they have passed, not 14 days after the marker's last write");
  }

  {
    // R17. Marking a booking for reconciliation "checked" (the journey-time correction route) keeps what its marker holds.
    const { e, ledger, store } = env();
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: booking("PAY-R17", "15:00"), checkoutReference: "chk-R17", paymentReference: "PAY-R17" }, quiet);
    ledger.ctl.down = false;
    assert.equal(await markForReconcileChecked(e, "PAY-R17"), true, "stored and read back");
    const note = noteOf(store.data.get("reservations:reconcile:PAY-R17"));
    assert.equal(note.checkoutReference, "chk-R17", "its checkout is kept");
    assert.equal(note.windows?.length, 1, "its held times are kept");
    await recoverPending(e, Date.now(), quiet);
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL17", "15:15"), reference: "chk-rival-R17", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "and its time is still held");
    ok("R17. marking a booking for reconciliation (checked) merges into its marker: its checkout and held times are kept");
  }

  // ── R18–R23. Third independent review of #1243 (19 Dec 2026): each fails on the code before this round ─────────
  const mineOf = async (ledger: ReturnType<typeof fakeNamespace>, ref: string) => liveOf(await ledger.all()).filter((r) => r.paymentReference === ref);
  {
    // R18. KV is eventually consistent: for about a minute after the owner moves a booking, another location can still
    // serve the copy from before. A recovery pass reading that copy must not release the new time (which the ledger was
    // told about) or record the old one.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const b10 = booking("PAY-R18", "10:00");
    store.data.set("booking:ref:PAY-R18", JSON.stringify(b10));
    const hold = await reserveForCheckout(e, { booking: b10, reference: "chk-R18", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await attachCheckout(e, hold, "cs_test_R18", Date.now() + 30 * 60_000, quiet);
    // The payment's confirmation misses the ledger: the booking goes on the recovery list.
    ledger.ctl.down = true;
    const s18 = await confirmPaid(e, { booking: b10, checkoutReference: "chk-R18", paymentReference: "PAY-R18" }, quiet);
    ledger.ctl.down = false;
    assert.equal(s18.retrying, true);
    // Two minutes later, before any pass has run, the owner moves it to 14:00 and the ledger is told. Another location
    // keeps serving the 10:00 copy for a minute.
    shiftMs += 2 * 60_000;
    const b14 = { ...b10, tripTime: "14:00" };
    store.data.set("booking:ref:PAY-R18", JSON.stringify(b14));
    store.ctl.lag.set("booking:ref:PAY-R18", { value: JSON.stringify(b10), until: Date.now() + 60_000 });
    await bookingChanged(e, b10 as never, b14 as never, quiet);
    assert.deepEqual((await mineOf(ledger, "PAY-R18")).map((r) => pickupOf(r.startMs)), ["14:00"]);
    // The 5-minute pass runs at that other location ten seconds later.
    shiftMs += 10_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.deepEqual((await mineOf(ledger, "PAY-R18")).map((r) => pickupOf(r.startMs)), ["14:00"], "the new time is still held and the old one isn't recorded");
    assert.equal(markerKeys(store.data).length, 1, "the booking stays on the recovery list");
    const during = await reserveForCheckout(e, { booking: booking("RIVAL18", "14:15"), reference: "chk-rival-R18a", channel: "website" }, quiet);
    assert.equal(during.ok, false, "meanwhile a 14:15 checkout is refused");
    // The 14:00 entry alone refuses 14:15. The hold-off itself (review of #1246, round 3): an unrelated time is refused too,
    // because payments wait while a booking's record may be out of date.
    const elsewhere = await reserveForCheckout(e, { booking: booking("ELSE18", "18:30"), reference: "chk-else-R18a", channel: "website" }, quiet);
    assert.equal(elsewhere.ok, false, "meanwhile an unrelated 18:30 checkout is refused too: payments wait");
    if (!elsewhere.ok) assert.equal(elsewhere.message, RESERVATION_UNAVAILABLE_MESSAGE);
    // Once the copies have settled, the next pass finishes the recovery from the current booking.
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered");
    assert.deepEqual((await mineOf(ledger, "PAY-R18")).map((r) => pickupOf(r.startMs)), ["14:00"], "only the new time is held");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL18", "14:15"), reference: "chk-rival-R18b", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a 14:15 checkout is refused");
    if (!rival.ok) assert.equal(rival.message, RESERVATION_TAKEN_MESSAGE);
    const after = await reserveForCheckout(e, { booking: booking("ELSE18", "18:30"), reference: "chk-else-R18b", channel: "website" }, quiet);
    assert.equal(after.ok, true, "once recovered, the 18:30 checkout goes through");
    assert.deepEqual(alerts, [], "nothing to tell the owner");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("R18. a pass reading an out-of-date copy of a moved booking leaves it alone (the new time stays held, the old one isn't recorded) and payments wait meanwhile, also at unrelated times; once settled, it recovers with no alert");
  }

  {
    // R19. A booking moved while the ledger was down, read from an out-of-date copy: its marker is not cleared until its
    // new time is recorded.
    const { e, ledger, store } = env();
    const b = await paid(e, "PAY-R19", "10:00");
    store.data.set("booking:ref:PAY-R19", JSON.stringify(b));
    shiftMs += 60_000;
    const moved = { ...b, tripTime: "14:00" };
    store.data.set("booking:ref:PAY-R19", JSON.stringify(moved));
    store.ctl.lag.set("booking:ref:PAY-R19", { value: JSON.stringify(b), until: Date.now() + 60_000 });
    ledger.ctl.down = true;
    await bookingChanged(e, b as never, moved as never, quiet);
    ledger.ctl.down = false;
    shiftMs += 10_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 1, "kept: the copy read doesn't have the time its marker remembers");
    const during = await reserveForCheckout(e, { booking: booking("RIVAL19", "14:15"), reference: "chk-rival-R19a", channel: "website" }, quiet);
    assert.equal(during.ok, false, "meanwhile a 14:15 checkout is refused");
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered");
    assert.deepEqual((await mineOf(ledger, "PAY-R19")).map((r) => pickupOf(r.startMs)), ["14:00"], "the new time is recorded and the old one let go");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL19", "14:15"), reference: "chk-rival-R19b", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a 14:15 checkout is refused");
    const free10 = await reserveForCheckout(e, { booking: booking("FREE19", "10:00"), reference: "chk-free-R19", channel: "website" }, quiet);
    assert.equal(free10.ok, true, "10:00 is free again");
    shiftMs = 0;
    ok("R19. a booking moved during an outage and read from an out-of-date copy keeps its marker until its new time is recorded");
  }

  {
    // R20. The owner moves a booking while its recovery runs, and the re-read of the booking returns the copy from before
    // (KV): the ledger itself shows the change, so nothing is released and the booking stays on the list.
    const { e, ledger, store } = env();
    const b10 = booking("PAY-R20", "10:00");
    store.data.set("booking:ref:PAY-R20", JSON.stringify(b10));
    const hold = await reserveForCheckout(e, { booking: b10, reference: "chk-R20", channel: "website" }, quiet);
    assert.ok(hold.ok);
    await attachCheckout(e, hold, "cs_test_R20", Date.now() + 30 * 60_000, quiet);
    ledger.ctl.down = true;
    const s20 = await confirmPaid(e, { booking: b10, checkoutReference: "chk-R20", paymentReference: "PAY-R20" }, quiet);
    ledger.ctl.down = false;
    assert.equal(s20.retrying, true);
    shiftMs += 60_000;
    // The pass has read the 10:00 booking. As it confirms 10:00, the owner moves the booking to 14:00 (the ledger is
    // told), and the pass's location keeps serving the 10:00 copy for a minute.
    const b14 = { ...b10, tripTime: "14:00" };
    ledger.ctl.beforeOp = async (op) => {
      if (op !== "confirm") return;
      ledger.ctl.beforeOp = null;
      store.data.set("booking:ref:PAY-R20", JSON.stringify(b14));
      store.ctl.lag.set("booking:ref:PAY-R20", { value: JSON.stringify(b10), until: Date.now() + 60_000 });
      await bookingChanged(e, b10 as never, b14 as never, quiet);
    };
    await scheduledReconcile(e, Date.now(), quiet);
    ledger.ctl.beforeOp = null;
    assert.equal(markerKeys(store.data).length, 1, "the booking stays on the recovery list");
    // Once the copies have settled, the next pass lets go of the 10:00 it confirmed from the old copy.
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered");
    assert.deepEqual((await mineOf(ledger, "PAY-R20")).map((r) => pickupOf(r.startMs)), ["14:00"], "only the new time is held");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL20", "14:15"), reference: "chk-rival-R20", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a 14:15 checkout is refused");
    const free10 = await reserveForCheckout(e, { booking: booking("FREE20", "10:00"), reference: "chk-free-R20", channel: "website" }, quiet);
    assert.equal(free10.ok, true, "10:00 is free again");
    shiftMs = 0;
    ok("R20. a booking moved while its recovery runs, re-read from an out-of-date copy: the ledger shows the change, so it stays on the list and the next pass leaves only the new time held");
  }

  {
    // R21. A clash found while recovering a booking is still reported if a later journey of the same booking fails on that pass.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    await paid(e, "PAY-R21X", "10:00"); // another paid booking already has 10:00
    const b = booking("PAY-R21", "10:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
    store.data.set("booking:ref:PAY-R21", JSON.stringify(b));
    ledger.ctl.down = true;
    const s21 = await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-R21" }, quiet);
    ledger.ctl.down = false;
    assert.equal(s21.retrying, true);
    // A checkout's recovery records the outbound (flagged: 10:00 is already paid for); then the return hits a passing fault.
    let confirms = 0;
    ledger.ctl.beforeOp = async (op) => {
      if (op === "confirm" && ++confirms === 2) throw new Error("transient fault (simulated)");
    };
    const st = await recoverPending(e, Date.now(), quiet);
    ledger.ctl.beforeOp = null;
    assert.equal(st.done, false);
    assert.ok((await mineOf(ledger, "PAY-R21")).find((r) => pickupOf(r.startMs) === "10:00")?.conflict, "the outbound is recorded with its clash flagged");
    // The scheduled pass records the return, and tells the owner about the clash once.
    await scheduledReconcile(e, Date.now(), quiet);
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered");
    assert.deepEqual((await mineOf(ledger, "PAY-R21")).map((r) => pickupOf(r.startMs)).sort(), ["10:00", "18:00"]);
    assert.equal(alerts.length, 1, "told once");
    assert.ok(alerts[0].includes("PAY-R21 (outbound)") && alerts[0].includes("clashes"), "about the outbound's clash");
    setAlertHookForTests(undefined);
    ok("R21. a clash found on a pass that then fails on a later journey is kept, and the owner is told once when the booking is recovered");
  }

  {
    // R22. A Smart Journey booking whose return alone moved during an outage: its outbound keeps its Smart Journey entry
    // (not swapped for an ordinary window, which would overlap a neighbour and raise a false clash alert).
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const b = booking("PAY-R22", "11:00", { routeDurationMinutes: 45, returnJourney: true, returnDate: DAY, returnTime: "18:00" });
    const [out] = occupancyClaimsForBooking(b as never, { reference: "PAY-R22" });
    const pickup = out.startMs + 30 * 60_000;
    // The commitment its fare was offered on, worked out with the Smart Journey engine's own road time: it ends before the
    // ordinary window's ride does.
    const interval = { startMs: pickup - 20 * 60_000, endMs: pickup + 40 * 60_000 };
    const hold = await reserveForCheckout(e, { booking: b, reference: "chk-R22", channel: "smart-journey", smartJourney: { opportunityId: "drive-r22@day", sourceRefs: ["SRC-R22"] }, interval }, quiet);
    assert.ok(hold.ok && hold.keys.length === 2);
    await attachCheckout(e, hold, "cs_test_R22", Date.now() + 30 * 60_000, quiet);
    assert.equal((await confirmPaid(e, { booking: b, checkoutReference: "chk-R22", paymentReference: "PAY-R22" }, quiet)).confirmed, 2);
    // A neighbour at 12:15: clear of the commitment, but inside the outbound's ordinary window.
    await paid(e, "PAY-R22N", "12:15");
    // The return moves from 18:00 to 20:00 while the ledger is down.
    const moved = { ...b, returnTime: "20:00" };
    store.data.set("booking:ref:PAY-R22", JSON.stringify(moved));
    ledger.ctl.down = true;
    await bookingChanged(e, b as never, moved as never, quiet);
    ledger.ctl.down = false;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered");
    const mine = await mineOf(ledger, "PAY-R22");
    const sj = mine.find((r) => r.kind === "smart_journey") as (Record<string, unknown> & { startMs: number; endMs: number }) | undefined;
    assert.ok(sj, "the outbound keeps its Smart Journey entry");
    assert.deepEqual([sj.startMs, sj.endMs], [interval.startMs, interval.endMs], "at the commitment it was paid for");
    assert.deepEqual(sj.sourceRefs, ["SRC-R22"], "with the sources its fare rests on");
    assert.deepEqual(mine.filter((r) => r.kind === "booking").map((r) => pickupOf(r.startMs)), ["20:00"], "the return is held at its new time only");
    assert.ok(liveOf(await ledger.all()).every((r) => r.conflict === null), "nothing is flagged");
    assert.deepEqual(alerts, [], "no false clash alert");
    setAlertHookForTests(undefined);
    ok("R22. a Smart Journey booking whose return alone moved during an outage keeps its outbound's Smart Journey entry and sources; no false clash");
  }

  {
    // R23. Bookings that can't be finished yet (paid, but not recorded) no longer pause every payment for good when more
    // than one call's share are waiting, the one listed after them is recovered, and a marker whose time has passed is cleared.
    const { e, ledger, store } = env();
    const dayIn = (d: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow() + d * 86_400_000));
    ledger.ctl.down = true;
    // Paid during an outage, not recorded yet: one tomorrow (its time passes below), 21 more a month or more ahead.
    await confirmPaid(e, { booking: booking("PAY-R23-B", "09:00", { tripDate: dayIn(1) }), checkoutReference: "", paymentReference: "PAY-R23-B" }, quiet);
    for (let i = 0; i < 21; i++) {
      const ref = `PAY-R23-A${String(i).padStart(2, "0")}`;
      await confirmPaid(e, { booking: booking(ref, "09:00", { tripDate: dayIn(30 + i) }), checkoutReference: "", paymentReference: ref }, quiet);
    }
    // And a recorded booking whose confirmation missed too, listed after all of them.
    const z = booking("PAY-R23-Z", "16:00");
    store.data.set("booking:ref:PAY-R23-Z", JSON.stringify(z));
    await confirmPaid(e, { booking: z, checkoutReference: "", paymentReference: "PAY-R23-Z" }, quiet);
    ledger.ctl.down = false;
    assert.equal(markerKeys(store.data).length, 23);
    shiftMs += 2 * 86_400_000; // two days on: PAY-R23-B's time has passed
    const st = await recoverPending(e, Date.now(), quiet);
    assert.equal(st.done, true, "not paused: the bookings not recorded yet only hold their own times");
    assert.equal((await mineOf(ledger, "PAY-R23-Z")).length, 1, "the booking listed after them is recovered");
    assert.ok(!markerKeys(store.data).includes("reservations:reconcile:PAY-R23-B"), "the marker whose time has passed is cleared");
    assert.equal(markerKeys(store.data).length, 21, "the 21 not recorded yet stay");
    const over = await reserveForCheckout(e, { booking: booking("X23", "09:15", { tripDate: dayIn(30) }), reference: "chk-x23", channel: "website" }, quiet);
    assert.equal(over.ok, false, "a checkout over one of their times is refused");
    const fine = await reserveForCheckout(e, { booking: booking("Y23", "13:00"), reference: "chk-y23", channel: "website" }, quiet);
    assert.equal(fine.ok, true, "others continue");
    shiftMs = 0;
    ok("R23. more than one call's share of bookings that can't be finished yet no longer pause every payment: the rest are reached, only their own times are refused, and a marker whose time has passed is cleared");
  }

  {
    // R24. Review of #1246, round 2 (finding 8): a driver profile that can't be read no longer takes a job from the driver
    // it is confirmed with, or forces it onto a booking the owner already has with an alert that he accepted it himself.
    // A new acceptance that can't be told apart still keeps the owner's time.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const dan = { name: "Dan Driver", profileKey: "dan-driver" };
    const unreadable = async (fn: () => Promise<unknown>) => {
      store.ctl.failGet.set("driver:vehicle:dan-driver", Infinity);
      try {
        await fn();
      } finally {
        store.ctl.failGet.delete("driver:vehicle:dan-driver");
      }
    };
    const entryOf = async (ref: string) => liveOf(await ledger.all()).find((r) => r.paymentReference === ref)!;
    // (a) A job confirmed with Dan; the owner then books something of his own at the same time.
    const job = await paid(e, "PAY-R24", "10:00");
    await driverAssigned(e, job as never, "outbound", dan, quiet);
    assert.equal((await entryOf("PAY-R24")).driver, "dan-driver");
    await paid(e, "PAY-R24-OWN", "10:00");
    // Dan's acceptance is recorded again while his profile can't be read.
    await unreadable(() => driverAssigned(e, job as never, "outbound", dan, quiet));
    assert.equal((await entryOf("PAY-R24")).driver, "dan-driver", "the job stays with Dan");
    assert.ok(liveOf(await ledger.all()).every((r) => r.conflict === null), "nothing flagged");
    // (b) A job another driver had, now accepted by Dan while his profile can't be read, at a time the owner has something:
    // the owner's time is held already, so nothing is forced onto him.
    const b = await paid(e, "PAY-R24-B", "15:00");
    await driverAssigned(e, b as never, "outbound", "Sam Other", quiet);
    await paid(e, "PAY-R24-OWN2", "15:00");
    await unreadable(() => driverAssigned(e, b as never, "outbound", dan, quiet));
    assert.equal((await entryOf("PAY-R24-B")).conflict, null, "nothing flagged");
    // (c) The same when the owner is free then: the fail-safe moves it back onto him, so his time stays held.
    const c = await paid(e, "PAY-R24-C", "18:00");
    await driverAssigned(e, c as never, "outbound", "Sam Other", quiet);
    await unreadable(() => driverAssigned(e, c as never, "outbound", dan, quiet));
    assert.equal((await entryOf("PAY-R24-C")).driver, "owner", "can't be told apart: the owner's time is held");
    const rival = await reserveForCheckout(e, { booking: booking("X24", "18:15"), reference: "chk-x24", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a clashing checkout is refused");
    assert.deepEqual(alerts, [], "no alert: nothing was forced onto a booking he already has");
    setAlertHookForTests(undefined);
    ok("R24. a driver profile that can't be read doesn't take a confirmed job from its driver or force it onto the owner's own booking (no false alert); a new acceptance still keeps his time");
  }

  // ── R25–R28. Fourth independent review of #1243 (19 Dec 2026): each fails on the code before this round ─────────
  /** Owner moves a 10:00 booking's drop-off further away: 30 minutes' drive becomes 120, so it needs 09:30–12:30. */
  const further = (b: Record<string, unknown>) => ({ ...b, dropoffLabel: "Enniskillen BT74 6AA", routeDurationMinutes: 120 });
  {
    // R25. The out-of-date check compares whole times, start AND end. The drop-off moves during an outage; a pass reading
    // the old copy (09:30–11:00, the same start) must not take the old entry as covering the longer ride.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const near = await paid(e, "PAY-R25", "10:00");
    store.data.set("booking:ref:PAY-R25", JSON.stringify(near));
    shiftMs += 60_000;
    const far = further(near);
    store.data.set("booking:ref:PAY-R25", JSON.stringify(far));
    store.ctl.lag.set("booking:ref:PAY-R25", { value: JSON.stringify(near), until: Date.now() + 60_000 });
    ledger.ctl.down = true;
    await bookingChanged(e, near as never, far as never, quiet);
    ledger.ctl.down = false;
    shiftMs += 10_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 1, "kept: the copy read ends earlier than the time its note remembers");
    const during = await reserveForCheckout(e, { booking: booking("RIVAL25", "11:45"), reference: "chk-rival-R25a", channel: "website" }, quiet);
    assert.equal(during.ok, false, "meanwhile an 11:45 checkout is refused");
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered once the copies have settled");
    const [need] = occupancyClaimsForBooking(far as never, { reference: "PAY-R25" });
    const mine = await mineOf(ledger, "PAY-R25");
    assert.equal(mine.length, 1);
    assert.ok(mine[0].startMs <= need.startMs && mine[0].endMs >= need.endMs, "the whole longer ride is held, to 12:30");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL25", "11:45"), reference: "chk-rival-R25b", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "an 11:45 checkout is refused");
    if (!rival.ok) assert.equal(rival.message, RESERVATION_TAKEN_MESSAGE);
    assert.deepEqual(alerts, [], "nothing to tell the owner");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("R25. a drop-off moved further away during an outage, read from an out-of-date copy with the same start: recovery waits, then holds the whole longer ride (an 11:45 checkout is refused)");
  }

  {
    // R26. The owner takes a job back from another driver and moves its drop-off further away, both during one outage.
    // The pass that moves the job back to him must not make its old entry look like the ledger was just told of the
    // booking's time, so the old copy it reads is not taken as explaining the longer ride its note remembers.
    const { e, ledger, store } = env();
    const near = booking("PAY-R26", "10:00");
    store.data.set("booking:ref:PAY-R26", JSON.stringify(near));
    // A booking recorded after payment (its entry under the booking's own key, not a checkout's), accepted by Dan.
    assert.equal((await confirmPaid(e, { booking: near, checkoutReference: "", paymentReference: "PAY-R26" }, quiet)).confirmed, 1);
    await driverAssigned(e, near as never, "outbound", { name: "Dan Driver", mobile: "07700 900456" }, quiet);
    shiftMs += 10 * 60_000;
    ledger.ctl.down = true;
    await jobReturnedToOwner(e, near as never, "outbound", quiet);
    shiftMs += 1_000;
    const far = further(near);
    store.data.set("booking:ref:PAY-R26", JSON.stringify(far));
    store.ctl.lag.set("booking:ref:PAY-R26", { value: JSON.stringify(near), until: Date.now() + 60_000 });
    await bookingChanged(e, near as never, far as never, quiet);
    ledger.ctl.down = false;
    assert.equal(markerKeys(store.data).length, 2, "the take-back and the change both wait for recovery");
    shiftMs += 10_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal((await mineOf(ledger, "PAY-R26"))[0].driver, "owner", "the job is back on the owner");
    assert.deepEqual(markerKeys(store.data), ["reservations:reconcile:PAY-R26"], "the change waits: the copy read is older than it");
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered once the copies have settled");
    const [need] = occupancyClaimsForBooking(far as never, { reference: "PAY-R26" });
    const mine = await mineOf(ledger, "PAY-R26");
    assert.ok(mine.length === 1 && mine[0].startMs <= need.startMs && mine[0].endMs >= need.endMs, "the whole longer ride is held");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL26", "11:45"), reference: "chk-rival-R26", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "an 11:45 checkout is refused");
    shiftMs = 0;
    ok("R26. a job taken back and its drop-off moved in the same outage: moving it back to the owner doesn't count as the ledger being told of its time, so the longer ride is still recovered");
  }

  {
    // R27. A cancellation made during an outage, read from an out-of-date copy: the note says the booking was cancelled,
    // so recovery waits for the current record and then lets the time go.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const b = await paid(e, "PAY-R27", "10:00");
    store.data.set("booking:ref:PAY-R27", JSON.stringify(b));
    shiftMs += 60_000;
    const gone = { ...b, status: "cancelled", operationalStatus: "cancelled" };
    store.data.set("booking:ref:PAY-R27", JSON.stringify(gone));
    store.ctl.lag.set("booking:ref:PAY-R27", { value: JSON.stringify(b), until: Date.now() + 60_000 });
    ledger.ctl.down = true;
    await bookingChanged(e, b as never, gone as never, quiet);
    ledger.ctl.down = false;
    assert.equal(noteOf(store.data.get("reservations:reconcile:PAY-R27")).cancelled, true, "the note says the booking was cancelled");
    shiftMs += 10_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 1, "kept: the copy read still needs a time the cancellation freed");
    assert.equal((await mineOf(ledger, "PAY-R27")).length, 1, "meanwhile the time stays held");
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered once the copies have settled");
    assert.equal((await mineOf(ledger, "PAY-R27")).length, 0, "the cancelled booking's time is let go");
    const free = await reserveForCheckout(e, { booking: booking("FREE27", "10:15"), reference: "chk-free-R27", channel: "website" }, quiet);
    assert.equal(free.ok, true, "10:15 can be booked again");
    assert.deepEqual(alerts, [], "nothing to tell the owner");
    // A later change during the same outage that needs time again clears the mark (a booking taken off cancellation).
    await markForReconcile(e, "PAY-R27X", { windows: [{ startMs: 1, endMs: 2 }], changed: true, cancelled: true });
    await markForReconcile(e, "PAY-R27X", { windows: [{ startMs: 3, endMs: 4 }], changed: true, cancelled: false });
    assert.equal(noteOf(store.data.get("reservations:reconcile:PAY-R27X")).cancelled, undefined, "no longer marked cancelled");
    store.data.delete("reservations:reconcile:PAY-R27X");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("R27. a cancellation made during an outage and read from an out-of-date copy: its note says so, recovery waits, then lets the time go (no alert)");
  }

  {
    // R28. Watch-only checkouts and amendments do no recovery work (no recovery note or booking read; the 5-minute pass
    // does it), while an enforced checkout still refuses until recovery is done.
    const { e, ledger, store } = env();
    const b = booking("PAY-R28", "10:00");
    store.data.set("booking:ref:PAY-R28", JSON.stringify(b));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-R28" }, quiet);
    ledger.ctl.down = false;
    // Recovery can't finish yet: the booking can't be read for now (the ledger itself answers).
    store.ctl.failGet.set("booking:ref:PAY-R28", Infinity);
    const shadow = { ...(e as object), BOOKING_RESERVATIONS_MODE: "shadow" } as never;
    const recoveryReads = () => store.ctl.reads.filter((k) => k.includes("reservations:reconcile:") || k.startsWith("booking:ref:"));
    store.ctl.reads.length = 0;
    const watch = await reserveForCheckout(shadow, { booking: booking("W28", "10:15"), reference: "chk-w28", channel: "website" }, quiet);
    assert.equal(watch.ok, true, "watch-only never refuses");
    assert.deepEqual(recoveryReads(), [], "a watch-only checkout reads no recovery note and no booking");
    const own = await paid(shadow, "PAY-R28A", "18:00");
    store.ctl.reads.length = 0;
    const amend = await reserveAmendment(shadow, own as never, { ...own, tripTime: "19:00" } as never, {}, quiet);
    assert.equal(amend.ok, true, "watch-only never refuses an amendment");
    assert.deepEqual(recoveryReads(), [], "a watch-only amendment reads no recovery note either");
    assert.equal(markerKeys(store.data).length, 1, "the booking still waits for recovery");
    store.ctl.reads.length = 0;
    // Enforced, the same checkout is refused while recovery isn't done, although the ledger answers.
    const enforced = await reserveForCheckout(e, { booking: booking("E28", "15:00"), reference: "chk-e28", channel: "website" }, quiet);
    assert.equal(enforced.ok, false, "enforced: refused while recovery isn't done");
    if (!enforced.ok) assert.equal(enforced.message, RESERVATION_UNAVAILABLE_MESSAGE);
    assert.ok(recoveryReads().includes("reservations:reconcile:PAY-R28"), "enforced: the checkout works through the recovery list first");
    // Watch-only, the 5-minute pass does the work once the booking can be read.
    store.ctl.failGet.delete("booking:ref:PAY-R28");
    await scheduledReconcile(shadow, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "the 5-minute pass recovers it");
    assert.equal((await mineOf(ledger, "PAY-R28")).length, 1);
    ok("R28. watch-only checkouts and amendments do no recovery work (the 5-minute pass does it); enforced, a checkout still refuses while recovery isn't done");
  }

  {
    // R29. Review of #1246, round 3: the owner takes a job back from Dan while the ledger is down, then Dan accepts it again
    // while his profile can't be read. That acceptance, applied with the same care as any unsure one, supersedes the
    // take-back waiting for recovery: the next pass doesn't force the job onto the owner, flag it against the booking he
    // already has at that time, or alert him.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const dan = { name: "Dan Driver", profileKey: "dan-driver" };
    const job = await paid(e, "PAY-R29", "10:00");
    store.data.set("booking:ref:PAY-R29", JSON.stringify(job));
    await driverAssigned(e, job as never, "outbound", dan, quiet);
    await paid(e, "PAY-R29-OWN", "10:00"); // the owner's own booking at the same time, while Dan drives the job
    ledger.ctl.down = true;
    await jobReturnedToOwner(e, job as never, "outbound", quiet);
    ledger.ctl.down = false;
    assert.deepEqual(markerKeys(store.data), ["reservations:reconcile:owner:PAY-R29:outbound"], "the take-back waits for recovery");
    store.ctl.failGet.set("driver:vehicle:dan-driver", Infinity);
    await driverAssigned(e, job as never, "outbound", dan, quiet);
    store.ctl.failGet.delete("driver:vehicle:dan-driver");
    assert.deepEqual(markerKeys(store.data), [], "Dan's acceptance supersedes it");
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal((await mineOf(ledger, "PAY-R29"))[0].driver, "dan-driver", "the job stays with Dan, with whom it is confirmed");
    assert.ok(liveOf(await ledger.all()).every((r) => r.conflict === null), "nothing flagged");
    assert.deepEqual(alerts, [], "no alert");
    // The same acceptance while the ledger is still down leaves the take-back to be retried with the same care.
    ledger.ctl.down = true;
    await jobReturnedToOwner(e, job as never, "outbound", quiet);
    store.ctl.failGet.set("driver:vehicle:dan-driver", Infinity);
    await driverAssigned(e, job as never, "outbound", dan, quiet);
    store.ctl.failGet.delete("driver:vehicle:dan-driver");
    ledger.ctl.down = false;
    assert.equal((noteOf(store.data.get("reservations:reconcile:owner:PAY-R29:outbound")) as { unsureOf?: string }).unsureOf, "dan-driver", "kept, as an unsure acceptance");
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal((await mineOf(ledger, "PAY-R29"))[0].driver, "dan-driver");
    assert.deepEqual(markerKeys(store.data), []);
    assert.deepEqual(alerts, [], "still no alert");
    setAlertHookForTests(undefined);
    ok("R29. a job taken back during an outage and then accepted again by its driver while their profile can't be read: the acceptance supersedes the take-back (no forced move, no false clash, no alert)");
  }

  // ── R30–R31. Final review of the release (19 Dec 2026): each fails on the code before this change ─────────────────
  {
    // R30. An out-of-date copy that needs no time at all is never taken as current while the note remembers times. A
    // cancelled booking is taken off cancellation at a new time during an outage; a pass reading the old "cancelled" copy
    // must wait, not clear the note, and the new time is held once the copies settle.
    const { e, ledger, store } = env();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const b = await paid(e, "PAY-R30", "10:00");
    const gone = { ...b, status: "cancelled", operationalStatus: "cancelled" };
    await bookingChanged(e, b as never, gone as never, quiet);
    assert.equal((await mineOf(ledger, "PAY-R30")).length, 0, "the cancellation let the time go");
    store.data.set("booking:ref:PAY-R30", JSON.stringify(gone));
    shiftMs += 60_000;
    const back = { ...b, tripTime: "14:00" };
    store.data.set("booking:ref:PAY-R30", JSON.stringify(back));
    store.ctl.lag.set("booking:ref:PAY-R30", { value: JSON.stringify(gone), until: Date.now() + 60_000 });
    ledger.ctl.down = true;
    await bookingChanged(e, gone as never, back as never, quiet);
    ledger.ctl.down = false;
    assert.equal(markerKeys(store.data).length, 1, "the change waits for recovery");
    shiftMs += 10_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 1, "kept: the copy read needs no time, but its note remembers 14:00");
    const during = await reserveForCheckout(e, { booking: booking("RIVAL30", "14:15"), reference: "chk-rival-R30a", channel: "website" }, quiet);
    assert.equal(during.ok, false, "meanwhile a 14:15 checkout is refused");
    shiftMs += 5 * 60_000;
    await scheduledReconcile(e, Date.now(), quiet);
    assert.equal(markerKeys(store.data).length, 0, "recovered once the copies have settled");
    const [need] = occupancyClaimsForBooking(back as never, { reference: "PAY-R30" });
    const mine = await mineOf(ledger, "PAY-R30");
    assert.equal(mine.length, 1, "the new time is held");
    assert.ok(mine[0].startMs <= need.startMs && mine[0].endMs >= need.endMs, "the whole 14:00 journey is held");
    const rival = await reserveForCheckout(e, { booking: booking("RIVAL30", "14:15"), reference: "chk-rival-R30b", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a 14:15 checkout is refused");
    assert.deepEqual(alerts, [], "nothing to tell the owner");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("R30. an out-of-date copy that needs no time is not taken as current while the note remembers times: recovery waits, then holds the new time");
  }

  {
    // R31. A later change the ledger IS told of updates a recovery note still waiting for the booking (its times, and
    // whether it is cancelled), so recovery compares later copies with the latest change; no note is created otherwise.
    const { e, ledger, store } = env();
    const b = booking("PAY-R31", "10:00");
    store.data.set("booking:ref:PAY-R31", JSON.stringify(b));
    ledger.ctl.down = true;
    await confirmPaid(e, { booking: b, checkoutReference: "", paymentReference: "PAY-R31" }, quiet);
    ledger.ctl.down = false;
    const waitingAt = noteOf(store.data.get("reservations:reconcile:PAY-R31")) as { windows?: Array<{ startMs: number }> };
    assert.equal(pickupOf(waitingAt.windows?.[0]?.startMs ?? 0), "10:00", "the note remembers 10:00");
    const moved = { ...b, tripTime: "14:00" };
    store.data.set("booking:ref:PAY-R31", JSON.stringify(moved));
    await bookingChanged(e, b as never, moved as never, quiet);
    const latest = noteOf(store.data.get("reservations:reconcile:PAY-R31")) as { windows?: Array<{ startMs: number }>; cancelled?: boolean };
    assert.equal(pickupOf(latest.windows?.[0]?.startMs ?? 0), "14:00", "the waiting note now remembers 14:00");
    assert.notEqual(latest.cancelled, true);
    const gone = { ...moved, status: "cancelled", operationalStatus: "cancelled" };
    await bookingChanged(e, moved as never, gone as never, quiet);
    assert.equal(noteOf(store.data.get("reservations:reconcile:PAY-R31")).cancelled, true, "and that it was cancelled");
    // A booking with no waiting note gets none from a change the ledger was told of.
    const fresh = env();
    const other = await paid(fresh.e, "PAY-R31B", "18:00");
    await bookingChanged(fresh.e, other as never, { ...other, tripTime: "19:00" } as never, quiet);
    assert.equal(markerKeys(fresh.store.data).length, 0, "no note is created");
    ok("R31. a later change the ledger is told of updates the recovery note still waiting for the booking (times, cancelled); none is created otherwise");
  }

  console.log(`\nAll owner-profile and recovery checks passed (${passed}). Fictional people and bookings; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
