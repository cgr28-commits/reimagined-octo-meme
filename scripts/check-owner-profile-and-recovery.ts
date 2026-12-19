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
  reconcilePending,
  recoverPending,
  reserveForCheckout,
  scheduledReconcile,
  setAlertHookForTests,
  RESERVATION_TAKEN_MESSAGE,
  RESERVATION_UNAVAILABLE_MESSAGE,
} from "../workers/addresses/src/booking-reservations-wiring";
import { createOwnerDriverCheck, isOwnersOwnDriver, mobileDigits, registrationKey } from "../workers/addresses/src/owner-driver-identity";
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
  const ctl = { down: false, allow: null as number | null };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ctl.down) throw new Error("Durable Object unreachable (simulated outage)");
        if (ctl.allow !== null) {
          if (ctl.allow <= 0) throw new Error("Durable Object unreachable (simulated outage mid-way)");
          ctl.allow--;
        }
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
  const ctl = { listFails: false, getFails: false, emptyFirstPage: false };
  const kv = {
    async get(key: string, type?: string) {
      if (ctl.getFails) throw new Error("KV unavailable (simulated)");
      const v = data.get(key);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
      if (ctl.listFails) throw new Error("KV list unavailable (simulated)");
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

  console.log(`\nAll owner-profile and recovery checks passed (${passed}). Fictional people and bookings; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
