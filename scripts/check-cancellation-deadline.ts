/**
 * Rescheduling can never undo the 24-hour non-refundable rule (owner rule, 22 Dec 2026). Through the real
 * Worker, booking store and refund engine. Fictional customers, mocked Stripe/Resend/maps, no network.
 *
 * Run: npx tsx scripts/check-cancellation-deadline.ts
 */
import assert from "node:assert/strict";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { createWorkerHarness, OWNER_KEY } from "./lib/worker-harness";
import { cancellationDeadlineOf, cancellationStatus, keepCancellationTerms, onlyMinorChangesOnline, type CancellationTermsRecord } from "../shared/cancellation-deadline";
import { changeOfferExpiry, pendingChangeExpiry, type BookingChangeJourney } from "../shared/booking-change";
import { sweepBookingChanges } from "../workers/addresses/src/booking-change-requests";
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

/** Northern Ireland date and time a number of hours from now, on a whole five minutes. */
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
    ask: (changes: unknown, acceptsCancellationTerms = false) => h.post("/paid-bookings/change-request", { ...key, changes, acceptsCancellationTerms }),
    lookup: async () => (await h.post("/paid-bookings/amend-lookup", key)).data.booking,
    card: async () => (await h.get("/owner/change-requests", { owner: true })).data.requests[0],
    cancel: (extraOptions: Record<string, unknown>) =>
      processBookingRefundOrCancel(h.env as never, { paymentReference: c.paymentReference, confirmOwnerKey: OWNER_KEY, idempotencyKey: `k-${Math.random()}`, ...extraOptions } as never),
  };
}

