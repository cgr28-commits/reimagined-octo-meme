/**
 * Confirmation fare rows: no surcharge row, Meet & Greet shown once, rows add up to the amount paid.
 * Display only — checks never change a fare or payment amount.
 */
import assert from "node:assert/strict";
import {
  formatCustomerPromoPricingLines,
  formatCustomerPromoPricingHtmlRows,
  type WebsitePromoPricingFields,
} from "../shared/website-promo-pricing";

const money = (v: string): number => {
  const neg = /^[−-]/.test(v);
  const n = Number(v.replace(/[^0-9.]/g, ""));
  return neg ? -n : n;
};
const NOT_ADDED = new Set(["Total saved", "Amount paid"]);

function check(name: string, f: WebsitePromoPricingFields, expect: Record<string, string>) {
  const paidText = `£${(f.finalAmountPayableGbp ?? 0).toFixed(2)}`;
  const rows = formatCustomerPromoPricingHtmlRows(f, paidText);
  const text = formatCustomerPromoPricingLines(f, paidText);
  assert.deepEqual(text, rows.map((r) => `${r.label}: ${r.value}`), `${name}: text and HTML rows agree`);
  assert.ok(!/surcharge|evening|night|weekend/i.test(JSON.stringify(rows)), `${name}: surcharge shown`);
  assert.equal(rows.filter((r) => /meet/i.test(r.label)).length, (f.meetGreetFeeGbp ?? 0) > 0 ? 1 : 0, `${name}: Meet & Greet exactly once`);
  const paid = rows.find((r) => r.label === "Amount paid");
  assert.equal(money(paid!.value), f.finalAmountPayableGbp, `${name}: amount paid unchanged`);
  const sum = rows.filter((r) => !NOT_ADDED.has(r.label)).reduce((t, r) => t + money(r.value), 0);
  assert.ok(Math.abs(sum - (f.finalAmountPayableGbp ?? 0)) < 0.005, `${name}: rows add up (${sum} vs ${f.finalAmountPayableGbp})`);
  for (const [label, value] of Object.entries(expect)) {
    assert.equal(rows.find((r) => r.label === label)?.value, value, `${name}: ${label}`);
  }
}

