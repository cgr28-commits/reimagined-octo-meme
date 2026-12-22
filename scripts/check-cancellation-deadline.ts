/**
 * Rescheduling can never undo the 24-hour non-refundable rule (owner rule, 22 Dec 2026). Through the real
 * Worker, booking store and refund engine. Fictional customers, mocked Stripe/Resend/maps, no network.
 *
 * Run: npx tsx scripts/check-cancellation-deadline.ts
 */
import assert from "node:assert/strict";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { createWorkerHarness, OWNER_KEY } from "./lib/worker-harness";
import { cancellationDeadlineOf, isPastCancellationDeadline, keepCancellationTerms } from "../shared/cancellation-deadline";
import { paidBookingRefKey, type PaidBookingRecord } from "../shared/paid-booking-record";
import { processCardBalanceQueue, enqueueCardBalanceBooking } from "../workers/addresses/src/card-balance";
import { getPaidBookingRecord, savePaidBookingRecord, updatePaidBookingFields } from "../workers/addresses/src/paid-booking-store";
import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";

const say = console.log.bind(console);
console.log = () => undefined;
let passed = 0;
const ok = (name: string) => {
  passed++;
  say(`OK  ${name}`);
};

const BFS = "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB";
const HOUR = 3_600_000;
type Harness = ReturnType<typeof createWorkerHarness>;

/** UK date and time a number of hours from now, on a whole five minutes. */
function inHours(hours: number) {
  const at = new Date(Math.ceil((Date.now() + hours * HOUR) / 300_000) * 300_000);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at).map((x) => [x.type, x.value]),
  );
  return { tripDate: `${p.year}-${p.month}-${p.day}`, tripTime: `${p.hour}:${p.minute}` };
}

async function booked(h: Harness, extra: Partial<PaidBookingRecord> = {}) {
  const c = fictionalCustomer(0);
  await savePaidBookingRecord(h.kv, {
    paymentReference: c.paymentReference, customerReference: c.bookingReference, checkoutId: "cs_live_original0", amount: 53, currency: "GBP",
    amountPaidLabel: "£53.00", customerName: c.name, customerEmail: c.email, mobileNumber: c.mobile, tripLabel: "Airport drop-off",
    pickupLabel: c.address, dropoffLabel: BFS, returnJourney: false, passengers: 2, suitcases: 2, childSeats: 0, calendarEventIds: [],
    status: "confirmed", operationalStatus: "confirmed", paymentStatus: "paid", isAirportTrip: true, isFromAirport: false, airportCode: "BFS",
    vehicle: "Standard Saloon (1–4 passengers)", routeDurationMinutes: 30, createdAt: new Date().toISOString(), ...inHours(10), ...extra,
  } as unknown as PaidBookingRecord);
  const key = { paymentReference: c.bookingReference, customerEmail: c.email };
  return {
    c,
    ref: c.paymentReference,
    read: async () => (await getPaidBookingRecord(h.kv, c.paymentReference))!,
    ask: (changes: unknown) => h.post("/paid-bookings/change-request", { ...key, changes }),
    lookup: async () => (await h.post("/paid-bookings/amend-lookup", key)).data.booking,
    card: async () => (await h.get("/owner/change-requests", { owner: true })).data.requests[0],
    cancel: (extraOptions: Record<string, unknown>) =>
      processBookingRefundOrCancel(h.env as never, { paymentReference: c.paymentReference, confirmOwnerKey: OWNER_KEY, idempotencyKey: `k-${Math.random()}`, ...extraOptions } as never),
  };
}

