/**
 * Booking protection: jobs the owner marks paid in Booking jobs hold his time (independent audit 18 Dec 2026, B2;
 * fixed 19 Dec 2026). "Mark paid" made driver jobs and a calendar entry but never reached the reservation ledger,
 * and the job has no paid booking record, so the self-check and the activation backfill could not see it either:
 * a website customer could book and pay for the same time.
 *
 * Now every journey is put in the ledger under the job's own reference (the one its driver jobs carry) BEFORE the
 * job is marked paid; refused under enforcement if the ledger can't be reached; moved by an edit on the Driver page;
 * released when the job is cancelled; checked by the hourly self-check (never reported as an unknown payment) and
 * included in the activation backfill.
 *
 * Review of #1246 (19 Dec 2026): a reference another booking already uses is refused at mark-paid (two jobs marked paid
 * as "CASH" released each other's time); a Driver-page move that overlaps the old time moves the reservation instead of
 * growing it; an old entry is released once the job, read back from Booking jobs, still needs what was recorded (it
 * never was); marked paid again under a new reference, the time moves to it with no clash flagged against itself; jobs
 * sharing a reference from before are all protected by the backfill; and no route lookup is made while reservations
 * are off.
 *
 * Review of #1246, round 2 (19 Dec 2026): a Driver-page move whose job record can't be saved still confirms the time
 * the owner will drive (and he is told; saving again puts the record right); a move or a new reference whose second
 * step misses the ledger is recovered from the job itself; and a new reference releases only this job's own entries
 * under the old one, never another job's that shares it.
 *
 * Review of #1246, round 3 (19 Dec 2026): a job whose record is behind its driver job keeps the driver job's time when it
 * is marked paid again or backfilled (it was "corrected" back to the record's old time, and that time released); a job
 * paid online and marked paid again under a receipt number isn't held a second time (a false clash alert); and the
 * "record not updated" alert says the new time is reserved only when it was.
 *
 * Follow-up to #1246 (20 Dec 2026): the refund flow cancels a job's booking but leaves the job showing "paid". A job whose
 * booking was cancelled in full (every driver job cancelled, nothing marked paid since) holds no time: no false "missing"
 * from the self-check, and the backfill doesn't hold it again; the same with the Driver page's copy of the job. A job
 * marked paid again holds its time, one journey cancelled leaves the other held, older jobs sharing a reference stay as
 * before, and a cancelled booking's time still held is reported. A journey moved on the Driver page moves the job and its
 * Driver-page copy, and its new time is held.
 *
 * Real ledger class, in-memory KV, fictional jobs, no network.
 *
 * Run: npx tsx scripts/check-booking-job-ledger.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { confirmPaid, markForReconcile, reserveForCheckout, scheduledReconcile, setAlertHookForTests } from "../workers/addresses/src/booking-reservations-wiring";
import { saveA2aQuoteRequest } from "../workers/addresses/src/a2a-quote-store";
import { createBookingJobFromSubmission, handleBookingJobMarkPaidRequest } from "../workers/addresses/src/booking-job-handlers";
import { getBookingJob } from "../workers/addresses/src/booking-job-store";
import { handleDriverUpdateBookingRequest } from "../workers/addresses/src/driver-booking-handlers";
import { createTrackingJobFromBooking, findTrackingJobsByPaymentReference, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { handleDriverAssignRequest } from "../workers/addresses/src/driver-assignment-handlers";
import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";
import { scheduledSmartJourneySelfCheck } from "../workers/addresses/src/smart-journey-self-check-wiring";
import { lastSelfCheckReport } from "../workers/addresses/src/smart-journey-self-check";
import { handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { bookingJobLedgerBooking, repairCancelledBookingTime } from "../workers/addresses/src/booking-protection-paths";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
// The ledger reads Date.now(), so a hold lapsing an hour later can be tested.
const realNow = Date.now.bind(Date);
let shiftMs = 0;
Date.now = () => realNow() + shiftMs;
const ownerEmails: string[] = [];
/** Route lookups attempted (Google place search, road router): none may be made while reservations are off. */
let routeLookups = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (/googleapis\.com|\/route\/v1\//.test(url)) routeLookups++;
  // The self-check's owner email (captured, never sent).
  if (url === "https://api.resend.com/emails") {
    ownerEmails.push(String((JSON.parse(String(init?.body ?? "{}")) as { subject?: string }).subject ?? ""));
    return Response.json({ id: `re_${ownerEmails.length}` });
  }
  return new Response(JSON.stringify({ error: "no network in this check" }), { status: 503 });
}) as typeof fetch;

function ledgerNamespace() {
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
  /** `failOp`: ledger operations that fail as if the ledger had become unreachable part-way. */
  const ctl = { down: false, failOp: null as null | ((op: string) => boolean) };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ctl.down) throw new Error("Durable Object unreachable (simulated outage)");
        if (ctl.failOp?.(String((JSON.parse(String(init.body)) as { op?: string }).op))) throw new Error("Durable Object unreachable (simulated, part-way)");
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, ctl, ledger: reservationLedger(ns) };
}
/** `failPut`: writes of matching keys fail (KV failing for a moment). `afterPut`: runs after a write (something else saving meanwhile). */
const kvCtl = { failPut: null as null | ((key: string) => boolean), afterPut: null as null | ((key: string) => void | Promise<void>) };
function memoryKv() {
  const data = new Map<string, string>();
  return {
    async get(key: string, type?: unknown) {
      const v = data.get(key);
      if (v == null) return null;
      const t = typeof type === "object" && type ? (type as { type?: string }).type : type;
      return t === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      if (kvCtl.failPut?.(key)) throw new Error("KV write failed (simulated)");
      data.set(key, value);
      await kvCtl.afterPut?.(key);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
      const keys = [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).sort();
      const limit = opts?.limit ?? 1000;
      return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit, cursor: "" };
    },
  } as unknown as KVNamespace;
}

const quiet = () => undefined;
const DAY = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + offset * 86_400_000));
const D = DAY(30);
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
const OWNER_KEY = "owner-key-booking-jobs";
let jobCounter = 90100;

