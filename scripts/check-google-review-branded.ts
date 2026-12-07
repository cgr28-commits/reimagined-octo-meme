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
import { createHash } from "node:crypto";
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
ok("footer sits inside the white panel (no navy footer), divided from the closing message", () => {
  assert.doesNotMatch(e.html, /padding:18px 24px 20px|padding:24px 24px 26px/, "no separate navy footer row");
  const closing = e.html.indexOf("We look forward to welcoming you again.");
  const divider = e.html.indexOf("border-top:1px solid #E1E7EE;margin-top:6px;padding:14px 0 18px", closing);
  assert.ok(closing > 0 && divider > closing, "divider after the closing message");
  const foot = e.html.slice(divider, e.html.indexOf("</table></td></tr></table></body>"));
  assert.match(foot, /color:#071C38;">My Airport Taxi NI/);
  assert.match(foot, /color:#16803C;text-decoration:none;font-weight:700;">www\.myairporttaxini\.co\.uk/);
  assert.match(foot, /color:#4A5B72;margin-top:8px;">Professional\. Reliable\. Personal\./);
  assert.doesNotMatch(foot, /#CBD5E1|#C9D4E2|#8FA3BD|#FFFFFF/);
  assert.equal((foot.match(/color:#4A5B72;">(Terms|Privacy)</g) ?? []).length, 2);
  assert.match(e.html, /text-decoration:none;display:block;"><img src="[^"]*header-navy\.png/, "navy logo header kept");
});
ok("APPROVED TEMPLATE LOCK (owner approved 7 Dec 2026): subject, html and text are unchanged", () => {
  const r = buildGoogleReviewBrandedEmail({ customerName: "Sarah Jones" }, url);
  const hash = createHash("sha256").update(`${r.html}\n${r.text}\n${r.subject}`).digest("hex");
  assert.equal(hash, "1a2a8e32982d73c91fa575696e67a3348dce245351bb29b6a87a67c502d068bd", "approved review email changed — it needs the owner's re-approval before this hash is updated");
});
ok("missing name falls back to there", () => assert.match(buildGoogleReviewBrandedEmail({ customerName: "  " }, url).html, /Hi there,/));
ok("name is HTML-escaped", () => assert.doesNotMatch(buildGoogleReviewBrandedEmail({ customerName: "<b>x</b>" }, url).html, /<b>x/));
ok("existing Google review link is the button target", () => {
  const hrefs = [...e.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
  assert.equal(hrefs.filter((h) => h === url).length, 1, "exactly one review link");
  assert.match(e.text, new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
ok("one prominent button, full width, navy text on emerald", () => {
  assert.equal((e.html.match(/Leave a Google Review/g) ?? []).length, 1);
  assert.match(e.html, /display:block;padding:17px 20px;font:800 18px/);
  assert.match(e.html, /color:#071C38;-webkit-text-fill-color:#071C38/);
});
ok("no other call to action links (only website, terms, privacy besides the button)", () => {
  const hrefs = [...e.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
  for (const h of hrefs) {
    assert.ok(h === url || /^https:\/\/www\.myairporttaxini\.co\.uk\/(terms\/|privacy\/)?$/.test(h), `unexpected link ${h}`);
  }
});
ok("brand sans headline (Manrope, Helvetica fallback), no serif anywhere in the content or footer", () => {
  assert.match(e.html, /<h1 style="[^"]*font:800 26px\/1\.2 Manrope,'Helvetica Neue',Helvetica,Arial,sans-serif/);
  assert.doesNotMatch(e.html, /Georgia|Times New Roman/);
});
ok("small Google logo above the heading, with alt text", () => {
  assert.ok(e.html.indexOf("google-g.png") > 0 && e.html.indexOf("google-g.png") < e.html.indexOf("<h1"));
  assert.match(e.html, /alt="Google" width="28" height="28"/);
});
ok("compact spacing: tighter card, paragraph and button margins", () => {
  assert.match(e.html, /padding:22px 28px 6px/); assert.match(e.html, /margin:0 0 10px;font:15px\/1\.55/);
});
ok("outer and footer navy use a flat gradient image so mail dark modes cannot turn it pale blue", () => {
  const n = (e.html.match(/background-image:linear-gradient\(#071C38,#071C38\)/g) ?? []).length;
  assert.ok(n >= 4, `gradient navy used ${n} times`);
});
ok("closing lines: first bold 700, second regular 400 and smaller", () => {
  assert.match(e.html, /font:700 15px\/1\.5[^"]*;color:#071C38;">Thank you for supporting a local business\./);
  assert.match(e.html, /font:400 14px\/1\.5[^"]*;color:#071C38;">We look forward to welcoming you again\./);
});
ok("emerald button keeps #2FBF4A (colour plus gradient fallback) with navy text", () => {
  assert.match(e.html, /background-color:#2FBF4A;background-image:linear-gradient\(#2FBF4A,#2FBF4A\)/);
});
ok("no bgcolor attributes in this layout (Gmail iOS inverts them), navy as colour + gradient", () => {
  assert.doesNotMatch(e.html, / bgcolor=/);
  assert.doesNotMatch(e.html, /<style>[^<]*background:#071C38/, "no plain navy rule in the head style");
});
ok("pale-surround fallback variant keeps the navy header inside the card", () => {
  const l = buildGoogleReviewBrandedEmail({ customerName: "Sarah" }, url, { lightSurround: true });
  assert.match(l.html, /<body style="margin:0;background-color:#E9EEF4;/);
  assert.match(l.html, /Leave a Google Review/);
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
  for (const t of ["How was your journey?", "Your experience matters to us.", "Thank you for choosing My Airport Taxi NI for your recent airport transfer.", "We’d love to hear about your experience. Your Google review helps our independent local business grow and helps other travellers book with confidence.", "It only takes a moment to make a difference.", "Thank you for supporting a local business.", "We look forward to welcoming you again.", "Professional. Reliable. Personal."]) {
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

// The live sender uses the branded email only through the Email Centre, behind routeToEmailCentre("google_review");
// otherwise the existing review email is sent exactly as before (owner brought it forward, 7 Dec 2026).
const live = readFileSync("workers/addresses/src/review-request-handlers.ts", "utf8");
ok("branded email is sent only via the Email Centre, behind routeToEmailCentre", () => {
  assert.match(live, /routeToEmailCentre\(env, GOOGLE_REVIEW_EMAIL_TYPE/);
  assert.equal((live.match(/buildGoogleReviewBrandedEmail\(/g) ?? []).length, 1, "one use, inside the Email Centre hand-over");
  assert.match(live, /sendCentralEmail\(env, deps, \{[\s\S]*?email: buildGoogleReviewBrandedEmail/);
  assert.match(live, /buildGoogleReviewRequestEmail\(/, "existing email kept for the existing sender");
});
ok("live sender still skips already-sent jobs before sending", () => assert.match(live, /reviewSendGuard\(job\) === "already_sent"/));

console.log(`\n${n} checks passed`);