async function main() {
  // ── The rule itself ──────────────────────────────────────────────────────────────────────────────
  const at = (iso: string) => new Date(iso);
  const status = (b: CancellationTermsRecord, iso: string) => cancellationStatus(b, at(iso));
  {
    const first: CancellationTermsRecord = { tripDate: "2027-01-10", tripTime: "12:00", deadlineRuleAgreed: "booking" };
    assert.equal(status(first, "2027-01-09T11:59:59Z"), "refundable");
    assert.equal(status(first, "2027-01-09T12:00:00Z"), "non_refundable", "exactly 24 hours before is already late");
    const older: CancellationTermsRecord = { tripDate: "2027-01-10", tripTime: "12:00", cancellationPolicyVersion: "September 2026 v2" };
    assert.equal(status(older, "2027-01-09T12:00:00Z"), "refundable", "older customers were promised 'at least 24 hours'");
    assert.equal(status(older, "2027-01-09T12:00:01Z"), "non_refundable");
    ok("more than 24 hours is refundable, 24 hours or less is not, and older bookings keep their own wording");

    // Moved in good time to a later date: the first deadline still applies.
    const later = keepCancellationTerms(first, { ...first, tripDate: "2027-02-10" }, at("2027-01-02T09:00:00Z"));
    assert.equal(cancellationDeadlineOf(later)!.toISOString(), "2027-01-09T12:00:00.000Z");
    assert.equal(status(later, "2027-01-08T12:00:00Z"), "refundable");
    assert.equal(status(later, "2027-01-20T12:00:00Z"), "non_refundable", "weeks before the new pickup, but after the original deadline");
    // Moved late, then again and again, back and forth: never refundable again.
    let b = first;
    for (const [date, when] of [["2027-03-01", "2027-01-10T01:00:00Z"], ["2027-06-01", "2027-02-01T01:00:00Z"], ["2027-01-10", "2027-02-02T01:00:00Z"], ["2027-12-01", "2027-02-03T01:00:00Z"]]) {
      b = keepCancellationTerms(b, { ...first, tripDate: date! }, at(when!));
      assert.equal(status(b, "2027-02-04T01:00:00Z"), "non_refundable", date);
    }
    // Moved earlier: the earlier deadline. If that one passes, a later move doesn't bring the first one back.
    const earlier = keepCancellationTerms(first, { ...first, tripDate: "2027-01-05" }, at("2027-01-01T09:00:00Z"));
    assert.equal(cancellationDeadlineOf(earlier)!.toISOString(), "2027-01-04T12:00:00.000Z");
    const back = keepCancellationTerms(earlier, { ...earlier, tripDate: "2027-01-20" }, at("2027-01-04T18:00:00Z"));
    assert.equal(status(back, "2027-01-04T18:01:00Z"), "non_refundable");
    ok("the deadline is always the original one, through any number of moves, and never comes back");

    // Northern Ireland time: summer time, and the two weekends the clocks change.
    const deadline = (tripDate: string, tripTime: string) => cancellationDeadlineOf({ tripDate, tripTime, deadlineRuleAgreed: "booking" })!.toISOString();
    assert.equal(deadline("2027-07-14", "09:00"), "2027-07-13T08:00:00.000Z");
    assert.equal(deadline("2027-03-28", "12:00"), "2027-03-27T11:00:00.000Z");
    assert.equal(deadline("2027-10-31", "12:00"), "2027-10-30T12:00:00.000Z");
    ok("Northern Ireland time is used all year, including when the clocks change");
  }

  // ── Bookings made before this goes live ──────────────────────────────────────────────────────────
  const OLD = { cancellationPolicyVersion: "September 2026 v2", createdAt: "2026-11-01T10:00:00Z" };
  {
    // Moved from 10 January to 10 February before go-live.
    const history = { editHistory: [{ field: "tripDate", previousValue: "2027-01-10" }] };
    const moved: CancellationTermsRecord = { ...OLD, tripDate: "2027-02-10", tripTime: "12:00", ...history };
    assert.equal(status(moved, "2027-01-05T12:00:00Z"), "refundable", "in time on any reading");
    assert.equal(status(moved, "2027-01-20T12:00:00Z"), "review", "never refused because of a rule they didn't agree to");
    assert.equal(status(moved, "2027-02-10T01:00:00Z"), "non_refundable", "late under their own terms too");
    assert.equal(onlyMinorChangesOnline(moved, at("2027-01-20T12:00:00Z")), false, "and they can still ask for changes");
    for (const [name, gap] of [
      ["moved, but nothing says from when", { dateTimeAmendmentCount: 1 }],
      ["history with no previous date", { amendmentHistory: [{ before: {} }] }],
      ["an original date with no time", { originalTripDate: "2027-01-10" }],
      ["no readable pickup", { tripTime: "" }],
    ] as const) {
      const b: CancellationTermsRecord = { ...OLD, tripDate: "2027-02-10", tripTime: "12:00", ...(gap as object) };
      assert.equal(status(b, "2027-01-02T12:00:00Z"), "review", name);
      assert.equal(cancellationDeadlineOf(b), null, `${name}: no date is made up`);
    }
    ok("older bookings are never refused under the new rule; unclear ones go to the owner and no date is invented");

    // The owner moves an older booking himself after go-live: the customer hasn't agreed to the new rule.
    const plain: CancellationTermsRecord = { ...OLD, tripDate: "2027-01-10", tripTime: "12:00" };
    const byOwner = keepCancellationTerms(plain, { ...plain, tripDate: "2027-02-10" }, at("2027-01-02T09:00:00Z"));
    assert.equal(status(byOwner, "2027-01-20T12:00:00Z"), "review");
    // The customer asks for the move and agrees: the rule applies from then on.
    const agreed = { ...byOwner, deadlineRuleAgreed: "change" as const };
    assert.equal(status(agreed, "2027-01-20T12:00:00Z"), "non_refundable");
    // Already non-refundable under their own terms when it was moved: moving doesn't undo that.
    const late = keepCancellationTerms(plain, { ...plain, tripDate: "2027-02-10" }, at("2027-01-10T01:00:00Z"));
    assert.equal(status(late, "2027-01-20T12:00:00Z"), "non_refundable");
    ok("moves after go-live: the rule applies once the customer agrees, and a late move never restores a refund");
  }

  // ── No save route can reset it ───────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    const first = await b.read();
    assert.equal(first.deadlineRuleAgreed, "booking", "new bookings follow the rule");
    await updatePaidBookingFields(h.kv, b.ref, { ...inHours(24 * 20) });
    let now = await b.read();
    assert.equal(now.deadlineTripDate, first.tripDate);
    assert.equal(now.deadlineTripTime, first.tripTime);
    assert.ok(now.nonRefundableSince);
    // An old copy written back, a copy with the fields removed, and a direct attempt to rewrite them.
    const { deadlineTripDate: _a, deadlineTripTime: _b, nonRefundableSince: _c, deadlineRuleAgreed: _d, ...stripped } = now;
    void _a; void _b; void _c; void _d;
    await savePaidBookingRecord(h.kv, stripped as PaidBookingRecord);
    await savePaidBookingRecord(h.kv, { ...stripped, deadlineTripDate: "2030-01-01", deadlineTripTime: "12:00", ...inHours(24 * 30) } as PaidBookingRecord);
    now = await b.read();
    assert.equal(now.deadlineTripDate, first.tripDate);
    assert.equal(cancellationStatus(now), "non_refundable");
    ok("no save, stale copy or rewritten field can reset or remove the original deadline");

    const old = await booked(createWorkerHarness(), { ...OLD, ...inHours(24 * 5) });
    assert.equal((await old.read()).deadlineRuleAgreed, undefined);
    ok("an older booking saved again is not quietly put on the new terms");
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
    assert.equal((await b.ask({ tripDate: newDate }, true)).status, 200);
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
    assert.equal(moved.deadlineTripDate, found.tripDate);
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
    assert.equal((await b.ask({ passengers: 3 })).status, 200);
    ok("before the original deadline a moved booking is still refundable, with that deadline shown");
  }

  // ── An older customer, start to finish ───────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    // Booked and moved before go-live: the original date has gone, the new one is weeks away.
    const b = await booked(h, { ...OLD, ...inHours(24 * 20), editHistory: [{ field: "tripDate", previousValue: inHours(-72).tripDate }] } as never);
    const page = await b.lookup();
    assert.equal(page.cancellation.status, "review");
    assert.equal(page.within24HoursOfPickup, false);
    for (const attempt of [
      { actionKind: "cancel_full_refund", reasonCategory: "customer_cancelled_over_24h" },
      { cancelBooking: true, refundFullRemaining: false, actionKind: "cancel_no_refund", reasonCategory: "customer_cancelled_under_24h" },
    ]) {
      const r = await b.cancel(attempt);
      assert.equal(r.ok, false);
      assert.match(r.error!, /needs your decision/);
    }
    assert.equal(h.stripeCalls.length, 0);
    assert.equal((await b.read()).status, "confirmed");
    const decided = await b.cancel({ cancelBooking: true, refundFullRemaining: false, actionKind: "cancel_no_refund", reasonCategory: "other", ownerNotes: "Checked the messages: agreed non-refundable" });
    assert.equal(decided.ok, true, decided.error);
    const entry = (await b.read()).refundHistory!.at(-1)!;
    assert.equal(entry.refundReviewedByOwner, true);
    assert.equal(entry.within24HoursOfPickup, false);
    ok("an unclear older booking is neither refunded nor refused until the owner decides, and his reason is kept");
  }
  {
    const h = createWorkerHarness();
    const b = await booked(h, { ...OLD, ...inHours(24 * 5) });
    const before = await b.read();
    await b.ask({ tripDate: inHours(24 * 30).tripDate }, true);
    const card = await b.card();
    const approved = await h.post("/owner/change-requests/approve", { id: card.id, version: card.version, fare: { mode: "keep" }, seenFare: null, acceptConflict: true }, { owner: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    const after = await b.read();
    assert.equal(after.deadlineRuleAgreed, "change");
    assert.equal(after.deadlineTripDate, before.tripDate);
    assert.equal(after.cancellationPolicyVersion, OLD.cancellationPolicyVersion, "what they first agreed to stays on record");
    ok("an older customer who asks to move and agrees is put on the rule from that change, with both agreements on record");
  }

  // ── Time limits ──────────────────────────────────────────────────────────────────────────────────
  {
    const j = (tripDate: string, tripTime: string, extra = {}) => ({ tripDate, tripTime, returnJourney: false, returnDate: "", returnTime: "", ...extra }) as BookingChangeJourney;
    const now = at("2027-07-10T12:00:00Z");
    assert.equal(pendingChangeExpiry(j("2027-07-30", "09:00"), now), "2027-07-30T08:00:00.000Z", "waits until pickup, however far off");
    assert.equal(changeOfferExpiry(j("2027-07-30", "09:00"), now), "2027-07-11T12:00:00.000Z", "24 hours");
    assert.equal(changeOfferExpiry(j("2027-07-10", "18:00"), now), "2027-07-10T17:00:00.000Z", "or pickup, if sooner");
    assert.equal(pendingChangeExpiry(j("2027-07-05", "09:00", { returnJourney: true, returnDate: "2027-07-20", returnTime: "10:00" }), now), "2027-07-20T09:00:00.000Z", "the return, once the outbound has gone");
    ok("a request waits until the confirmed pickup; an extra payment 24 hours, or pickup if sooner");

    const h = createWorkerHarness();
    const b = await booked(h, inHours(10));
    const original = await b.read();
    assert.equal((await b.ask({ flightNumber: "EZY55", passengers: 3 })).status, 200);
    const pickup = Date.parse((await b.card()).expiresAt);
    assert.ok(Math.abs(pickup - (Date.now() + 10 * HOUR)) < 6 * 60_000);
    await sweepBookingChanges(h.env as never, new Date(pickup - 60_000));
    assert.equal((await b.card()).status, "pending", "still open a minute before");
    const mails = h.emails.length;
    await sweepBookingChanges(h.env as never, new Date(pickup));
    const gone = await b.card();
    assert.equal(gone.status, "expired");
    assert.equal((await h.post("/owner/change-requests/approve", { id: gone.id, version: gone.version, fare: { mode: "keep" }, seenFare: null, acceptConflict: true }, { owner: true })).status, 409, "an expired request can't be approved");
    assert.deepEqual({ ...(await b.read()), manageBookingToken: 0 }, { ...original, manageBookingToken: 0 }, "the booking is untouched");
    assert.equal(h.stripeCalls.length, 0);
    assert.equal(h.emails.length, mails);
    ok("a request nobody answered expires at pickup time and leaves the booking exactly as it was");
  }
  {
    const h = createWorkerHarness();
    const b = await booked(h, inHours(24 * 10));
    await b.ask({ passengers: 3 });
    const card = await b.card();
    const approved = await h.post("/owner/change-requests/approve", { id: card.id, version: card.version, fare: { mode: "custom", amount: 60 }, seenFare: null, acceptConflict: true }, { owner: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    const waiting = await b.card();
    assert.equal(waiting.status, "awaiting_payment");
    assert.ok(Math.abs(Date.parse(waiting.expiresAt) - (Date.now() + 24 * HOUR)) < 60_000);
    await sweepBookingChanges(h.env as never, new Date(Date.parse(waiting.expiresAt)));
    assert.equal((await b.card()).status, "expired");
    const after = await b.read();
    assert.equal(after.passengers, 2);
    assert.equal(after.amount, 53);
    ok("an unpaid extra expires after 24 hours and the original booking and fare stand");

    // Too close to pickup for the payment page: nothing half-done.
    const h2 = createWorkerHarness();
    const soon = await booked(h2, inHours(0.3));
    await soon.ask({ passengers: 3 });
    const c2 = await soon.card();
    const r2 = await h2.post("/owner/change-requests/approve", { id: c2.id, version: c2.version, fare: { mode: "custom", amount: 60 }, seenFare: null, acceptConflict: true }, { owner: true });
    assert.equal(r2.status, 409);
    assert.match(r2.data.error, /isn’t enough time/);
    assert.equal((await soon.read()).passengers, 2);
    // After the pickup time, nothing can be asked for online.
    const h3 = createWorkerHarness();
    const past = await booked(h3, inHours(-1));
    const r3 = await past.ask({ flightNumber: "EZY55" });
    assert.equal(r3.status, 409);
    assert.match(r3.data.error, /has passed/);
    ok("minor changes stop at the pickup time, and an extra payment is never asked for too late to pay");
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
    const h3 = createWorkerHarness();
    const unclear = await booked(h3, { ...OLD, ...inHours(60), ...(deposit as object), editHistory: [{ field: "tripDate", previousValue: inHours(-72).tripDate }] } as never);
    await enqueueCardBalanceBooking(h3.kv, unclear.ref);
    await processCardBalanceQueue(h3.env as never, cancelUnpaid, now);
    assert.equal(cancels, 1, "an unclear older booking is left for the owner");
    assert.equal(h3.emails.filter((e) => /needs your decision/.test(e.subject)).length, 1);
    ok("not paying the balance can't be used to get a non-refundable deposit back");
  }
  say(`\nAll ${passed} cancellation deadline checks passed.`);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
