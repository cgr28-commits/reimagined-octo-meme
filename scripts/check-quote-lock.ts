/**
 * Quotes sent for an agreed date and time can't be moved by the customer, whatever is sent to the server; the
 * owner can amend, reissue or cancel them (owner brief, 21 Dec 2026). Runs the real Worker.
 * Fictional customers, mocked Stripe/Resend/maps, no network.
 *
 * Run: npx tsx scripts/check-quote-lock.ts
 */
import assert from "node:assert/strict";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { createWorkerHarness, ORIGIN } from "./lib/worker-harness";
import { QUOTE_LOCK_MESSAGE } from "../shared/quote-lock";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { getQuickQuote, saveQuickQuote } from "../workers/addresses/src/quick-quote-store";

const log = console.log;
console.log = () => undefined;
let passed = 0;
const ok = (name: string) => {
  passed++;
  log(`OK  ${name}`);
};
const DAY = standardFareTestDate(20);
const LATER = standardFareTestDate(24);
const c = fictionalCustomer(0);
const BFS = "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB";
type Harness = ReturnType<typeof createWorkerHarness>;

async function sendQuote(h: Harness, extra: Record<string, unknown> = {}) {
  const r = await h.post(
    "/owner/quick-quotes",
    { pickupAddress: c.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, returnJourney: false, outboundDate: DAY, outboundTime: "12:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", priceSource: "owner-manual", manualTransferFare: 60, validityMode: "7d", ...extra },
    { owner: true },
  );
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.quote as { id: string; quotedAmount: number; lockedFields: string[] };
}
const details = (over: Record<string, unknown> = {}) => ({
  customerName: c.name, customerEmail: c.email, mobileNumber: c.mobile, tripLabel: "Airport transfer", pickupLabel: c.address, dropoffLabel: BFS,
  returnJourney: false, tripDate: DAY, tripTime: "12:00", returnDate: "", returnTime: "", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE,
  isAirportTrip: true, airportCode: "BFS", isFromAirport: false, estimatedPrice: "£65.00", termsAcceptedAt: new Date().toISOString(), ...over,
});
const pay = (h: Harness, body: Record<string, unknown>) => h.post("/payments", { amount: 65, description: "Quote", redirectUrl: `${ORIGIN}/booking-confirmed/`, ...body });
const amend = (h: Harness, body: Record<string, unknown>, owner: boolean | string = true) => h.post("/owner/quick-quotes/amend", body, owner ? { owner } : {});