// MAT-0931: journey fare already includes the £19.80 surcharge.
check("MAT-0931 folded", { originalEligibleJourneyPriceGbp: 118.8, nightWeekendSurchargeGbp: 19.8, finalAmountPayableGbp: 119 }, { "Journey fare": "£119.00" });
// Journey fare supplied without the surcharge folded in.
check("surcharge not yet folded", { originalEligibleJourneyPriceGbp: 99, nightWeekendSurchargeGbp: 19.8, finalAmountPayableGbp: 119 }, { "Journey fare": "£119.00" });
// Owner's case: £90 includes the £15 surcharge; £15 Meet & Greet added separately.
check("Meet & Greet separate", { originalEligibleJourneyPriceGbp: 90, nightWeekendSurchargeGbp: 15, meetGreetFeeGbp: 15, finalAmountPayableGbp: 105 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00", "Amount paid": "£105.00" });
// Meet & Greet already inside the airport access charge (leg model): shown once, no extra access row.
check("Meet & Greet inside access", { originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 15, finalAmountPayableGbp: 105 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00" });
assert.ok(!formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 15, finalAmountPayableGbp: 105 }).some((r) => /airport/i.test(r.label)), "no duplicate access row");
check("Meet & Greet inside access, single access total", { originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, airportAccessChargeGbp: 15, finalAmountPayableGbp: 105 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00" });
// Meet & Greet inside access alongside an Express fee: only the £5 remainder is an access row.
check("Meet & Greet + Express inside access", { originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 20, finalAmountPayableGbp: 110 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00", "Airport access charge": "£5.00" });
// Airport / barrier charges and a separate Express fee, surcharge folded, Meet & Greet separate.
check("airport charges", { originalEligibleJourneyPriceGbp: 100, nightWeekendSurchargeGbp: 10, airportFixedCostsGbp: 13, airportAccessChargeGbp: 5, meetGreetFeeGbp: 15, finalAmountPayableGbp: 133 }, { "Journey fare": "£100.00", "Airport / barrier charges": "£13.00", "Airport access charge": "£5.00", "Meet & Greet": "£15.00" });
// Return journey with discounts, promo code and Meet & Greet.
check("discounts", { originalEligibleJourneyPriceGbp: 200, returnJourneySavingGbp: 10, promoCode: "MATNI-ABCD-1234", promoCodeSavingGbp: 5, nightWeekendSurchargeGbp: 10, meetGreetFeeGbp: 15, totalPromotionalSavingGbp: 15, finalAmountPayableGbp: 200 }, { "Journey fare": "£200.00", "Return Booking Discount": "−£10.00", "Total saved": "£15.00" });
check("5% return saving", { originalEligibleJourneyPriceGbp: 120, returnOfferSavingGbp: 6, nightWeekendSurchargeGbp: 12, finalAmountPayableGbp: 114 }, { "Journey fare": "£120.00" });
// Rounding: £60.50 transfer is charged £61; the £0.50 sits inside the journey fare row.
check("rounding", { originalEligibleJourneyPriceGbp: 60.5, meetGreetFeeGbp: 15, finalAmountPayableGbp: 76 }, { "Journey fare": "£61.00", "Meet & Greet": "£15.00" });
check("rounding with surcharge", { originalEligibleJourneyPriceGbp: 70.4, nightWeekendSurchargeGbp: 10.4, finalAmountPayableGbp: 70 }, { "Journey fare": "£70.00" });
// A real difference (more than rounding) is never hidden: journey fare is left as stored.
const odd = formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 90, finalAmountPayableGbp: 130 });
assert.equal(odd.find((r) => r.label === "Journey fare")?.value, "£90.00");

console.log("check-no-surcharge-in-confirmation: ok");

// The branded confirmation the Email Centre sends: no surcharge, Meet & Greet priced once.
import { buildPaidConfirmationBrandedEmail } from "../shared/paid-confirmation-branded";
import type { PaidBookingReceipt } from "../shared/booking-notifications";
const rcpt = (extra: Record<string, unknown>) => ({
  customerName: "Alex Example", customerEmail: "alex@example.com", mobileNumber: "07700900123",
  tripLabel: "Dublin Airport → Belfast", pickupLabel: "Dublin Airport (DUB)", dropoffLabel: "12 Example Street, Belfast",
  returnJourney: false, tripDate: "2027-01-15", tripTime: "21:10", returnDate: "", returnTime: "", flightNumber: "EI154",
  passengers: 1, suitcases: 1, vehicle: "Saloon (1–4 passengers)", isAirportTrip: true, airportCode: "DUB", isFromAirport: true,
  paymentReference: "T", customerReference: "MAT-9101", ...extra,
}) as unknown as PaidBookingReceipt;
{
  const e = buildPaidConfirmationBrandedEmail(rcpt({ amountPaid: "£105.00", originalEligibleJourneyPriceGbp: 90, nightWeekendSurchargeGbp: 15, meetGreetFeeGbp: 15, airportAccessOption: "meet-greet", finalAmountPayableGbp: 105 }));
  for (const [kind, body] of [["text", e.text], ["html", e.html.replace(/<[^>]+>/g, " ")]] as const) {
    assert.ok(!/surcharge/i.test(body), `branded ${kind}: no surcharge`);
    assert.equal((body.match(/£15\b/g) ?? []).length, 1, `branded ${kind}: the £15 Meet & Greet price appears once`);
    assert.match(body, /Journey fare[:\s]+£90\b/, `branded ${kind}: journey fare £90`);
    assert.match(body, /Amount paid[:\s]+£105/, `branded ${kind}: amount paid £105`);
  }
  const m = buildPaidConfirmationBrandedEmail(rcpt({ amountPaid: "£119.00", airportCode: "BFS", isFromAirport: false, airportAccessOption: "free", expressDropOffSelected: false, expressDropOffAirport: "BFS", originalEligibleJourneyPriceGbp: 118.8, nightWeekendSurchargeGbp: 19.8, finalAmountPayableGbp: 119 }));
  assert.ok(!/surcharge/i.test(m.text + m.html), "MAT-0931 style: no surcharge in branded email");
  assert.match(m.text, /Journey fare: £119\b/);
}

// Legacy and Email Centre confirmations share these rules: access lines carry no second Meet & Greet
// price and every amount has two decimals; the request summary keeps its old wording.
import { formatAirportAccessOptionCustomerLines } from "../shared/express-drop-off";
{
  const mg = { airportCode: "DUB", fromAirport: true, airportAccessOption: "meet-greet" as const, expressDropOffFee: 15 };
  const inv = formatAirportAccessOptionCustomerLines(mg).join("\n");
  assert.ok(!/£/.test(inv) && /^Airport access option: Meet & Greet\. /.test(inv), "invoice access line: no second price");
  assert.match(formatAirportAccessOptionCustomerLines({ ...mg, requestSummaryFormat: true }).join("\n"), /Meet & Greet — £15\./, "request summary unchanged");
  const ex = formatAirportAccessOptionCustomerLines({ expressDropOffSelected: true, expressDropOffFee: 5, expressDropOffAirport: "BFS", airportCode: "BFS", fromAirport: false }).join("\n");
  assert.match(ex, /£5\.00/, "Terminal Access price to two decimals");
  const free = formatAirportAccessOptionCustomerLines({ expressDropOffSelected: false, expressDropOffAirport: "BFS", airportCode: "BFS", fromAirport: false, airportAccessOption: "free" }).join("\n");
  assert.match(free, /£0\.00/, "free access shows £0.00");
  assert.ok(!/£\d+(?![\d.])/.test(buildPaidConfirmationBrandedEmail(rcpt({ amountPaid: "£119.00", airportCode: "DUB", originalEligibleJourneyPriceGbp: 119, finalAmountPayableGbp: 119, airportFixedCostsGbp: 5 })).text), "branded email: no whole-pound amount left");
}
// Order: Journey fare comes before Meet & Greet.
{
  const labels = formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, finalAmountPayableGbp: 105 }).map((r) => r.label);
  assert.ok(labels.indexOf("Journey fare") < labels.indexOf("Meet & Greet"), "Journey fare before Meet & Greet");
}
console.log("check-no-surcharge-in-confirmation (branded email, access lines): ok");

// Airport parking and M1 tolls: website bookings do not store this total, so the rows used to fall
// short of the amount paid. They are itemised only from the charges in force when the customer booked,
// and only when they explain the amount paid to the penny. All data is made up.
import { INVOICE_AIRPORT_CHARGES } from "../shared/website-promo-pricing";
import { AIRPORT_FIXED_COSTS_GBP } from "../shared/airport-fixed-costs";
import { buildUpdatedConfirmationBrandedEmail } from "../shared/updated-confirmation-branded";
import { buildCustomerConfirmationEmail } from "../shared/booking-notifications";
import { PAYMENT_METHOD_DEPOSIT_CASH } from "../shared/deposit-cash";
import { PAYMENT_METHOD_DEPOSIT_CARD_BALANCE } from "../shared/deposit-card-balance";
import { readFileSync } from "node:fs";
{
  type Fields = Parameters<typeof formatCustomerPromoPricingHtmlRows>[0];
  const BOOKED = "2026-11-20T10:00:00.000Z";
  const dub: Fields = { isAirportTrip: true, airportCode: "DUB", isFromAirport: true, returnJourney: false, termsAcceptedAt: BOOKED };
  const ldy: Fields = { ...dub, airportCode: "LDY" };
  const PARK = "Dublin Airport pickup/parking";
  const paidLabel = (f: Fields) => `£${(f.finalAmountPayableGbp ?? 0).toFixed(2)}`;
  const labels = (f: Fields, paid = paidLabel(f)) => formatCustomerPromoPricingHtmlRows(f, paid).map((r) => r.label);
  const same = (name: string, f: Fields) => {
    const { termsAcceptedAt: _unused, ...without } = f;
    assert.deepEqual(formatCustomerPromoPricingHtmlRows(f, paidLabel(f)), formatCustomerPromoPricingHtmlRows(without, paidLabel(f)), `${name}: output as before`);
    assert.ok(!labels(f).some((l) => /toll|parking|Derry/i.test(l)), `${name}: no invented charge`);
  };

  // The newest dated row is the live configuration: a tariff change must add a row, not restate old ones.
  const live = INVOICE_AIRPORT_CHARGES[INVOICE_AIRPORT_CHARGES.length - 1]!;
  for (const code of ["DUB", "LDY"] as const) {
    const c = AIRPORT_FIXED_COSTS_GBP[code];
    assert.deepEqual(live[code], { pickup: c.pickupFeeGbp + c.parkingAllowanceGbp, dropOff: c.dropOffFeeGbp, toll: c.tollAllowanceGbp }, `${code}: add a dated row to INVOICE_AIRPORT_CHARGES`);
  }

  check("Dublin pickup + Meet & Greet", { ...dub, originalEligibleJourneyPriceGbp: 240.4, meetGreetFeeGbp: 15, finalAmountPayableGbp: 264 } as Fields,
    { "Journey fare": "£240.00", "Meet & Greet": "£15.00", [PARK]: "£5.00", "M1 tolls": "£4.00", "Amount paid": "£264.00" });
  check("Dublin pickup, Meet & Greet inside access", { ...dub, originalEligibleJourneyPriceGbp: 240, meetGreetFeeGbp: 15, airportAccessChargeGbp: 15, finalAmountPayableGbp: 264 } as Fields,
    { "Journey fare": "£240.00", "Meet & Greet": "£15.00", [PARK]: "£5.00", "M1 tolls": "£4.00" });
  check("Dublin drop-off", { ...dub, isFromAirport: false, originalEligibleJourneyPriceGbp: 240, finalAmountPayableGbp: 244 } as Fields, { "Journey fare": "£240.00", "M1 tolls": "£4.00" });
  assert.ok(!labels({ ...dub, isFromAirport: false, originalEligibleJourneyPriceGbp: 240, finalAmountPayableGbp: 244 }).includes(PARK), "drop-off: no parking");
  for (const isFromAirport of [true, false]) {
    check("Dublin return, 5% off", { ...dub, isFromAirport, returnJourney: true, originalEligibleJourneyPriceGbp: 480, returnJourneySavingGbp: 24, totalPromotionalSavingGbp: 24, finalAmountPayableGbp: 469 } as Fields,
      { "Journey fare": "£480.00", [PARK]: "£5.00", "M1 tolls": "£8.00", "Return Booking Discount": "−£24.00", "Total saved": "£24.00" });
  }
  check("Dublin promo code", { ...dub, originalEligibleJourneyPriceGbp: 240.4, promoCode: "MATNI-ABCD-1234", promoCodeDiscountRate: 0.1, promoCodeSavingGbp: 24, totalPromotionalSavingGbp: 24, finalAmountPayableGbp: 225 } as Fields,
    { "Journey fare": "£240.00", "M1 tolls": "£4.00" });
  check("Dublin surcharge not folded", { ...dub, originalEligibleJourneyPriceGbp: 200, nightWeekendSurchargeGbp: 40, finalAmountPayableGbp: 249 } as Fields, { "Journey fare": "£240.00", "M1 tolls": "£4.00" });
  check("Dublin surcharge folded", { ...dub, originalEligibleJourneyPriceGbp: 240, nightWeekendSurchargeGbp: 40, finalAmountPayableGbp: 249 } as Fields, { "Journey fare": "£240.00", "M1 tolls": "£4.00" });
  check("Dublin exact-pence fare", { ...dub, originalEligibleJourneyPriceGbp: 240.35, finalAmountPayableGbp: 249.35 } as Fields, { "Journey fare": "£240.35", "M1 tolls": "£4.00" });
  check("Derry pickup", { ...ldy, originalEligibleJourneyPriceGbp: 159.5, finalAmountPayableGbp: 162 } as Fields, { "Journey fare": "£159.50", "City of Derry Airport pickup": "£2.50" });
  check("Derry drop-off", { ...ldy, isFromAirport: false, originalEligibleJourneyPriceGbp: 160.4, finalAmountPayableGbp: 161 } as Fields, { "Journey fare": "£160.00", "City of Derry Airport drop-off": "£1.00" });

  const short: Fields = { ...dub, originalEligibleJourneyPriceGbp: 240, finalAmountPayableGbp: 249 };
  same("booked before the dated charges", { ...short, termsAcceptedAt: "2026-10-31T23:00:00.000Z" });
  same("booking time in the future", { ...short, termsAcceptedAt: new Date(Date.now() + 5 * 86_400_000).toISOString() });
  same("booking time unreadable", { ...short, termsAcceptedAt: "not a date" });
  same("explicit zero stored", { ...short, airportFixedCostsGbp: 0 });
  same("tolls and parking already in the fare", { ...short, originalEligibleJourneyPriceGbp: 249 });
  same("older charges (£1 less) do not match", { ...short, finalAmountPayableGbp: 248 });
  same("within £1 but not to the penny", { ...short, finalAmountPayableGbp: 249.6 });
  same("larger unexplained difference", { ...short, finalAmountPayableGbp: 300 });
  same("two readings fit", { ...short, nightWeekendSurchargeGbp: 0.3 });
  same("direction unknown", { ...short, isFromAirport: undefined });
  same("Belfast airport", { ...short, airportCode: "BFS" });
  same("airport to airport", { ...short, isAirportToAirport: true });
  same("not an airport journey", { ...short, isAirportTrip: false });
  assert.ok(labels(short).includes("M1 tolls"), "control: this booking is itemised");
  assert.ok(!formatCustomerPromoPricingHtmlRows(short).some((r) => r.label === "M1 tolls"), "no confirmed amount paid: not itemised");
  assert.ok(!labels(short, "£289.00").includes("M1 tolls"), "amount paid differs from the original fare (later change): not itemised");
  assert.deepEqual(labels({ ...short, airportFixedCostsGbp: 9 }), ["Journey fare", "Airport / barrier charges", "Amount paid"], "stored total: kept, shown once");

  // The emails: HTML and plain text agree, for a new and an updated confirmation.
  const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const NOTE = /Airport-imposed Express/;
  const mg = { termsAcceptedAt: BOOKED, airportAccessOption: "meet-greet", originalEligibleJourneyPriceGbp: 240.4, meetGreetFeeGbp: 15, finalAmountPayableGbp: 264, amountPaid: "£264.00" };
  const original = buildCustomerConfirmationEmail(rcpt(mg));
  for (const e of [original, buildPaidConfirmationBrandedEmail(rcpt(mg)), buildUpdatedConfirmationBrandedEmail(rcpt(mg))]) {
    for (const body of [e.text, plain(e.html)]) {
      assert.match(body, /Journey fare[:\s]+£240\.00/);
      assert.match(body, /Dublin Airport pickup\/parking[:\s]+£5\.00/, "parking row");
      assert.match(body, /M1 tolls[:\s]+£4\.00/, "toll row");
      // The frozen first-generation email keeps its wording; customers receive the branded one.
      if (e !== original) assert.ok(!NOTE.test(body), "Dublin: no Belfast Express note");
    }
  }
  const deposit = buildPaidConfirmationBrandedEmail(rcpt({ ...mg, amountPaid: "£52.80", paymentMethod: PAYMENT_METHOD_DEPOSIT_CASH, totalFare: 264, onlineAmountPaid: 52.8, cashBalanceDue: 211.2 }));
  assert.ok(!/M1 tolls: £|Journey fare: £/.test(deposit.text), "deposit: itemised rows stay off, as before");
  assert.match(deposit.text, /Cash due on the day: £211\.20/);
  // Deposit with the balance by card: the email shows the deposit and balance, never "paid in full".
  const card = { ...mg, tripDate: "2027-06-15", amountPaid: "£52.80", paymentMethod: PAYMENT_METHOD_DEPOSIT_CARD_BALANCE, totalFare: 264, onlineAmountPaid: 52.8, cardBalanceDue: 211.2 };
  for (const e of [buildPaidConfirmationBrandedEmail(rcpt(card)), buildUpdatedConfirmationBrandedEmail(rcpt(card))]) {
    for (const body of [e.text, plain(e.html)]) {
      assert.match(body, /Booking total[:\s]+£264\.00/);
      assert.match(body, /Deposit paid today[:\s]+£52\.80/);
      assert.match(body, /Balance by card[:\s]+£211\.20/);
      assert.ok(!/M1 tolls[:\s]+£|Journey fare[:\s]+£|Paid & confirmed/.test(body), "card deposit: no itemised rows, not paid in full");
    }
  }
  // A part payment with no deposit terms recorded: the amount paid is not the fare, so nothing is itemised.
  assert.ok(!labels({ ...dub, originalEligibleJourneyPriceGbp: 240, finalAmountPayableGbp: 249 }, "£49.80").includes("M1 tolls"), "part payment");

  // Belfast airport ⇄ Dublin Airport, single and return: the Belfast charge depended on a choice, so the
  // price rows stay exactly as before, and the note follows the recorded Belfast visit.
  const visit = (leg: "outbound" | "return", service: "pick-up" | "drop-off", option: "express" | "free") =>
    ({ leg, service, airportCode: "BFS", option, expressFeeGbp: option === "express" ? 5 : 0, meetGreetFeeGbp: 0, chargeGbp: option === "express" ? 5 : 0 });
  for (const returnJourney of [false, true]) {
    for (const option of ["express", "free"] as const) {
      const access = option === "express" ? (returnJourney ? 10 : 5) : 0;
      const mixed = {
        termsAcceptedAt: BOOKED, airportCode: "DUB", isAirportToAirport: true, pickupAirportCode: "BFS", dropoffAirportCode: "DUB", isFromAirport: false,
        returnJourney, ...(returnJourney ? { returnDate: "2027-01-20", returnTime: "10:00" } : {}),
        terminalAccessVisits: [visit("outbound", "pick-up", option), ...(returnJourney ? [visit("return", "drop-off", option)] : [])],
        airportAccessChargeGbp: access, originalEligibleJourneyPriceGbp: 250, finalAmountPayableGbp: 254 + access, amountPaid: `£${254 + access}.00`,
      };
      same(`Belfast to Dublin airport (${option}, return ${returnJourney})`, { ...mixed, isAirportTrip: true } as Fields);
      const e = buildPaidConfirmationBrandedEmail(rcpt(mixed));
      for (const body of [e.text, plain(e.html)]) assert.equal(NOTE.test(body), option === "express", `Belfast to Dublin airport note (${option}, return ${returnJourney})`);
    }
  }

  // Belfast: the note needs a terminal access charge on this booking.
  const bfs = { airportCode: "BFS", isFromAirport: false, expressDropOffAirport: "BFS", originalEligibleJourneyPriceGbp: 60, amountPaid: "£65.00", finalAmountPayableGbp: 65 };
  assert.match(buildPaidConfirmationBrandedEmail(rcpt({ ...bfs, airportAccessOption: "express", expressDropOffSelected: true, expressDropOffFee: 5, airportAccessChargeGbp: 5 })).text, NOTE, "Belfast paid access: note kept");
  assert.ok(!NOTE.test(buildPaidConfirmationBrandedEmail(rcpt({ ...bfs, airportAccessOption: "free", expressDropOffSelected: false, amountPaid: "£60.00", finalAmountPayableGbp: 60 })).text), "Belfast free area: no charge, no note");
  // The note needs a positive recorded Belfast terminal charge, not a label or an option on its own.
  const noteFor = (extra: Record<string, unknown>) => NOTE.test(buildPaidConfirmationBrandedEmail(rcpt({ ...bfs, ...extra })).text);
  const express = { airportAccessOption: "express", expressDropOffSelected: true };
  assert.equal(noteFor({ ...express, expressDropOffFee: 0 }), false, "waived charge");
  assert.equal(noteFor(express), false, "option with no charge recorded");
  assert.equal(noteFor({ ...express, outboundAirportAccessChargeGbp: 0, expressDropOffFee: 5 }), false, "leg charge recorded as zero");
  const mgVisit = { leg: "outbound", service: "pick-up", airportCode: "BFS", option: "meet-greet", meetGreetFeeGbp: 15 };
  assert.equal(noteFor({ isFromAirport: true, terminalAccessVisits: [{ ...mgVisit, expressFeeGbp: 5, chargeGbp: 20 }] }), true, "terminal charge beside Meet & Greet");
  assert.equal(noteFor({ isFromAirport: true, terminalAccessVisits: [{ ...mgVisit, expressFeeGbp: 0, chargeGbp: 15 }] }), false, "Meet & Greet alone");
  assert.equal(noteFor({ terminalAccessVisits: [{ leg: "outbound", service: "drop-off", airportCode: "DUB", option: "express", expressFeeGbp: 5, meetGreetFeeGbp: 0, chargeGbp: 5 }] }), false, "not a Belfast visit");
  // The confirmation page uses the same rows, with the booking's own journey and booking time.
  const page = readFileSync("src/app/booking-confirmed/BookingConfirmedClient.tsx", "utf8");
  for (const key of ["isAirportTrip", "isAirportToAirport", "airportCode", "isFromAirport", "returnJourney", "termsAcceptedAt"]) {
    assert.ok(page.includes(`${key}: pending.booking.${key},`), `confirmation page passes ${key}`);
  }
}
console.log("check-no-surcharge-in-confirmation (airport parking and tolls): ok");
