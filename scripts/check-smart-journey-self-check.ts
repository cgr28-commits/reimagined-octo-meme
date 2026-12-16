/**
 * Smart Journey daily self-check (owner request, 16 Dec 2026). Fictional bookings only: nothing is sent,
 * no Cloudflare or Stripe call is made.
 *   npx tsx scripts/check-smart-journey-self-check.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import {
  compareBookingsWithLedger,
  runSmartJourneySelfCheck,
  selfCheckHeartbeat,
  summaryEmail,
  SELF_CHECK_ALERTED_KEY,
  type SelfCheckInputs,
  type SelfCheckLedgerEntry,
} from "../workers/addresses/src/smart-journey-self-check";

let passed = 0;
const ok = (label: string) => {
  passed++;
  console.log(`OK  ${label}`);
};

const DAY = "2027-01-14";
const NOW = Date.parse("2027-01-10T12:00:00Z");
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
let n = 0;
const entryFor = (b: ReturnType<typeof booking>, over: Partial<SelfCheckLedgerEntry> = {}, leg: "outbound" | "return" = "outbound"): SelfCheckLedgerEntry => {
  const c = occupancyClaimsForBooking(b as never, { reference: b.paymentReference }).find((x) => x.leg === leg)!;
  return {
    id: `r${++n}`,
    kind: "booking",
    stage: "confirmed",
    driver: c.driver,
    vehicle: c.vehicle,
    startMs: c.startMs,
    endMs: c.endMs,
    opportunityId: null,
    sourceRefs: [],
    idempotencyKey: `paid:${b.paymentReference}:${leg}`,
    checkoutId: null,
    paymentReference: b.paymentReference,
    requestReference: null,
    payableUntilMs: null,
    expiresAtMs: null,
    createdAtMs: NOW - 86400000,
    updatedAtMs: NOW - 86400000,
    conflict: null,
    history: [],
    live: true,
    ...over,
  };
};
const base = (over: Partial<SelfCheckInputs> = {}): SelfCheckInputs => ({
  nowMs: NOW,
  mode: "shadow",
  expectedMode: "shadow",
  offers: { enabled: false, allowed: false },
  bookings: [],
  ledger: [],
  acceptedDrivers: new Map(),
  ...over,
});
const types = (r: ReturnType<typeof compareBookingsWithLedger>) => r.issues.map((i) => i.type).sort();

// ── Clean ledger: all normal ──────────────────────────────────────────────────────────────────
{
  const a = booking("PAY-AAAA-0001", "10:00");
  const r = booking("PAY-AAAA-0002", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
  const report = compareBookingsWithLedger(base({ bookings: [a, r] as never, ledger: [entryFor(a), entryFor(r), entryFor(r, {}, "return")] }));
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.counts.activeBookings, 2);
  assert.equal(report.counts.legsChecked, 3);
  ok("matching bookings and ledger → all normal (2 bookings, 3 journeys)");
}

// ── Each discrepancy type ────────────────────────────────────────────────────────────────────
{
  const a = booking("PAY-MISS-0001", "10:00");
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [a] as never }))), ["missing"]);
  ok("missing reservation");

  const r = booking("PAY-MISS-0002", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [r] as never, ledger: [entryFor(r, {}, "return")] }))), ["missing"],
    "a missing outbound is not misread as the return being at the wrong time");
  ok("missing outbound of a return booking → missing, not 'wrong time'");

  const d = booking("PAY-DUPL-0001", "10:00");
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [d] as never, ledger: [entryFor(d), entryFor(d)] }))), ["duplicate"]);
  ok("duplicate reservation");

  const moved = booking("PAY-MOVE-0001", "16:00");
  const old = entryFor(booking("PAY-MOVE-0001", "10:00"));
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [moved] as never, ledger: [old] }))), ["stale_time"]);
  const shifted = entryFor(moved, { startMs: entryFor(moved).startMs + 10 * 60000 });
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [moved] as never, ledger: [shifted] }))), ["stale_time"]);
  ok("reservation left at the old time after an edit → wrong time (both far and slightly off)");

  const w = booking("PAY-DRVR-0001", "10:00");
  const accepted = new Map([["PAY-DRVR-0001:outbound", "Gary"]]);
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [w] as never, ledger: [entryFor(w)], acceptedDrivers: accepted }))), ["wrong_driver"]);
  assert.equal(compareBookingsWithLedger(base({ bookings: [w] as never, ledger: [entryFor(w, { driver: "gary" })], acceptedDrivers: accepted })).ok, true);
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [w] as never, ledger: [entryFor(w, { driver: "gary" })] }))), ["wrong_driver"],
    "on another driver although nobody accepted it");
  ok("wrong driver (accepted by Gary but on the owner; on Gary with no acceptance); right driver passes");

  // The entry was made while the booking was active; then it was refunded / cancelled.
  const c = booking("PAY-CANC-0001", "10:00", { status: "refunded" });
  const cEntry = entryFor(booking("PAY-CANC-0001", "10:00"));
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [c] as never, ledger: [cEntry] }))), ["cancelled"]);
  assert.equal(compareBookingsWithLedger(base({ bookings: [c] as never, ledger: [{ ...cEntry, stage: "released" }] })).ok, true);
  const oc = booking("PAY-CANC-0002", "10:00", { operationalStatus: "cancelled" });
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [oc] as never, ledger: [entryFor(booking("PAY-CANC-0002", "10:00"))] }))), ["cancelled"]);
  ok("cancelled or refunded booking still reserved; released entry passes");

  const ghost = entryFor(booking("PAY-GHST-0001", "10:00"));
  assert.deepEqual(types(compareBookingsWithLedger(base({ ledger: [ghost] }))), ["unknown"]);
  ok("reservation for a payment that is not among the upcoming bookings");

  const hold = entryFor(booking("CHK-HOLD-0001", "12:00"), { stage: "held", paymentReference: null, expiresAtMs: NOW - 3 * 3600000, live: false });
  assert.deepEqual(types(compareBookingsWithLedger(base({ ledger: [hold] }))), ["stale_hold"]);
  const freshHold = { ...hold, id: "fresh", expiresAtMs: NOW + 600000, live: true };
  assert.equal(compareBookingsWithLedger(base({ ledger: [freshHold] })).ok, true);
  ok("old hold not cleared; a current hold passes");

  const x = booking("PAY-CLSH-0001", "10:00");
  const y = booking("PAY-CLSH-0002", "10:30");
  const flagged = entryFor(x, { conflict: { withIds: ["zz"], reason: "paid after its hold lapsed" } });
  const rep = compareBookingsWithLedger(base({ bookings: [x] as never, ledger: [flagged] }));
  assert.deepEqual(types(rep), ["false_clash"]);
  assert.equal(rep.counts.falseAlerts, 1);
  const repReal = compareBookingsWithLedger(base({ bookings: [x, y] as never, ledger: [flagged, entryFor(y)] }));
  assert.deepEqual(types(repReal), ["real_clash"]);
  assert.equal(repReal.counts.realClashes, 1);
  const otherDriver = compareBookingsWithLedger(base({ bookings: [x, y] as never, ledger: [flagged, entryFor(y, { driver: "gary" })], acceptedDrivers: new Map([["PAY-CLSH-0002:outbound", "Gary"]]) }));
  assert.deepEqual(types(otherDriver), ["false_clash"], "an overlap on another driver is not a clash");
  ok("clash flags classified: false alert (nothing overlaps on that driver) vs real clash");

  assert.deepEqual(types(compareBookingsWithLedger(base({ mode: "enforce" }))), ["settings"]);
  assert.deepEqual(types(compareBookingsWithLedger(base({ offers: { enabled: true, allowed: false } }))), ["settings"]);
  ok("settings: mode not watch-only, or customer offers on → reported");

  const past = booking("PAY-PAST-0001", "10:00", { tripDate: "2027-01-01" });
  const test = booking("PAY-TEST-0001", "10:00", { isRefundTest: true });
  assert.equal(compareBookingsWithLedger(base({ bookings: [past, test] as never })).ok, true);
  ok("past journeys and refund tests are ignored");
}

// ── Reports carry no customer details ────────────────────────────────────────────────────────
{
  const a = booking("MATNI-PAY-SECRETREF-12345678", "10:00", { customerName: "Jane Example", customerEmail: "jane@example.com", customerMobile: "07700900123" });
  const report = compareBookingsWithLedger(base({ bookings: [a] as never }));
  const text = JSON.stringify(report) + summaryEmail(report).body;
  assert.ok(!/Jane|example\.com|07700|Lisburn|City Hall|SECRETREF/.test(text), text);
  assert.ok(text.includes("12345678"));
  ok("reports name bookings by the last 8 characters only: no name, email, phone, address or full reference");
}

// ── Runner: alerts once, daily summary, failures ─────────────────────────────────────────────
function fakeKv() {
  const m = new Map<string, string>();
  return {
    m,
    kv: {
      async get(k: string, t?: string) {
        const v = m.get(k);
        return v === undefined ? null : t === "json" ? JSON.parse(v) : v;
      },
      async put(k: string, v: string) {
        m.set(k, v);
      },
    } as unknown as KVNamespace,
  };
}

async function runner() {
  const { kv, m } = fakeKv();
  const mails: { subject: string; body: string }[] = [];
  let inputs: Omit<SelfCheckInputs, "nowMs"> = base();
  let fail = false;
  let mailFails = false;
  const at = (iso: string) =>
    runSmartJourneySelfCheck({
      store: kv,
      now: () => new Date(iso),
      load: async () => {
        if (fail) throw new Error("ledger unavailable");
        return inputs;
      },
      emailOwner: async (subject, body) => {
        if (mailFails) throw new Error("smtp down");
        mails.push({ subject, body });
        return { ok: true };
      },
    });

  await at("2027-01-10T10:30:00Z");
  assert.equal(mails.length, 0, "all normal outside 19:30 → no email");
  const hb = (await selfCheckHeartbeat(kv)).body as Record<string, unknown>;
  assert.equal(hb.status, "ok");
  assert.deepEqual(Object.keys(hb).sort(), ["lastAttemptAt", "lastSuccessAt", "status"], "heartbeat holds times and status only");
  ok("normal hour: no email; public heartbeat shows times and status only");

  const a = booking("PAY-RUNR-0001", "10:00");
  inputs = base({ bookings: [a] as never });
  await at("2027-01-10T11:30:00Z");
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /Smart Journey alert: 1 new discrepancy/);
  assert.match(mails[0].body, /Missing reservation: UNR-0001/);
  await at("2027-01-10T12:30:00Z");
  assert.equal(mails.length, 1, "the same discrepancy is not emailed every hour");
  ok("new discrepancy → immediate alert, once (not repeated hourly)");

  inputs = base({ bookings: [a] as never, ledger: [entryFor(a)] });
  await at("2027-01-10T13:30:00Z");
  assert.deepEqual(JSON.parse(m.get(SELF_CHECK_ALERTED_KEY)!), [], "cleared discrepancies are forgotten");
  inputs = base({ bookings: [a] as never });
  await at("2027-01-10T14:30:00Z");
  assert.equal(mails.length, 2, "it comes back → alerted again");
  ok("a discrepancy that clears and returns is alerted again");

  mailFails = true;
  inputs = base({ bookings: [a, booking("PAY-RUNR-0002", "11:00")] as never });
  await at("2027-01-10T15:30:00Z");
  mailFails = false;
  await at("2027-01-10T16:30:00Z");
  assert.equal(mails.length, 3);
  assert.match(mails[2].body, /UNR-0002/);
  ok("if an alert email fails, it is retried the next hour");

  await at("2027-01-10T19:30:00Z");
  assert.equal(mails.length, 4);
  assert.match(mails[3].subject, /Smart Journey daily check: 2 to look at/);
  assert.match(mails[3].body, /Read-only: nothing was changed/);
  await at("2027-01-10T19:30:00Z");
  assert.equal(mails.length, 4, "one summary per day");
  ok("daily summary at 19:30 UK time, once a day");

  // British Summer Time: 19:30 London is 18:30 UTC.
  inputs = base();
  await at("2027-07-01T18:30:00Z");
  assert.equal(mails.length, 5);
  assert.match(mails[4].subject, /all normal/);
  assert.match(mails[4].body, /checks were missed/i, "the gap since 10 Jan is reported");
  ok("summer time handled (19:30 London = 18:30 UTC); a gap of more than 26 hours is noted");

  fail = true;
  await at("2027-07-01T20:30:00Z");
  await at("2027-07-01T21:30:00Z");
  assert.equal(mails.length, 6, "one failure email per day, not every hour");
  assert.match(mails[5].subject, /could not run/);
  assert.equal(((await selfCheckHeartbeat(kv)).body as { status: string }).status, "error");
  fail = false;
  await at("2027-07-01T22:30:00Z");
  assert.equal(((await selfCheckHeartbeat(kv)).body as { status: string }).status, "ok");
  ok("the check itself fails → owner emailed once that day; heartbeat shows error, then recovers");
}

// ── Wiring and safety ────────────────────────────────────────────────────────────────────────
function wiring() {
  const src = readFileSync("workers/addresses/src/smart-journey-self-check.ts", "utf8") + readFileSync("workers/addresses/src/smart-journey-self-check-wiring.ts", "utf8");
  for (const forbidden of [/\.confirm\(/, /\.release\(/, /\.reassign\(/, /\.hold\(/, /sourceChanged\(/, /savePaidBooking|putPaidBooking/, /stripe/i, /sendCustomer|BrandedCustomerEmail/])
    assert.ok(!forbidden.test(src), `the self-check must not call ${forbidden}`);
  const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
  assert.match(toml, /^SMART_JOURNEY_SELF_CHECK = "1"$/m);
  assert.match(toml, /^crons = \[.*"30 \* \* \* \*".*\]$/m, "runs on the existing hourly trigger");
  assert.match(toml, /^BOOKING_RESERVATIONS_MODE = "shadow"$/m, "watch-only unchanged");
  const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(idx, /if \(cron === SELF_CHECK_CRON\) ctx\.waitUntil\(scheduledSmartJourneySelfCheck/);
  const w = readFileSync("workers/addresses/src/smart-journey-self-check-wiring.ts", "utf8");
  assert.match(w, /SELF_CHECK_OWNER_PATHS\.has\(pathname\)\) \{\s*if \(!ownerAuthorized\(request, env\)\)/, "the full report needs the owner key");
  const wf = readFileSync(".github/workflows/smart-journey-monitor-watchdog.yml", "utf8");
  assert.match(wf, /health\/smart-journey-monitor/);
  assert.ok(!/OWNER_KEY|X-Owner-Key/i.test(wf), "the GitHub watchdog never uses the owner key");
  ok("read-only (no ledger, booking, Stripe or customer-email calls); hourly trigger; owner key needed for the report; watchdog keyless");
}

async function main() {
  await runner();
  wiring();
  console.log(`\nAll Smart Journey self-check checks passed (${passed}). Fictional bookings only — nothing was sent.`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