async function main() {
  assert.equal(QUOTE_LOCK_MESSAGE, "This quote is based on your agreed journey details. If you need to change your travel date or time, please contact us before completing your booking.");

  {
    const h = createWorkerHarness();
    const q = await sendQuote(h);
    assert.deepEqual(q.lockedFields, ["outboundDate", "outboundTime"]);
    const before = JSON.stringify(await getQuickQuote(h.kv, q.id));
    for (const change of [{ outboundDate: LATER, outboundTime: "12:00" }, { outboundDate: DAY, outboundTime: "15:00" }, { tripDate: LATER, tripTime: "12:00" }, { outboundTime: "23:30" }]) {
      for (const path of ["/quick-quotes/reschedule", "/api/quick-quotes/reschedule"]) {
        const r = await h.post(path, { id: q.id, ...change });
        assert.equal(r.status, 409, JSON.stringify(change));
        assert.equal(r.data.error, QUOTE_LOCK_MESSAGE);
      }
    }
    assert.equal(JSON.stringify(await getQuickQuote(h.kv, q.id)), before);
    ok("a customer can't move an agreed date or time through the quote's own reschedule call");

    for (const booking of [details({ tripTime: "15:00" }), details({ tripDate: LATER })]) {
      const r = await pay(h, { quickQuoteId: q.id, booking });
      assert.equal(r.status, 409);
      assert.equal(r.data.code, "quote_schedule_locked");
    }
    assert.equal(h.sessions.size, 0);
    ok("nor by altering the date or time in the payment request");

    const done = await pay(h, { quickQuoteId: q.id, amount: 1, booking: details({ pickupLabel: "1 Sample Lane, Derry BT48 1AA", passengers: 4, estimatedPrice: "£1.00" }) });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    const page = h.openSessions()[0]!;
    assert.equal(page.amount_total, q.quotedAmount * 100, "the quoted fare, whatever amount the browser sends");
    h.pay(page.id);
    const confirmed = await h.post("/payments/confirm", { checkoutId: page.id });
    assert.ok(confirmed.data.paid, JSON.stringify(confirmed.data));
    const saved = [...h.store.values()].map((v) => { try { return JSON.parse(v); } catch { return null; } }).find((r) => r?.paymentReference && r?.customerEmail === c.email && r?.amountPaidLabel);
    assert.equal(`${saved.tripDate} ${saved.tripTime} ${saved.pickupLabel} ${saved.passengers}`, `${DAY} 12:00 ${c.address} 2`);
    ok("paying unchanged books exactly the quoted journey at the quoted fare; altered addresses, party and price are ignored");
    assert.equal((await amend(h, { id: q.id, outboundDate: LATER, outboundTime: "12:00" })).status, 409);
    ok("a paid quote can't be amended");
  }

  {
    const h = createWorkerHarness();
    const q = await sendQuote(h, { returnJourney: true, returnDate: LATER, returnTime: "18:00" });
    assert.deepEqual(q.lockedFields, ["outboundDate", "outboundTime", "returnDate", "returnTime"]);
    const same = { id: q.id, outboundDate: DAY, outboundTime: "12:00" };
    assert.equal((await h.post("/quick-quotes/reschedule", { ...same, returnDate: LATER, returnTime: "20:00" })).status, 409);
    assert.equal((await h.post("/quick-quotes/reschedule", { ...same, returnDate: DAY, returnTime: "18:00" })).status, 409);
    assert.equal((await h.post("/quick-quotes/reschedule", same)).status, 200, "leaving the return out is not a change");
    assert.equal((await getQuickQuote(h.kv, q.id))!.journey.returnTime, "18:00");
    ok("the return date and time are locked too, and can't be blanked");
  }

  {
    const h = createWorkerHarness();
    const q = await sendQuote(h, { outboundDate: "", outboundTime: "" });
    assert.deepEqual(q.lockedFields, []);
    const first = await h.post("/quick-quotes/reschedule", { id: q.id, outboundDate: DAY, outboundTime: "13:00" });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.deepEqual(first.data.quote.lockedFields, []);
    assert.equal((await h.post("/quick-quotes/reschedule", { id: q.id, outboundDate: DAY, outboundTime: "14:00" })).status, 200);
    ok("a quote sent without a time still lets the customer choose, and correct, their own");
    const half = await sendQuote(h, { outboundTime: "" });
    assert.deepEqual(half.lockedFields, ["outboundDate"]);
    assert.equal((await h.post("/quick-quotes/reschedule", { id: half.id, outboundDate: LATER, outboundTime: "13:00" })).status, 409);
    assert.equal((await h.post("/quick-quotes/reschedule", { id: half.id, outboundDate: DAY, outboundTime: "13:00" })).status, 200);
    ok("a quote sent with a date only keeps that date and lets the customer choose the time");
  }

  {
    const h = createWorkerHarness();
    const q = await sendQuote(h);
    assert.equal((await amend(h, { id: q.id, outboundDate: LATER, outboundTime: "15:00" }, false)).status, 401);
    assert.equal((await amend(h, { id: q.id, cancel: true }, "guess")).status, 401);
    assert.equal((await h.get("/owner/quick-quotes")).status, 401);
    ok("only the owner can list, amend or cancel quotes");

    await pay(h, { quickQuoteId: q.id, booking: details() });
    const oldPage = h.openSessions()[0]!;
    const preview = await amend(h, { id: q.id, outboundDate: LATER, outboundTime: "15:00", preview: true });
    assert.equal(preview.data.preview.currentAmount, q.quotedAmount);
    assert.equal((await getQuickQuote(h.kv, q.id))!.journey.outboundDate, DAY, "checking changes nothing");
    const moved = await amend(h, { id: q.id, outboundDate: LATER, outboundTime: "15:00", fareMode: "keep" });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.equal(moved.data.quote.quotedAmount, q.quotedAmount);
    assert.equal(h.sessions.get(oldPage.id)!.status, "expired");
    const seen = (await h.get(`/quick-quotes/by-id?id=${q.id}`)).data.quote;
    assert.equal(`${seen.journey.outboundDate} ${seen.journey.outboundTime}`, `${LATER} 15:00`);
    assert.deepEqual(seen.lockedFields, ["outboundDate", "outboundTime"]);
    assert.ok(!JSON.stringify(seen).includes("ownerAmendments"), "the customer isn't shown the owner's history");
    assert.equal((await pay(h, { quickQuoteId: q.id, booking: details() })).data.code, "quote_schedule_locked", "an old copy of the page can't book the old time");
    ok("the owner moves the time on the same link; the open page for the old time is closed and the new time is locked");

    const priced = await amend(h, { id: q.id, fareMode: "custom", amount: 80 });
    assert.equal(priced.data.quote.quotedAmount, 80);
    await pay(h, { quickQuoteId: q.id, amount: 5, booking: details({ tripDate: LATER, tripTime: "15:00" }) });
    assert.equal(h.openSessions()[0]!.amount_total, 8000);
    ok("the owner can set a new fare, and that exact fare is charged");

    assert.equal((await amend(h, { id: q.id, outboundDate: "2020-01-01", outboundTime: "10:00" })).status, 400);
    assert.equal((await amend(h, { id: q.id, fareMode: "custom", amount: 0 })).status, 400);
    const listed = (await h.get("/owner/quick-quotes", { owner: true })).data.quotes;
    assert.equal(listed[0].id, q.id);
    assert.equal(listed[0].ownerAmendments.length, 2);
    ok("impossible changes are refused, and the owner's changes are kept in the quote's history");

    const last = h.openSessions()[0]!;
    await amend(h, { id: q.id, cancel: true });
    assert.equal(h.sessions.get(last.id)!.status, "expired");
    assert.equal((await h.get(`/quick-quotes/by-id?id=${q.id}`)).status, 410);
    assert.equal((await pay(h, { quickQuoteId: q.id, booking: details() })).status, 410);
    ok("a cancelled quote can't be opened or paid");
  }

  {
    const h = createWorkerHarness();
    const q = await sendQuote(h, { validityMode: "2h" });
    await saveQuickQuote(h.kv, { ...(await getQuickQuote(h.kv, q.id))!, expiresAt: new Date(Date.now() - 60_000).toISOString() });
    assert.equal((await h.get(`/quick-quotes/by-id?id=${q.id}`)).status, 410);
    assert.equal((await pay(h, { quickQuoteId: q.id, booking: details() })).status, 410);
    assert.equal((await amend(h, { id: q.id, fareMode: "keep" })).data.code, "expired", "never revived by accident");
    assert.equal((await amend(h, { id: q.id, fareMode: "keep", validityMode: "24h" })).status, 200);
    assert.equal((await h.get(`/quick-quotes/by-id?id=${q.id}`)).status, 200);
    ok("quotes still run out as before; the owner can reissue one by choosing a new time limit");
  }

  // ── Personal quotes ──────────────────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    const create = async (journey: Record<string, unknown>) => {
      const r = await h.post(
        "/owner/personal-quotes",
        { customerName: c.name, agreedAmount: 1, pricingMode: "live-discount", discountType: "amount", discountValue: 3, pickupLabel: c.address, dropoffLabel: BFS, expiresOn: LATER, singleUse: true, journey: { passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE, returnJourney: false, ...journey } },
        { owner: true },
      );
      assert.ok(r.data.quote, JSON.stringify(r.data));
      return r.data.quote;
    };
    const q = await create({ tripDate: DAY, tripTime: "12:00" });
    assert.equal(q.fareLocked, true);
    const total = q.agreedAmount + (q.expressDropOffFee ?? 0);
    for (const over of [{ tripTime: "16:00" }, { tripDate: LATER }, { returnJourney: true, returnDate: LATER, returnTime: "12:00" }, { tripDate: "", tripTime: "" }]) {
      const r = await pay(h, { personalQuoteCode: q.code, amount: total, booking: details(over) });
      assert.ok(r.status >= 400 && r.status < 500, JSON.stringify([over, r]));
      if (r.status === 409) assert.equal(r.data.error, QUOTE_LOCK_MESSAGE);
    }
    assert.equal(h.sessions.size, 0);
    ok("personal quotes: the date, time and one-way/return choice can't be altered or left out");
    h.road.metres = 90_000; // the website price for this journey has since gone up
    const paid = await pay(h, { personalQuoteCode: q.code, amount: total, booking: details() });
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.equal(h.openSessions()[0]!.amount_total, Math.round(total * 100));
    ok("personal quotes: the agreed fare stands even if website prices change later");
    assert.equal((await h.post("/owner/personal-quotes/deactivate", { code: q.code }, { owner: true })).status, 200);
    assert.equal(h.openSessions().length, 0);
    ok("replacing a personal quote closes the payment page of the old one");

    h.road.metres = 32_000;
    const open = await create({});
    assert.equal(open.fareLocked, undefined);
    const free = await pay(h, { personalQuoteCode: open.code, amount: total, booking: details({ tripTime: "14:00" }) });
    assert.equal(free.status, 200, JSON.stringify(free.data));
    ok("a personal quote sent without a date still lets the customer choose");
  }
  log(`\nAll ${passed} quote lock checks passed.`);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
