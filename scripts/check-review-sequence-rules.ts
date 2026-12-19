/**
 * Google review sequence: the shared rules (shared/review-sequence.ts).
 *
 *  S1 defaults keep today's behaviour: legacy engine, both reminders off, booking-form line off;
 *     a damaged or hostile settings record can never switch the sequence or a reminder on
 *  S2 sending hours in UK time: before, inside, after, the inclusive last minute, midnight, and
 *     both clock changes (last Sundays of March and October)
 *  S3 stage planning: owner's example (Friday 22:40 → Sat 09:00, Tue 09:00, next Sat 09:00);
 *     reminders are "off" for a customer who was not shown the booking-form line
 *  S4 who starts a sequence: every exclusion in the brief, in the documented order, and nothing
 *     that depends on the journey itself
 *  S5 last check before a send: stop reasons, stage switch, overdue, hours, 24-hour gap, fallback
 *  S6 wording check: star ratings, rewards, links and stray placeholders are refused; the owner's
 *     own wording passes
 *  S7 contact matching: capitals in emails, phone formats, same rule as the WhatsApp recipient
 *  S8 settings input: validation messages, server-stamped fields, booking-notice date kept
 *  S9 link hits: scanners are held apart; a WhatsApp tap seconds after sending is genuine
 *  S10 report: messages by send time, clicks by tap time, spend = delivered × cost, clicks never
 *      shown as reviews, test bookings left out
 *
 * Run: npx tsx scripts/check-review-sequence-rules.ts
 */
import assert from "node:assert/strict";
import {
  REVIEW_STAGE_NUMBERS,
  classifyReviewLinkHit,
  decideReviewSequenceStart,
  decideReviewStageSend,
  defaultReviewSequenceSettings,
  emptyReviewContactFacts,
  isReviewedReply,
  reviewedReplyKind,
  nextSendTime,
  normalizeReviewEmail,
  normalizeReviewPhone,
  normalizeReviewSequenceSettings,
  parseReviewSequenceSettingsInput,
  planReviewStages,
  resolveReviewStageChannel,
  reviewContactKeys,
  reviewEmailWordingProblems,
  reviewLinkUrl,
  fillReviewFirstName,
  reviewMessageParagraphs,
  reviewWordingProblems,
  reviewStarSymbolCount,
  reviewInitialWhatsAppProblem,
  summariseReviewSequences,
  withinSendingHours,
  REVIEW_REMINDER_BODY,
  type EffectiveReviewSettings,
  type ReviewChannelFacts,
  type ReviewJourneyFacts,
  type ReviewSequenceRecord,
  type ReviewStageRecord,
} from "../shared/review-sequence";
import { whatsAppRecipient } from "../workers/addresses/src/whatsapp-templates";

let passed = 0;
function ok(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
    })
    .catch((error) => {
      console.error(`FAIL ${name}`);
      throw error;
    });
}

const utc = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

function settings(over: Partial<EffectiveReviewSettings> = {}): EffectiveReviewSettings {
  const base = defaultReviewSequenceSettings();
  return {
    ...base,
    engine: "sequence",
    engineSince: "2027-01-01T00:00:00.000Z",
    stages: { 1: { ...base.stages[1] }, 2: { ...base.stages[2], enabled: true }, 3: { ...base.stages[3], enabled: true } },
    bookingNotice: { enabled: true, since: "2027-01-01T00:00:00.000Z" },
    masterEnabled: true,
    reviewUrl: "https://g.page/r/example/review",
    ...over,
  };
}
const channels = (over: Partial<ReviewChannelFacts> = {}): ReviewChannelFacts => ({
  email: "sam@example.com",
  whatsapp: "447700900123",
  emailFailed: false,
  whatsappFailed: false,
  whatsappPermission: true,
  templateApproved: true,
  whatsappConfigured: true,
  ...over,
});
const journey = (over: Partial<ReviewJourneyFacts> = {}): ReviewJourneyFacts => ({
  status: "completed",
  completedAtMs: utc("2027-01-15T12:00:00Z"),
  pickupAtMs: utc("2027-01-15T11:00:00Z"),
  isFinalJourney: true,
  cancelled: false,
  refunded: false,
  unsuccessfulPickup: false,
  testBooking: false,
  ...over,
});
const shown = { ...emptyReviewContactFacts(), noticeShownAt: "2027-01-10T10:00:00.000Z" };

