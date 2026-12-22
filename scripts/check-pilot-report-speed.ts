/**
 * The owner's Smart Journey fares report on a long history (staging, 21 Dec 2026: no answer within 120 s because every offer record and
 * every trip day was read one after another). Same totals, several reads at a time, never more than the Worker allows at once.
 * Fictional data only.
 */
import assert from "node:assert/strict";
import { pilotReport } from "../workers/addresses/src/smart-journey-pilot";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";

const data = new Map<string, string>();
let now = 0;
let most = 0;
let slow = false;
const op = async <T>(fn: () => T): Promise<T> => {
  if (slow) {
    now += 1;
    most = Math.max(most, now);
    await new Promise((r) => setTimeout(r, 4));
    now -= 1;
  }
  return fn();
};
const kv = {
  get: (key: string, type?: string) => op(() => { const v = data.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; }),
  put: (key: string, value: string) => op(() => void data.set(key, value)),
  delete: (key: string) => op(() => void data.delete(key)),
  list: (o?: { prefix?: string }) => op(() => ({ keys: [...data.keys()].filter((k) => !o?.prefix || k.startsWith(o.prefix)).sort().map((name) => ({ name })), list_complete: true, cursor: "" })),
} as unknown as KVNamespace;

const day = (i: number) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10);
const DAYS = 60;
const PER_DAY = 6;

async function main() {
  const { recordPilotOffer, recordPilotOfferShown, recordPilotOfferWithdrawn } = await import("../workers/addresses/src/smart-journey-pilot");
  let expectedRevenue = 0;
  let expectedAccepted = 0;
  for (let d = 0; d < DAYS; d += 1) {
    for (let n = 0; n < PER_DAY; n += 1) {
      const offerId = `offer-${d}-${n}`;
      const direction = (["southbound", "northbound", "local"] as const)[n % 3];
      await recordPilotOffer(kv, { offerId, pickupDate: day(d), direction, priceGbp: 50 + n, normalFareGbp: 60 + n, savingGbp: 10, extraMiles: 2, emptyMilesCovered: 12, contributionGbp: 40, at: "2026-12-21T00:00:00Z" } as never);
      if (n !== 5) await recordPilotOfferShown(kv, day(d), offerId);
      if (n === 4) await recordPilotOfferWithdrawn(kv, day(d), offerId);
      if (n === 0) {
        const cancelled = d % 10 === 9;
        await savePaidBookingRecord(kv as never, { paymentReference: `pi_test_${d}`, checkoutId: `cs_test_${d}`, amount: 50, currency: "GBP", status: cancelled ? "cancelled" : "confirmed", tripDate: day(d), tripTime: "11:00", pickupLabel: "Market Square, Lisburn", dropoffLabel: "Hill Street, Newry", customerName: "Fictional Customer", customerEmail: "customer@example.test", smartJourney: { offerId } } as never);
        if (!cancelled) { expectedAccepted += 1; expectedRevenue += 50; }
      }
    }
  }
  slow = true;
  const started = Date.now();
  const report = await pilotReport(kv, day(0), day(DAYS - 1));
  const took = Date.now() - started;

  // Same meaning as before: withdrawn offers are not counted, cancelled bookings are not accepted.
  assert.equal(report.offersGenerated, DAYS * (PER_DAY - 1));
  assert.equal(report.offersDisplayed, DAYS * (PER_DAY - 2));
  assert.equal(report.acceptedBookings, expectedAccepted);
  assert.equal(report.additionalRevenueGbp, expectedRevenue);
  assert.equal(report.customerSavingsGbp, expectedAccepted * 10);
  assert.equal(report.byDirection.southbound.accepted, expectedAccepted);
  assert.equal(report.byDirection.local.offers, DAYS * 2);
  console.log(`ok  totals unchanged on ${DAYS * PER_DAY} offers over ${DAYS} trip days (${report.acceptedBookings} accepted)`);

  // A day outside the range is left out.
  const half = await pilotReport(kv, day(0), day(9));
  assert.equal(half.offersGenerated, 10 * (PER_DAY - 1));
  assert.equal(half.acceptedBookings, 9);
  console.log("ok  only the days asked for are counted");

  assert.ok(most > 1, "records are read several at a time");
  assert.ok(most <= 6 * 50, `reads at once stay bounded (saw ${most})`);
  const oneByOne = (DAYS * PER_DAY + DAYS * 2) * 4;
  assert.ok(took < oneByOne / 2, `took ${took} ms; one after another needs at least ${oneByOne} ms`);
  console.log(`ok  read several at a time: ${took} ms against at least ${oneByOne} ms one after another; most at once ${most}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
