/**
 * Owner approval 16 Dec 2026: (1) a quotation is emailed once per quotation, (2) no automatic
 * "Thank you" reply to sales pitches, automatic mail, bounces or out-of-office replies, while genuine
 * customer enquiries are still acknowledged and unclear emails are kept for the owner to review.
 *
 * Fictional customers and addresses only (example.com / example.org). Nothing real is sent.
 * Run: npx tsx scripts/check-duplicate-quote-autoreply.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyBespokeQuoteAction,
  bespokeQuoteFingerprint,
  bespokeQuotedTermsFingerprint,
  createBespokeQuoteRecord,
  generateBespokeQuoteReference,
  isIdenticalBespokeReissue,
  validateBespokeQuoteRequest,
  type BespokeQuoteAction,
  type BespokeQuoteRecord,
} from "../shared/bespoke-quote";
import { a2aBookingFingerprint, isIdenticalOpenA2aApproval } from "../shared/a2a-personalised-quote";
import { decideInboundAcknowledgement, type InboundEmailFacts } from "../shared/inbound-email-guard";

function read(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}
function ok(label: string): void {
  console.log(`OK  ${label}`);
}

const now = new Date();
function isoDate(daysAhead: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now.getTime() + daysAhead * 86_400_000));
}

async function quotedEvent(): Promise<BespokeQuoteRecord> {
  const input = {
    category: "event",
    customerName: "Test Customer",
    customerEmail: "test.customer@example.com",
    customerPhone: "07700 900111",
    pickupAddress: "1 Example Road, Lisburn BT27 4AA",
    destinationAddress: "Down Royal Racecourse, Maze, Lisburn BT27 5RW",
    date: isoDate(20),
    time: "09:30",
    returnJourney: true,
    returnDate: isoDate(20),
    returnTime: "16:00",
    passengers: 4,
    eventTitle: "Example Race Day",
    eventDate: isoDate(20),
    eventVenue: "Down Royal Racecourse",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
  };
  const v = validateBespokeQuoteRequest(input, now);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  let r = createBespokeQuoteRecord({ reference: generateBespokeQuoteReference(now), request: v.value, fingerprint: await bespokeQuoteFingerprint(v.value), now });
  r = step(r, { type: "owner_start_review" });
  r = step(r, { type: "owner_update_availability", availability: "available" });
  return step(r, { type: "owner_issue_quote", amountGbp: 90, validityHours: 24, customerMessage: "Boxing Day pricing.", tokenHash: "a".repeat(64) });
}
function step(r: BespokeQuoteRecord, action: BespokeQuoteAction, at = now): BespokeQuoteRecord {
  const res = applyBespokeQuoteAction(r, action, at);
  if (!res.ok) throw new Error(`${action.type}: ${res.error}`);
  return res.record;
}
function attempt(r: BespokeQuoteRecord, action: BespokeQuoteAction, at = now) {
  return applyBespokeQuoteAction(r, action, at);
}
const issue = (amountGbp: number, customerMessage: string, extra: Partial<Extract<BespokeQuoteAction, { type: "owner_issue_quote" }>> = {}): BespokeQuoteAction => ({
  type: "owner_issue_quote",
  amountGbp,
  validityHours: 24,
  customerMessage,
  tokenHash: "b".repeat(64),
  ...extra,
});

function email(overrides: Partial<InboundEmailFacts>): InboundEmailFacts {
  return {
    from: "Test Customer <test.customer@example.com>",
    subject: "Taxi enquiry",
    headers: {},
    bodyText: "",
    threadAcknowledged: false,
    senderAcknowledgedRecently: false,
    ...overrides,
  };
}

async function main(): Promise<void> {
  console.log("=== D1. Concerts & Events / Golf / Business Class quotation: one email per quotation ===");
  const r1 = await quotedEvent();
  assert.equal(r1.quote?.version, 1);
  assert.match(r1.quote?.termsFingerprint ?? "", /^t1-[0-9a-f]{8}-\d+$/, "terms recorded when quoting");

  const dup = attempt(r1, issue(90, "Boxing Day pricing."));
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.code, "identical_quote_open");
  ok("same price, message and journeys while open → refused (nothing sent, the 12 Dec duplicate)");

  const dupSpaces = attempt(r1, issue(90.0, "  Boxing Day pricing.  "));
  assert.equal(dupSpaces.ok, false, "whitespace-only difference is still identical");
  ok("whitespace-only difference in the message is still the same quotation");

  assert.equal(step(r1, issue(95, "Boxing Day pricing.")).quote?.version, 2);
  ok("revised price → new quotation v2 (still sent)");
  assert.equal(step(r1, issue(90, "Boxing Day pricing. 10 minutes waiting.")).quote?.version, 2);
  ok("revised message → new quotation v2 (still sent)");

  const edited: BespokeQuoteRecord = { ...r1, journey: { ...r1.journey, pickupAddress: "2 Example Road, Lisburn BT27 4AB" } };
  assert.notEqual(bespokeQuotedTermsFingerprint(edited), r1.quote?.termsFingerprint);
  assert.equal(step(edited, issue(90, "Boxing Day pricing.")).quote?.version, 2);
  ok("journey changed since the quotation → same price is a revision (still sent)");

  assert.equal(step(r1, issue(90, "Boxing Day pricing.", { confirmIdenticalReissue: true })).quote?.version, 2);
  ok("owner confirms a deliberate re-send of the identical quotation → allowed");

  const afterExpiry = new Date(Date.parse(r1.quote!.expiresAt) + 60_000);
  assert.equal(step(r1, issue(90, "Boxing Day pricing."), afterExpiry).quote?.version, 2);
  ok("identical quotation after the old one expired → allowed (a renewal)");

  const legacy: BespokeQuoteRecord = { ...r1, quote: { ...r1.quote!, termsFingerprint: undefined } };
  assert.equal(attempt(legacy, issue(90, "Boxing Day pricing.")).ok, false);
  ok("quotation issued before this change (no recorded terms): same price and message → refused");
  assert.equal(isIdenticalBespokeReissue({ amountGbp: 90, customerMessage: undefined }, { amountGbp: 90, customerMessage: "", termsFingerprint: "x" }), true);
  ok("no message and empty message count as the same");

  const rot = step(r1, { type: "owner_rotate_link", tokenHash: "c".repeat(64) });
  assert.equal(rot.quote?.version, 1, "Resend email (link rotation) is not affected");
  ok("Resend email still works (new link, same quotation)");

  const handlers = read("workers/addresses/src/bespoke-quote-handlers.ts");
  assert.match(handlers, /raw\.confirmIdenticalReissue === true \? \{ confirmIdenticalReissue: true \}/, "only an explicit true is passed on");
  for (const panel of ["src/components/OwnerBespokeRequestsPanel.tsx", "src/components/OwnerGolfEnquiriesPanel.tsx"]) {
    const src = read(panel);
    assert.match(src, /inFlight\.current/, `${panel}: synchronous double-tap guard`);
    assert.match(src, /identical_quote_open/, `${panel}: duplicate explained to the owner`);
    assert.match(src, /window\.confirm\(`\$\{e\.message\}/, `${panel}: a re-send needs a second confirmation`);
  }
  ok("owner panels: second tap blocked while sending; identical re-send only after a second confirmation");

  console.log("=== D2. Personal quotes (Approve Quote) ===");
  const booking = { customerName: "Test Customer", customerEmail: "test.customer@example.com", pickupLabel: "1 Example Road", dropoffLabel: "Belfast City Airport", tripDate: isoDate(5), tripTime: "11:15", passengers: 3, suitcases: 5 };
  const open = {
    status: "QUOTE_APPROVED_AWAITING_PAYMENT" as const,
    quotedPrice: 59,
    quoteExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    quoteApprovedBookingFingerprint: a2aBookingFingerprint(booking),
    booking: booking as never,
  };
  assert.equal(isIdenticalOpenA2aApproval(open, { quotedPrice: 59 }, now), true);
  ok("same price, same journey, still open → refused");
  assert.equal(isIdenticalOpenA2aApproval(open, { quotedPrice: 64 }, now), false);
  ok("different price → a revision (sent)");
  assert.equal(isIdenticalOpenA2aApproval({ ...open, booking: { ...booking, tripTime: "12:00" } as never }, { quotedPrice: 59 }, now), false);
  ok("journey edited since approval → a revision (sent)");
  assert.equal(isIdenticalOpenA2aApproval({ ...open, quoteExpiresAt: new Date(now.getTime() - 1000).toISOString() }, { quotedPrice: 59 }, now), false);
  ok("expired quote → re-approval allowed");
  assert.equal(isIdenticalOpenA2aApproval({ ...open, status: "NEW" as never }, { quotedPrice: 59 }, now), false);
  ok("first approval → allowed");

  const a2a = read("workers/addresses/src/a2a-quote-handlers.ts");
  const guardAt = a2a.indexOf("isIdenticalOpenA2aApproval(existing");
  const checkoutAt = a2a.indexOf("createHostedCheckout(", guardAt);
  assert.ok(guardAt > 0 && checkoutAt > guardAt, "the duplicate check runs before any payment page is created");
  assert.match(a2a, /approvalKey = `p\$\{Math\.round\(quotedPrice \* 100\)\}-after-\$\{replaces\}/, "two simultaneous presses share one Email Centre key");
  assert.match(a2a, /sendA2aPaymentEmail\(env, record, emailPayUrl, \{ approvalKey \}\)/);
  assert.match(a2a, /sendA2aPaymentEmail\(env, record, emailPayUrl, \{ resend: true \}\)/, "Resend payment email unchanged");
  assert.match(read("workers/addresses/src/index.ts"), /code: result\.code/, "the duplicate code reaches the dashboard");
  assert.match(read("src/components/OwnerA2aQuotesPanel.tsx"), /approvingInFlight\.current/);
  ok("checked before a payment page is made; simultaneous presses share one key; resend unchanged");

  console.log("=== D3. Other customer emails checked for the same weakness ===");
  const sn = read("workers/addresses/src/short-notice-handlers.ts");
  assert.match(sn, /This exact alternative time was already offered and is still open/);
  assert.match(sn, /const base = `sn-\$\{record\.reference\}-pay-\$\{record\.approvedAt \?\? "approved"\}`/, "booking request accepted: one key per approval (approvedAt kept)");
  ok("alternative pickup time: the same offer again while open → refused; acceptance email already one per approval");
  for (const file of ["workers/addresses/src/paid-booking-handlers.ts", "workers/addresses/src/send-updated-confirmation.ts"]) {
    assert.doesNotMatch(read(file), /updated-confirmation[-\w]*\$\{[^}]*paymentReference\}-\$\{Date\.now\(\)\}/, `${file}: no per-millisecond key`);
    assert.match(read(file), /Math\.floor\(Date\.now\(\) \/ 120_000\)/);
  }
  ok("owner Resend confirmation: taps within 2 minutes share one key (one email)");

  console.log("=== A. Automatic Thank You reply: who gets one ===");
  const genuine: Array<[string, Partial<InboundEmailFacts>]> = [
    ["airport run question", { subject: "Taxi to Belfast International", bodyText: "Hi, how much would a taxi from Lisburn to Belfast International be on Friday 6am for 2 people?" }],
    ["booking change", { subject: "Change to my booking MAT-1234", bodyText: "Hello, could you change my pickup to 07:30 please? Thanks" }],
    ["flight arrival", { subject: "Collection from Dublin", bodyText: "We are landing at Dublin T2 on the 20th, 4 passengers. Can you pick us up?" }],
    ["short plain question", { subject: "Question", bodyText: "Do you do Dublin airport runs on Christmas Eve?" }],
    ["customer who also mentions a website", { subject: "Booking", bodyText: "I came across your website. I need a taxi from Belfast to Dublin Airport, 3 passengers, 22 December." }],
  ];
  for (const [label, o] of genuine) {
    const d = decideInboundAcknowledgement(email(o));
    assert.equal(d.acknowledge, true, `${label}: ${d.reason}`);
    ok(`genuine customer — ${label} → acknowledged`);
  }

  const pitches: Array<[string, Partial<InboundEmailFacts>]> = [
    ["App idea (14 Dec)", { from: "Day <day@example-softsolutions.example>", subject: "App idea - bookings@myairporttaxini.co.uk", bodyText: "Hi, I have an app idea for your business. Would you be interested in a quick call?" }],
    ["WhatsApp number (13 Dec)", { from: "Farah <farah@example-technologies.example>", subject: "WHATSAPP NUMBER - bookings@myairporttaxini.co.uk", bodyText: "Can I have your WhatsApp number to share a proposal?" }],
    ["quick idea (10 Dec)", { from: "Caspian <caspian@example-digital.example>", subject: "A quick idea for Myairporttaxini. Co. Uk", bodyText: "I noticed your website could rank higher on Google. Free audit?" }],
    ["partnership (10 Dec)", { from: "Support <info@example-taxi-cardiff.example>", subject: "Business Partnership Opportunity – Belfast Airport Transfers", bodyText: "We would like to partner with you to send more bookings to your business. Would you be open to a 15-minute call?" }],
    ["call handling (15 Dec)", { from: "Ali <ali@example.org>", subject: "Remote night / overflow call handling for My Airport Taxi NI?", bodyText: "We offer virtual receptionist and overflow call handling for taxi firms. Would you be interested?" }],
  ];
  for (const [label, o] of pitches) {
    const d = decideInboundAcknowledgement(email(o));
    assert.equal(d.acknowledge, false, `${label} should get no reply`);
    assert.equal(d.review, true, `${label} is kept for review`);
    ok(`sales pitch — ${label} → no reply, kept for the owner (${d.reason})`);
  }

  const automatic: Array<[string, Partial<InboundEmailFacts>]> = [
    ["TAPiTAG account email", { from: "Tapitag Admin <system@tapitag.co>", subject: "Tapitag: Confirm your account!", bodyText: "Please confirm your account." }],
    ["FormSubmit (hard bounce 15 Dec)", { from: "FormSubmit <submissions@formsubmit.co>", subject: "Paid booking — Stage 2c Test — £63.00", bodyText: "New submission" }],
    ["system@ any domain", { from: "system@example-portal.example", subject: "Your password was changed", bodyText: "Your password was changed." }],
    ["newsletter@", { from: "newsletter@example.org", subject: "December news", bodyText: "Read our news." }],
    ["out of office (no headers)", { from: "Sam Example <sam@example.com>", subject: "Re: Your quote", bodyText: "Thank you for your email. I am currently out of the office with limited access to email and will respond on my return." }],
    ["out of office subject", { from: "sam@example.com", subject: "Automatic reply: Your booking", bodyText: "Away" }],
    ["delivery failure", { from: "MAILER-DAEMON@example.net", subject: "Undeliverable: hello", bodyText: "Delivery failed" }],
    ["delivery report (content type)", { from: "postmaster@example.net", subject: "Report", contentType: "multipart/report; report-type=delivery-status", bodyText: "x" }],
    ["auto-submitted header", { from: "help@example.com", subject: "We got your message", headers: { "Auto-Submitted": "auto-replied" }, bodyText: "Ticket 123" }],
    ["mailing list", { from: "deals@example.com", subject: "Offers", headers: { "List-Unsubscribe": "<mailto:x@example.com>" }, bodyText: "Offers" }],
  ];
  for (const [label, o] of automatic) {
    const d = decideInboundAcknowledgement(email(o));
    assert.equal(d.acknowledge, false, `${label} should get no reply`);
    ok(`automatic / service mail — ${label} → no reply (${d.reason})`);
  }

  const unclear = decideInboundAcknowledgement(
    email({ subject: "Partnership opportunity", bodyText: "We are a hotel and would like to partner with you. Would you be interested? Also, can you pick us up from the airport for 6 passengers on 3 January?" }),
  );
  assert.equal(unclear.acknowledge, false);
  assert.equal(unclear.review, true);
  ok(`mixed pitch and booking wording → no automatic reply, kept for the owner (${unclear.reason})`);

  const ack = read("workers/addresses/src/inbound-acknowledgement.ts");
  assert.match(ack, /holdForOwnerReview\(store, message, first\.reason\)/);
  assert.match(ack, /holdForOwnerReview\(store, message, pre\.reason\)/);
  assert.doesNotMatch(ack.slice(ack.indexOf("async function holdForOwnerReview"), ack.indexOf("/** Earlier messages")), /delete|archived: true|sendCentralEmail/, "holding never deletes, archives or replies");
  assert.match(read("src/components/OwnerInboxPanel.tsx"), /No automatic reply sent — \{message\.autoReplyHeld\}/);
  assert.match(read("src/components/owner-mobile/OwnerMobileApp.tsx"), /No automatic reply sent — \{m\.autoReplyHeld\}/);
  ok("held emails stay in the inbox (unread, not archived, not deleted) with the reason shown on desktop and phone");

  console.log("\nAll duplicate-quotation and automatic-reply checks passed. (Fictional customers only — nothing was sent.)");
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
