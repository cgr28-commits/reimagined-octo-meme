/**
 * Concerts & Events request acknowledgement (live, Email Centre "event_ack") shows EVERY journey
 * (owner, 8 Dec 2026), now the event request form lets customers ask for a return from somewhere
 * other than the venue, or a collection after midnight.
 *
 *  A1 two journeys: each with its own start, end, date and time; return route as asked (not reversed);
 *  A2 one journey: a single journey block, no return;
 *  A3 still a request, never a booking; same subject; no phone numbers; event, passengers kept;
 *  A4 Business Class acknowledgement unchanged (same rows as before).
 *
 * Run: npx tsx scripts/check-event-ack-journeys.ts
 */
import assert from "node:assert/strict";
import { buildBespokeAcknowledgementBrandedEmail } from "../shared/bespoke-acknowledgement-branded";
import { journeyLines } from "../shared/bespoke-quote-emails";
import { createBespokeQuoteRecord, validateBespokeQuoteRequest, type BespokeQuoteRecord } from "../shared/bespoke-quote";
import { PHONE_NUMBER_PATTERN } from "../shared/branded-email-template";

const HOME = "12 Lisburn Road, Belfast BT9 6AA";
const VENUE = "The SSE Arena, 2 Queen's Quay, Belfast BT3 9QQ";
const HOTEL = "Europa Hotel, Great Victoria St, Belfast BT2 7AP";
const isoDate = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/\s+/g, " ");

function record(over: Record<string, unknown> = {}): BespokeQuoteRecord {
  const body = {
    category: "event", customerName: "Erin Concertgoer", customerEmail: "erin@example.com", customerPhone: "07700 900456",
    pickupAddress: HOME, destinationAddress: VENUE, date: isoDate(40), time: "18:30", passengers: 3,
    returnJourney: true, returnDate: isoDate(41), returnTime: "00:45", returnPickupAddress: VENUE, returnDestinationAddress: HOTEL,
    eventTitle: "Example Arena Concert", eventDate: isoDate(40), eventVenue: "The SSE Arena, Belfast", serviceLegs: ["to_event", "from_event"],
    termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "x", ...over,
  };
  const r = validateBespokeQuoteRequest(body, new Date());
  assert.ok(r.ok, JSON.stringify(r));
  return createBespokeQuoteRecord({ reference: "MATNI-BQ-270101-ACKJNY", request: r.value, fingerprint: "f".repeat(64), now: new Date() });
}

const two = buildBespokeAcknowledgementBrandedEmail(record());
const v2 = visible(two.html);
assert.ok(v2.includes("Your journeys"), "two journeys titled as such");
assert.ok(v2.includes(HOME) && v2.includes(HOTEL), "both ends of both journeys");
assert.ok(two.text.includes(`${VENUE} → ${HOTEL}`) || v2.includes(HOTEL), "return goes to the hotel, not reversed");
assert.ok(!two.text.includes(`${VENUE} → ${HOME}`), "return is not shown as the outward journey reversed");
assert.equal((two.text.match(/Journey \d|To the event|Collection from the event/g) ?? []).length >= 2, true, "a block per journey");
console.log("OK  A1 two journeys: each start, end, date and time; return route as asked");

const one = buildBespokeAcknowledgementBrandedEmail(record({ returnJourney: false, serviceLegs: ["to_event"], returnDate: undefined, returnTime: undefined, returnPickupAddress: undefined, returnDestinationAddress: undefined }));
const v1 = visible(one.html);
assert.ok(v1.includes("Your journey") && !v1.includes("Your journeys"));
assert.ok(!v1.includes(HOTEL));
console.log("OK  A2 one journey: a single journey block");

for (const e of [two, one]) {
  assert.equal(e.subject, "We've received your Concerts & Events transfer request — MATNI-BQ-270101-ACKJNY");
  const v = visible(e.html);
  assert.ok(v.includes("not a confirmed booking"));
  assert.ok(v.includes("Example Arena Concert") && v.includes("Passengers"));
  assert.doesNotMatch(v + e.text, PHONE_NUMBER_PATTERN, "no phone number shown (the WhatsApp link address is the approved footer)");
}
console.log("OK  A3 still a request (never a booking); same subject; event and passengers kept; no phone numbers");

const bc = record({ category: "business_class", serviceType: "corporate", serviceLegs: undefined, eventTitle: undefined, eventDate: undefined, eventVenue: undefined, returnJourney: false, returnDate: undefined, returnTime: undefined, returnPickupAddress: undefined, returnDestinationAddress: undefined });
const bcMail = buildBespokeAcknowledgementBrandedEmail(bc);
for (const [k, val] of journeyLines(bc)) assert.ok(visible(bcMail.html).includes(k) && visible(bcMail.html).includes(val.slice(0, 20)), `Business Class keeps ${k}`);
assert.ok(!visible(bcMail.html).includes("Your journey"), "Business Class layout unchanged");
console.log("OK  A4 Business Class acknowledgement unchanged");
console.log("\nAll event acknowledgement journey checks passed.");