async function main() {
  // --- S1 ------------------------------------------------------------------
  await ok("S1 defaults are today's behaviour", () => {
    const d = defaultReviewSequenceSettings();
    assert.equal(d.engine, "legacy");
    assert.equal(d.stages[1].enabled, true);
    assert.equal(d.stages[1].channel, "email");
    assert.equal(d.stages[1].delayHours, 2);
    assert.deepEqual([d.stages[2].enabled, d.stages[2].channel, d.stages[2].delayHours], [false, "whatsapp", 72]);
    assert.deepEqual([d.stages[3].enabled, d.stages[3].channel, d.stages[3].delayHours], [false, "email", 168]);
    assert.equal(d.whatsappEmailFallback, true);
    assert.equal(d.cooldownDays, 90);
    assert.deepEqual([d.sendFrom, d.sendUntil], ["09:00", "20:00"]);
    assert.equal(d.bookingNotice.enabled, false);
  });
  await ok("S1 a damaged record never switches anything on", () => {
    for (const raw of [null, undefined, 7, "sequence", [], { engine: "SEQUENCE" }, { engine: true }, { stages: "x" }, { stages: { 2: { enabled: "yes" }, 3: { enabled: 1 } } }]) {
      const s = normalizeReviewSequenceSettings(raw);
      assert.equal(s.engine, "legacy", JSON.stringify(raw));
      assert.equal(s.stages[2].enabled, false);
      assert.equal(s.stages[3].enabled, false);
      assert.equal(s.bookingNotice.enabled, false);
    }
    const s = normalizeReviewSequenceSettings({ sendFrom: "21:00", sendUntil: "08:00", cooldownDays: 99999, whatsappCostGbp: -4, stages: { 2: { delayHours: 1 }, 3: { delayHours: 99999 } } });
    assert.deepEqual([s.sendFrom, s.sendUntil], ["09:00", "20:00"], "upside-down hours fall back to the default");
    assert.equal(s.cooldownDays, 730);
    assert.equal(s.whatsappCostGbp, 0);
    assert.equal(s.stages[2].delayHours, 24);
    assert.equal(s.stages[3].delayHours, 720);
    const round = normalizeReviewSequenceSettings(JSON.parse(JSON.stringify(settings())));
    assert.equal(round.engine, "sequence");
    assert.equal(round.stages[2].enabled, true);
  });
  await ok("S1 nothing saved yet, or fields missing: the defaults, never zeros", () => {
    const d = defaultReviewSequenceSettings();
    for (const raw of [null, undefined, {}, { stages: {} }, { stages: { 1: {}, 2: {}, 3: { delayHours: "" } }, cooldownDays: "", whatsappCostGbp: null, sendFrom: "", wording: {} }]) {
      assert.deepEqual(normalizeReviewSequenceSettings(raw), d, JSON.stringify(raw));
    }
    // A saved zero is a real choice and is kept.
    const zero = normalizeReviewSequenceSettings({ cooldownDays: 0, whatsappCostGbp: 0, stages: { 1: { delayHours: 0 } } });
    assert.deepEqual([zero.cooldownDays, zero.whatsappCostGbp, zero.stages[1].delayHours], [0, 0, 0]);
    // Numbers saved as text are read as numbers.
    const text = normalizeReviewSequenceSettings({ cooldownDays: "30", stages: { 2: { delayHours: "96" } } });
    assert.deepEqual([text.cooldownDays, text.stages[2].delayHours], [30, 96]);
  });

  // --- S2 ------------------------------------------------------------------
  await ok("S2 sending hours, winter", () => {
    assert.equal(withinSendingHours(utc("2027-01-15T08:59:59Z"), "09:00", "20:00"), false);
    assert.equal(withinSendingHours(utc("2027-01-15T09:00:00Z"), "09:00", "20:00"), true);
    assert.equal(withinSendingHours(utc("2027-01-15T20:00:59Z"), "09:00", "20:00"), true, "the 20:00 minute is still inside");
    assert.equal(withinSendingHours(utc("2027-01-15T20:01:00Z"), "09:00", "20:00"), false);
    assert.equal(iso(nextSendTime(utc("2027-01-15T03:10:00Z"), "09:00", "20:00")), "2027-01-15T09:00:00.000Z", "early morning waits for today's start");
    assert.equal(iso(nextSendTime(utc("2027-01-15T14:10:00Z"), "09:00", "20:00")), "2027-01-15T14:10:00.000Z", "inside the hours is unchanged");
    assert.equal(iso(nextSendTime(utc("2027-01-15T22:40:00Z"), "09:00", "20:00")), "2027-01-16T09:00:00.000Z", "evening waits for tomorrow");
    assert.equal(iso(nextSendTime(utc("2027-01-15T23:59:30Z"), "09:00", "20:00")), "2027-01-16T09:00:00.000Z", "just before midnight");
    assert.equal(iso(nextSendTime(utc("2027-01-16T00:00:30Z"), "09:00", "20:00")), "2027-01-16T09:00:00.000Z", "just after midnight");
    assert.equal(iso(nextSendTime(utc("2027-12-31T21:00:00Z"), "09:00", "20:00")), "2028-01-01T09:00:00.000Z", "across the year end");
  });
  await ok("S2 sending hours, British Summer Time and both clock changes", () => {
    // Summer: 09:00 UK = 08:00 UTC.
    assert.equal(withinSendingHours(utc("2027-07-10T07:59:00Z"), "09:00", "20:00"), false);
    assert.equal(withinSendingHours(utc("2027-07-10T08:00:00Z"), "09:00", "20:00"), true);
    assert.equal(withinSendingHours(utc("2027-07-10T19:00:30Z"), "09:00", "20:00"), true, "20:00 BST");
    assert.equal(withinSendingHours(utc("2027-07-10T19:01:00Z"), "09:00", "20:00"), false, "20:01 BST");
    assert.equal(iso(nextSendTime(utc("2027-07-10T21:30:00Z"), "09:00", "20:00")), "2027-07-11T08:00:00.000Z");
    // Clocks go forward on Sunday 28 March 2027 (01:00 → 02:00). Saturday evening → Sunday 09:00 BST = 08:00 UTC.
    assert.equal(iso(nextSendTime(utc("2027-03-27T22:00:00Z"), "09:00", "20:00")), "2027-03-28T08:00:00.000Z");
    assert.equal(iso(nextSendTime(utc("2027-03-28T00:30:00Z"), "09:00", "20:00")), "2027-03-28T08:00:00.000Z");
    // Clocks go back on Sunday 31 October 2027 (02:00 → 01:00). Saturday evening (BST) → Sunday 09:00 GMT = 09:00 UTC.
    assert.equal(iso(nextSendTime(utc("2027-10-30T21:00:00Z"), "09:00", "20:00")), "2027-10-31T09:00:00.000Z");
    assert.equal(iso(nextSendTime(utc("2027-10-31T00:30:00Z"), "09:00", "20:00")), "2027-10-31T09:00:00.000Z", "inside the repeated hour");
    assert.equal(withinSendingHours(utc("2027-10-31T19:30:00Z"), "09:00", "20:00"), true, "19:30 GMT on the change day");
    // Every result is inside the hours, for every hour of a year that includes both changes.
    for (let ms = utc("2027-01-01T00:17:00Z"); ms < utc("2028-01-01T00:00:00Z"); ms += 7 * 3600_000 + 13 * 60_000) {
      const next = nextSendTime(ms, "09:00", "20:00");
      assert.ok(next >= ms, "never earlier than asked");
      assert.ok(withinSendingHours(next, "09:00", "20:00"), `inside hours for ${iso(ms)} → ${iso(next)}`);
      // 20:01 to 09:00 is just under 13 hours; the night the clocks go back adds one more.
      assert.ok(next - ms <= 14 * 3600_000, `waits at most overnight for ${iso(ms)}`);
    }
  });

  // --- S3 ------------------------------------------------------------------
  await ok("S3 planning: the plan's own example", () => {
    // Friday 15 Jan 2027, 22:40.
    const stages = planReviewStages({ completedAtMs: utc("2027-01-15T22:40:00Z"), settings: settings(), noticeShown: true });
    assert.equal(stages[1].plannedAt, "2027-01-16T00:40:00.000Z");
    assert.equal(stages[1].dueAt, "2027-01-16T09:00:00.000Z", "Email 1 on Saturday at 09:00");
    assert.equal(stages[2].dueAt, "2027-01-19T09:00:00.000Z", "WhatsApp on Tuesday at 09:00");
    assert.equal(stages[3].dueAt, "2027-01-23T09:00:00.000Z", "Email 3 the following Saturday at 09:00");
    assert.deepEqual(REVIEW_STAGE_NUMBERS.map((n) => stages[n].status), ["scheduled", "scheduled", "scheduled"]);
    assert.deepEqual(REVIEW_STAGE_NUMBERS.map((n) => stages[n].channel), ["email", "whatsapp", "email"]);
  });
  await ok("S3 planning: daytime journey keeps its times; reminders off without the booking-form line or the switch", () => {
    const day = planReviewStages({ completedAtMs: utc("2027-01-11T12:05:00Z"), settings: settings(), noticeShown: true });
    assert.deepEqual([day[1].dueAt, day[2].dueAt, day[3].dueAt], ["2027-01-11T14:05:00.000Z", "2027-01-14T12:05:00.000Z", "2027-01-18T12:05:00.000Z"]);
    const noNotice = planReviewStages({ completedAtMs: utc("2027-01-11T12:05:00Z"), settings: settings(), noticeShown: false });
    assert.deepEqual([noNotice[1].status, noNotice[2].status, noNotice[3].status], ["scheduled", "off", "off"]);
    assert.equal(noNotice[2].skipReason, "no_notice");
    const off = planReviewStages({ completedAtMs: utc("2027-01-11T12:05:00Z"), settings: { ...settings(), stages: { ...settings().stages, 3: { enabled: false, channel: "email", delayHours: 168 } } }, noticeShown: true });
    assert.deepEqual([off[2].status, off[3].status, off[3].skipReason], ["scheduled", "off", "stage_off"]);
  });

  // --- S4 ------------------------------------------------------------------
  await ok("S4 who starts a sequence", () => {
    const base = { settings: settings(), nowMs: utc("2027-01-15T12:00:05Z"), journey: journey(), contact: shown, channels: channels(), unsubscribed: false };
    const started = decideReviewSequenceStart(base);
    assert.equal(started.start, true);
    assert.ok(started.start && started.noticeShown);
    const why = (over: Partial<typeof base>) => {
      const d = decideReviewSequenceStart({ ...base, ...over });
      return d.start ? "start" : d.reason;
    };
    assert.equal(why({ settings: settings({ engine: "legacy" }) }), "engine_legacy");
    assert.equal(why({ settings: settings({ masterEnabled: false }) }), "master_off");
    assert.equal(why({ settings: settings({ stages: { ...settings().stages, 1: { enabled: false, channel: "email", delayHours: 2 } } }) }), "initial_off");
    assert.equal(why({ journey: journey({ testBooking: true }) }), "test_booking");
    assert.equal(why({ journey: journey({ unsuccessfulPickup: true }) }), "unsuccessful_pickup", "no-shows never start a sequence");
    assert.equal(why({ journey: journey({ cancelled: true }) }), "cancelled");
    assert.equal(why({ journey: journey({ refunded: true }) }), "refunded");
    assert.equal(why({ journey: journey({ status: "en_route" }) }), "not_completed");
    assert.equal(why({ journey: journey({ completedAtMs: null }) }), "not_completed");
    assert.equal(why({ journey: journey({ isFinalJourney: false }) }), "not_final_journey", "return bookings wait for the final journey");
    assert.equal(why({ journey: journey({ pickupAtMs: utc("2027-01-12T11:59:00Z") }) }), "completed_late", "completed more than three days after pickup");
    assert.equal(why({ journey: journey({ pickupAtMs: utc("2027-01-12T12:30:00Z") }) }), "start", "inside three days");
    assert.equal(why({ channels: channels({ email: "", whatsapp: "" }) }), "no_contact");
    assert.equal(why({ contact: { ...shown, suppressedAt: "2027-01-01T00:00:00Z" } }), "suppressed");
    assert.equal(why({ contact: { ...shown, optedOutAt: "2027-01-01T00:00:00Z" } }), "opted_out");
    assert.equal(why({ unsubscribed: true }), "opted_out", "marketing unsubscribe or WhatsApp STOP");
    assert.equal(why({ contact: { ...shown, reviewedAt: "2026-06-01T00:00:00Z" } }), "already_reviewed");
    assert.equal(why({ contact: { ...shown, lastSequenceAt: "2026-11-01T12:00:00Z" } }), "cooldown", "75 days ago is inside 90");
    assert.equal(why({ contact: { ...shown, lastSequenceAt: "2026-10-01T12:00:00Z" } }), "start", "106 days ago is outside 90");
    assert.equal(why({ contact: { ...shown, lastSequenceAt: "2027-01-14T12:00:00Z" }, settings: settings({ cooldownDays: 0 }) }), "start", "cooldown of 0 is off");
    assert.equal(why({ channels: channels({ email: "" }) }), "no_channel", "email stage, no email, no fallback from email");
    // Not shown the booking-form line: the first request still goes, reminders do not.
    const noNotice = decideReviewSequenceStart({ ...base, contact: emptyReviewContactFacts() });
    assert.ok(noNotice.start && !noNotice.noticeShown && noNotice.stages[2].status === "off" && noNotice.stages[3].status === "off");
    // The line switched off: nobody counts as shown, even with an old record.
    const lineOff = decideReviewSequenceStart({ ...base, settings: settings({ bookingNotice: { enabled: false, since: null } }) });
    assert.ok(lineOff.start && !lineOff.noticeShown);
    // Shown the line only AFTER this journey: does not count for it.
    const later = decideReviewSequenceStart({ ...base, contact: { ...emptyReviewContactFacts(), noticeShownAt: "2027-01-15T13:00:00Z" } });
    assert.ok(later.start && !later.noticeShown);
  });
  await ok("S4 the decision takes no fact about the journey's quality", () => {
    // The input type has no fare, rating, driver, complaint or tip field: a compile-time rule. This
    // run-time check makes sure nobody adds one by accident through the journey facts.
    assert.deepEqual(Object.keys(journey()).sort(), ["cancelled", "completedAtMs", "isFinalJourney", "pickupAtMs", "refunded", "status", "testBooking", "unsuccessfulPickup"]);
  });

  // --- S5 ------------------------------------------------------------------
  const stage = (over: Partial<ReviewStageRecord> = {}): ReviewStageRecord => ({ stage: 2, channel: "whatsapp", plannedAt: "2027-01-18T12:00:00.000Z", dueAt: "2027-01-18T12:00:00.000Z", status: "scheduled", ...over });
  await ok("S5 last check before a send", () => {
    const base = {
      settings: settings(),
      nowMs: utc("2027-01-18T12:03:00Z"),
      stage: stage(),
      firstRequestSent: true,
      booking: { cancelled: false, refunded: false, completed: true },
      contact: { ...shown, lastMessageAt: "2027-01-15T14:00:00.000Z" },
      unsubscribed: false,
      channels: channels(),
    };
    const d = (over: Partial<typeof base> = {}) => decideReviewStageSend({ ...base, ...over });
    assert.deepEqual(d(), { action: "send", via: "whatsapp" });
    assert.deepEqual(d({ settings: settings({ engine: "legacy" }) }), { action: "stop", reason: "automation_off" });
    assert.deepEqual(d({ settings: settings({ masterEnabled: false }) }), { action: "stop", reason: "automation_off" });
    assert.deepEqual(d({ booking: { cancelled: true, refunded: false, completed: true } }), { action: "stop", reason: "booking_cancelled" });
    assert.deepEqual(d({ booking: { cancelled: false, refunded: true, completed: true } }), { action: "stop", reason: "booking_refunded" });
    assert.deepEqual(d({ booking: { cancelled: false, refunded: false, completed: false } }), { action: "stop", reason: "journey_reopened" });
    assert.deepEqual(d({ contact: { ...shown, suppressedAt: "2027-01-16T00:00:00Z" } }), { action: "stop", reason: "suppressed" });
    assert.deepEqual(d({ contact: { ...shown, optedOutAt: "2027-01-16T00:00:00Z" } }), { action: "stop", reason: "opted_out" });
    assert.deepEqual(d({ unsubscribed: true }), { action: "stop", reason: "opted_out" });
    assert.deepEqual(d({ contact: { ...shown, reviewedAt: "2027-01-16T00:00:00Z" } }), { action: "stop", reason: "already_reviewed" });
    assert.deepEqual(d({ settings: settings({ stages: { ...settings().stages, 2: { enabled: false, channel: "whatsapp", delayHours: 72 } } }) }), { action: "skip", reason: "stage_off" });
    assert.deepEqual(d({ firstRequestSent: false }), { action: "stop", reason: "no_channel" });
    assert.deepEqual(d({ nowMs: utc("2027-01-19T12:01:00Z") }), { action: "skip", reason: "overdue" }, "more than 24 hours late is skipped, never sent late");
    assert.deepEqual(d({ nowMs: utc("2027-01-18T20:05:00Z") }), { action: "defer", untilMs: utc("2027-01-19T09:00:00Z"), why: "outside_hours" });
    assert.deepEqual(
      d({ contact: { ...shown, lastMessageAt: "2027-01-17T15:00:00.000Z" } }),
      { action: "defer", untilMs: utc("2027-01-18T15:00:00Z"), why: "min_gap" },
      "24 hours between two messages to one customer",
    );
    assert.deepEqual(
      d({ contact: { ...shown, lastMessageAt: "2027-01-17T19:30:00.000Z" }, nowMs: utc("2027-01-18T12:03:00Z") }),
      { action: "defer", untilMs: utc("2027-01-18T19:30:00Z"), why: "min_gap" },
    );
    assert.deepEqual(
      d({ contact: { ...shown, lastMessageAt: "2027-01-17T20:30:00.000Z" }, nowMs: utc("2027-01-18T12:03:00Z") }),
      { action: "defer", untilMs: utc("2027-01-19T09:00:00Z"), why: "min_gap" },
      "a gap that ends after hours waits for the morning",
    );
    // Fallbacks.
    assert.deepEqual(d({ channels: channels({ whatsapp: "" }) }), { action: "send", via: "email", fallbackReason: "no_mobile" });
    assert.deepEqual(d({ channels: channels({ whatsappPermission: false }) }), { action: "send", via: "email", fallbackReason: "no_permission" });
    assert.deepEqual(d({ channels: channels({ whatsappFailed: true }) }), { action: "send", via: "email", fallbackReason: "whatsapp_failed" });
    assert.deepEqual(d({ channels: channels({ templateApproved: false }) }), { action: "send", via: "email", fallbackReason: "template_not_approved" });
    assert.deepEqual(d({ channels: channels({ whatsappConfigured: false }) }), { action: "send", via: "email", fallbackReason: "whatsapp_not_configured" });
    assert.deepEqual(d({ channels: channels({ whatsapp: "", email: "" }) }), { action: "skip", reason: "no_mobile" });
    assert.deepEqual(d({ channels: channels({ whatsapp: "", emailFailed: true }) }), { action: "skip", reason: "no_mobile" });
    assert.deepEqual(d({ settings: settings({ whatsappEmailFallback: false }), channels: channels({ whatsapp: "" }) }), { action: "skip", reason: "no_mobile" }, "fallback off");
    // Email stages never fall back to WhatsApp.
    assert.deepEqual(resolveReviewStageChannel("email", true, channels({ email: "" })), { via: null, reason: "no_email" });
    assert.deepEqual(resolveReviewStageChannel("email", true, channels({ emailFailed: true })), { via: null, reason: "email_failed" });
  });

  // --- S6 ------------------------------------------------------------------
  await ok("S6 wording check", () => {
    const d = defaultReviewSequenceSettings();
    for (const n of REVIEW_STAGE_NUMBERS) assert.deepEqual(reviewEmailWordingProblems(d.wording.email[n]), {}, `default email ${n} passes`);
    assert.deepEqual(reviewWordingProblems(REVIEW_REMINDER_BODY.replace("{{1}}", "{First Name}")), []);
    const bad = [
      // A row of stars, or any wording that names five of them.
      "⭐⭐⭐⭐⭐ Leave a Google Review",
      "⭐ Leave a review ⭐",
      "★★★★★",
      "We'd love a 5* review",
      "a five  stars review please",
      "5 ⭐ if you can",
      "5 out of 5 would be lovely",
      "An excellent review helps us",
      "We'd love a 5 star review",
      "a five-star rating would mean the world",
      "Please leave us a positive review",
      "Give us top marks",
      "Leave a review for 10% off your next trip",
      "Get a £5 discount when you review us",
      "Review us to be entered into a prize draw",
      "a free journey in return for a review",
      "Leave a review and win an iPad",
      "Review us for a free coffee",
      "There's a gift waiting when you review us",
      "Our giveaway is open to reviewers",
      "A complimentary upgrade for every review",
      "Leave your review at https://example.com/review",
      "Visit www.example.com",
      "Review us at g.page/r/abc123",
      "Tap bit.ly/3xyz to review",
      "find us on example.page",
      "Hi {Surname}",
      "Hi {First Name",
      // From the second independent review: more ways of naming a rating or a reward, and bare addresses.
      "*****",
      "* * * * *",
      "⭑⭑⭑⭑⭑",
      "five (5) stars would be great",
      "5 gold stars",
      "a 5 rating would be great",
      "a rating of 5",
      "Please rate us 5",
      "rate your driver five",
      "A perfect review would be lovely",
      "10/10 if you can",
      "10 out of 10",
      "Save 10% next time",
      "10 percent off your next trip",
      "Half price next journey",
      "A money back offer for reviewers",
      "a discounted fare next time",
      "a cost-free journey",
      "a complimentary ride for every review",
      "our monthly draw",
      "message us on wa.me/447700900123",
      "see example.me",
      "find us at mytaxi.uk",
      // From the third independent review.
      "A kind review would mean a lot",
      "Say something nice about us",
      "a glowing testimonial",
      "Give us a 10",
      "all the stars, please",
      "as many stars as you can",
      "Your next journey is on us",
      "the next one’s on us",
      "a coffee on the house",
      "a little treat for reviewers",
      "credit towards your next journey",
      "a tenner off",
      "We will donate to charity for every review",
      "find us at example dot com",
      // From the third review's follow-up.
      "Leave us a 10",
      "Give us a 10\nThank you again.",
      "Award us five!",
      "Every star you can spare",
      "Say nice things about us",
      "Leave a few kind words on Google",
      "A cuppa on us next time",
      "We will give to charity for each review",
      // From the third review's final confirmation: asks and rewards the narrowed patterns had let back in.
      "Your next booking is on us",
      "This one’s on us",
      "It's on us next time",
      "We'll donate to charity if you review us",
      "Leave a review and we donate to charity",
      "A donation is made in your name",
      "Give us a 10 for our service",
      "Give us a five and tell your friends",
      "Give our driver a 5",
      "Leave us kind reviews",
      "An especially kind review",
      "Mention something positive",
      "Something nice on Google would mean a lot",
      "Put in a good word for us",
      "A few kind words on Google would help",
      "Ten quid off",
      "find us at example dot com/review",
    ];
    for (const text of bad) assert.ok(reviewWordingProblems(text).length > 0, `refused: ${text}`);
    const fine = [
      "Feel free to tell us how we did.",
      "If you have a free minute, we'd love to hear from you.",
      "We'd really appreciate an honest Google review.",
      "Hi {First Name},",
      "Thank you for supporting a local business 💚",
      // One star symbol on its own is decoration (the owner's own button wording). It asks for nothing.
      "⭐ Leave a Google Review",
      "It was no trouble at all, e.g. at short notice.",
      "Thank you for travelling with us.Tell us how it went.",
      // From the second independent review: everyday wording that offers nothing and names no rating.
      "We hope you had a stress-free journey.",
      "A hassle-free, trouble-free trip is what we aim for.",
      "If you’re free to share your thoughts, we’d love to hear them.",
      "If you're free to share, please do.",
      "We work hard to win your trust.",
      "Your review is a gift to us.",
      "It helps us stand out from the competition.",
      "We hope the complimentary waiting time helped.",
      "We prize your opinion.",
      "We’d 100% appreciate it.",
      "It takes 5 minutes to rate us.",
      "Rate your journey in 5 seconds.",
      "Our drivers start at 5. Stars or no stars, tell us honestly.",
      // From the third independent review: everyday wording near the new patterns.
      "Thank you for relying on us.",
      "You can count on us again.",
      "It was a treat to have you on board.",
      "Thank you for your kind words and kind feedback.",
      "Give us 5 minutes of your time.",
      "We treat every journey with care.",
      // From the third review's follow-up: honest wording that sits near the patterns. A wording
      // check that refuses these would send the owner back to a developer for an everyday edit.
      "If anything was not right, that is on us and we want to hear about it.",
      "If we got something wrong, it’s on us to put it right.",
      "If we got something wrong, it's on us to put it right.",
      "The pressure is on us to keep standards high.",
      "Getting you there on time is on us.",
      "Any delay on the day was on us, not you.",
      "It only takes a minute, and it is on us to earn it.",
      "Your feedback, good or bad, helps us improve.",
      "Whether you have something good or bad to say, we would like to hear it.",
      "If something positive or negative stood out, please tell us.",
      "If there was something nice about the journey, or something we could do better, let us know.",
      "We hope you had something good to eat on your holiday.",
      "Tell us something kind or something critical: both help.",
      "What kind of review you leave is up to you.",
      "Any kind of feedback helps.",
      "Thank you for your kind review last year.",
      "It was kind of you to travel with us.",
      "Give us 10 minutes and we will be outside.",
      "Give us a ring if anything was wrong.",
      "Give us a five-minute warning next time.",
      "Give us ten working days to reply.",
      "Give us a 5 minute head start.",
      "Award-winning service is our aim.",
      "Our drivers are all stars in our eyes.",
      "We hope to see you under the stars at the next concert.",
      "A credit to the team, our driver went the extra mile.",
      "Your card was credited in full.",
      "A real treat of a sunset on the coast road.",
      "We donate nothing and offer nothing for reviews.",
      "Reviews are never rewarded.",
      "Leave a testimonial if you wish.",
      "Connect the dots: your feedback shapes our service.",
      "Our driver Dot Com-ber collected you.",
      "Parking was on the house side of the road.",
      "We collected you from the house.",
      "Coffee on the way was your choice.",
      "Was the taxi on time?",
      "The journey on Tuesday went well, we hope.",
      "Rate us honestly.",
      "Score us honestly, high or low.",
      "Five minutes is all it takes.",
      "10 out of our 12 drivers are local.",
      "a quid pro quo is never offered",
      // From the third review's final confirmation: honest wording around the same patterns.
      "Give us 10 and we will be there.",
      "Give us a 10 minute head start.",
      "Leave us 5 minutes to find you.",
      "Leave it ten minutes and call again.",
      "All the best from all of us.",
      "Say something good or bad, as you see it.",
      "Thank you for your kind words.",
      "We read the kind words and the critical ones alike.",
      "Leave kind or unkind words: both are welcome.",
      "You can rely on us for your next journey.",
      "For your next transfer, count on us.",
      "Was the fare on us to quote clearly? Yes.",
      "We collected you from the house on time.",
      "We support a local charity all year round.",
      "Every review is read by the team.",
      "Our award winning drivers thank you.",
    ];
    for (const text of fine) assert.deepEqual(reviewWordingProblems(text), [], `allowed: ${text}`);
    // A huge pasted text is answered at once (only the part a field could ever hold is read), and
    // is refused for its length whatever it says.
    const started = Date.now();
    for (const huge of ["a-".repeat(30000) + " dot", ("x".repeat(60) + " ").repeat(3000) + "dot com", "is on ".repeat(10000) + "us", "give us a ".repeat(8000)]) reviewWordingProblems(huge);
    assert.ok(Date.now() - started < 1500, `huge texts are checked quickly (${Date.now() - started} ms)`);
    const tooLong = reviewEmailWordingProblems({ ...d.wording.email[1], message: `${"Thank you for travelling with us. ".repeat(80)}Please leave a 5 star review.` });
    assert.ok(tooLong.message?.some((m) => m.includes("characters or fewer")), "wording over its limit is refused for its length, wherever a bad phrase sits in it");
    // One star symbol is decoration. A star in most parts of the same email adds up to a row of them.
    assert.deepEqual(reviewEmailWordingProblems({ ...d.wording.email[1], subject: "⭐ Thank you", button: "⭐ Leave a Google Review" }), {}, "a star in two parts is still decoration");
    const starred = reviewEmailWordingProblems({ subject: "⭐ Thank you", heading: "⭐ How was it?", message: "Hi {First Name}, ⭐ thank you.", button: "⭐ Leave a Google Review", closing: "⭐ Thanks again." });
    assert.deepEqual(Object.keys(starred).sort(), ["button", "closing", "heading", "message", "subject"], "a star in every part is refused in every part");
    assert.equal(reviewStarSymbolCount("⭐ a ★ b ⭑"), 3);
    assert.ok(reviewEmailWordingProblems({ ...d.wording.email[1], subject: "" }).subject?.[0].includes("empty"));
    assert.ok(reviewEmailWordingProblems({ ...d.wording.email[1], button: "Leave a\nreview" }).button);
    assert.ok(reviewEmailWordingProblems({ ...d.wording.email[1], button: "{First Name}, leave a review" }).button, "no first name in the button");
    assert.deepEqual(reviewEmailWordingProblems({ ...d.wording.email[1], subject: "Thank you, {First Name}", heading: "{First Name}, how was it?", closing: "Thanks again, {First Name}." }), {}, "the first name works in the subject, heading and closing");
    // A first name is placed as it is: nothing in it is read as a replacement pattern.
    for (const name of ["$&", "$'", "$`", "$1", "A$$B"]) {
      assert.deepEqual(reviewMessageParagraphs("Hi {First Name}, thank you.", name), [`Hi ${name}, thank you.`], `first name ${name}`);
      assert.equal(fillReviewFirstName("Thanks, {First Name}", name), `Thanks, ${name}`);
    }
    assert.deepEqual(reviewMessageParagraphs("Hi {First Name},\n\nThank you\nfor travelling.", "Sarah"), ["Hi Sarah,", "Thank you for travelling."]);
    assert.deepEqual(reviewMessageParagraphs("Hi {First Name},", ""), ["Hi there,"]);
    assert.equal(reviewLinkUrl("https://www.example.co.uk/", "abc"), "https://www.example.co.uk/review/?t=abc");
    assert.equal(reviewLinkUrl("https://www.example.co.uk", "a b", "stop"), "https://www.example.co.uk/review/?t=a%20b&a=stop");
  });

  // --- S7 ------------------------------------------------------------------
  await ok("S7 contact matching", async () => {
    assert.equal(normalizeReviewEmail("  Sam.Smith@Example.COM "), "sam.smith@example.com");
    assert.equal(normalizeReviewEmail("not-an-email"), "");
    const samples = ["07700 900123", "+44 7700 900123", "+44 (0)7700 900123", "0044 7700 900123", "447700900123", "087 123 4567", "+353 87 123 4567", "+1 415 555 0100", "028 9602 2952", "12345", "", null];
    for (const s of samples) assert.equal(normalizeReviewPhone(s), whatsAppRecipient(s), `same rule as the WhatsApp recipient: ${s}`);
    const a = await reviewContactKeys("Sam@Example.com", "07700 900123");
    const b = await reviewContactKeys(" sam@example.com", "+44 (0)7700 900123");
    assert.deepEqual(a, b, "capitals and phone formats give the same keys");
    assert.equal(a.length, 2);
    assert.ok(a[0].startsWith("e:") && a[1].startsWith("p:"));
    assert.ok(!a.join(" ").includes("sam") && !a.join(" ").includes("7700"), "keys do not contain the email or number");
    assert.deepEqual(await reviewContactKeys("", ""), []);
    assert.notDeepEqual(await reviewContactKeys("other@example.com", ""), [a[0]]);
    for (const t of ["done", "Done!", "already done", "I've left one", "I’ve left a review", "reviewed", "Already left a review."]) assert.ok(isReviewedReply(t), t);
    for (const t of ["", "no thanks", "done with you", "what review?", "ok", "STOP", "I will do it later"]) assert.ok(!isReviewedReply(t), t);
    // Naming a review is clear on its own. A bare "done" is only read in the context of a reminder.
    for (const t of ["reviewed", "I’ve left a review", "Already left a review.", "left one"]) assert.equal(reviewedReplyKind(t), "explicit", t);
    for (const t of ["done", "Done!", "all done", "did it", "ive done it"]) assert.equal(reviewedReplyKind(t), "short", t);
    for (const t of ["", "done the payment", "review", "I left"]) assert.equal(reviewedReplyKind(t), null, t);
  });

  // --- S8 ------------------------------------------------------------------
  await ok("S8 settings input", () => {
    const previous = defaultReviewSequenceSettings();
    const now = "2027-02-01T10:00:00.000Z";
    const input = () => JSON.parse(JSON.stringify({ ...previous, stages: { 1: previous.stages[1], 2: { ...previous.stages[2], enabled: true }, 3: previous.stages[3] } }));
    const good = parseReviewSequenceSettingsInput({ ...input(), engine: "sequence", engineSince: "x", bookingNotice: { enabled: true, since: "1999-01-01T00:00:00Z" } }, previous, now);
    assert.ok(good.ok);
    if (good.ok) {
      assert.equal(good.settings.engine, "legacy", "the engine is never switched through a settings save");
      assert.equal(good.settings.stages[2].enabled, true);
      assert.equal(good.settings.bookingNotice.since, now, "the date is stamped by the server");
      assert.equal(good.settings.updatedAt, now);
      const again = parseReviewSequenceSettingsInput({ ...input(), bookingNotice: { enabled: true } }, good.settings, "2027-03-01T10:00:00.000Z");
      assert.ok(again.ok && again.settings.bookingNotice.since === now, "a later save keeps the first switch-on date");
      const offAgain = parseReviewSequenceSettingsInput({ ...input(), bookingNotice: { enabled: false } }, good.settings, "2027-03-02T10:00:00.000Z");
      assert.ok(offAgain.ok && offAgain.settings.bookingNotice.since === null);
    }
    const errorsFor = (patch: (body: Record<string, any>) => void) => {
      const body = input();
      patch(body);
      const r = parseReviewSequenceSettingsInput(body, previous, now);
      return r.ok ? [] : r.errors;
    };
    assert.ok(errorsFor((b) => (b.stages[2].delayHours = 12)).some((e) => e.includes("between 1 and 14 days")));
    assert.ok(errorsFor((b) => (b.stages[3].delayHours = 80)).some((e) => e.includes("at least a day after the first reminder")));
    assert.ok(errorsFor((b) => ((b.stages[1].delayHours = 60), (b.stages[2].delayHours = 72))).some((e) => e.includes("at least a day after the initial request")));
    assert.ok(errorsFor((b) => (b.stages[1].delayHours = 2.25)).some((e) => e.includes("half-hour")));
    assert.ok(errorsFor((b) => (b.stages[2].channel = "sms")).some((e) => e.includes("Email or WhatsApp")));
    assert.ok(errorsFor((b) => (b.sendUntil = "09:30")).some((e) => e.includes("at least an hour")));
    assert.ok(errorsFor((b) => (b.sendFrom = "9am")).some((e) => e.includes("HH:MM")));
    assert.ok(errorsFor((b) => (b.cooldownDays = 1.5)).some((e) => e.includes("cooldown")));
    assert.ok(errorsFor((b) => (b.whatsappCostGbp = 5)).some((e) => e.includes("WhatsApp cost")));
    assert.ok(errorsFor((b) => delete b.bookingNotice).some((e) => e.includes("Booking-form line")));
    // The owner's own button wording, with its single star, can be saved. A row of stars cannot.
    assert.deepEqual(errorsFor((b) => (b.wording.email[1].button = "⭐ Leave a Google Review")), []);
    assert.ok(errorsFor((b) => (b.wording.email[1].button = "⭐⭐⭐⭐⭐ Leave a Review")).some((e) => e.includes("star rating")));
    assert.ok(errorsFor((b) => (b.wording.email[3].message = "Review us for 10% off")).some((e) => e.includes("reward")));
    // A blank or missing number is an error. It is never quietly saved as zero.
    assert.ok(errorsFor((b) => delete b.cooldownDays).some((e) => e.includes("cooldown")));
    assert.ok(errorsFor((b) => (b.cooldownDays = "")).some((e) => e.includes("cooldown")));
    assert.ok(errorsFor((b) => (b.cooldownDays = null)).some((e) => e.includes("cooldown")));
    assert.ok(errorsFor((b) => delete b.stages[1].delayHours).some((e) => e.includes("between 0 and")));
    assert.ok(errorsFor((b) => (b.stages[1].delayHours = " ")).some((e) => e.includes("between 0 and")));
    assert.ok(errorsFor((b) => delete b.stages[2].delayHours).some((e) => e.includes("between 1 and 14 days")));
    assert.ok(errorsFor((b) => delete b.whatsappCostGbp).some((e) => e.includes("WhatsApp cost")));
    assert.deepEqual(errorsFor((b) => ((b.cooldownDays = "30"), (b.stages[1].delayHours = "0"), (b.whatsappCostGbp = "0.05"))), [], "numbers typed as text are accepted");
    assert.deepEqual(errorsFor(() => undefined), []);
    assert.equal(parseReviewSequenceSettingsInput(null, previous, now).ok, false);
    // The initial request by WhatsApp needs the booking-form line (or the email fallback).
    const wa = (fallback: boolean, enabled = true) => ({ stages: { ...previous.stages, 1: { ...previous.stages[1], channel: "whatsapp" as const, enabled } }, whatsappEmailFallback: fallback });
    assert.match(String(reviewInitialWhatsAppProblem(wa(false), false)), /not live/);
    assert.equal(reviewInitialWhatsAppProblem(wa(true), false), null, "with the email fallback every customer still gets the email");
    assert.equal(reviewInitialWhatsAppProblem(wa(false), true), null, "with the line live it is the owner's choice");
    assert.equal(reviewInitialWhatsAppProblem(wa(false, false), false), null, "nothing to say about a message that is switched off");
    assert.equal(reviewInitialWhatsAppProblem(previous, false), null, "the default (email) is fine");
  });

  // --- S9 ------------------------------------------------------------------
  await ok("S9 link hits", () => {
    const sent = utc("2027-01-16T09:00:00Z");
    const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    assert.equal(classifyReviewLinkHit({ via: "email", sentAtMs: sent, nowMs: sent + 3 * 60_000, userAgent: safari }), "human");
    assert.notEqual(classifyReviewLinkHit({ via: "email", sentAtMs: sent, nowMs: sent + 4_000, userAgent: safari }), "human", "an email link opened within seconds");
    assert.equal(classifyReviewLinkHit({ via: "whatsapp", sentAtMs: sent, nowMs: sent + 4_000, userAgent: safari }), "human", "a WhatsApp tap can be immediate");
    assert.notEqual(classifyReviewLinkHit({ via: "email", sentAtMs: sent, nowMs: sent + 3 * 60_000, userAgent: "" }), "human");
    assert.notEqual(classifyReviewLinkHit({ via: "email", sentAtMs: sent, nowMs: sent + 3 * 60_000, userAgent: "Mozilla/5.0 HeadlessChrome/120" }), "human");
    assert.notEqual(classifyReviewLinkHit({ via: "email", sentAtMs: sent, nowMs: sent + 3 * 60_000, userAgent: safari, network: "Proofpoint, Inc." }), "human");
    assert.equal(classifyReviewLinkHit({ via: "whatsapp", sentAtMs: sent, nowMs: sent + 3 * 60_000, userAgent: safari, network: "Microsoft Corporation" }), "human", "the network rule is for email only");
    assert.equal(classifyReviewLinkHit({ via: "email", sentAtMs: null, nowMs: sent, userAgent: safari, network: "British Telecommunications PLC" }), "human");
  });

  // --- S10 -----------------------------------------------------------------
  await ok("S10 report", () => {
    const st = (n: 1 | 2 | 3, over: Partial<ReviewStageRecord>): ReviewStageRecord => ({ stage: n, channel: n === 2 ? "whatsapp" : "email", plannedAt: "2027-01-01T00:00:00Z", dueAt: "2027-01-01T00:00:00Z", status: "scheduled", ...over });
    const seq = (id: string, over: Partial<ReviewSequenceRecord>): ReviewSequenceRecord => ({
      id, tokens: [id], createdAt: "2027-01-10T10:00:00Z", completedAt: "2027-01-10T10:00:00Z", firstName: "Sam", contactKeys: [], noticeShown: true,
      stages: { 1: st(1, {}), 2: st(2, {}), 3: st(3, {}) }, status: "active", events: [], ...over,
    });
    const sequences: ReviewSequenceRecord[] = [
      // Clicked from the WhatsApp reminder.
      seq("a", {
        stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-10T12:00:00Z", delivery: "delivered" }), 2: st(2, { status: "sent", sentVia: "whatsapp", sentAt: "2027-01-13T10:00:00Z", delivery: "read" }), 3: st(3, { status: "cancelled" }) },
        status: "ended", endedAt: "2027-01-13T10:05:00Z", endReason: "clicked", click: { at: "2027-01-13T10:05:00Z", stage: 2, via: "whatsapp" },
      }),
      // Email fallback at stage 2, then everything sent, no click.
      seq("b", {
        stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-10T12:00:00Z", delivery: "delivered" }), 2: st(2, { status: "sent", sentVia: "email", fallbackReason: "no_mobile", sentAt: "2027-01-13T10:00:00Z", delivery: "accepted" }), 3: st(3, { status: "sent", sentVia: "email", sentAt: "2027-01-17T10:00:00Z", delivery: "bounced", failedAt: "2027-01-17T10:01:00Z" }) },
        status: "ended", endedAt: "2027-01-17T10:00:00Z", endReason: "finished", suspectedHits: [{ at: "2027-01-10T12:00:03Z", stage: 1, why: "opened within seconds of sending" }],
      }),
      // WhatsApp sent but not delivered; still pending stage 3.
      seq("c", { stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-11T12:00:00Z", delivery: "delivered" }), 2: st(2, { status: "sent", sentVia: "whatsapp", sentAt: "2027-01-14T10:00:00Z", delivery: "accepted" }), 3: st(3, {}) } }),
      // Opted out after email 1 (clicked the email link first? no: just opted out).
      seq("d", { stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-12T12:00:00Z", delivery: "delivered" }), 2: st(2, { status: "cancelled" }), 3: st(3, { status: "cancelled" }) }, status: "ended", endedAt: "2027-01-12T18:00:00Z", endReason: "opted_out" }),
      // A test booking: left out of everything.
      seq("t", { isTest: true, stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-12T12:00:00Z", delivery: "delivered" }), 2: st(2, {}), 3: st(3, {}) }, click: { at: "2027-01-12T13:00:00Z", stage: 1, via: "email" } }),
      // Sent before the period: its messages are outside, its pending stage still counts as pending now.
      seq("old", { completedAt: "2026-12-20T10:00:00Z", stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2026-12-20T12:00:00Z", delivery: "delivered" }), 2: st(2, { status: "failed", failedAt: "2027-01-10T09:00:00Z" }), 3: st(3, {}) } }),
    ];
    const report = summariseReviewSequences(
      sequences,
      [{ at: "2027-01-11T10:00:00Z", reason: "cooldown" }, { at: "2027-01-12T10:00:00Z", reason: "cooldown" }, { at: "2027-01-12T11:00:00Z", reason: "not_final_journey" }, { at: "2026-12-01T10:00:00Z", reason: "test_booking" }],
      [{ at: "2027-01-12T18:00:00Z", source: "email_link" }, { at: "2027-01-13T09:00:00Z", source: "booking_form" }, { at: "2026-11-01T09:00:00Z", source: "whatsapp_stop" }],
      { fromMs: utc("2027-01-10T00:00:00Z"), toMs: utc("2027-01-20T00:00:00Z"), costGbp: 0.049 },
    );
    assert.equal(report.eligibleBookings, 4, "a, b, c, d; not the test booking or the earlier one");
    assert.equal(report.initialEmailsSent, 4);
    assert.equal(report.whatsappRemindersSent, 2);
    assert.equal(report.finalEmailsSent, 1);
    assert.equal(report.emailFallbacks, 1);
    assert.equal(report.uniqueClicks, 1);
    assert.equal(report.suspectedAutomatedHits, 1);
    assert.equal(report.pendingNow, 2, "c stage 3 and the earlier booking's stage 3 (not the test booking's two)");
    assert.deepEqual(report.stopped.map((s) => [s.reason, s.count]), [["clicked", 1], ["opted_out", 1]].sort(), "finished is not a cancellation");
    // Messages that were waiting and were cancelled: a's final email and d's two reminders, counted
    // when their sequences stopped. (The test booking's and anything outside the period are not.)
    assert.equal(report.cancelledMessages, 3);
    // A stage switched off while its sequence carries on has its own cancelled time.
    const stageOff = summariseReviewSequences(
      [seq("e", { stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-11T12:00:00Z" }), 2: st(2, { status: "cancelled", cancelledAt: "2027-01-12T09:00:00Z", skipReason: "stage_off" }), 3: st(3, {}) } })],
      [],
      [],
      { fromMs: utc("2027-01-10T00:00:00Z"), toMs: utc("2027-01-20T00:00:00Z"), costGbp: 0.049 },
    );
    assert.deepEqual([stageOff.cancelledMessages, stageOff.pendingNow], [1, 1]);
    assert.deepEqual(report.optOuts, { total: 2, bySource: { email_link: 1, booking_form: 1 } });
    assert.deepEqual(report.deliveryFailures, { permanent: 1, temporary: 1 });
    assert.deepEqual(report.whatsapp, { sent: 2, delivered: 1, costGbp: 0.049, spendGbp: 0.05, costPerClickGbp: 0.05 }, "spend counts delivered messages only");
    assert.equal(report.costPerClickOverallGbp, 0.05);
    const wa = report.rows.find((r) => r.stage === 2 && r.via === "whatsapp")!;
    assert.deepEqual([wa.sent, wa.delivered, wa.read, wa.clicks], [2, 1, 1, 1]);
    const fb = report.rows.find((r) => r.fallback)!;
    assert.deepEqual([fb.stage, fb.via, fb.sent, fb.clicks], [2, "email", 1, 0]);
    assert.deepEqual(report.notStarted.map((n) => [n.reason, n.count]), [["cooldown", 2], ["not_final_journey", 1]]);
    // Nothing in the report is called a review: clicks are clicks.
    assert.ok(!Object.keys(report).some((k) => /review(s)?$/i.test(k) && k !== "eligibleBookings"), "no field presents clicks as reviews");
    const empty = summariseReviewSequences([], [], [], { fromMs: 0, toMs: 1, costGbp: 0.049 });
    assert.equal(empty.costPerClickOverallGbp, null);
    assert.equal(empty.whatsapp.costPerClickGbp, null);
    // Three delivered reminders (£0.147) and two clicks: £0.07 a click, worked out from the exact spend
    // (the rounded spend, £0.15, would give £0.08).
    const reminded = (id: string, clicked: boolean): ReviewSequenceRecord =>
      seq(id, {
        stages: { 1: st(1, { status: "sent", sentVia: "email", sentAt: "2027-01-10T12:00:00Z", delivery: "delivered" }), 2: st(2, { status: "sent", sentVia: "whatsapp", sentAt: "2027-01-13T10:00:00Z", delivery: "delivered" }), 3: st(3, { status: "cancelled" }) },
        status: "ended", endedAt: "2027-01-13T11:00:00Z", endReason: clicked ? "clicked" : "owner_cancelled",
        ...(clicked ? { click: { at: "2027-01-13T10:30:00Z", stage: 2, via: "whatsapp" } } : {}),
      });
    const pennies = summariseReviewSequences([reminded("p1", true), reminded("p2", true), reminded("p3", false)], [], [], { fromMs: utc("2027-01-10T00:00:00Z"), toMs: utc("2027-01-20T00:00:00Z"), costGbp: 0.049 });
    assert.deepEqual([pennies.whatsapp.spendGbp, pennies.whatsapp.costPerClickGbp, pennies.costPerClickOverallGbp], [0.15, 0.07, 0.07]);
  });

  console.log(`All review sequence rule checks passed (${passed}).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
