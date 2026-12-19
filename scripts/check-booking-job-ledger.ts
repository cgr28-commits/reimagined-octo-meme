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
 * Real ledger class, in-memory KV, fictional jobs, no network.
 *
 * Run: npx tsx scripts/check-booking-job-ledger.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { createBookingJobFromSubmission, handleBookingJobMarkPaidRequest } from "../workers/addresses/src/booking-job-handlers";
import { getBookingJob } from "../workers/addresses/src/booking-job-store";
import { handleDriverUpdateBookingRequest } from "../workers/addresses/src/driver-booking-handlers";
import { findTrackingJobsByPaymentReference } from "../workers/addresses/src/tracking-store";
import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";
import { scheduledSmartJourneySelfCheck } from "../workers/addresses/src/smart-journey-self-check-wiring";
import { lastSelfCheckReport } from "../workers/addresses/src/smart-journey-self-check";
import { handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { bookingJobLedgerBooking } from "../workers/addresses/src/booking-protection-paths";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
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
  return { ns, ctl, ledger: reservationLedger(ns) };
}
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
      data.set(key, value);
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
        customerName: "Phone Customer",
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

  console.log(`\nAll booking-job protection checks passed (${passed}). Fictional jobs; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