function setup(mode = "enforce") {
  const { ns, ctl, ledger } = ledgerNamespace();
  const kv = memoryKv();
  const env: Record<string, unknown> = { TRACKING_STORE: kv, BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: mode, OWNER_ACCESS_KEY: OWNER_KEY, SMART_JOURNEY_SELF_CHECK: "1", SMART_JOURNEY_EXPECTED_MODE: mode, RESEND_API_KEY: "re_test_never_sent" };
  const newJob = async (time: string, extra: Record<string, unknown> = {}) => {
    jobCounter += 1;
    const job = await createBookingJobFromSubmission(kv, {
      bookingReference: `MATNI-${jobCounter}`,
      kind: "booking-request",
      booking: {
        customerName: "Alex Example",
        customerEmail: "phone.customer@example.invalid",
        mobileNumber: "07700900456",
        tripLabel: "Airport transfer",
        pickupLabel: "Lisburn BT28 1AA",
        dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
        tripDate: D,
        tripTime: time,
        passengers: 2,
        suitcases: 1,
        vehicle: "Standard Saloon (1–4 passengers)",
        ...extra,
      },
    });
    assert.ok(job);
    return job!;
  };
  const markPaid = async (id: string, body: Record<string, unknown> = {}) => {
    const res = await handleBookingJobMarkPaidRequest(
      new Request("https://worker.example/booking-jobs/mark-paid", { method: "POST", headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ id, amountPaidLabel: "£55.00", ...body }) }),
      env as never,
      null,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const live = async (ref?: string) =>
    (await ledger.list(0, 9e15)).reservations.filter((r) => r.stage !== "released" && r.stage !== "invalidated" && (!ref || r.paymentReference === ref));
  const rival = async (time: string, date = D) =>
    (
      await reserveForCheckout(
        env as never,
        { booking: { paymentReference: "x", tripDate: date, tripTime: time, pickupLabel: "Lisburn BT28 1AA", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", routeDurationMinutes: 30, vehicle: "Standard Saloon (1–4 passengers)" } as never, reference: `CK-R-${Math.random().toString(36).slice(2, 9)}`, channel: "website" },
        quiet,
      )
    ).ok;
  const edit = async (token: string, changes: Record<string, unknown>) => {
    const res = await handleDriverUpdateBookingRequest(
      new Request("https://worker.example/driver/bookings/update", { method: "POST", headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ token, ...changes }) }),
      env as never,
      null,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  return { env, kv, ctl, ledger, newJob, markPaid, live, rival, edit };
}

async function main() {
  // ── 1. Marking a job paid holds every journey; a rival is refused ───────────────────────────────────
  {
    const t = setup();
    const job = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    const res = await t.markPaid(job.id);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const mine = await t.live(job.id);
    assert.deepEqual(mine.map((r) => [r.stage, r.kind, r.driver, r.vehicle, hhmm(r.startMs + 30 * 60_000)]).sort(), [
      ["confirmed", "booking", "owner", "owner-car", "10:00"],
      ["confirmed", "booking", "owner", "owner-car", "17:00"],
    ], "both journeys are held under the job's own reference, on the owner");
    assert.ok(mine.every((r) => r.idempotencyKey.startsWith(`paid:${job.id}:`)), "keyed like every recorded booking");
    assert.equal(await t.rival("10:00"), false, "a website customer is refused for the outward time");
    assert.equal(await t.rival("17:00", DAY(33)), false, "and for the return");
    // Marked paid again (e.g. a second tap): nothing doubles.
    assert.equal((await t.markPaid(job.id)).status, 200);
    assert.equal((await t.live(job.id)).length, 2, "no duplicate reservations");
    ok("1. marking a booking job paid holds every journey under the job's reference (repeat-safe); a rival is refused");
  }

  // ── 2. Ledger unreachable while enforced: nothing is marked paid ───────────────────────────────────
  {
    const t = setup();
    const job = await t.newJob("11:00");
    t.ctl.down = true;
    const res = await t.markPaid(job.id);
    assert.equal(res.status, 503, "refused: the time could not be held");
    assert.match(String(res.json.error), /not been marked paid/);
    assert.equal((await getBookingJob(t.kv, job.id))?.status, "awaiting_payment", "the job is unchanged");
    assert.equal((await findTrackingJobsByPaymentReference(t.kv, job.id)).length, 0, "no driver job was made");
    t.ctl.down = false;
    assert.equal((await t.markPaid(job.id)).status, 200, "once the ledger is back, marking paid works");
    assert.equal((await t.live(job.id)).length, 1);
    // Watch-only never refuses.
    const w = setup("shadow");
    const wj = await w.newJob("11:00");
    w.ctl.down = true;
    assert.equal((await w.markPaid(wj.id)).status, 200, "watch-only: marked paid even with the ledger down");
    ok("2. enforced: with the ledger unreachable the job is not marked paid (nothing changes); watch-only never refuses");
  }

  // ── 3. Moved on the Driver page: the reservation and the job follow ────────────────────────────────
  {
    const t = setup();
    const job = await t.newJob("09:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const res = await t.edit(leg.token, { tripTime: "12:30" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "12:30", "the booking job shows the new time");
    assert.deepEqual((await t.live(job.id)).map((r) => hhmm(r.startMs + 30 * 60_000)), ["12:30"]);
    assert.equal(await t.rival("12:30"), false);
    assert.equal(await t.rival("09:00"), true, "the old time is free again");
    // Ledger down while enforced: the edit is refused, nothing changes.
    t.ctl.down = true;
    const refused = await t.edit(leg.token, { tripTime: "15:00" });
    t.ctl.down = false;
    assert.equal(refused.status, 503);
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "12:30");
    assert.equal((await findTrackingJobsByPaymentReference(t.kv, job.id))[0].tripTime, "12:30", "the driver job is unchanged");
    assert.deepEqual((await t.live(job.id)).map((r) => hhmm(r.startMs + 30 * 60_000)), ["12:30"]);
    ok("3. an edit on the Driver page moves the job's reservation and the job; refused (nothing changed) if the ledger is unreachable");
  }

  // ── 4. Cancelled: its time is released ─────────────────────────────────────────────────────────────
  {
    const t = setup();
    const job = await t.newJob("14:00", { returnJourney: true, returnDate: DAY(32), returnTime: "08:00" });
    assert.equal((await t.markPaid(job.id)).status, 200);
    assert.equal((await t.live(job.id)).length, 2);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal((await t.live(job.id)).length, 0, "both journeys released");
    assert.equal(await t.rival("14:00"), true, "the time is available again");
    ok("4. cancelling the job releases every journey's reservation");
  }

  // ── 5. The hourly self-check knows these jobs: no "unknown payment", and a missing one is reported ──
  {
    const t = setup();
    const job = await t.newJob("10:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    let report = (await lastSelfCheckReport(t.kv))!;
    assert.ok(report, "the self-check ran");
    const short = job.id.slice(-8);
    // (Road time can't be measured without a network here, so its estimate is reported as such: that is the
    // journey-time report, not a protection problem.)
    const protectionIssues = new Set(["unknown", "missing", "stale_time", "duplicate", "wrong_driver", "cancelled"]);
    assert.deepEqual(report.issues.filter((i) => i.ref === short && protectionIssues.has(i.type)).map((i) => i.type), [], `no protection issue for a protected job: ${JSON.stringify(report.issues)}`);
    assert.ok(report.counts.activeBookings >= 1, "the job is counted as a booking");
    // Its reservation goes missing: the self-check says so.
    for (const r of await t.live(job.id)) await t.ledger.release({ id: r.id }, "test: lost");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    report = (await lastSelfCheckReport(t.kv))!;
    assert.ok(report.issues.some((i) => i.type === "missing" && i.ref === short), "a booking job without its reservation is reported missing");
    ok("5. the hourly self-check treats paid booking jobs as bookings: none reported as an unknown payment, a lost reservation reported missing");
  }

  // ── 6. The activation backfill includes them ───────────────────────────────────────────────────────
  {
    // Marked paid while reservations were off: nothing reached the ledger.
    const off = setup("off");
    const job = await off.newJob("16:30");
    assert.equal((await off.markPaid(job.id)).status, 200);
    const env = { ...off.env, BOOKING_RESERVATIONS_MODE: "enforce" };
    assert.equal((await off.live(job.id)).length, 0);
    const res = await handleReservationsActivation(
      new Request("https://worker.example/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) }),
      env as never,
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual((await off.live(job.id)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]), [["confirmed", "16:30"]], "the backfill recorded the job");
    ok("6. the activation backfill records paid booking jobs that are not yet in the ledger");
  }

  // ── 7. One reference, one booking: a reference another booking uses is refused, in every mode ──────
  {
    for (const mode of ["enforce", "off"]) {
      const t = setup(mode);
      const a = await t.newJob("10:00");
      assert.equal((await t.markPaid(a.id, { paymentReference: "CASH" })).status, 200);
      const b = await t.newJob("15:00");
      const refused = await t.markPaid(b.id, { paymentReference: "CASH" });
      assert.equal(refused.status, 409, `${mode}: a second job marked paid as "CASH" is refused: ${`${refused.status} ${refused.json.code ?? ""} ${refused.json.error ?? ""}`}`);
      assert.equal(refused.json.code, "payment_reference_in_use");
      assert.match(String(refused.json.error), /already used by another booking \(MATNI-\d+\).*has not been marked paid.*different reference/);
      const stillB = (await getBookingJob(t.kv, b.id))!;
      assert.deepEqual([stillB.status, stillB.paymentReference ?? null], ["awaiting_payment", null], "the second job is unchanged");
      assert.equal((await findTrackingJobsByPaymentReference(t.kv, "CASH")).length, 1, "no driver job is shared with it");
      if (mode === "enforce") {
        assert.deepEqual((await t.live("CASH")).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]), [["confirmed", "10:00"]], "the first job keeps its time");
        assert.equal(await t.rival("10:00"), false, "a website customer is still refused for the first job's time");
      }
      // Another job's own reference (its id), or a booking paid online, is refused the same way.
      const c = await t.newJob("17:00");
      assert.equal((await t.markPaid(c.id, { paymentReference: b.id })).status, 409, "another job's id is that job's reference");
      await savePaidBookingRecord(t.kv, { paymentReference: "pi_online_test_1", tripDate: D, tripTime: "07:00", status: "confirmed" } as never);
      const online = await t.markPaid(c.id, { paymentReference: "pi_online_test_1" });
      assert.equal(online.status, 409);
      assert.match(String(online.json.error), /belongs to a booking paid online/);
      // The job's own reference is fine: marked paid again, and a blank reference (its own id) for the others.
      assert.equal((await t.markPaid(a.id, { paymentReference: "CASH" })).status, 200, "marked paid again under its own reference");
      assert.equal((await t.markPaid(b.id)).status, 200, "left blank: the job's own reference");
      assert.equal((await getBookingJob(t.kv, b.id))?.paymentReference, b.id);
    }
    ok("7. a payment reference another booking already uses (another job's reference or id, or an online payment) is refused in every mode; nothing changes and the first job keeps its time");
  }

  // ── 8. A Driver-page move overlapping the old time moves the reservation (it never grows) ─────────
  {
    const t = setup();
    const job = await t.newJob("09:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    for (const time of ["10:00", "11:00"]) {
      const res = await t.edit(leg.token, { tripTime: time });
      assert.equal(res.status, 200, `${res.status} ${res.json.code ?? ""} ${res.json.error ?? ""}`);
      const saved = (await getBookingJob(t.kv, job.id))!;
      assert.equal(saved.tripTime, time);
      const [claim] = occupancyClaimsForBooking(bookingJobLedgerBooking(saved), { reference: job.id });
      const mine = await t.live(job.id);
      assert.deepEqual(
        mine.map((r) => [r.stage, r.startMs, r.endMs, r.conflict]),
        [["confirmed", claim.startMs, claim.endMs, null]],
        `moved to ${time}: one entry, exactly the job's new time, no clash flagged against itself (held ${mine.map((r) => `${hhmm(r.startMs)}-${hhmm(r.endMs)}`).join(", ")})`,
      );
    }
    assert.equal(await t.rival("08:00"), true, "the time it moved away from is free again (it was kept when the reservation grew)");
    assert.equal(await t.rival("11:00"), false, "the new time is protected");
    ok("8. Driver-page moves that overlap the old time (09:00 → 10:00 → 11:00) move the reservation each time instead of growing it");
  }

  // ── 9. An entry left at an old time is released once the job, read back, still needs what was recorded ──
  {
    const t = setup("shadow");
    const job = await t.newJob("10:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    t.ctl.down = true;
    assert.equal((await t.edit(leg.token, { tripTime: "14:00" })).status, 200, "watch-only: the edit is saved with the ledger down");
    t.ctl.down = false;
    assert.deepEqual((await t.live(job.id)).map((r) => hhmm(r.startMs + 30 * 60_000)), ["10:00"], "the ledger still holds the old time");
    assert.equal((await t.markPaid(job.id)).status, 200, "marked paid again");
    assert.deepEqual((await t.live(job.id)).map((r) => hhmm(r.startMs + 30 * 60_000)), ["14:00"], "the new time is recorded and the old entry released");
    // The activation backfill does the same.
    const job2 = await t.newJob("16:00");
    assert.equal((await t.markPaid(job2.id)).status, 200);
    const [leg2] = await findTrackingJobsByPaymentReference(t.kv, job2.id);
    t.ctl.down = true;
    assert.equal((await t.edit(leg2.token, { tripTime: "18:30" })).status, 200);
    t.ctl.down = false;
    const res = await handleReservationsActivation(
      new Request("https://worker.example/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) }),
      t.env as never,
    );
    assert.equal(res.status, 200, `${res.status} ${(res.body as { error?: string }).error ?? ""}`);
    assert.deepEqual((await t.live(job2.id)).map((r) => hhmm(r.startMs + 30 * 60_000)), ["18:30"], "the backfill released the old entry too");
    ok("9. a booking job's entry left at an old time is released (by marking it paid again, or by the activation backfill) once the job read back from Booking jobs needs the new time");
  }

  // ── 10. Marked paid again under a new reference: the time moves to it, nothing flagged ───────────
  {
    const t = setup();
    const job = await t.newJob("13:00", { returnJourney: true, returnDate: DAY(34), returnTime: "09:15" });
    assert.equal((await t.markPaid(job.id)).status, 200);
    assert.equal((await t.live(job.id)).length, 2);
    const res = await t.markPaid(job.id, { paymentReference: "CARD-7781" });
    assert.equal(res.status, 200, `${res.status} ${res.json.code ?? ""} ${res.json.error ?? ""}`);
    assert.equal((await t.live(job.id)).length, 0, "the old reference holds nothing");
    const moved = await t.live("CARD-7781");
    assert.deepEqual(moved.map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]).sort(), [["confirmed", "09:15"], ["confirmed", "13:00"]], "both journeys now held under the new reference");
    assert.ok(moved.every((r) => r.conflict === null), `no clash flagged against its own earlier entries: ${JSON.stringify(moved.map((r) => r.conflict))}`);
    assert.equal(await t.rival("13:00"), false);
    assert.equal(await t.rival("09:15", DAY(34)), false);
    ok("10. a job marked paid again under a new reference has its time moved to it: the old reference releases everything, nothing is flagged as a clash");
  }

  // ── 11. Jobs that already share a reference (from before it was checked) are all protected ────────
  {
    const t = setup();
    const a = await t.newJob("08:00");
    const b = await t.newJob("19:00");
    for (const j of [a, b]) await saveBookingJob(t.kv, { ...j, status: "paid", paymentReference: "CASH-OLD", paidAt: new Date().toISOString() });
    const res = await handleReservationsActivation(
      new Request("https://worker.example/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) }),
      t.env as never,
    );
    assert.equal(res.status, 200, `${res.status} ${(res.body as { error?: string }).error ?? ""}`);
    assert.deepEqual((await t.live("CASH-OLD")).map((r) => hhmm(r.startMs + 30 * 60_000)).sort(), ["08:00", "19:00"], "both jobs' times are held; neither releases the other's");
    assert.equal(await t.rival("08:00"), false);
    assert.equal(await t.rival("19:00"), false);
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    const protectionIssues = new Set(["unknown", "missing", "stale_time", "duplicate", "wrong_driver", "cancelled", "false_clash"]);
    assert.deepEqual(report.issues.filter((i) => protectionIssues.has(i.type)), [], `both jobs are checked, nothing reported: ${JSON.stringify(report.issues)}`);
    ok("11. two jobs already sharing a reference are both protected by the activation backfill (neither releases the other's time) and both checked by the self-check");
  }

  // ── 12. Reservations off: no route lookup when a job is marked paid or moved ─────────────────────
  {
    const t = setup("off");
    t.env.GOOGLE_PLACES_API_KEY = "test-key";
    routeLookups = 0;
    const job = await t.newJob("12:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    assert.equal((await t.edit(leg.token, { dropoffLabel: "Bangor Marina, Bangor BT20 5ED" })).status, 200);
    assert.equal(routeLookups, 0, "no route lookup is made while reservations are off");
    assert.equal((await getBookingJob(t.kv, job.id))?.dropoffLabel, "Bangor Marina, Bangor BT20 5ED", "the job still follows its driver job");
    ok("12. with reservations off, marking a job paid and changing its address make no route lookup");
  }

  // ── 13. Moved on the Driver page, but the job record can't be saved: the time he will drive is confirmed ──────
  {
    const t = setup();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const job = await t.newJob("10:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    // The driver job saves at 15:00, but every write of the job record fails.
    kvCtl.failPut = (key) => key === `booking-job:${job.id}`;
    const res = await t.edit(leg.token, { tripTime: "15:00" });
    kvCtl.failPut = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok((res.json.warnings as string[] | undefined)?.includes("Booking job could not be updated"), "the response says the job record wasn't updated");
    assert.equal((await findTrackingJobsByPaymentReference(t.kv, job.id))[0].tripTime, "15:00", "the driver job shows 15:00");
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "10:00", "the job record is behind");
    assert.deepEqual((await t.live(job.id)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]), [["confirmed", "15:00"]], "the time he will drive is confirmed and the old one let go");
    shiftMs += 60 * 60_000;
    assert.equal(await t.rival("15:00"), false, "an hour later a 15:00 checkout is still refused");
    assert.equal(await t.rival("10:00"), true, "10:00 is free");
    shiftMs = 0;
    assert.equal(alerts.length, 1, "the owner is told once");
    assert.match(alerts[0], new RegExp(`^${job.id}: Booking jobs not updated after your move to 15:00 .*New time reserved; save it again on the Driver page\\.$`));
    // Saving the driver job again, with nothing changed, puts the job record right.
    const again = await t.edit(leg.token, { tripTime: "15:00" });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.warnings, undefined);
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "15:00", "the job record now shows 15:00");
    assert.deepEqual((await t.live(job.id)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000), r.conflict]), [["confirmed", "15:00", null]], "still one entry, nothing flagged");
    assert.equal(alerts.length, 1);
    // (b) The same while the ledger also drops before the reservation is moved: the move goes on the recovery list, and
    // recovery holds the driver job's time (not the record's) until the job is saved again.
    const D2 = DAY(31);
    const job2 = await t.newJob("11:00", { tripDate: D2 });
    assert.equal((await t.markPaid(job2.id)).status, 200);
    const [leg2] = await findTrackingJobsByPaymentReference(t.kv, job2.id);
    kvCtl.failPut = (key) => key === `booking-job:${job2.id}`;
    t.ctl.failOp = (op) => op !== "hold";
    const res2 = await t.edit(leg2.token, { tripTime: "16:00" });
    kvCtl.failPut = null;
    t.ctl.failOp = null;
    assert.equal(res2.status, 200, JSON.stringify(res2.json));
    assert.ok(await t.kv.get(`reservations:reconcile:${job2.id}`), "the move is on the recovery list");
    shiftMs += 60 * 60_000; // the hold made before the move has lapsed
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal(await t.rival("16:00", D2), false, "the driver job's time stays held although the job record still shows 11:00");
    assert.ok(await t.kv.get(`reservations:reconcile:${job2.id}`), "kept until the record is put right");
    assert.equal(alerts.length, 2, `told once (when the record couldn't be saved): ${JSON.stringify(alerts)}`);
    assert.match(alerts[1], new RegExp(`^${job2.id}: Booking jobs not updated after your move to 16:00 `));
    const again2 = await t.edit(leg2.token, { tripTime: "16:00" });
    assert.equal(again2.status, 200, JSON.stringify(again2.json));
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal(await t.kv.get(`reservations:reconcile:${job2.id}`), null, "recovered once saved again");
    assert.equal((await getBookingJob(t.kv, job2.id))?.tripTime, "16:00");
    assert.deepEqual((await t.live(job2.id)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000), r.conflict]), [["confirmed", "16:00", null]]);
    assert.equal(await t.rival("11:00", D2), true, "11:00 is free");
    assert.equal(alerts.length, 2, "nothing else to tell him");
    shiftMs = 0;
    setAlertHookForTests(undefined);
    ok("13. a Driver-page move whose job record can't be saved: the driver job's time is confirmed (not just held), the owner is told once, and saving again puts the record right (also when the move missed the ledger too)");
  }

  // ── 14. A move or a new reference whose second step misses the ledger is recovered from the job itself ─────────
  {
    const t = setup();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const marker = (ref: string) => t.kv.get(`reservations:reconcile:${ref}`);
    // (a) Moved on the Driver page: the new time is held, then the ledger drops before the reservation is moved.
    const job = await t.newJob("10:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    t.ctl.failOp = (op) => op !== "hold";
    const res = await t.edit(leg.token, { tripTime: "15:00" });
    t.ctl.failOp = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "15:00");
    assert.ok(await marker(job.id), "the move is on the recovery list");
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal(await marker(job.id), null, "recovered");
    assert.deepEqual((await t.live(job.id)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000), r.conflict]), [["confirmed", "15:00", null]], "the new time confirmed, the old one let go");
    // (b) Marked paid again under a new reference: the ledger drops before its old entries are let go.
    const job2 = await t.newJob("12:00");
    assert.equal((await t.markPaid(job2.id)).status, 200);
    t.ctl.failOp = (op) => op !== "hold";
    const re = await t.markPaid(job2.id, { paymentReference: "RCPT-14" });
    t.ctl.failOp = null;
    assert.equal(re.status, 200, JSON.stringify(re.json));
    assert.ok(await marker("RCPT-14"), "the new reference is on the recovery list");
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal(await marker("RCPT-14"), null, "recovered");
    assert.equal((await t.live(job2.id)).length, 0, "the old reference holds nothing");
    assert.deepEqual((await t.live("RCPT-14")).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000), r.conflict]), [["confirmed", "12:00", null]], "held under the new reference, nothing flagged");
    shiftMs += 60 * 60_000;
    assert.equal(await t.rival("15:00"), false);
    assert.equal(await t.rival("12:00"), false);
    assert.equal(await t.rival("10:00"), true, "the time moved away from is free");
    shiftMs = 0;
    assert.deepEqual(alerts, [], "no alert (no 'booking isn't recorded yet')");
    setAlertHookForTests(undefined);
    ok("14. a booking job's move, or its new reference, whose second step misses the ledger is recovered from the job itself: new time confirmed, old one let go, no wrong alert");
  }

  // ── 15. A new reference lets go of only this job's own entries under the old one ───────────────────────────────
  {
    const t = setup();
    const a = await t.newJob("08:00");
    const b = await t.newJob("19:00");
    for (const j of [a, b]) await saveBookingJob(t.kv, { ...j, status: "paid", paymentReference: "CASH-OLD", paidAt: new Date().toISOString() });
    const act = await handleReservationsActivation(
      new Request("https://worker.example/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) }),
      t.env as never,
    );
    assert.equal(act.status, 200);
    assert.deepEqual((await t.live("CASH-OLD")).map((r) => hhmm(r.startMs + 30 * 60_000)).sort(), ["08:00", "19:00"]);
    // Job A is marked paid again under its own receipt number.
    const res = await t.markPaid(a.id, { paymentReference: "RCPT-A" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual((await t.live("CASH-OLD")).map((r) => hhmm(r.startMs + 30 * 60_000)), ["19:00"], "job B's time is still held under the shared reference");
    assert.deepEqual((await t.live("RCPT-A")).map((r) => [hhmm(r.startMs + 30 * 60_000), r.conflict]), [["08:00", null]], "job A's time moved to its new reference");
    assert.equal(await t.rival("19:00"), false, "a rival is refused for job B's time");
    assert.equal(await t.rival("08:00"), false, "and for job A's");
    ok("15. two jobs sharing a reference: marking one paid again under a new reference lets go of only its own entries; the other's time stays held");
  }

  // ── Review of #1246, round 3 ─────────────────────────────────────────────────────────────────────────────────────
  /** A job moved on the Driver page from 10:00 to 15:00 whose job record couldn't be saved: the record still shows 10:00. */
  const behindJob = async (t: ReturnType<typeof setup>, opts: { date?: string; ledgerDown?: boolean } = {}) => {
    const job = await t.newJob("10:00", opts.date ? { tripDate: opts.date } : {});
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    kvCtl.failPut = (key) => key === `booking-job:${job.id}`;
    if (opts.ledgerDown) t.ctl.down = true;
    const res = await t.edit(leg.token, { tripTime: "15:00" });
    t.ctl.down = false;
    kvCtl.failPut = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await findTrackingJobsByPaymentReference(t.kv, job.id))[0].tripTime, "15:00", "the driver job shows 15:00");
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "10:00", "the job record is behind its driver job");
    return job;
  };
  const activate = (t: ReturnType<typeof setup>) =>
    handleReservationsActivation(
      new Request("https://worker.example/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) }),
      t.env as never,
    );
  const pickups = async (t: ReturnType<typeof setup>, ref: string) => (await t.live(ref)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]);
  const protectionIssueTypes = new Set(["unknown", "missing", "stale_time", "duplicate", "wrong_driver", "cancelled", "false_clash"]);

  // ── 16. A record behind its driver job, marked paid again under its reference: the driver job's time stays held ─────
  {
    const t = setup();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const job = await behindJob(t);
    assert.deepEqual(await pickups(t, job.id), [["confirmed", "15:00"]], "the time he will drive is held");
    const again = await t.markPaid(job.id);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.deepEqual(await pickups(t, job.id), [["confirmed", "15:00"]], "still 15:00 only: the record's 10:00 isn't recorded again, and 15:00 isn't released");
    assert.equal(await t.rival("15:00"), false, "a 15:00 checkout is refused");
    assert.equal(await t.rival("10:00"), true, "10:00 stays free");
    assert.equal(alerts.length, 1, "nothing to tell him beyond the record not being updated");
    setAlertHookForTests(undefined);
    ok("16. a job whose record is behind its driver job, marked paid again under its reference: the driver job's 15:00 stays held and the record's old 10:00 isn't recorded again");
  }

  // ── 17. The activation backfill and the self-check work from the time a behind record's driver job shows ─────────
  {
    setAlertHookForTests(() => undefined);
    // (a) The ledger holds the driver job's time: the self-check finds nothing wrong, and the backfill keeps it.
    const t = setup();
    const job = await behindJob(t);
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    const short = job.id.slice(-8);
    assert.deepEqual(report.issues.filter((i) => i.ref === short && protectionIssueTypes.has(i.type)).map((i) => i.type), [], `the self-check checks the time he will drive: ${JSON.stringify(report.issues)}`);
    const res = await activate(t);
    assert.equal(res.status, 200, `${res.status} ${(res.body as { error?: string }).error ?? ""}`);
    assert.deepEqual(await pickups(t, job.id), [["confirmed", "15:00"]], "the backfill keeps 15:00 and doesn't record 10:00");
    assert.equal(await t.rival("15:00"), false, "a 15:00 checkout is refused");
    // (b) Watch-only, with the ledger down at the move: the ledger still holds the record's 10:00. The backfill run before
    // enforcement holds the time he will drive and lets 10:00 go.
    const w = setup("shadow");
    const job2 = await behindJob(w, { date: DAY(31), ledgerDown: true });
    assert.deepEqual(await pickups(w, job2.id), [["confirmed", "10:00"]], "nothing reached the ledger at the move");
    assert.equal((await activate(w)).status, 200);
    assert.deepEqual(await pickups(w, job2.id), [["confirmed", "15:00"]], "the backfill holds 15:00 and lets 10:00 go");
    setAlertHookForTests(undefined);
    ok("17. a job whose record is behind its driver job: the self-check checks the driver job's time, and the activation backfill holds it (keeping it, or moving the ledger to it), never the record's old time");
  }

  // ── 18. A job paid online, marked paid again under a receipt number: its time isn't held a second time ─────────────
  {
    const t = setup();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    // An enquiry priced with a personalised quote that the customer paid online: the booking is recorded under the online
    // payment, which holds the time, and the enquiry is marked paid under that reference (as the quote's payment does).
    const job = await t.newJob("11:30");
    const online = "pi_online_test_18";
    const { bookingJobId: _id, ...trip } = bookingJobLedgerBooking({ ...job, status: "paid", paymentReference: online });
    void _id;
    await savePaidBookingRecord(t.kv, { ...trip, status: "confirmed" } as never);
    assert.equal((await confirmPaid(t.env as never, { booking: trip as never, checkoutReference: "", paymentReference: online }, quiet)).confirmed, 1);
    await saveA2aQuoteRequest(t.kv, { reference: "MATNI-AQ-90018", paymentToken: "tok-test-18", status: "CONFIRMED", paymentReference: online, bookingJobId: job.id } as never);
    await saveBookingJob(t.kv, { ...job, status: "paid", paymentReference: online, sentQuoteReference: "MATNI-AQ-90018", paidAt: new Date().toISOString() });
    // The owner marks it paid again under his receipt number.
    const res = await t.markPaid(job.id, { paymentReference: "RCPT-18" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(await t.live("RCPT-18"), [], "the trip isn't held a second time under the receipt");
    assert.deepEqual((await t.live(online)).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000), r.conflict]), [["confirmed", "11:30", null]], "the online booking still holds it, nothing flagged");
    assert.deepEqual(alerts, [], "no false clash alert");
    assert.equal(await t.rival("11:30"), false, "a rival is refused");
    // The activation backfill and the hourly self-check leave it to its online booking as well.
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live("RCPT-18"), [], "the backfill doesn't hold it again either");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `nothing reported: ${JSON.stringify(report.issues)}`);
    setAlertHookForTests(undefined);
    ok("18. a job paid online, marked paid again under a receipt number: its time stays held once, by its online booking (no second entry, no false clash alert; the backfill and self-check agree)");
  }

  // ── 20. A job whose online booking was cancelled, then paid in cash under a receipt: its own time is held ─────────
  {
    const t = setup();
    // As 18, but the online booking was cancelled (the customer then paid cash): its record no longer holds the time.
    const job = await t.newJob("11:30");
    const online = "pi_online_test_20";
    const { bookingJobId: _id, ...trip } = bookingJobLedgerBooking({ ...job, status: "paid", paymentReference: online });
    void _id;
    await savePaidBookingRecord(t.kv, { ...trip, status: "cancelled", operationalStatus: "cancelled" } as never);
    await saveA2aQuoteRequest(t.kv, { reference: "MATNI-AQ-90020", paymentToken: "tok-test-20", status: "CONFIRMED", paymentReference: online, bookingJobId: job.id } as never);
    await saveBookingJob(t.kv, { ...job, status: "awaiting_payment", sentQuoteReference: "MATNI-AQ-90020" });
    const res = await t.markPaid(job.id, { paymentReference: "RCPT-20" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual((await t.live("RCPT-20")).map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]), [["confirmed", "11:30"]], "the cash payment holds the time under the receipt");
    assert.equal(await t.rival("11:30"), false, "a rival is refused");
    // The backfill keeps it held under the receipt too.
    assert.equal((await activate(t)).status, 200);
    assert.equal((await t.live("RCPT-20")).length, 1, "still held once after the backfill");
    ok("20. a job whose online booking was cancelled, then paid in cash under a receipt number: its own time is held (a rival is refused)");
  }

  // ── 19. "Record not updated" alert: it says the new time is reserved only when it was ────────────────────────────────
  {
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const wording = (ref: string) => new RegExp(`^${ref}: Booking jobs not updated after your move to 15:00 [^.]*\\. Save it again on the Driver page\\.$`);
    // Watch-only with the ledger down at the move: nothing was reserved.
    const w = setup("shadow");
    const job = await behindJob(w, { ledgerDown: true });
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], wording(job.id));
    assert.doesNotMatch(alerts[0], /reserved/i, "it doesn't say the new time was reserved");
    // Reservations off: the same.
    const off = setup("off");
    const job2 = await behindJob(off);
    assert.equal(alerts.length, 2);
    assert.match(alerts[1], wording(job2.id));
    // Enforced, the time was held: it says so.
    const t = setup();
    const job3 = await behindJob(t);
    assert.match(alerts[2], new RegExp(`^${job3.id}: Booking jobs not updated after your move to 15:00 [^.]*\\. New time reserved; save it again on the Driver page\\.$`));
    setAlertHookForTests(undefined);
    ok("19. the 'Booking jobs not updated' alert says the new time is reserved only when it was (not in watch-only mode with the ledger down, nor with reservations off)");
  }

  // ── 21. Older jobs sharing one payment reference: cancelling one keeps the other's time ──────────────────────────
  {
    const t = setup();
    // Two jobs paid under the same reference before each booking needed its own (saved as they were then).
    const a = await t.newJob("10:00");
    assert.equal((await t.markPaid(a.id, { paymentReference: "CASH-OLD-21" })).status, 200);
    const b = await t.newJob("15:00");
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: "CASH-OLD-21", paidAt: new Date().toISOString() });
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual((await pickups(t, "CASH-OLD-21")).map((x) => x[1]).sort(), ["10:00", "15:00"], "both jobs hold their time under the shared reference");
    // The first job is cancelled through the refund flow, from its own driver job.
    const leg = (await findTrackingJobsByPaymentReference(t.kv, "CASH-OLD-21")).find((j) => j.tripTime === "10:00")!;
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: "CASH-OLD-21",
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: "cancel-shared-21",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual((await pickups(t, "CASH-OLD-21")).map((x) => x[1]), ["15:00"], "only the cancelled job's time is let go");
    assert.equal(await t.rival("15:00"), false, "the other job's time stays held: a rival is refused");
    assert.equal(await t.rival("10:00"), true, "the cancelled job's time is free again");
    ok("21. two older jobs sharing one payment reference: cancelling one through the refund flow keeps the other's time");
  }

  // ── 22. A job cancelled through the refund flow: no false "missing", and the backfill doesn't hold it again ───────
  {
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-22-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `no false alert for the cancelled job: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live(job.id), [], "the activation backfill doesn't hold the cancelled job's time again");
    assert.equal(await t.rival("13:00"), true, "its time stays free");
    ok("22. a job cancelled through the refund flow: the hourly self-check doesn't report it missing, and the backfill doesn't hold its time again");
  }

  // ── 23. An online booking moved, then cancelled, with a linked job still at the old time: nothing is held again ───────
  {
    const t = setup();
    const job = await t.newJob("16:00");
    const online = "pi_online_test_23";
    const { bookingJobId: _id, ...trip } = bookingJobLedgerBooking({ ...job, status: "paid", paymentReference: online });
    void _id;
    // The online booking was moved to 11:30; the job linked to it still shows 16:00 (amendments don't update Booking jobs).
    const moved = { ...trip, tripTime: "11:30", status: "confirmed", customerName: "Alex Example", customerEmail: "phone.customer@example.invalid", mobileNumber: "07700900456" };
    await savePaidBookingRecord(t.kv, moved as never);
    assert.equal((await confirmPaid(t.env as never, { booking: moved as never, checkoutReference: "", paymentReference: online }, quiet)).confirmed, 1);
    // Its driver job, made when it was paid and moved with it.
    assert.ok(await createTrackingJobFromBooking(t.kv, moved as never, online));
    await saveBookingJob(t.kv, { ...job, status: "paid", paymentReference: online, paidAt: new Date().toISOString() });
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: online,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: "cancel-23",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(await t.live(online), [], "nothing is held under the cancelled booking");
    assert.equal(await t.rival("16:00"), true, "the linked job's old time isn't held again");
    assert.equal(await t.rival("11:30"), true, "nor the booking's own time");
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live(online), [], "the backfill doesn't hold it again either");
    ok("23. an online booking moved and then cancelled, with a linked job still at the old time: nothing is held again (now or by the backfill)");
  }

  // ── 24. Marked paid again after a refund-flow cancellation: it holds its time again (also via the backfill) ─────────
  {
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-24-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(await t.live(job.id), [], "cancelled: its time is let go");
    // Later the customer pays after all, and the owner marks the job paid again while reservations are off.
    await new Promise((r) => setTimeout(r, 5));
    t.env.BOOKING_RESERVATIONS_MODE = "off";
    assert.equal((await t.markPaid(job.id)).status, 200);
    t.env.BOOKING_RESERVATIONS_MODE = "enforce";
    assert.equal((await activate(t)).status, 200);
    assert.equal((await t.live(job.id)).length, 1, "the activation backfill holds the job's time again");
    assert.equal(await t.rival("13:00"), false, "a rival is refused");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `nothing reported: ${JSON.stringify(report.issues)}`);
    ok("24. a job marked paid again after a refund-flow cancellation holds its time again (the backfill holds it; nothing reported)");
  }

  // ── 25. One journey of a return job cancelled through the refund flow: the other journey keeps its time ─────────────
  {
    const t = setup();
    const job = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    assert.equal((await t.markPaid(job.id)).status, 200);
    const outbound = (await findTrackingJobsByPaymentReference(t.kv, job.id)).find((l) => l.journeyLeg !== "return")!;
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: outbound.token,
      cancelLeg: "outbound",
      cancelBooking: false,
      refundFullRemaining: false,
      actionKind: "cancel_leg_partial_refund",
      reasonCategory: "other",
      ownerNotes: "Customer only needs the return",
      idempotencyKey: `cancel-leg-25-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    const back = (await findTrackingJobsByPaymentReference(t.kv, job.id)).find((l) => l.journeyLeg === "return");
    assert.ok(back && !back.refundedAt, "the return's driver job is still running");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.ok(report.issues.some((i) => i.type === "missing" && i.leg === "return"), `the return is reported if its time isn't held: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    assert.equal(await t.rival("17:00", DAY(33)), false, "the backfill holds the return again: a rival is refused");
    ok("25. one journey of a return job cancelled through the refund flow: the other journey's driver job still runs, so the job isn't taken as cancelled (reported if missing, held by the backfill, a rival refused)");
  }

  // ── 26. Older jobs sharing one reference, one cancelled through the refund flow: the backfill holds the other's time ──
  {
    // Reservations were off when both were paid and the one was cancelled, so only the backfill decides what is held.
    const t = setup("off");
    const a = await t.newJob("10:00");
    assert.equal((await t.markPaid(a.id, { paymentReference: "CASH-OLD-26" })).status, 200);
    const b = await t.newJob("15:00");
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: "CASH-OLD-26", paidAt: new Date().toISOString() });
    const leg = (await findTrackingJobsByPaymentReference(t.kv, "CASH-OLD-26")).find((j) => j.tripTime === "10:00")!;
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: "CASH-OLD-26",
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: "cancel-shared-26",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    t.env.BOOKING_RESERVATIONS_MODE = "enforce";
    t.env.SMART_JOURNEY_EXPECTED_MODE = "enforce";
    assert.equal((await activate(t)).status, 200);
    assert.equal(await t.rival("15:00"), false, "the other job's time is held by the backfill: a rival is refused");
    ok("26. two older jobs sharing one reference, one cancelled through the refund flow: neither is taken as cancelled, so the backfill holds the other job's time");
  }

  // ── 27. Paid under a receipt number, a driver emailed from the Driver page, then cancelled: nothing is held again ─────
  {
    const t = setup();
    const job = await t.newJob("10:00");
    assert.equal((await t.markPaid(job.id, { paymentReference: "RCPT-27" })).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, "RCPT-27");
    const assigned = await handleDriverAssignRequest(
      new Request("https://worker.example/driver/assign", {
        method: "POST",
        headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ token: leg.token, driverFirstName: "Sam", driverEmail: "driver.sam@example.invalid", driverMobile: "07700900123", driverCarMake: "Skoda", driverCarModel: "Octavia", driverCarColour: "Grey", driverReg: "AB12 CDE", driverPayAmount: "25" }),
      }),
      t.env as never,
      null,
    );
    assert.equal(assigned.status, 200, await assigned.clone().text());
    assert.equal((await getBookingJob(t.kv, "RCPT-27"))?.status, "paid", "the Driver page made its own copy of the job, under the receipt number");
    await new Promise((r) => setTimeout(r, 5));
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: "RCPT-27",
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: "cancel-27",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `no false alert: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live("RCPT-27"), [], "the backfill doesn't hold it again");
    assert.equal(await t.rival("10:00"), true, "its time stays free");
    ok("27. a job paid under a receipt number, with its Driver-page copy (a driver emailed), cancelled through the refund flow: no false alert, and nothing is held again");
  }

  // ── 28. Cancelled, marked paid again, then cancelled again: the time still held is reported ─────────────────────────
  {
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const cancel = (key: string) =>
      processBookingRefundOrCancel(t.env as never, {
        paymentReference: job.id,
        trackingToken: leg.token,
        cancelBooking: true,
        refundFullRemaining: false,
        actionKind: "cancel_no_refund",
        reasonCategory: "other",
        ownerNotes: "Customer cancelled by phone",
        idempotencyKey: key,
        confirmOwnerKey: OWNER_KEY,
        initiatedBy: "owner",
      } as never);
    assert.equal((await cancel(`cancel-28a-${job.id}`)).ok, true);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await t.markPaid(job.id)).status, 200);
    assert.equal((await t.live(job.id)).length, 1, "paid again: its time is held again");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await cancel(`cancel-28b-${job.id}`)).ok, true);
    // Known limit (as before this change): a second cancellation doesn't let the time go. It must not go unreported.
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.ok(report.issues.some((i) => i.type === "cancelled"), `the cancelled booking's time still held is reported: ${JSON.stringify(report.issues)}`);
    ok("28. cancelled, marked paid again, then cancelled again: the time still held is reported (not hidden as a job paid again)");
  }

  // ── 29. A job with no "marked paid" time, cancelled through the refund flow: held as before, and reported ────────────
  {
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const stored = (await getBookingJob(t.kv, job.id))!;
    await saveBookingJob(t.kv, { ...stored, paidAt: undefined });
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-29-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal((await activate(t)).status, 200);
    assert.equal((await t.live(job.id)).length, 1, "without its paid time it can't be told from a job paid again: its time is held, as before");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.ok(report.issues.some((i) => i.type === "cancelled"), `and the cancelled booking's time still held is reported: ${JSON.stringify(report.issues)}`);
    ok("29. a job with no paid time, cancelled through the refund flow: its time is held as before, and reported");
  }

  // ── 30. Cancelled, marked paid again, then part-refunded: it keeps its time ─────────────────────────────────────────
  {
    // Reservations were off when it was paid again, so only the backfill holds its time.
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-30-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    await new Promise((r) => setTimeout(r, 5));
    t.env.BOOKING_RESERVATIONS_MODE = "off";
    assert.equal((await t.markPaid(job.id)).status, 200);
    t.env.BOOKING_RESERVATIONS_MODE = "enforce";
    await new Promise((r) => setTimeout(r, 5));
    // A part refund of the new payment, as the refund flow records it (the card processor isn't reachable here).
    const record = (await getPaidBookingRecord(t.kv, job.id))!;
    const at = new Date().toISOString();
    await savePaidBookingRecord(t.kv, {
      ...record,
      refundHistory: [...(record.refundHistory ?? []), { id: "rf-30", bookingReference: job.id, refundAmount: 5, cancelBooking: false, fullOrPartial: "partial", requestedAt: at, processorAcceptedAt: at, success: true } as never],
    });
    assert.equal((await activate(t)).status, 200);
    assert.equal((await t.live(job.id)).length, 1, "the backfill holds its time");
    assert.equal(await t.rival("13:00"), false, "a rival is refused");
    ok("30. cancelled, marked paid again, then part-refunded: it isn't taken as cancelled (the backfill holds its time, a rival is refused)");
  }

  // ── 31. A return job whose return driver job can't be found, outbound cancelled: the return keeps its time ─────────────
  {
    const t = setup();
    const job = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    assert.equal((await t.markPaid(job.id)).status, 200);
    const legs = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const outbound = legs.find((l) => l.journeyLeg !== "return")!;
    const back = legs.find((l) => l.journeyLeg === "return")!;
    // Its return driver job is lost to this reference (as if it was never made).
    await saveTrackingJob(t.kv, { ...back, paymentReference: "LOST-31" });
    assert.equal((await findTrackingJobsByPaymentReference(t.kv, job.id)).length, 1);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: job.id,
      trackingToken: outbound.token,
      cancelLeg: "outbound",
      cancelBooking: false,
      refundFullRemaining: false,
      actionKind: "cancel_leg_partial_refund",
      reasonCategory: "other",
      ownerNotes: "Customer only needs the return",
      idempotencyKey: `cancel-leg-31-${job.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal((await activate(t)).status, 200);
    assert.equal(await t.rival("17:00", DAY(33)), false, "the return is held by the backfill: a rival is refused");
    ok("31. a return job whose return driver job can't be found, outbound cancelled through the refund flow: not taken as cancelled (the return keeps its time)");
  }

  // ── 32. An older job paid under another job's id as its reference: cancelling that job keeps this one's time ───────
  {
    // From before references were checked: B (15:00) was paid under A's own id. Reservations were off, so only the
    // backfill decides what is held.
    const t = setup("off");
    const a = await t.newJob("10:00");
    assert.equal((await t.markPaid(a.id)).status, 200);
    const b = await t.newJob("15:00");
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: a.id, paidAt: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, 5));
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, a.id);
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: a.id,
      trackingToken: leg.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-32-${a.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    t.env.BOOKING_RESERVATIONS_MODE = "enforce";
    t.env.SMART_JOURNEY_EXPECTED_MODE = "enforce";
    assert.equal((await activate(t)).status, 200);
    assert.equal(await t.rival("15:00"), false, "the other job's time is held by the backfill: a rival is refused");
    ok("32. an older job paid under another job's id as its reference: that job isn't taken for a Driver-page copy, so cancelling it keeps this job's time");
  }

  // ── 33. A Driver-page copy made for the return journey, then the booking cancelled: nothing is held again ───────────
  {
    const t = setup();
    const job = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    assert.equal((await t.markPaid(job.id, { paymentReference: "RCPT-33" })).status, 200);
    const legs = await findTrackingJobsByPaymentReference(t.kv, "RCPT-33");
    const outbound = legs.find((l) => l.journeyLeg !== "return")!;
    const back = legs.find((l) => l.journeyLeg === "return")!;
    const assigned = await handleDriverAssignRequest(
      new Request("https://worker.example/driver/assign", {
        method: "POST",
        headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ token: back.token, driverFirstName: "Sam", driverEmail: "driver.sam@example.invalid", driverMobile: "07700900123", driverCarMake: "Skoda", driverCarModel: "Octavia", driverCarColour: "Grey", driverReg: "AB12 CDE", driverPayAmount: "25" }),
      }),
      t.env as never,
      null,
    );
    assert.equal(assigned.status, 200, await assigned.clone().text());
    const copy = await getBookingJob(t.kv, "RCPT-33");
    assert.deepEqual([copy?.status, copy?.tripDate, copy?.tripTime], ["paid", DAY(33), "17:00"], "the Driver page's copy is at the return's time");
    await new Promise((r) => setTimeout(r, 5));
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: "RCPT-33",
      trackingToken: outbound.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: "cancel-33",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `no false alert: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live("RCPT-33"), [], "the backfill doesn't hold it again");
    assert.equal(await t.rival("17:00", DAY(33)), true, "the return's time stays free");
    ok("33. a Driver-page copy made for the return journey, then the booking cancelled through the refund flow: no false alert, and nothing is held again");
  }

  // ── 34. Enforced: a job paid under another job's id is cancelled; that other job keeps its time, even at the same time ─
  {
    const t = setup();
    // C, a one-way trip for the same customer, paid under its own id. It looks like a Driver-page copy of B's return (same
    // customer, one-way, at that time, its id the reference), but it was booked like any job, not made by the Driver page.
    const c = await t.newJob("17:00", { tripDate: DAY(33) });
    assert.equal((await t.markPaid(c.id)).status, 200);
    // B, a return whose return is at C's time, paid under C's id before references were checked, with its own driver jobs.
    const b = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: c.id, paidAt: new Date().toISOString() });
    const made = await createTrackingJobFromBooking(t.kv, { ...bookingJobLedgerBooking({ ...b, status: "paid", paymentReference: c.id }), customerName: b.customerName, customerEmail: b.customerEmail, mobileNumber: b.customerMobile } as never, "TMP-34");
    assert.ok(made);
    for (const leg of await findTrackingJobsByPaymentReference(t.kv, "TMP-34")) await saveTrackingJob(t.kv, { ...leg, paymentReference: c.id });
    assert.equal((await activate(t)).status, 200);
    const bOut = (await findTrackingJobsByPaymentReference(t.kv, c.id)).find((l) => l.tripDate === D && l.tripTime === "10:00")!;
    assert.ok(bOut, "B's outward driver job is under C's id");
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: c.id,
      trackingToken: bOut.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: `cancel-34-${b.id}`,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(await t.rival("17:00", DAY(33)), false, "C's time stays held at the cancellation: a rival is refused");
    assert.equal((await activate(t)).status, 200);
    assert.equal(await t.rival("17:00", DAY(33)), false, "and after the backfill");
    ok("34. enforced: a job paid under another job's id is cancelled; the other job isn't taken for a Driver-page copy, even for the same customer at the same time, and keeps its time");
  }

  // ── 35. A Driver-page copy made for the outward journey, then the booking cancelled from its return: nothing stays held ──
  {
    const t = setup();
    const job = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    assert.equal((await t.markPaid(job.id, { paymentReference: "RCPT-35" })).status, 200);
    const legs = await findTrackingJobsByPaymentReference(t.kv, "RCPT-35");
    const outbound = legs.find((l) => l.journeyLeg !== "return")!;
    const back = legs.find((l) => l.journeyLeg === "return")!;
    const assigned = await handleDriverAssignRequest(
      new Request("https://worker.example/driver/assign", {
        method: "POST",
        headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ token: outbound.token, driverFirstName: "Sam", driverEmail: "driver.sam@example.invalid", driverMobile: "07700900123", driverCarMake: "Skoda", driverCarModel: "Octavia", driverCarColour: "Grey", driverReg: "AB12 CDE", driverPayAmount: "25" }),
      }),
      t.env as never,
      null,
    );
    assert.equal(assigned.status, 200, await assigned.clone().text());
    const copy = await getBookingJob(t.kv, "RCPT-35");
    assert.deepEqual([copy?.status, copy?.tripDate, copy?.tripTime], ["paid", D, "10:00"], "the Driver page's copy is at the outward time");
    await new Promise((r) => setTimeout(r, 5));
    const done = await processBookingRefundOrCancel(t.env as never, {
      paymentReference: "RCPT-35",
      trackingToken: back.token,
      cancelBooking: true,
      refundFullRemaining: false,
      actionKind: "cancel_no_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled by phone",
      idempotencyKey: "cancel-35",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(await t.live("RCPT-35"), [], "nothing stays held under the cancelled booking");
    assert.equal(await t.rival("10:00"), true, "the outward time is free");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `no false alert: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live("RCPT-35"), [], "the backfill doesn't hold it again");
    ok("35. a Driver-page copy made for the outward journey, then the booking cancelled from its return: the copy's time is let go too (no false alert, nothing held again)");
  }

  // A job paid under a receipt number with a driver emailed for one journey from the Driver page (which makes its copy).
  const withDriverPageCopy = async (t: ReturnType<typeof setup>, reference: string, leg: "outbound" | "return") => {
    const job = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    assert.equal((await t.markPaid(job.id, { paymentReference: reference })).status, 200);
    const legs = await findTrackingJobsByPaymentReference(t.kv, reference);
    const driverJob = legs.find((l) => (leg === "return" ? l.journeyLeg === "return" : l.journeyLeg !== "return"))!;
    const assigned = await handleDriverAssignRequest(
      new Request("https://worker.example/driver/assign", {
        method: "POST",
        headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ token: driverJob.token, driverFirstName: "Sam", driverEmail: "driver.sam@example.invalid", driverMobile: "07700900123", driverCarMake: "Skoda", driverCarModel: "Octavia", driverCarColour: "Grey", driverReg: "AB12 CDE", driverPayAmount: "25" }),
      }),
      t.env as never,
      null,
    );
    assert.equal(assigned.status, 200, await assigned.clone().text());
    assert.equal((await getBookingJob(t.kv, reference))?.status, "paid", "the Driver page made its copy");
    return { job, driverJob };
  };

  // ── 36. A journey with a Driver-page copy moved on the Driver page: the new time is held, and the copy follows ──────
  {
    const t = setup();
    const { job, driverJob } = await withDriverPageCopy(t, "RCPT-36", "outbound");
    const res = await t.edit(driverJob.token, { tripTime: "14:00" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "14:00", "the job moves");
    assert.equal((await getBookingJob(t.kv, "RCPT-36"))?.tripTime, "14:00", "its copy moves with it");
    assert.equal(await t.rival("14:00"), false, "the new time is held: a rival is refused");
    assert.equal(await t.rival("10:00"), true, "the old time is free");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `nothing reported: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    // (The rival accepted at 10:00 above now holds 10:00 itself, so the ledger is read instead of asking again.)
    assert.deepEqual((await pickups(t, "RCPT-36")).map((x) => x[1]).sort(), ["14:00", "17:00"], "after the backfill: the new outward time and the return, not the old time");
    ok("36. a journey with a Driver-page copy, moved on the Driver page: the job and its copy move, the new time is held and the old one let go (the self-check and backfill agree)");
  }

  // ── 37. The same for a copy made for the return ──────────────────────────────────────────────────────────────────
  {
    const t = setup();
    const { job, driverJob } = await withDriverPageCopy(t, "RCPT-37", "return");
    const res = await t.edit(driverJob.token, { tripTime: "18:30" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.returnTime, "18:30", "the job's return moves");
    assert.equal((await getBookingJob(t.kv, "RCPT-37"))?.tripTime, "18:30", "its copy moves with it");
    assert.equal(await t.rival("18:30", DAY(33)), false, "the new return time is held: a rival is refused");
    assert.equal(await t.rival("17:00", DAY(33)), true, "the old return time is free");
    assert.equal(await t.rival("10:00"), false, "the outward journey stays held");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date());
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type)), [], `nothing reported: ${JSON.stringify(report.issues)}`);
    ok("37. a return with a Driver-page copy, moved on the Driver page: the job's return and its copy move, and the new time is held");
  }

  // ── 38. An older job paid under another job's id: moving that job still moves only that job ─────────────────────────
  {
    const t = setup();
    const a = await t.newJob("10:00", { customerName: "Casey Example", customerEmail: "casey.customer@example.invalid", mobileNumber: "07700900789" });
    assert.equal((await t.markPaid(a.id)).status, 200);
    const b = await t.newJob("15:00");
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: a.id, paidAt: new Date().toISOString() });
    assert.equal((await activate(t)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, a.id);
    const res = await t.edit(leg.token, { tripTime: "11:00" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, a.id))?.tripTime, "11:00", "the job moves");
    assert.equal((await getBookingJob(t.kv, b.id))?.tripTime, "15:00", "the other job doesn't");
    assert.equal(await t.rival("11:00"), false, "the new time is held");
    assert.equal(await t.rival("15:00"), false, "the other job's time stays held");
    ok("38. an older job paid under another job's id: moving that job on the Driver page moves only it, and the other keeps its time");
  }

  // ── 39. An older one-way job that looks like another job's Driver-page copy, moved: only that job moves ──────────────
  {
    const t = setup();
    // A (one-way, at B's return time, the same customer) paid under its own id; B paid under A's id before references
    // were checked. A looks like B's copy, but its driver job is its own outward journey, not B's return.
    const a = await t.newJob("17:00", { tripDate: DAY(33) });
    assert.equal((await t.markPaid(a.id)).status, 200);
    const b = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: a.id, paidAt: new Date().toISOString() });
    assert.equal((await activate(t)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, a.id);
    const res = await t.edit(leg.token, { tripTime: "18:00" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, a.id))?.tripTime, "18:00", "the job whose driver job moved moves");
    const after = await getBookingJob(t.kv, b.id);
    assert.deepEqual([after?.tripDate, after?.tripTime, after?.returnTime], [D, "10:00", "17:00"], "the other job is unchanged");
    assert.equal(await t.rival("10:00"), false, "the other job's outward time stays held");
    ok("39. an older one-way job that looks like another job's Driver-page copy, moved on the Driver page: only that job moves (the other job's outward time stays held)");
  }

  // ── 40. A journey with a copy, moved when its job record can't be saved: saving again puts both right, later moves held ──
  {
    const t = setup();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const { job, driverJob } = await withDriverPageCopy(t, "RCPT-40", "outbound");
    kvCtl.failPut = (key) => key === `booking-job:${job.id}`;
    const res = await t.edit(driverJob.token, { tripTime: "14:00" });
    kvCtl.failPut = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "10:00", "the job record is behind its driver job");
    assert.equal(await t.rival("14:00"), false, "the driver job's time is held all the same");
    // Saving again on the Driver page puts the job and its copy right.
    const again = await t.edit(driverJob.token, { tripTime: "14:00" });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.warnings, undefined, JSON.stringify(again.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "14:00", "the job record is put right");
    assert.equal((await getBookingJob(t.kv, "RCPT-40"))?.tripTime, "14:00", "and its copy follows");
    // A later move is held.
    const later = await t.edit(driverJob.token, { tripTime: "20:00" });
    assert.equal(later.status, 200, JSON.stringify(later.json));
    assert.equal(await t.rival("20:00"), false, "the later move's time is held");
    assert.equal((await getBookingJob(t.kv, "RCPT-40"))?.tripTime, "20:00");
    assert.deepEqual((await pickups(t, "RCPT-40")).map((x) => x[1]).sort(), ["17:00", "20:00"], "the outward time moved, the return kept");
    setAlertHookForTests(undefined);
    ok("40. a journey with a Driver-page copy, moved when the job record couldn't be saved: saving again puts the job and its copy right, and a later move is held");
  }

  // ── 41. A copy made for the other journey stays where it is when this one moves ───────────────────────────────────
  {
    const t = setup();
    const { job } = await withDriverPageCopy(t, "RCPT-41", "return");
    const outbound = (await findTrackingJobsByPaymentReference(t.kv, "RCPT-41")).find((l) => l.journeyLeg !== "return")!;
    const res = await t.edit(outbound.token, { tripTime: "12:00" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "12:00", "the outward journey moves");
    const copy = await getBookingJob(t.kv, "RCPT-41");
    assert.deepEqual([copy?.tripDate, copy?.tripTime], [DAY(33), "17:00"], "the return's copy stays at the return");
    assert.deepEqual((await pickups(t, "RCPT-41")).map((x) => x[1]).sort(), ["12:00", "17:00"]);
    ok("41. a Driver-page copy made for the return stays at the return when the outward journey is moved");
  }

  // ── 42. A move with a copy whose second step misses the ledger is recovered automatically ─────────────────────────
  {
    const t = setup();
    const alerts: string[] = [];
    setAlertHookForTests((lines) => alerts.push(...lines));
    const { job, driverJob } = await withDriverPageCopy(t, "RCPT-42", "outbound");
    t.ctl.failOp = (op) => op !== "hold";
    const res = await t.edit(driverJob.token, { tripTime: "15:00" });
    t.ctl.failOp = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, job.id))?.tripTime, "15:00");
    assert.ok(await t.kv.get("reservations:reconcile:RCPT-42"), "the move is on the recovery list");
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal(await t.kv.get("reservations:reconcile:RCPT-42"), null, "recovered");
    assert.deepEqual((await pickups(t, "RCPT-42")).map((x) => x[1]).sort(), ["15:00", "17:00"], "the new time confirmed, the old one let go");
    assert.ok(!alerts.some((a) => /more than one booking job/.test(a)), `not taken for a shared reference: ${JSON.stringify(alerts)}`);
    setAlertHookForTests(undefined);
    ok("42. a move with a Driver-page copy whose second step misses the ledger is recovered automatically (the copy isn't taken for another booking)");
  }

  // ── 43. An older look-alike of a Driver-page copy, whose record is behind its driver job, saved again: the other job stays ─
  {
    const t = setup();
    // A (one-way, at B's return time, the same customer) paid under its own id; B paid under A's id before references were
    // checked. A looks like B's copy but was booked like any job.
    const a = await t.newJob("17:00", { tripDate: DAY(33) });
    assert.equal((await t.markPaid(a.id)).status, 200);
    const b = await t.newJob("10:00", { returnJourney: true, returnDate: DAY(33), returnTime: "17:00" });
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: a.id, paidAt: new Date().toISOString() });
    assert.equal((await activate(t)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, a.id);
    // A's driver job is moved but its record can't be saved, then the owner saves again on the Driver page.
    kvCtl.failPut = (key) => key === `booking-job:${a.id}`;
    const res = await t.edit(leg.token, { tripTime: "18:00" });
    kvCtl.failPut = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const again = await t.edit(leg.token, { tripTime: "18:00" });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    const after = await getBookingJob(t.kv, b.id);
    assert.deepEqual([after?.tripDate, after?.tripTime, after?.returnDate, after?.returnTime], [D, "10:00", DAY(33), "17:00"], "the other job is unchanged");
    assert.equal(await t.rival("10:00"), false, "the other job's outward time stays held");
    ok("43. an older look-alike of a Driver-page copy, its record behind its driver job, saved again on the Driver page: the other job isn't moved (its outward time stays held)");
  }

  // ── 44. Two older jobs for one customer at the same time on one reference: moving one doesn't move the other ────────
  {
    const t = setup();
    const a = await t.newJob("10:00");
    assert.equal((await t.markPaid(a.id)).status, 200);
    const b = await t.newJob("10:00");
    await saveBookingJob(t.kv, { ...b, status: "paid", paymentReference: a.id, paidAt: new Date().toISOString() });
    assert.equal((await activate(t)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, a.id);
    const res = await t.edit(leg.token, { tripTime: "11:00" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, b.id))?.tripTime, "10:00", "the other job isn't moved");
    assert.equal(await t.rival("10:00"), false, "the other job's time stays held");
    ok("44. two older jobs for one customer at the same time on one reference: moving one on the Driver page doesn't move the other, whose time stays held");
  }

  // ── 45. A job with a Driver-page copy, moved while the ledger was down: the activation backfill lets the old time go ──
  {
    // Watch-only, the ledger unreachable at the move: the job and its copy move, the ledger keeps the old time.
    const t = setup("shadow");
    const { driverJob } = await withDriverPageCopy(t, "RCPT-45", "outbound");
    t.ctl.down = true;
    const res = await t.edit(driverJob.token, { tripTime: "14:00" });
    t.ctl.down = false;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getBookingJob(t.kv, "RCPT-45"))?.tripTime, "14:00", "the copy moved with the job");
    // Then protection is switched on: the backfill takes the job and its copy as one booking (not a shared reference).
    t.env.BOOKING_RESERVATIONS_MODE = "enforce";
    t.env.SMART_JOURNEY_EXPECTED_MODE = "enforce";
    shiftMs += 2 * 60 * 60_000; // past any recovery and hold windows
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual((await pickups(t, "RCPT-45")).map((x) => x[1]).sort(), ["14:00", "17:00"], "the moved outward time and the return are held; the old 10:00 is let go");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date(Date.now()));
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type) && i.ref === "RCPT-45"), [], `nothing reported: ${JSON.stringify(report.issues)}`);
    shiftMs = 0;
    ok("45. a job with a Driver-page copy, moved while the ledger was down: the activation backfill holds the new time and lets the old one go (the copy doesn't make the reference shared)");
  }

  // ── 46. A driver's answer saved while the journey is being moved is kept on the copy ──────────────────────────────
  {
    const t = setup();
    const { job, driverJob } = await withDriverPageCopy(t, "RCPT-46", "outbound");
    assert.equal((await getBookingJob(t.kv, "RCPT-46"))?.driverAssignmentStatus, "pending");
    // The driver accepts from the email while the owner's move is being saved (just after the job record is saved).
    kvCtl.afterPut = async (key) => {
      if (key !== `booking-job:${job.id}`) return;
      kvCtl.afterPut = null;
      const copy = (await getBookingJob(t.kv, "RCPT-46"))!;
      await saveBookingJob(t.kv, { ...copy, driverAssignmentStatus: "accepted", driverAcceptedAt: new Date().toISOString() });
    };
    const res = await t.edit(driverJob.token, { tripTime: "14:00" });
    kvCtl.afterPut = null;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const copy = await getBookingJob(t.kv, "RCPT-46");
    assert.deepEqual([copy?.tripTime, copy?.driverAssignmentStatus], ["14:00", "accepted"], "the copy moved and kept the driver's answer");
    ok("46. a driver's answer saved while the journey is being moved is kept on the Driver-page copy (only its journey changes)");
  }

  // ── 47. Cancelled, marked paid again, cancelled again: the hourly repair lets the time go, and nothing holds it again ──
  {
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    const cancel = (key: string) =>
      processBookingRefundOrCancel(t.env as never, {
        paymentReference: job.id,
        trackingToken: leg.token,
        cancelBooking: true,
        refundFullRemaining: false,
        actionKind: "cancel_no_refund",
        reasonCategory: "other",
        ownerNotes: "Customer cancelled by phone",
        idempotencyKey: key,
        confirmOwnerKey: OWNER_KEY,
        initiatedBy: "owner",
      } as never);
    assert.equal((await cancel(`cancel-36a-${job.id}`)).ok, true);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await t.markPaid(job.id)).status, 200);
    assert.equal((await t.live(job.id)).length, 1, "paid again: held again");
    // The hourly repair leaves a job paid again alone.
    shiftMs += 10 * 60_000;
    assert.equal((await repairCancelledBookingTime(t.env as never, Date.now(), quiet)).released, 0);
    assert.equal(await t.rival("13:00"), false, "paid again: a rival is refused");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await cancel(`cancel-36b-${job.id}`)).ok, true);
    // The second cancellation keeps the first cancellation time on the record; the repair counts from the latest one.
    shiftMs += 10 * 60_000;
    const r = await repairCancelledBookingTime(t.env as never, Date.now(), quiet);
    assert.equal(r.released, 1, "cancelled again: the repair lets the time go");
    assert.deepEqual(await t.live(job.id), []);
    assert.equal(await t.rival("13:00"), true, "its time is free");
    await scheduledSmartJourneySelfCheck(t.env as never, new Date(Date.now()));
    const report = (await lastSelfCheckReport(t.kv))!;
    assert.deepEqual(report.issues.filter((i) => protectionIssueTypes.has(i.type) && i.ref === job.id), [], `no false alert: ${JSON.stringify(report.issues)}`);
    assert.equal((await activate(t)).status, 200);
    assert.deepEqual(await t.live(job.id), [], "the activation backfill doesn't hold it again");
    shiftMs = 0;
    ok("47. cancelled, marked paid again, cancelled again: the hourly repair lets the time go (it kept it while paid again); no false alert, and the backfill doesn't hold it again");
  }

  // ── 48. Recovery of a job marked paid again after a cancellation keeps its time (independent review of #1291, S-2) ──
  {
    const t = setup();
    const job = await t.newJob("13:00");
    assert.equal((await t.markPaid(job.id)).status, 200);
    const [leg] = await findTrackingJobsByPaymentReference(t.kv, job.id);
    assert.equal(
      (
        await processBookingRefundOrCancel(t.env as never, {
          paymentReference: job.id,
          trackingToken: leg.token,
          cancelBooking: true,
          refundFullRemaining: false,
          actionKind: "cancel_no_refund",
          reasonCategory: "other",
          ownerNotes: "Customer cancelled by phone",
          idempotencyKey: `cancel-37-${job.id}`,
          confirmOwnerKey: OWNER_KEY,
          initiatedBy: "owner",
        } as never)
      ).ok,
      true,
    );
    // A cancelled job with a recovery note naming it (not paid again): recovered as the cancelled booking.
    const other = await t.newJob("17:00");
    assert.equal((await t.markPaid(other.id)).status, 200);
    const [otherLeg] = await findTrackingJobsByPaymentReference(t.kv, other.id);
    assert.equal(
      (
        await processBookingRefundOrCancel(t.env as never, {
          paymentReference: other.id,
          trackingToken: otherLeg.token,
          cancelBooking: true,
          refundFullRemaining: false,
          actionKind: "cancel_no_refund",
          reasonCategory: "other",
          ownerNotes: "Customer cancelled by phone",
          idempotencyKey: `cancel-37b-${other.id}`,
          confirmOwnerKey: OWNER_KEY,
          initiatedBy: "owner",
        } as never)
      ).ok,
      true,
    );
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await t.markPaid(job.id)).status, 200, "the first job is marked paid again");
    assert.equal((await t.live(job.id)).length, 1);
    // Recovery notes naming each job, as a change missed while the ledger couldn't be told would leave.
    assert.equal(await markForReconcile(t.env as never, job.id, { bookingJobId: job.id }), true);
    assert.equal(await markForReconcile(t.env as never, other.id, { bookingJobId: other.id }), true);
    shiftMs += 10 * 60_000;
    await scheduledReconcile(t.env as never, Date.now(), quiet);
    assert.equal((await t.live(job.id)).length, 1, "recovered from the job paid again: its time is kept");
    assert.equal(await t.rival("13:00"), false, "a rival is refused");
    assert.deepEqual(await t.live(other.id), [], "the job cancelled (and not paid again) holds nothing");
    assert.equal(await t.rival("17:00"), true);
    shiftMs = 0;
    ok("48. recovery of a job marked paid again after a cancellation recovers the job and keeps its time; a cancelled job that wasn't paid again still holds nothing");
  }

  console.log(`\nAll booking-job protection checks passed (${passed}). Fictional jobs; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
