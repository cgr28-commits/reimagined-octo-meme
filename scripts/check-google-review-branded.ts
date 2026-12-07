/**
 * Google review request redesign (preview only, owner-approved design 7 Dec 2026).
 * Run: npx tsx scripts/check-google-review-branded.ts
 *
 * Proves: first name, existing review link, one prominent button, no phone / WhatsApp /
 * offers, website kept, brand colours, 2-hour timing, completed-journeys-only and
 * one-request-per-journey rules (real planner), and that nothing live uses the new email yet.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_GOOGLE_REVIEW_URL } from "../shared/google-business-profile";
import { PHONE_NUMBER_PATTERN } from "../shared/branded-email-template";
import {
  buildGoogleReviewBrandedEmail,
  GOOGLE_REVIEW_BRANDED_SUBJECT,
} from "../shared/google-review-branded";
import {
  defaultPostJourneyRequestSettings,
  planAutomaticReviewRequest,
} from "../shared/post-journey-requests";

let n = 0;
const ok = (name: string, fn: () => void) => { fn(); n += 1; console.log(`ok ${n} - ${name}`); };

const url = DEFAULT_GOOGLE_REVIEW_URL;
const e = buildGoogleReviewBrandedEmail({ customerName: "Sarah Jones" }, url);

ok("subject is the approved line", () => assert.equal(e.subject, "Every journey matters — how was yours?"));
ok("subject constant matches", () => assert.equal(GOOGLE_REVIEW_BRANDED_SUBJECT, e.subject));
ok("uses first name only", () => { assert.match(e.html, /Hi Sarah,/); assert.doesNotMatch(e.html, /Jones/); assert.match(e.text, /Hi Sarah,/); });
ok("missing name falls back to there", () => assert.match(buildGoogleReviewBrandedEmail({ customerName: "  " }, url).html, /Hi there,/));
ok("name is HTML-escaped", () => assert.doesNotMatch(buildGoogleReviewBrandedEmail({ customerName: "<b>x</b>" }, url).html, /<b>x/));
ok("existing Google review link is the button target", () => {
  const hrefs = [...e.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
  assert.equal(hrefs.filter((h) => h === url).length, 1, "exactly one review link");
  assert.match(e.text, new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
ok("one prominent button, full width, navy text on emerald", () => {
  assert.equal((e.html.match(/Leave a Google Review/g) ?? []).length, 1);
  assert.match(e.html, /display:block;padding:20px 24px;font:700 19px/);
  assert.match(e.html, /color:#071C38;-webkit-text-fill-color:#071C38/);
});
ok("no other call to action links (only website, terms, privacy besides the button)", () => {
  const hrefs = [...e.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
  for (const h of hrefs) {
    assert.ok(h === url || /^https:\/\/www\.myairporttaxini\.co\.uk\/(terms\/|privacy\/)?$/.test(h), `unexpected link ${h}`);
  }
});
ok("no phone number, tel link, WhatsApp, offer or tip request", () => {
  for (const part of [e.html, e.text]) {
    assert.doesNotMatch(part, PHONE_NUMBER_PATTERN);
    assert.doesNotMatch(part, /tel:|wa\.me|whatsapp|belfasttaxi|\b\d{4,5}\s?\d{6}\b/i);
    assert.doesNotMatch(part, /discount|% off|promo|offer|tip\b|tipping|book again|unsubscribe/i);
  }
});
ok("website address kept in footer, html and text", () => {
  assert.match(e.html, /www\.myairporttaxini\.co\.uk<\/a>/);
  assert.match(e.text, /www\.myairporttaxini\.co\.uk/);
});
ok("approved wording present", () => {
  for (const t of ["Every journey matters.", "Your experience matters to us, too.", "As an independent local business", "helps other travellers book with confidence", "It only takes a moment, but makes a real difference.", "Thank you for supporting a local business.", "We look forward to welcoming you again.", "Professional. Reliable. Personal."]) {
    assert.ok(e.html.includes(t), t);
  }
});
ok("brand palette only; old bright green never used", () => {
  assert.match(e.html, /#071C38/); assert.match(e.html, /#2FBF4A/); assert.doesNotMatch(e.html, /#45D704/i);
});
ok("approved header logo image, mobile viewport and light colour-scheme lock", () => {
  assert.match(e.html, /email\/header-navy\.png/); assert.match(e.html, /width=device-width/);
  assert.match(e.html, /name="color-scheme" content="light"/);
});

// Timing / eligibility / duplicates (the real planner the live sender uses).
const settings = defaultPostJourneyRequestSettings();
const T = Date.parse("2026-12-07T10:00:00Z");
const base = { settings, journeyStatus: "completed", journeyCompletedAt: new Date(T).toISOString() };
const plan = (over: Record<string, unknown>, nowMs: number) =>
  planAutomaticReviewRequest({ ...base, nowMs, ...over } as Parameters<typeof planAutomaticReviewRequest>[0]);
ok("default delay stays 2 hours", () => assert.equal(settings.delayHours, 2));
ok("not due at 1h59", () => assert.equal(plan({}, T + 119 * 60_000).action, "wait"));
ok("due at 2h", () => assert.equal(plan({}, T + 120 * 60_000).action, "send"));
ok("only completed journeys", () => {
  for (const s of ["booked", "on_the_way", "arrived", "in_progress", "cancelled", undefined]) {
    assert.equal(plan({ journeyStatus: s }, T + 3 * 3_600_000).action, "skip", String(s));
  }
});
ok("never twice: already sent is skipped as duplicate", () => {
  const r = plan({ reviewRequestSentAt: new Date(T + 130 * 60_000).toISOString() }, T + 6 * 3_600_000);
  assert.deepEqual(r, { action: "skip", reason: "duplicate" });
});
ok("cancelled, refunded, test and opted-out are skipped", () => {
  for (const over of [{ cancelled: true }, { refundedAt: "2026-12-07T09:00:00Z" }, { testBooking: true }, { optedOut: true }]) {
    assert.equal(plan(over, T + 3 * 3_600_000).action, "skip");
  }
});

// Live code is untouched by the preview build.
const live = readFileSync("workers/addresses/src/review-request-handlers.ts", "utf8");
ok("live review sender does not use the new email yet", () => assert.doesNotMatch(live, /google-review-branded/));
ok("live sender still skips already-sent jobs before sending", () => assert.match(live, /if \(job\.reviewRequestSentAt\?\.trim\(\)\) \{\s*return "not_eligible"/));

console.log(`\n${n} checks passed`);
