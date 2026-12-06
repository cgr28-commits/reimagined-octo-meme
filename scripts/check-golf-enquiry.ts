/**
 * Golf enquiry checks (no network): conditional fields per request type, limits,
 * international phone numbers with no default country, several days stored as rows,
 * referral fields, the availability notice, test flags and the WhatsApp/email wording.
 * Run: npx tsx scripts/check-golf-enquiry.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GOLF_MAX_PASSENGERS,
  GOLF_MAX_ROUNDS,
  golfIsTestEnquiry,
  golfJourneysComplete,
  parseGolfPartnerTag,
  toE164,
  validateGolfEnquiry,
  validateOwnerGolfJourneys,
} from "../shared/golf-enquiry";
import { validateBespokeQuoteRequest, toBespokeQuotePublicView, createBespokeQuoteRecord } from "../shared/bespoke-quote";
import { buildGolfAcknowledgementEmail, buildBespokeQuotationEmail } from "../shared/bespoke-quote-emails";

const now = new Date("2027-01-10T12:00:00Z");
const d = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString().slice(0, 10);
let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};
const base = {
  golfers: 4,
  otherPassengers: 0,
  golfBags: 4,
  suitcases: 2,
  customerName: "Alex Golfer",
  customerEmail: "alex@example.com",
  phoneRegion: "CA",
  phoneNumber: "416 555 0199",
  termsAccepted: true,
  termsVersion: "2026-10",
};
const several = {
  ...base,
  golfRequestType: "several_days",
  arrivalDate: d(30),
  departureDate: d(34),
  arrivalAirport: "bfs",
  accommodations: [{ name: "Slieve Donard", address: "Downs Road, Newcastle BT33 0AH" }],
  rounds: [{ courseId: "royal-county-down", date: d(31), teeOffTime: "08:30", returnCollectionTime: "13:30" }],
};

check("one journey: airport → course asks for the course and keeps the flight", () => {
  const r = validateGolfEnquiry({ ...base, golfRequestType: "one_journey", collectFrom: "airport_dub", takeTo: "course", courseId: "royal-portrush", journeyDate: d(20), journeyTime: "10:15", flightNumber: "ei105" }, now);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.value.golf.journeys.length, 1);
  assert.equal(r.value.golf.journeys[0].destination, "Royal Portrush, Portrush");
  assert.equal(r.value.golf.journeys[0].flightNumber, "EI105");
  assert.equal(r.value.golf.journeys[0].kind, "airport_pickup");
});

check("one journey: missing course / accommodation is refused; flight ignored when no airport", () => {
  const r = validateGolfEnquiry({ ...base, golfRequestType: "one_journey", collectFrom: "accommodation", takeTo: "course", journeyDate: d(20), journeyTime: "10:15" }, now);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.errors.courseId && r.errors.accommodationName && r.errors.accommodationAddress);
  const ok = validateGolfEnquiry({ ...base, golfRequestType: "one_journey", collectFrom: "accommodation", takeTo: "course", courseId: "malone", accommodationName: "Merchant", accommodationAddress: "16 Skipper Street, Belfast", journeyDate: d(20), journeyTime: "10:15", flightNumber: "EI105" }, now);
  assert.ok(ok.ok && !ok.value.golf.journeys[0].flightNumber, "no flight on a non-airport journey");
});

check("return: two journeys, the return must be after the first", () => {
  const r = validateGolfEnquiry({ ...base, golfRequestType: "return", collectFrom: "airport_bhd", takeTo: "accommodation", accommodationName: "Culloden", accommodationAddress: "Bangor Road, Holywood BT18 0EX", journeyDate: d(20), journeyTime: "10:15", returnDate: d(20), returnTime: "09:00" }, now);
  assert.equal(r.ok, false);
  const ok = validateGolfEnquiry({ ...base, golfRequestType: "return", collectFrom: "airport_bhd", takeTo: "accommodation", accommodationName: "Culloden", accommodationAddress: "Bangor Road, Holywood BT18 0EX", journeyDate: d(20), journeyTime: "10:15", returnDate: d(25), returnTime: "07:00" }, now);
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.value.golf.journeys.map((j) => j.kind), ["airport_pickup", "airport_dropoff"]);
});

check("several days: stored as rows (never one journey and return)", () => {
  const r = validateGolfEnquiry(several, now);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.value.golf.journeys.map((j) => j.kind), ["airport_pickup", "to_course", "from_course", "airport_dropoff"]);
  assert.equal(r.value.golf.rounds.length, 1);
  assert.equal(r.value.golf.journeys[2].time, "13:30");
  assert.equal(golfJourneysComplete(r.value.golf.journeys), false, "owner sets the remaining times before quoting");
  const shared = validateBespokeQuoteRequest({ ...several, category: "golf" }, now);
  assert.ok(shared.ok && shared.value.journey.returnJourney === false);
});

check(`limits: ${GOLF_MAX_ROUNDS} rounds and ${GOLF_MAX_PASSENGERS} passengers`, () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({ courseId: "malone", date: d(30 + (i % 5)), teeOffTime: "09:00" }));
  assert.ok(validateGolfEnquiry({ ...several, rounds: twelve }, now).ok);
  assert.equal(validateGolfEnquiry({ ...several, rounds: [...twelve, twelve[0]] }, now).ok, false);
  assert.ok(validateGolfEnquiry({ ...several, golfers: 10, otherPassengers: 6 }, now).ok);
  assert.equal(validateGolfEnquiry({ ...several, golfers: 10, otherPassengers: 7 }, now).ok, false);
});

check("several-days switch off refuses that type only", () => {
  const r = validateGolfEnquiry(several, now, { severalDaysEnabled: false });
  assert.equal(r.ok, false);
  assert.ok(validateGolfEnquiry({ ...base, golfRequestType: "one_journey", collectFrom: "airport_dub", takeTo: "course", courseId: "royal-portrush", journeyDate: d(20), journeyTime: "10:15" }, now, { severalDaysEnabled: false }).ok);
});

check("travel up to 550 days ahead, not further", () => {
  assert.ok(validateGolfEnquiry({ ...several, arrivalDate: d(540), departureDate: d(545), rounds: [{ courseId: "malone", date: d(541), teeOffTime: "09:00" }] }, now).ok);
  assert.equal(validateGolfEnquiry({ ...several, arrivalDate: d(560), departureDate: d(562), rounds: [{ courseId: "malone", date: d(561), teeOffTime: "09:00" }] }, now).ok, false);
});

check("phone: country chosen by the customer, stored in E.164, number as typed kept", () => {
  assert.equal(toE164("GB", "07700 900123"), "+447700900123");
  assert.equal(toE164("US", "(212) 555-0147"), "+12125550147");
  assert.equal(toE164("IE", "087 123 4567"), "+353871234567");
  assert.equal(toE164("DE", "0151 23456789"), "+4915123456789");
  assert.equal(toE164("other", "+61 412 345 678"), "+61412345678");
  assert.equal(toE164("other", "0412 345 678"), null, "no guessing a country");
  assert.equal(toE164("GB", "+1 212 555 0147"), null, "a + number must match the chosen country");
  const noRegion = validateGolfEnquiry({ ...several, phoneRegion: "" }, now);
  assert.ok(!noRegion.ok && noRegion.errors.phoneRegion);
  const r = validateGolfEnquiry(several, now);
  assert.ok(r.ok && r.value.customer.phone === "+14165550199" && r.value.golf.phoneAsTyped === "416 555 0199");
});

check("referral: source, who referred, partner tag, landing page; click id only with consent", () => {
  const r = validateGolfEnquiry({ ...several, referralSource: "concierge", referredBy: "Hotel concierge", partnerTag: "Slieve-Donard", landingPage: "/golf-transfers-northern-ireland/", referrer: "www.google.com", gclid: "Cj0KCQiA_abcdefghij" }, now);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.value.golf.referral, { source: "concierge", referredBy: "Hotel concierge", partnerTag: "slieve-donard", landingPage: "/golf-transfers-northern-ireland/", referrer: "www.google.com" });
  const withConsent = validateGolfEnquiry({ ...several, gclid: "Cj0KCQiA_abcdefghij", measurementConsent: true }, now);
  assert.ok(withConsent.ok && withConsent.value.golf.referral.gclid === "Cj0KCQiA_abcdefghij");
  assert.equal(parseGolfPartnerTag("#partner=bushmills-inn"), "bushmills-inn");
  assert.equal(parseGolfPartnerTag("#golf-enquiry&partner=Galgorm"), "galgorm");
  assert.equal(parseGolfPartnerTag("#partner=<script>"), undefined);
});

check("test flags: preview, owner addresses, TEST in name or notes", () => {
  assert.ok(golfIsTestEnquiry({ previewEnvironment: true, email: "a@b.com", name: "A" }));
  assert.ok(golfIsTestEnquiry({ email: "Owner@Example.com", name: "A", ownerTestEmails: ["owner@example.com"] }));
  assert.ok(golfIsTestEnquiry({ email: "a@b.com", name: "TEST booking" }));
  assert.ok(golfIsTestEnquiry({ email: "a@b.com", name: "A", notes: "please ignore, test" }));
  assert.ok(!golfIsTestEnquiry({ email: "a@b.com", name: "Testa Rossi" }), "whole word only");
});

check("owner journey edits: past dates and missing places refused; numbered in time order", () => {
  assert.equal(validateOwnerGolfJourneys([{ date: d(-1), time: "10:00", pickup: "Here", destination: "There" }], now).ok, false);
  assert.equal(validateOwnerGolfJourneys([{ date: d(2), time: "10:00", pickup: "", destination: "There" }], now).ok, false);
  const r = validateOwnerGolfJourneys(
    [
      { date: d(3), time: "09:00", pickup: "Hotel", destination: "Course" },
      { date: d(2), time: "17:00", pickup: "Airport", destination: "Hotel" },
    ],
    now,
  );
  assert.ok(r.ok && r.journeys[0].date === d(2) && r.journeys[0].number === 1 && r.journeys[1].number === 2);
});

check("public view: itinerary only — no referral, busy flag, test flag or contact details", () => {
  const v = validateBespokeQuoteRequest({ ...several, category: "golf", referralSource: "hotel", partnerTag: "x-hotel" }, now);
  assert.ok(v.ok);
  if (!v.ok) return;
  const rec = createBespokeQuoteRecord({ reference: "MATNI-BQ-270110-ABCDEF", request: v.value, fingerprint: "f", now });
  rec.golf = { ...rec.golf!, busyPeriod: true };
  rec.owner.internalNotes = "secret margin note";
  const text = JSON.stringify(toBespokeQuotePublicView(rec, now));
  for (const s of ["x-hotel", "busyPeriod", "isTest", "secret margin", "alex@example.com", "+1416", "referral"]) assert.ok(!text.includes(s), s);
  assert.ok(text.includes("Slieve Donard"));
});

check("acknowledgement email: owner wording, no phone numbers, no personal name", () => {
  const v = validateBespokeQuoteRequest({ ...several, category: "golf" }, now);
  assert.ok(v.ok);
  if (!v.ok) return;
  const rec = createBespokeQuoteRecord({ reference: "MATNI-BQ-270110-ABCDEF", request: v.value, fingerprint: "f", now });
  const e = buildGolfAcknowledgementEmail(rec);
  assert.equal(e.subject, "We've received your golf transfer enquiry | My Airport Taxi NI");
  assert.ok(e.text.startsWith("Hi Alex,\n\nThank you for choosing My Airport Taxi NI to help plan your golf transportation."));
  assert.ok(e.text.includes("Enquiry reference: MATNI-BQ-270110-ABCDEF"));
  assert.ok(e.text.endsWith("Kind regards,\nMy Airport Taxi NI\nPrivate Golf & Airport Transfers\nwww.myairporttaxini.co.uk"));
  assert.ok(e.html.includes("#2fbf4a") || e.html.toLowerCase().includes("#2fbf4a"), "emerald brand colour");
  assert.ok(!/07549|028 9602/.test(e.text + e.html));
  const q = buildBespokeQuotationEmail({ ...rec, quote: { version: 1, amountGbp: 500, issuedAt: now.toISOString(), expiresAt: now.toISOString(), tokenHash: "x" } }, "https://example.com/quotation/#t=x");
  assert.ok(!/07549|028 9602/.test(q.text) && q.text.includes("WhatsApp @belfasttaxi"));
});

check("form: availability notice, Turnstile, no default country, 52px controls, emerald", () => {
  const form = readFileSync("src/components/golf/GolfEnquiryForm.tsx", "utf8");
  const css = readFileSync("src/components/golf/GolfEnquiryForm.module.css", "utf8");
  assert.ok(form.includes("Subject to availability"));
  assert.ok(form.includes("Every golf request depends on vehicle availability and luggage capacity, whatever the group size."));
  assert.ok(form.includes("A larger group request\n              is an enquiry, not a booking.") || form.includes("is an enquiry, not a booking."));
  assert.ok(form.includes("<TurnstileWidget"));
  assert.match(form, /useState\(""\);\n  const \[phone/, "country starts empty");
  assert.match(css, /height: 52px/);
  assert.match(css, /font-size: 16px/);
  assert.match(css, /border-radius: 12px/);
  assert.ok(!/45d704/i.test(css + form));
});

check("page: no banned wording; H1 and title unchanged; owner-approved description", () => {
  const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  const page = stripComments(readFileSync("src/app/golf-transfers-northern-ireland/page.tsx", "utf8") + readFileSync("src/lib/golf-transfers-content.ts", "utf8"));
  for (const banned of [/chauffeur/i, /high-spec/i, /Ryder Cup/i, /Mercedes|BMW|Lexus/, /7-seater|seven-seater/i, /028 9602|07549/, /reply within|within \d+ hours/i]) {
    assert.ok(!banned.test(page), `banned: ${banned}`);
  }
  assert.ok(page.includes('"Golf Transfers in Northern Ireland"'));
  assert.ok(page.includes('"Golf Transfers to Royal Portrush & Royal County Down | Business Class"'));
  assert.ok(page.includes("Private golf transfers to Royal Portrush, Royal County Down and Portstewart, from Belfast and Dublin airports. Business Class on request, fixed fares."));
});

console.log(`\n${passed} golf enquiry checks passed`);
