/**
 * Booking change requests, end to end through the real Worker (owner brief, 21 Dec 2026): a customer can only
 * ask; nothing on the booking changes until the owner approves it and any extra is paid.
 * Fictional customers, mocked Stripe/Resend/maps, no network.
 *
 * Run: npx tsx scripts/check-booking-change-requests.ts
 */
import assert from "node:assert/strict";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { createWorkerHarness } from "./lib/worker-harness";
import { BOOKING_CHANGE_RECEIVED_MESSAGE, bookingChangeExpiry } from "../shared/booking-change";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { sweepBookingChanges } from "../workers/addresses/src/booking-change-requests";
import { bookingChangeStore } from "../workers/addresses/src/booking-change-store";
import { confirmPaid } from "../workers/addresses/src/booking-reservations-wiring";
import { reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";

const quietLog = console.log;
const say = (text: string) => quietLog(text);
console.log = () => undefined; // the Worker's own request logs
let passed = 0;
const ok = (name: string) => {
  passed++;
  say(`OK  ${name}`);
};

const DAY = standardFareTestDate(20);
const LATER = standardFareTestDate(24);
const BFS = "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB";
const PATH = "/paid-bookings/change-request";
type Harness = ReturnType<typeof createWorkerHarness>;

async function booked(h: Harness, index = 0, extra: Partial<PaidBookingRecord> = {}) {
  const c = fictionalCustomer(index);
  const record = {
    paymentReference: c.paymentReference,
    customerReference: c.bookingReference,
    checkoutId: `cs_live_original${index}`,
    amount: 53,
    currency: "GBP",
    amountPaidLabel: "£53.00",
    customerName: c.name,
    customerEmail: c.email,
    mobileNumber: c.mobile,
    tripLabel: "Airport drop-off",
    pickupLabel: c.address,
    dropoffLabel: BFS,
    returnJourney: false,
    tripDate: DAY,
    tripTime: "12:00",
    passengers: 2,
    suitcases: 2,
    calendarEventIds: [],
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    isAirportTrip: true,
    isFromAirport: false,
    airportCode: "BFS",
    vehicle: "Standard Saloon (1–4 passengers)",
    routeDurationMinutes: 30,
    createdAt: new Date().toISOString(),
    ...extra,
  } as unknown as PaidBookingRecord;
  await savePaidBookingRecord(h.kv, record);
  await confirmPaid(h.env as never, { booking: record as never, checkoutReference: `CK-${index}`, paymentReference: c.paymentReference }, () => undefined);
  const key = { paymentReference: c.bookingReference, customerEmail: c.email };
  return {
    c,
    key,
    ref: c.paymentReference,
    read: async () => (await getPaidBookingRecord(h.kv, c.paymentReference))!,
    ask: (changes: unknown) => h.post(PATH, { ...key, changes }),
    lookup: async () => (await h.post("/paid-bookings/amend-lookup", key)).data.booking,
    card: async () => (await h.get("/owner/change-requests", { owner: true })).data.requests.find((r: { paymentReference: string }) => r.paymentReference === c.paymentReference),
  };
}
type Booked = Awaited<ReturnType<typeof booked>>;

async function decide(h: Harness, b: Booked, action: "approve" | "propose" | "reject", extra: Record<string, unknown> = {}) {
  const card = await b.card();
  return h.post(`/owner/change-requests/${action}`, { id: card.id, version: card.version, fare: { mode: "recalculated" }, seenFare: null, ...extra }, { owner: true });
}
const JOURNEY = ["tripDate", "tripTime", "pickupLabel", "dropoffLabel", "returnDate", "returnTime", "passengers", "suitcases", "childSeats", "flightNumber", "mobileNumber", "amount", "notes"] as const;
const journeyOf = (r: PaidBookingRecord) => JSON.stringify(JOURNEY.map((k) => r[k] ?? null));
const claimsOf = async (h: Harness, ref: string) =>
  (await reservationLedger(h.reservations.ns).list(Date.now(), Date.now() + 90 * 86_400_000)).reservations.filter((r) => r.live && r.paymentReference === ref);

async function main() {
  // ── Asking changes nothing ───────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    const before = JSON.stringify(await b.read());
    const claimsBefore = JSON.stringify((await claimsOf(h, b.ref)).map((r) => [r.startMs, r.endMs]));
    const r = await b.ask({ tripTime: "14:00", flightNumber: "ezy123", passengers: 3, suitcases: 1, childSeats: 1, otherRequirements: "Room for a folded pushchair", amount: 1, status: "finalised", newFare: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.changeRequest.status, "pending");
    assert.equal(r.data.changeRequest.message, BOOKING_CHANGE_RECEIVED_MESSAGE);
    const after = await b.read();
    const { manageBookingToken: _t, ...rest } = after as unknown as Record<string, unknown>;
    void _t;
    assert.equal(JSON.stringify(rest), before, "the booking record is untouched");
    assert.equal(JSON.stringify((await claimsOf(h, b.ref)).map((x) => [x.startMs, x.endMs])), claimsBefore, "the driver's time is untouched");
    assert.equal(h.stripeCalls.length, 0, "asking never charges or refunds");
    ok("a request leaves the booking, the diary and the money exactly as they were");

    const card = await b.card();
    assert.deepEqual(card.requested, { tripTime: "14:00", passengers: 3, suitcases: 1, childSeats: 1, flightNumber: "EZY123", otherRequirements: "Room for a folded pushchair" });
    assert.equal(card.customerReference, b.c.bookingReference);
    assert.equal(card.customerEmail, b.c.email);
    assert.equal(card.customerMobile, b.c.mobile);
    assert.equal(card.pricing.previousFare, 53);
    assert.ok(card.pricing.ok && card.conflicts.checked && card.submittedAt, JSON.stringify([card.pricing, card.conflicts]));
    assert.ok(card.whatsAppUrl.startsWith("https://wa.me/447700900101?text="));
    assert.ok(card.requestedDiffs.every((d: { oldValue: string; newValue: string }) => d.oldValue !== d.newValue));
    ok("the owner sees reference, contacts, both journeys, differences, fares, diary and time; a fare or status sent by the browser is ignored");

    assert.equal(h.emailsTo("owner@example.com").length, 1);
    assert.equal(h.emailsTo(b.c.email).length, 1);
    assert.ok(h.emailsTo(b.c.email)[0]!.text.includes(BOOKING_CHANGE_RECEIVED_MESSAGE));
    ok("the owner is alerted at once and the customer gets the exact agreed wording");

    const again = await b.ask({ tripTime: "15:00" });
    assert.equal(again.status, 409);
    assert.equal(again.data.reason, "active_exists");
    const h2 = createWorkerHarness();
    const racer = await booked(h2);
    const race = await Promise.all([racer.ask({ tripTime: "15:00" }), racer.ask({ tripTime: "16:00" }), racer.ask({ tripTime: "17:00" })]);
    assert.deepEqual(race.map((x) => x.status).sort(), [200, 409, 409]);
    ok("a booking can have only one open request, even when several arrive together");
  }

  // ── A party the booked car can't carry ───────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    await b.ask({ passengers: 6, suitcases: 6 });
    const card = await b.card();
    assert.equal(card.pricing.ok, false);
    assert.match(card.pricing.message, /They booked: Standard Saloon/);
    assert.equal((await decide(h, b, "approve")).data.code, "price_needed");
    assert.equal((await b.read()).passengers, 2);
    ok("a party that doesn't fit the booked vehicle is never priced or approved by accident");
  }

  // ── Who may do what ──────────────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    await b.ask({ tripTime: "14:00" });
    const card = await b.card();
    for (const path of ["", "/preview", "/approve", "/reject", "/propose"]) {
      const body = { id: card.id, version: card.version, fare: { mode: "keep" } };
      const r = path ? await h.post(`/owner/change-requests${path}`, body) : await h.get("/owner/change-requests");
      assert.equal(r.status, 401, `${path || "list"} needs the owner's key`);
      const wrong = path ? await h.post(`/owner/change-requests${path}`, body, { owner: "guess" }) : await h.get("/owner/change-requests", { owner: "guess" });
      assert.equal(wrong.status, 401);
    }
    assert.equal((await h.post(PATH, { paymentReference: b.c.bookingReference, customerEmail: "someone.else@example.com", changes: { tripTime: "15:00" } })).status, 404);
    for (const old of ["/paid-bookings/amend-schedule", "/api/paid-bookings/amend-schedule", "/paid-bookings/amend-pay"]) {
      const r = await h.post(old, { ...b.key, paymentReference: b.ref, tripTime: "18:00", preview: false });
      assert.equal(r.status, 409);
      assert.equal(r.data.reason, "approval_required");
    }
    assert.equal((await b.read()).tripTime, "12:00");
    assert.equal((await h.post(`${PATH}/pay`, { ...b.key, id: card.id })).status, 409, "no payment before approval");
    assert.equal((await h.post(`${PATH}/respond`, { ...b.key, id: card.id, version: card.version, accept: true })).status, 409, "a customer can't accept their own request");
    assert.equal((await b.read()).tripTime, "12:00");
    ok("only the owner decides: no key, a wrong key, another email, the retired self-change calls and self-acceptance are all refused");

    const shown = JSON.stringify((await b.lookup()).changeRequest);
    for (const secret of ["conflicts", "audit", "pricing", "recalculatedFare"]) assert.ok(!shown.includes(secret), `${secret} stays private`);
    ok("the customer sees their status but never the diary, the pricing working or the history");
  }

  // ── Approve with nothing extra ───────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    await b.ask({ tripDate: LATER, tripTime: "14:30", flightNumber: "EZY123", otherRequirements: "Meet at the side door" });
    const [first, second] = await Promise.all([decide(h, b, "approve", { fare: { mode: "keep" } }), decide(h, b, "approve", { fare: { mode: "keep" } })]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409], "two taps approve once");
    const r = await b.read();
    assert.equal(`${r.tripDate} ${r.tripTime} ${r.flightNumber} ${r.amount}`, `${LATER} 14:30 EZY123 53`);
    assert.match(r.notes ?? "", /Meet at the side door/);
    assert.equal(r.amendmentHistory?.length, 1);
    assert.equal(r.refundDueAmount ?? 0, 0);
    const claims = await claimsOf(h, b.ref);
    assert.equal(claims.length, 1, "the old time is let go and the new one held");
    assert.ok(new Date(claims[0]!.startMs).toISOString().startsWith(LATER));
    assert.equal((await b.card()).status, "finalised");
    const mails = h.emailsTo(b.c.email);
    assert.equal(mails.length, 2, "request received, then the updated confirmation, once each");
    assert.match(mails[1]!.subject, /updated/i);
    assert.equal(h.stripeCalls.length, 0);
    ok("approval applies the change once, moves the driver's time and sends one updated confirmation");
    assert.equal((await b.ask({ tripTime: "15:30" })).status, 200);
    ok("a finished request leaves the customer free to ask again");
  }

  // ── Extra to pay ─────────────────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    h.road.metres = 60_000; // a longer journey
    const before = journeyOf(await b.read());
    await b.ask({ pickupLabel: "9 Sample Road, Antrim BT41 4AA", tripTime: "15:00" });
    const card = await b.card();
    const extra = card.pricing.difference;
    assert.ok(extra > 0, "the longer journey costs more");
    assert.equal((await decide(h, b, "approve", { seenFare: card.pricing.recalculatedFare - 5 })).data.code, "fare_changed", "never a fare the owner hasn't seen");
    const approved = await decide(h, b, "approve", { seenFare: card.pricing.recalculatedFare });
    assert.equal(approved.data.request.status, "awaiting_payment", JSON.stringify(approved.data));
    assert.equal(journeyOf(await b.read()), before, "approved but unpaid: unchanged");
    assert.equal(h.sessions.size, 0, "approving never charges");
    assert.ok(h.emailsTo(b.c.email).at(-1)!.subject.includes("payment needed"));

    const pay = await h.post(`${PATH}/pay`, { ...b.key, id: card.id, amount: 0.5 });
    assert.equal(pay.status, 200, JSON.stringify(pay.data));
    const page = h.openSessions()[0]!;
    assert.equal(page.amount_total, Math.round(extra * 100), "Stripe asks for the agreed extra, whatever the browser sent");
    await h.post(`${PATH}/pay`, { ...b.key, id: card.id });
    assert.equal(h.openSessions().length, 1, "asking twice keeps one page");
    assert.equal(journeyOf(await b.read()), before);
    ok("extra payment: asked for only after approval, for the exact agreed amount, booking unchanged meanwhile");

    // Left the page without paying: nothing happens.
    await h.post("/payments/confirm", { checkoutId: page.id });
    assert.equal(journeyOf(await b.read()), before);
    assert.equal((await b.lookup()).changeRequest.status, "awaiting_payment");
    ok("an unpaid or abandoned payment page changes nothing");

    h.pay(page.id);
    const settled = await Promise.all([h.post("/payments/confirm", { checkoutId: page.id }), h.post("/payments/confirm", { checkoutId: page.id })]);
    assert.ok(settled.every((s) => s.status === 200), JSON.stringify(settled.map((s) => s.data)));
    await h.post("/payments/confirm", { checkoutId: page.id });
    const r = await b.read();
    assert.equal(r.tripTime, "15:00");
    assert.match(r.pickupLabel, /Antrim/);
    assert.equal(r.amount, card.pricing.recalculatedFare);
    assert.equal(r.additionalPayments?.length, 1);
    assert.equal(r.amendmentHistory?.length, 1);
    assert.equal(r.pendingAmendment ?? null, null);
    assert.equal((await b.card()).status, "finalised");
    assert.equal(h.emailsTo(b.c.email).filter((m) => /updated/i.test(m.subject)).length, 1);
    assert.ok(h.emailsTo("owner@example.com").some((m) => m.subject.startsWith("Change paid and confirmed")));
    ok("payment confirmed several times at once: one change, one payment recorded, one updated confirmation");
  }

  // ── Cheaper journeys and refunds ─────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h, 0, { amount: 80, amountPaidLabel: "£80.00" });
    await b.ask({ tripTime: "14:00" });
    const card = await b.card();
    assert.equal(card.pricing.potentialRefund, 27);
    const refused = await decide(h, b, "approve", { seenFare: 53 });
    assert.equal(refused.data.code, "refund_not_authorised");
    assert.equal((await b.read()).tripTime, "12:00");
    const done = await decide(h, b, "approve", { seenFare: 53, authoriseRefund: true });
    assert.equal(done.data.request.status, "finalised", JSON.stringify(done.data));
    const r = await b.read();
    assert.equal(r.amount, 53);
    assert.equal(r.refundDueAmount, 27);
    assert.ok(!h.stripeCalls.some((c) => c.includes("refund")), "no refund is sent by approving");
    ok("a refund needs the owner's explicit tick, is then recorded as due, and is never sent automatically");

    const h2 = createWorkerHarness();
    const b2 = await booked(h2, 0, { amount: 80, amountPaidLabel: "£80.00" });
    await b2.ask({ tripTime: "14:00" });
    await decide(h2, b2, "approve", { fare: { mode: "keep" } });
    assert.equal((await b2.read()).amount, 80);
    assert.equal((await b2.read()).refundDueAmount ?? 0, 0);
    for (const amount of [0, -5, "abc", 99999]) {
      await b2.ask({ tripTime: "16:00" });
      assert.equal((await decide(h2, b2, "approve", { fare: { mode: "custom", amount } })).data.code, "invalid_fare");
    }
    ok("the owner can keep the agreed fare; impossible fares are refused");
  }

  // ── Rejecting, withdrawing, alternatives, running out of time ────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    const before = journeyOf(await b.read());
    await b.ask({ tripTime: "14:00" });
    await decide(h, b, "reject", { reason: "We’re fully booked that afternoon." });
    let shown = (await b.lookup()).changeRequest;
    assert.equal(shown.status, "rejected");
    assert.match(shown.message, /remains confirmed and unchanged.*fully booked/);
    assert.match(h.emailsTo(b.c.email).at(-1)!.text, /fully booked that afternoon/);
    assert.equal(journeyOf(await b.read()), before);
    ok("rejected: the customer is told, with the owner's reason, and the booking is unchanged");

    await b.ask({ tripTime: "14:00" });
    let card = await b.card();
    assert.equal((await h.post(`${PATH}/withdraw`, { ...b.key, id: card.id })).data.changeRequest.status, "withdrawn");
    assert.equal((await decide(h, b, "approve", { id: card.id, version: card.version, fare: { mode: "keep" } })).status, 409);
    assert.equal(journeyOf(await b.read()), before);
    ok("withdrawn: it can no longer be approved, and the booking is unchanged");

    await b.ask({ tripTime: "14:00" });
    const offered = await decide(h, b, "propose", { fare: { mode: "keep" }, changes: { tripTime: "15:00" }, note: "We can do 3pm." });
    assert.equal(offered.data.request.status, "alternative_proposed", JSON.stringify(offered.data));
    assert.equal(journeyOf(await b.read()), before, "an alternative changes nothing until accepted");
    shown = (await b.lookup()).changeRequest;
    assert.equal(shown.offer.changes[0].newValue.replace(/\s/g, ""), "15:00");
    assert.equal((await h.post(`${PATH}/respond`, { ...b.key, id: shown.id, version: shown.version - 1, accept: true })).status, 409, "an old copy of the offer can't be accepted");
    assert.equal((await h.post(`${PATH}/respond`, { ...b.key, id: shown.id, version: shown.version, accept: false })).data.changeRequest.status, "declined");
    assert.equal(journeyOf(await b.read()), before);
    ok("alternative declined: the original booking stands");

    await b.ask({ tripTime: "14:00" });
    await decide(h, b, "propose", { fare: { mode: "keep" }, changes: { tripTime: "15:00" } });
    shown = (await b.lookup()).changeRequest;
    const yes = await h.post(`${PATH}/respond`, { ...b.key, id: shown.id, version: shown.version, accept: true, changes: { tripTime: "09:00" } });
    assert.equal(yes.data.changeRequest.status, "finalised", JSON.stringify(yes.data));
    assert.equal((await b.read()).tripTime, "15:00", "exactly what the owner offered");
    ok("alternative accepted: exactly the owner's offer is applied, not anything the browser sends");

    await b.ask({ tripTime: "16:00" });
    await decide(h, b, "propose", { fare: { mode: "custom", amount: 60 }, changes: { tripTime: "17:00" } });
    shown = (await b.lookup()).changeRequest;
    assert.equal(shown.offer.additionalPayment, 7);
    assert.equal((await h.post(`${PATH}/respond`, { ...b.key, id: shown.id, version: shown.version, accept: true })).data.changeRequest.status, "awaiting_payment");
    assert.equal((await b.read()).tripTime, "15:00");
    await h.post(`${PATH}/pay`, { ...b.key, id: shown.id });
    const page = h.openSessions()[0]!;
    // Time runs out before they pay.
    await sweepBookingChanges(h.env as never, new Date(Date.now() + 25 * 3_600_000));
    assert.equal(h.sessions.get(page.id)!.status, "expired", "its payment page is closed first");
    assert.equal((await b.lookup()).changeRequest.status, "expired");
    const after = await b.read();
    assert.equal(after.tripTime, "15:00");
    assert.equal(after.pendingAmendment ?? null, null);
    assert.equal((await claimsOf(h, b.ref)).length, 1, "no time left held for the lapsed change");
    ok("not paid in time: the page is closed, the held time is released and the booking is unchanged");

    card = await b.card();
    const steps = (await bookingChangeStore(h.env as never).get(card.id))!.audit.map((a) => `${a.by}: ${a.action}`);
    assert.ok(steps[0]!.startsWith("Customer: Change requested") && steps.some((s) => s === "Owner: Alternative offered") && steps.some((s) => s === "Customer: Alternative accepted") && steps.some((s) => s.startsWith("System: Expired")));
    ok("the history records who did what, in order");
  }

  // ── Paying at the very moment it is withdrawn or runs out ────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    await b.ask({ tripTime: "14:00" });
    await decide(h, b, "approve", { fare: { mode: "custom", amount: 60 } });
    const card = await b.card();
    await h.post(`${PATH}/pay`, { ...b.key, id: card.id });
    const page = h.openSessions()[0]!;
    h.pay(page.id);
    const late = await h.post(`${PATH}/withdraw`, { ...b.key, id: card.id });
    assert.equal(late.status, 409);
    await h.post("/payments/confirm", { checkoutId: page.id });
    assert.equal((await b.read()).tripTime, "14:00");
    ok("a customer who has paid can't lose the change by withdrawing or by a late clock");
  }

  // ── The diary ────────────────────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h);
    const other = await booked(h, 1, { tripTime: "15:00" });
    await b.ask({ tripTime: "15:00" });
    let card = await b.card();
    assert.equal(card.conflicts.items.length, 1);
    assert.equal(card.conflicts.items[0].reference, other.c.bookingReference);
    assert.ok(!JSON.stringify((await b.lookup()).changeRequest).includes(other.c.bookingReference), "the other customer's booking is never shown to this one");
    const refused = await decide(h, b, "approve", { fare: { mode: "keep" } });
    assert.equal(refused.data.code, "conflict");
    assert.equal((await b.read()).tripTime, "12:00");
    ok("a clash is shown to the owner and blocks approval");
    assert.equal((await decide(h, b, "approve", { fare: { mode: "keep" }, acceptConflict: true })).data.request.status, "finalised");
    assert.equal((await other.read()).tripTime, "15:00");
    ok("the owner can accept a clash knowingly; the other booking is untouched");

    await other.ask({ flightNumber: "BA1" });
    card = await other.card();
    assert.equal(card.conflicts.items.length, 0);
    assert.equal(card.pricing.difference, 0);
    ok("a flight number change alone is not a clash or a new fare, and still waits for approval");
    assert.equal((await other.read()).flightNumber ?? "", "");

    const h2 = createWorkerHarness();
    const c = await booked(h2);
    await c.ask({ tripTime: "14:00" });
    h2.reservations.setDown(true);
    assert.equal((await decide(h2, c, "approve", { fare: { mode: "keep" } })).data.code, "conflict");
    assert.equal((await c.read()).tripTime, "12:00");
    ok("if the diary can't be checked, approval stops and says so");
  }

  // ── Return bookings ──────────────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h, 0, { returnJourney: true, returnDate: LATER, returnTime: "10:00", amount: 100.7, amountPaidLabel: "£100.70" });
    assert.equal((await b.ask({ returnDate: DAY, returnTime: "09:00" })).status, 400, "the return can't be before the outbound");
    await b.ask({ returnTime: "11:30", returnFlightNumber: "EZY9" });
    assert.equal((await decide(h, b, "approve", { fare: { mode: "keep" } })).data.request?.status, "finalised");
    const r = await b.read();
    assert.equal(`${r.tripTime} ${r.returnTime} ${r.returnFlightNumber}`, "12:00 11:30 EZY9");
    assert.equal((await claimsOf(h, b.ref)).length, 2);
    ok("return details can be changed on their own, and both journeys stay protected");
  }

  // ── Limits ───────────────────────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const soon = new Date(Date.now() + 10 * 3_600_000);
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(soon).map((p) => [p.type, p.value]));
    const b = await booked(h, 0, { tripDate: `${parts.year}-${parts.month}-${parts.day}`, tripTime: `${parts.hour}:${parts.minute}` });
    const r = await b.ask({ tripDate: LATER });
    assert.equal(r.status, 403);
    assert.equal(r.data.reason, "within_24_hours");
    assert.equal((await b.ask({ flightNumber: "EZY55" })).status, 200);
    ok("inside 24 hours the existing contact-us rule stands for the journey; a flight number can still be sent");

    const cancelled = await booked(h, 1, { status: "cancelled", operationalStatus: "cancelled" });
    assert.equal((await cancelled.ask({ tripTime: "14:00" })).data.reason, "booking_closed");
    const gone = await booked(h, 2);
    await gone.ask({ tripTime: "14:00" });
    await savePaidBookingRecord(h.kv, { ...(await gone.read()), status: "cancelled", operationalStatus: "cancelled" } as never);
    assert.equal((await gone.card()).status, "expired");
    ok("a cancelled booking can't be changed, and cancelling ends any open request");

    const plain = await booked(h, 3);
    for (const changes of [{}, { tripTime: "12:00" }, { tripTime: "25:00" }, { tripDate: "2020-01-01" }, { passengers: 0 }, { passengers: 2.5 }, { suitcases: -1 }, { dropoffLabel: plain.c.address }, null, "x"]) {
      assert.equal((await plain.ask(changes)).status, 400, JSON.stringify(changes));
    }
    assert.equal(await plain.card(), undefined);
    ok("empty, unchanged, past and impossible values are refused with nothing saved");

    h.changes.setDown(true);
    assert.equal((await plain.ask({ tripTime: "14:00" })).status, 503);
    assert.equal((await plain.lookup()).tripTime, "12:00", "the booking can still be looked up");
    h.changes.setDown(false);
    h.mail.failing = true;
    await plain.ask({ tripTime: "14:00" });
    assert.ok((await plain.card()).audit.some((a: { action: string }) => a.action === "Customer email could not be sent"));
    ok("storage down: nothing is half-done. Email down: the request is kept and the failure is recorded");
  }

  // ── The loyalty saving stays on an amended fare ──────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const b = await booked(h, 0, { returnOfferSavingGbp: 2.65, amount: 50, amountPaidLabel: "£50.00" } as never);
    await b.ask({ tripTime: "14:00" });
    const card = await b.card();
    assert.equal(card.pricing.recalculatedFare, 50, "£53 less 5%, in whole pounds, exactly as at checkout");
    ok("a booking made with the 5% loyalty offer keeps it when the new fare is worked out");
  }

  // Summer time: an offer ends at the right UK moment.
  assert.equal(
    bookingChangeExpiry({ original: { tripDate: "2027-07-14", tripTime: "09:00" } as never, changes: {}, hours: 48, now: new Date("2027-07-13T12:00:00Z") }),
    "2027-07-14T08:00:00.000Z",
  );
  ok("expiry follows UK local time, including summer time");
  say(`\nAll ${passed} booking change request checks passed.`);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