async function main() {
  // ── The rule itself ──────────────────────────────────────────────────────────────────────────────
  {
    const at = (iso: string) => new Date(iso);
    const first = { tripDate: "2027-01-10", tripTime: "12:00" };
    assert.equal(isPastCancellationDeadline(first, at("2027-01-09T12:00:00Z")), false, "exactly 24 hours before is still in time");
    assert.equal(isPastCancellationDeadline(first, at("2027-01-09T12:00:01Z")), true);
    // Moved in good time to a later date: the first deadline still applies.
    const later = keepCancellationTerms(first, { tripDate: "2027-02-10", tripTime: "12:00" }, at("2027-01-02T09:00:00Z"));
    assert.equal(cancellationDeadlineOf(later)!.toISOString(), "2027-01-09T12:00:00.000Z");
    assert.equal(isPastCancellationDeadline(later, at("2027-01-08T12:00:00Z")), false);
    assert.equal(isPastCancellationDeadline(later, at("2027-01-20T12:00:00Z")), true, "weeks before the new pickup, but after the original deadline");
    // Moved late, then again and again, back and forth: never refundable again.
    let b: Parameters<typeof keepCancellationTerms>[0] & typeof first = first;
    for (const [date, when] of [["2027-03-01", "2027-01-10T01:00:00Z"], ["2027-06-01", "2027-02-01T01:00:00Z"], ["2027-01-10", "2027-02-02T01:00:00Z"], ["2027-12-01", "2027-02-03T01:00:00Z"]]) {
      b = keepCancellationTerms(b, { tripDate: date!, tripTime: "12:00" }, at(when!));
      assert.equal(isPastCancellationDeadline(b, at("2027-02-04T01:00:00Z")), true, date);
    }
    // Moved earlier: the earlier deadline. If that one passes, a later move doesn't bring the first one back.
    const earlier = keepCancellationTerms(first, { tripDate: "2027-01-05", tripTime: "12:00" }, at("2027-01-01T09:00:00Z"));
    assert.equal(cancellationDeadlineOf(earlier)!.toISOString(), "2027-01-04T12:00:00.000Z");
    const back = keepCancellationTerms(earlier, { ...earlier, tripDate: "2027-01-20" }, at("2027-01-04T18:00:00Z"));
    assert.equal(isPastCancellationDeadline(back, at("2027-01-04T18:01:00Z")), true);
    // Summer time.
    assert.equal(cancellationDeadlineOf({ tripDate: "2027-07-14", tripTime: "09:00" })!.toISOString(), "2027-07-13T08:00:00.000Z");
    ok("the deadline is always the original one, through any number of moves, and never comes back");

    const old = { tripDate: "2027-02-10", tripTime: "15:00", editHistory: [{ field: "tripDate", previousValue: "2027-01-10" }, { field: "tripTime", previousValue: "12:00" }, { field: "tripDate", previousValue: "2027-01-20" }] };
    assert.equal(cancellationDeadlineOf(old)!.toISOString(), "2027-01-09T12:00:00.000Z");
    ok("a booking moved before this rule existed is read from its own history");
  }

  // ── No save route can reset it ───────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    const first = await b.read();
    await updatePaidBookingFields(h.kv, b.ref, { ...inHours(24 * 20) });
    let now = await b.read();
    assert.equal(now.originalTripDate, first.tripDate);
    assert.equal(now.originalTripTime, first.tripTime);
    assert.ok(now.nonRefundableSince);
    // An old copy written back, a copy with the fields removed, and a direct attempt to rewrite them.
    const { originalTripDate: _a, originalTripTime: _b, nonRefundableSince: _c, ...stripped } = now;
    void _a; void _b; void _c;
    await savePaidBookingRecord(h.kv, stripped as PaidBookingRecord);
    await updatePaidBookingFields(h.kv, b.ref, { originalTripDate: "2030-01-01", originalTripTime: "12:00", ...inHours(24 * 30) });
    now = await b.read();
    assert.equal(now.originalTripDate, first.tripDate);
    assert.ok(isPastCancellationDeadline(now));
    ok("no save, stale copy or rewritten field can reset or remove the original deadline");
  }

  // ── What can be asked for online after the deadline ──────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    const before = await b.read();
    for (const changes of [
      { tripDate: inHours(24 * 20).tripDate },
      { pickupLabel: "7 Example Avenue, Newry BT34 1AA" },
      { dropoffLabel: "Belfast City Airport (BHD), Sydenham Bypass, Belfast BT3 9JH" },
      { dropoffLabel: "1 Example Road, Bangor BT20 1AA" },
      { flightNumber: "EZY55", tripDate: inHours(24 * 20).tripDate },
    ]) {
      const r = await b.ask(changes);
      assert.equal(r.status, 403, JSON.stringify(changes));
      assert.equal(r.data.reason, "within_24_hours");
      assert.match(r.data.error, /WhatsApp/);
    }
    const after = await b.read();
    assert.equal(after.tripDate + after.pickupLabel + after.dropoffLabel, before.tripDate + before.pickupLabel + before.dropoffLabel);
    assert.equal((await h.get("/owner/change-requests", { owner: true })).data.requests.length, 0);
    ok("date, airport, pickup and destination changes are refused by the server, even mixed with a minor one");

    const minor = await b.ask({ flightNumber: "EZY55", passengers: 3, suitcases: 1, otherRequirements: "Please collect from the side door" });
    assert.equal(minor.status, 200, JSON.stringify(minor.data));
    assert.equal(minor.data.changeRequest.status, "pending");
    assert.equal((await b.read()).passengers, 2, "still only a request");
    ok("flight number, passengers, luggage and instructions can be asked for, and still wait for approval");
  }
  {
    // A flight delay: later the same day on an airport journey only.
    const base = { tripDate: inHours(10).tripDate, tripTime: inHours(10).tripTime };
    const { needsDirectContactLate } = await import("../shared/booking-change");
    const journey = { ...base, tripTime: "12:00", returnTime: "", pickupLabel: BFS, dropoffLabel: "1 Example Road, Bangor BT20 1AA" } as never;
    assert.equal(needsDirectContactLate(journey, { tripTime: "14:30" }), false);
    assert.equal(needsDirectContactLate(journey, { tripTime: "09:00" }), true);
    assert.equal(needsDirectContactLate({ ...(journey as object), pickupLabel: "2 Example Road, Belfast" } as never, { tripTime: "14:30" }), true);
    ok("a flight delay can be reported on an airport journey; other time changes go through WhatsApp");
  }

  // ── Reschedule, then try to get the money back ───────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    // Asked for in good time, approved after the original deadline.
    const b = await booked(h, inHours(30));
    const newDate = inHours(24 * 20).tripDate;
    assert.equal((await b.ask({ tripDate: newDate })).status, 200);
    const stored = await b.read();
    await h.kv.put(paidBookingRefKey(b.ref), JSON.stringify({ ...stored, ...inHours(10) }));
    const found = await b.read();
    assert.equal(found.tripTime, inHours(10).tripTime, "test setup: time has moved on");
    const card = await b.card();
    assert.equal(card.cancellation.nonRefundable, true, "the owner is told before he decides");
    const approved = await h.post("/owner/change-requests/approve", { id: card.id, version: card.version, fare: { mode: "keep" }, seenFare: null, acceptConflict: true }, { owner: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    const moved = await b.read();
    assert.equal(moved.tripDate, newDate, "the owner's exceptional approval still works");
    assert.equal(moved.originalTripDate, found.tripDate);
    const mail = h.emailsTo(b.c.email).at(-1)!;
    assert.match(mail.text, /This booking is non-refundable/);
    assert.doesNotMatch(mail.html, /100% refund(?![^<]*never extends the cancellation deadline)/, "never quotes the refund rule without the changed-booking rule");
    const page = await b.lookup();
    assert.equal(page.cancellation.nonRefundable, true);
    assert.equal((await b.ask({ tripDate: inHours(24 * 30).tripDate })).status, 403, "and no second online move");
    ok("an approved late reschedule stays non-refundable, and the customer is told so in writing and online");

    const charged = h.stripeCalls.length;
    const refused = await b.cancel({ actionKind: "cancel_full_refund", reasonCategory: "customer_cancelled_over_24h", ownerNotes: "Customer cancelled" });
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /non-refundable/);
    const noNote = await b.cancel({ actionKind: "cancel_full_refund", reasonCategory: "customer_cancelled_under_24h" });
    assert.equal(noNote.ok, false);
    assert.match(noNote.error!, /notes are required/i);
    assert.equal(h.stripeCalls.length, charged, "no money call was made");
    assert.equal((await b.read()).status, "confirmed");
    ok("cancelling after a reschedule can't be recorded as in time, and no refund goes without the owner's note");

    const done = await b.cancel({ cancelBooking: true, refundFullRemaining: false, actionKind: "cancel_no_refund", reasonCategory: "customer_cancelled_under_24h" });
    assert.equal(done.ok, true, done.error);
    const entry = (await b.read()).refundHistory!.at(-1)!;
    assert.equal(entry.within24HoursOfPickup, true);
    assert.equal(entry.refundAmount, 0);
    assert.ok(entry.cancellationDeadline! < new Date().toISOString());
    assert.match(h.emailsTo(b.c.email).at(-1)!.text, /changing a booking does not extend its cancellation deadline/);
    ok("the cancellation is recorded with its deadline, £0 refunded, and an email that explains why");
  }
  {
    const h = createWorkerHarness();
    const b = await booked(h, inHours(24 * 5));
    await updatePaidBookingFields(h.kv, b.ref, { ...inHours(24 * 40) });
    const page = await b.lookup();
    assert.equal(page.cancellation.nonRefundable, false);
    assert.equal(page.cancellation.kept, true);
    assert.equal(page.originalTripDate, inHours(24 * 5).tripDate);
    assert.equal((await b.ask({ passengers: 3 })).status, 200);
    ok("before the original deadline a moved booking is still refundable, with that deadline shown");
  }

  // ── The one automatic refund on the site ─────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const now = new Date();
    const deposit = { paymentMethod: "DEPOSIT_CARD_BALANCE", totalFare: 53, onlineAmountPaid: 10.6, amountPaidLabel: "£10.60", cardBalance: { status: "link_sent", depositPercentUsed: 20, balanceAtBookingGbp: 42.4, linkSentAt: new Date(now.getTime() - 96 * HOUR).toISOString(), finalWarningSentAt: now.toISOString(), reminderSentAt: now.toISOString() } } as never;
    const b = await booked(h, { ...inHours(10), ...(deposit as object) });
    await updatePaidBookingFields(h.kv, b.ref, { ...inHours(48) });
    await enqueueCardBalanceBooking(h.kv, b.ref);
    let cancels = 0;
    const cancelUnpaid = async () => {
      cancels++;
      return { ok: true };
    };
    await processCardBalanceQueue(h.env as never, cancelUnpaid, now);
    await processCardBalanceQueue(h.env as never, cancelUnpaid, now);
    assert.equal(cancels, 0, "a moved, non-refundable deposit is never refunded automatically");
    assert.equal(h.emails.filter((e) => /ACTION NEEDED/.test(e.subject)).length, 1, "the owner is asked once");

    const h2 = createWorkerHarness();
    const usual = await booked(h2, { ...inHours(48), ...(deposit as object) });
    await enqueueCardBalanceBooking(h2.kv, usual.ref);
    await processCardBalanceQueue(h2.env as never, cancelUnpaid, now);
    assert.equal(cancels, 1, "an ordinary unpaid deposit booking keeps its published terms");
    ok("not paying the balance can't be used to get a non-refundable deposit back");
  }
  say(`\nAll ${passed} cancellation deadline checks passed.`);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
