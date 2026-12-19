/**
 * Google review sequence (owner brief, 19 Dec 2026): rules shared by the Worker, the Owner
 * Dashboard and the checks. Pure functions only: no storage, no network, no clock of their own.
 *
 * One sequence per booking, after its final journey: up to three requests (initial request, first
 * reminder, final reminder), one channel per stage, sent only inside the owner's UK sending hours.
 * Everything defaults to today's behaviour: `engine: "legacy"` keeps the existing single request,
 * and both reminders are off until the owner switches them on.
 *
 * Rules that live in code and must not be weakened:
 *  - every eligible customer is treated the same. Nothing here looks at how a journey went;
 *  - no reward is offered and no star rating is asked for (reviewWordingProblems). One star
 *    symbol on its own is decoration (the owner's own button wording has one); rows of stars and
 *    any "5 star" wording are refused;
 *  - a tracked click is a click. It is never counted or shown as a review.
 */
import { parseLondonLocalDateTime, todayLondonDate, nowLondonTime, wallClockMinutes } from "./uk-time";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ReviewChannel = "email" | "whatsapp";
export type ReviewStageNo = 1 | 2 | 3;
export const REVIEW_STAGE_NUMBERS: readonly ReviewStageNo[] = [1, 2, 3];
export const REVIEW_STAGE_LABELS: Record<ReviewStageNo, string> = {
  1: "Initial request",
  2: "First reminder",
  3: "Final reminder",
};

export type ReviewStageSettings = {
  enabled: boolean;
  channel: ReviewChannel;
  /** Hours after the final journey is completed. */
  delayHours: number;
};

export type ReviewEmailWording = {
  subject: string;
  heading: string;
  /** Paragraphs separated by a blank line. `{First Name}` is the only placeholder. */
  message: string;
  button: string;
  closing: string;
};

export type ReviewSequenceSettings = {
  /** "legacy" = today's single request (default). "sequence" = the staged sequence. */
  engine: "legacy" | "sequence";
  /** When `engine` last changed. Journeys completed before it stay with the other sender. */
  engineSince: string | null;
  stages: Record<ReviewStageNo, ReviewStageSettings>;
  /** A WhatsApp stage that cannot go by WhatsApp goes by email instead, where permitted. */
  whatsappEmailFallback: boolean;
  /** No new sequence for the same customer within this many days of their last one. 0 = off. */
  cooldownDays: number;
  /** UK local sending hours, "HH:mm". Messages due outside them wait for the next start. */
  sendFrom: string;
  sendUntil: string;
  /** Cost of one delivered WhatsApp reminder, in pounds. Used for the spend estimate only. */
  whatsappCostGbp: number;
  /**
   * The opt-out line on the website booking forms (owner chose the "soft opt-in", 19 Dec 2026),
   * with its privacy policy paragraph. Reminders only go to customers who were shown the line.
   */
  bookingNotice: { enabled: boolean; since: string | null };
  wording: { email: Record<ReviewStageNo, ReviewEmailWording> };
  updatedAt: string | null;
};

/** Sequence settings joined with the existing Post-journey switches they share. */
export type EffectiveReviewSettings = ReviewSequenceSettings & {
  /** Existing master switch (Post-journey requests → Google review requests). */
  masterEnabled: boolean;
  /** Saved Google "write a review" link. Empty = not configured. */
  reviewUrl: string;
};

export const REVIEW_SEQUENCE_SETTINGS_KEY = "review:sequence:settings";
/**
 * Two dates today's single-request sender goes by. Each has a storage key of its own, apart from
 * the settings record, so that saving settings (which rewrites that record whole) can never
 * remove one. Each holds one ISO date.
 *
 * "Store used": set the first time the stop list can have something in it to honour (the owner's
 * do-not-send list gets an entry, the booking-form line is switched on, or the sequence is). From
 * then on today's sender asks the store about each customer before it sends. Never cleared.
 *
 * "Not before": set when review automation is stopped, or switched off or on, from the Google
 * reviews screen. Today's sender never asks a journey completed before it, so a stop really
 * cancels what was waiting and switching back on brings no catch-up. Only ever moves forward.
 */
export const REVIEW_STORE_USED_KEY = "review:sequence:store-used";
export const REVIEW_NOT_BEFORE_KEY = "review:sequence:not-before";

export const REVIEW_LIMITS = {
  stage1MaxHours: 72,
  stage2MinHours: 24,
  stage2MaxHours: 14 * 24,
  stage3MinHours: 48,
  stage3MaxHours: 30 * 24,
  /** Each reminder is at least this long after the stage before it. */
  minGapBetweenStagesHours: 24,
  cooldownMaxDays: 730,
  subjectMax: 120,
  headingMax: 60,
  messageMax: 1200,
  buttonMax: 40,
  closingMax: 220,
} as const;

/** The owner's wording from the brief (19 Dec 2026). The star on the button is left off on purpose. */
export function defaultReviewWording(): ReviewSequenceSettings["wording"] {
  return {
    email: {
      1: {
        subject: "Thank you for travelling with My Airport Taxi NI 💚",
        heading: "How was your journey?",
        message: [
          "Hi {First Name},",
          "Thank you for choosing My Airport Taxi NI. We hope you enjoyed your journey and everything went smoothly.",
          "As a small local business, your feedback means a great deal to us and helps other customers book with confidence.",
          "If you have a spare minute, we’d really appreciate an honest Google review.",
        ].join("\n\n"),
        button: "Leave a Google Review",
        closing: "Thank you again for supporting a local business.",
      },
      // Used when the first reminder goes by email (the WhatsApp fallback, or the owner's choice).
      2: {
        subject: "Thank you again from My Airport Taxi NI",
        heading: "How was your journey?",
        message: [
          "Hi {First Name},",
          "Thank you again for travelling with My Airport Taxi NI.",
          "If you have a spare minute, we’d really appreciate an honest Google review. As a small local business, every review makes a difference.",
        ].join("\n\n"),
        button: "Leave a Google Review",
        closing: "If you’ve already left one, thank you!",
      },
      3: {
        subject: "A little favour from My Airport Taxi NI",
        heading: "A little favour",
        message: [
          "Hi {First Name},",
          "Just a final little reminder from us.",
          "If you haven’t already had the opportunity, we’d really appreciate your feedback about your recent journey.",
          "Your review helps us improve our service and supports a small, independent Northern Ireland business.",
        ].join("\n\n"),
        button: "Leave a Google Review",
        closing: "If you’ve already left a review, thank you so much. We really appreciate your support.",
      },
    },
  };
}

export function defaultReviewSequenceSettings(): ReviewSequenceSettings {
  return {
    engine: "legacy",
    engineSince: null,
    stages: {
      1: { enabled: true, channel: "email", delayHours: 2 },
      2: { enabled: false, channel: "whatsapp", delayHours: 72 },
      3: { enabled: false, channel: "email", delayHours: 168 },
    },
    whatsappEmailFallback: true,
    cooldownDays: 90,
    sendFrom: "09:00",
    sendUntil: "20:00",
    whatsappCostGbp: 0.049,
    bookingNotice: { enabled: false, since: null },
    wording: defaultReviewWording(),
    updatedAt: null,
  };
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function hhmm(value: unknown, fallback: string): string {
  const text = String(value ?? "").trim();
  const m = text.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallback;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** A number, or a numeric string. A blank or missing value is NaN, never 0. */
function numberOf(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !value.trim()) return NaN;
  return Number(value.trim());
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = numberOf(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function channelOf(value: unknown, fallback: ReviewChannel): ReviewChannel {
  return value === "email" || value === "whatsapp" ? value : fallback;
}

function wordingOf(raw: unknown, fallback: ReviewEmailWording): ReviewEmailWording {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown, d: string, max: number) => {
    const s = typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() : "";
    return s ? s.slice(0, max) : d;
  };
  return {
    subject: text(body.subject, fallback.subject, REVIEW_LIMITS.subjectMax),
    heading: text(body.heading, fallback.heading, REVIEW_LIMITS.headingMax),
    message: text(body.message, fallback.message, REVIEW_LIMITS.messageMax),
    button: text(body.button, fallback.button, REVIEW_LIMITS.buttonMax),
    closing: text(body.closing, fallback.closing, REVIEW_LIMITS.closingMax),
  };
}

/**
 * Read stored settings. Anything missing or damaged falls back to the safe default (legacy
 * engine, reminders off), so a bad record can never switch the sequence on.
 */
export function normalizeReviewSequenceSettings(raw: unknown): ReviewSequenceSettings {
  const d = defaultReviewSequenceSettings();
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const stagesRaw = body.stages && typeof body.stages === "object" ? (body.stages as Record<string, unknown>) : {};
  const stage = (n: ReviewStageNo): ReviewStageSettings => {
    const s = stagesRaw[String(n)] && typeof stagesRaw[String(n)] === "object" ? (stagesRaw[String(n)] as Record<string, unknown>) : {};
    const def = d.stages[n];
    const [min, max] =
      n === 1 ? [0, REVIEW_LIMITS.stage1MaxHours] : n === 2 ? [REVIEW_LIMITS.stage2MinHours, REVIEW_LIMITS.stage2MaxHours] : [REVIEW_LIMITS.stage3MinHours, REVIEW_LIMITS.stage3MaxHours];
    return {
      // Stage 1 is on unless explicitly off (it is today's request). Reminders are off unless explicitly on.
      enabled: n === 1 ? s.enabled !== false : s.enabled === true,
      channel: channelOf(s.channel, def.channel),
      delayHours: clampNumber(s.delayHours, min, max, def.delayHours),
    };
  };
  const notice = body.bookingNotice && typeof body.bookingNotice === "object" ? (body.bookingNotice as Record<string, unknown>) : {};
  const wordingRaw = body.wording && typeof body.wording === "object" ? ((body.wording as Record<string, unknown>).email as Record<string, unknown> | undefined) : undefined;
  const from = hhmm(body.sendFrom, d.sendFrom);
  const until = hhmm(body.sendUntil, d.sendUntil);
  const hoursOk = (wallClockMinutes(until) ?? 0) - (wallClockMinutes(from) ?? 0) >= 60;
  return {
    engine: body.engine === "sequence" ? "sequence" : "legacy",
    engineSince: isoOrNull(body.engineSince),
    stages: { 1: stage(1), 2: stage(2), 3: stage(3) },
    whatsappEmailFallback: body.whatsappEmailFallback !== false,
    cooldownDays: Math.round(clampNumber(body.cooldownDays, 0, REVIEW_LIMITS.cooldownMaxDays, d.cooldownDays)),
    sendFrom: hoursOk ? from : d.sendFrom,
    sendUntil: hoursOk ? until : d.sendUntil,
    whatsappCostGbp: Math.round(clampNumber(body.whatsappCostGbp, 0, 1, d.whatsappCostGbp) * 10000) / 10000,
    bookingNotice: { enabled: notice.enabled === true, since: notice.enabled === true ? isoOrNull(notice.since) : null },
    wording: {
      email: {
        1: wordingOf(wordingRaw?.["1"], d.wording.email[1]),
        2: wordingOf(wordingRaw?.["2"], d.wording.email[2]),
        3: wordingOf(wordingRaw?.["3"], d.wording.email[3]),
      },
    },
    updatedAt: isoOrNull(body.updatedAt),
  };
}

// ---------------------------------------------------------------------------
// Wording check (Google review policy: no star rating asked for, no reward offered)
// ---------------------------------------------------------------------------

/** Star symbols. One on its own is decoration; two or more read as a rating. */
const STAR_SYMBOLS = /[\u2B50\u2B51\u2B52\u2605\u2606\u22C6\u2729\u272A-\u2730\u{1F31F}\u{1F320}]/gu;

/** How many star symbols a piece of wording holds. */
export function reviewStarSymbolCount(text: string): number {
  return (String(text ?? "").match(STAR_SYMBOLS) ?? []).length;
}

const STAR_PATTERNS: RegExp[] = [
  // "5*", "5 ⭐", "five (5) ★"
  /\b(5|five)[\s()\-\u2010-\u2015]*(?:(?:5|five)[\s()\-\u2010-\u2015]*)?(\*|[\u2B50\u2B51\u2B52\u2605\u2606\u22C6\u{1F31F}])/iu,
  // "5 stars", "five-star", "five  stars", "five (5) stars", "5 gold stars"
  /\b(5|five)[\s()\-\u2010-\u2015]*(?:(?:5|five)[\s()\-\u2010-\u2015]*)?(?:[a-z]+\s+){0,2}stars?\b/i,
  // rows of asterisks
  /(?:\*\s*){2,}/,
  /\b5\s*\/\s*5\b/,
  /\b10\s*\/\s*10\b/,
  /\b(5|five|10|ten)\s+out\s+of\s+(5|five|10|ten)\b/i,
  /\b(top|full|high(est)?|perfect|maximum)\s+(marks|rating|score|stars?)\b/i,
  // "a 5 rating", "a rating of 5", "rate us 5"
  /\b(5|five)[\s-]*(rating|score|marks?)\b/i,
  /\b(rating|score|mark)\s+of\s+(5|five|10|ten)\b/i,
  /\b(rate|score|mark)\s+(us|me|it|(?:your|our|the|this)\s+[a-z]+)\s+(?:a\s+|as\s+)?(5|five|10|ten)\b(?!\s*(?:minutes?|mins?|seconds?|secs?|hours?|days?))/i,
  // "give us five!", "award us five", "leave us 10 on Google". Not "give us ten working days",
  // "give us 10 and we will be there": the number must end the phrase or be followed by rating words.
  /\b(give|award|leave)\s+(us|me|it)\s+(5|five|10|ten)\b(?=[ \t]*(?:$|[\r\n.!?,;:)\u2019'"]|(?:out|stars?|rating|score|marks?|on\s+google|please|if|when)\b))/i,
  // "give us a 10 for our service", "give our driver a 5": with "a" it is a score, unless a length
  // of time follows ("give us a five-minute warning", "give us a 5 minute head start").
  /\b(give|award|leave)\s+(us|me|it|(?:our|your|the|this)\s+[a-z]+)\s+a\s+(5|five|10|ten)\b(?![\s-]*(?:minutes?|mins?|seconds?|secs?|hours?|days?|weeks?|working|o(?:'|\u2019)?clock|per\s?cent|%))/i,
  // "all the stars", "as many stars as you can"
  /\ball\s+(?:of\s+)?(?:the|those|five|5)\s+stars\b|\bas\s+many\s+stars\b|\bevery\s+(?:one\s+of\s+(?:the|those)\s+stars|star\s+you\s+can)\b/i,
  // asking for a particular kind of review
  /\b(positive|good|great|glowing|favourable|favorable|excellent|perfect|amazing|fantastic|brilliant|wonderful|outstanding|superb|rave|stellar|nice|lovely|five[\s-]*star|5[\s-]*star)\s+(google\s+)?(review|rating|feedback|testimonial)s?\b/i,
  // "a kind review" asks for one. "Thank you for your kind review" does not.
  /\b(?:(?:a|an|some|any)\s+(?:[a-z]+\s+)?|(?:leave|write|give|post|share)\s+(?:us\s+|me\s+)?)(kind|generous)\s+(google\s+)?(review|rating|testimonial)s?\b|\b(kind|generous)\s+(google\s+)?(reviews|ratings|testimonials)\s*,?\s*please\b/i,
  // "say something nice about us", "mention something positive", "something nice on Google",
  // "leave a few kind words", "put in a good word". Not "something good or bad to say", "tell us
  // something kind or something critical", "something nice about the journey", "your kind words".
  /\b(say|write|post|leave|share|put|mention|add|love|appreciate)\s+something\s+(nice|good|positive|lovely|kind)\b(?!\s+or\b)/i,
  /\btell\s+(everyone|people|others|your\s+friends|google)\s+something\s+(nice|good|positive|lovely|kind)\b(?!\s+or\b)/i,
  /\bsomething\s+(nice|good|positive|lovely|kind)\s+(on\s+google|about\s+(?:us|our\s+[a-z]+|your\s+driver|the\s+driver))\b/i,
  /\b(say|write|post|leave|share|put)\s+(?:(?:some|a\s+few|a\s+couple\s+of)\s+)?(nice|kind|good|positive|lovely)\s+(things?|words?)\b(?!\s+or\b)/i,
  /\b(nice|kind|good|positive|lovely)\s+words?\s+on\s+google\b|\bput\s+in\s+a\s+good\s+word\b|\ba\s+good\s+word\s+(?:in\s+)?for\s+us\b/i,
];

const GIVING = "(?:donat[a-z]*|charit(?:y|ies|able))";
const FOR_A_REVIEW = "(?:(?:each|every|per)\\s+(?:google\\s+)?review|(?:if|when|once|after)\\s+you\\s+(?:leave\\s+(?:us\\s+)?a\\s+)?review|review\\s+and\\b|as\\s+(?:a\\s+)?thanks?\\b|in\\s+your\\s+name)";

const REWARD_PATTERNS: RegExp[] = [
  /\b(discount(s|ed)?|vouchers?|coupons?|cash[\s-]?back|money[\s-]back|gift\s?cards?|gifts?|prizes?|prize draw|raffle|rewards?|incentives?|loyalty points?|give-?aways?|freebies?|bonus)\b/i,
  /\b\d+\s?(%|percent|per\s?cent)\s?(off|discount|back)\b/i,
  /\bsave\s+(£|\d|up\s+to|money)/i,
  /\bhalf[\s-]price\b/i,
  /\b(reduced|cheaper|lower)\s+(fares?|prices?|rates?)\b/i,
  /\b(money|pounds?|£\s?\d+) off\b/i,
  /£\s?\d/,
  /\bfree\b/i,
  // "Complimentary waiting time" describes the service. A complimentary ride or upgrade is a reward.
  /\bcomplimentary\s+(rides?|journeys?|trips?|transfers?|taxis?|fares?|upgrades?|drinks?|gifts?|vouchers?)\b/i,
  /\bwin(s|ning)?\b/i,
  /\bin (return|exchange) for\b/i,
  /\b(enter(ed)?|entry) (in|into|to) (a|the|our) (draw|competition)\b/i,
  /\b(prize|monthly|weekly)\s+(competition|draw)\b/i,
  /\bcompetition\s+(to\s+win|entry|entries|prize|winners?)\b/i,
  // "your next journey is on us", "on the house", "a little treat", "credit towards", "a tenner off", a donation per review
  // A named thing that is "on us" is a reward. "That is on us", "the pressure is on us", "it's on us
  // to put it right" are about responsibility and are fine, as is "the house side of the road".
  /\b(journey|ride|trip|transfer|taxi|booking|fare|drinks?|coffee|tea|cuppa|pint|lunch|dinner|meal|treat|next\s+one|this\s+one|next\s+time)(?:\s+(?:is|are|will\s+be)|(?:'|\u2019)s)?\s+on\s+us\b(?!\s+to\b)|\bon\s+us\s+next\s+time\b|\bon\s+the\s+house\b(?!\s+side\b)/i,
  /\b(little|small)\s+treat\b|\btreat\s+(for\s+you|for\s+your|yourself|waiting)\b/i,
  /\bcredit\s+(towards?|off|on\s+your)\b/i,
  /\b(tenner|fiver)\b|\b(?:\d+|a\s+few|a\s+couple\s+of|two|three|five|ten|twenty)\s+quid\b|\bquid\s+(?:or\s+two\s+)?(off|back)\b/i,
  // A donation tied to a review is a reward ("for every review", "if you review us", "leave a
  // review and we donate", "in your name"). "We donate nothing for reviews" is not.
  new RegExp(`\\b${GIVING}\\b[^.!?\\n]{0,80}\\b${FOR_A_REVIEW}|\\b${FOR_A_REVIEW}[^.!?\\n]{0,80}\\b${GIVING}\\b`, "i"),
];

/**
 * Everyday wording that offers nothing ("feel free", "a free minute", "stress-free", "you're free
 * to", "win your trust", "a gift to us", "we prize your opinion"). Taken out before the reward
 * check. No lookbehind anywhere in this file: older Safari cannot parse it.
 */
const HARMLESS_REWARD_WORDS = new RegExp(
  [
    "\\bfeel free\\b",
    "\\bfree (minute|moment|second|time)\\b",
    "\\b(?!cost|charge|fee|fare|price|payment)[a-z]+[-\\u2010-\\u2015]free\\b",
    "\\b(you(?:'|\\u2019)re|you are|i(?:'|\\u2019)m|i am|we(?:'|\\u2019)re|we are) free\\b",
    "\\bfree to (share|leave|say|tell|write|give|do|contact|call|reply|get in touch)\\b",
    "\\bwin(ning|s)? (your|our|their|back|over|you over)\\b",
    "\\bwin-win\\b",
    "\\baward[-\\s\\u2010-\\u2015]winning\\b",
    "\\bgift to (us|me)\\b",
    "\\b(we|i) (really |truly |highly |greatly )?prize\\b",
  ].join("|"),
  "gi",
);

const LINK_PATTERN =
  /https?:\/\/|\bwww\.|\b[a-z0-9-]+\s+dot\s+(com|co\s+uk|co\s*\.\s*uk|net|org|ie|uk)\b(?![-\w])|\b[a-z0-9-]+\.(com|co\.uk|org\.uk|org|net|io|ie|ly|app|link|gl|info|biz|eu|page|site|online|shop|me|uk|tv|cc|ai|dev|xyz|club|live|store|blog|tech|taxi|cab|reviews?)\b|\b[a-z0-9-]+\.[a-z]{2,}\/\S/i;

const STAR_PROBLEM = "Ask for an honest review, never a star rating or a positive review.";

/**
 * The longest stretch of wording the pattern checks read. Every field's own limit is well under
 * it, and anything longer is refused for its length, so nothing that can be saved goes unread;
 * it only keeps a huge pasted text from taking seconds to check.
 */
const WORDING_SCAN_MAX = 2000;

/** Reasons this wording may not be saved. Empty = fine. */
export function reviewWordingProblems(text: string): string[] {
  const problems: string[] = [];
  const value = String(text ?? "");
  const scanned = value.slice(0, WORDING_SCAN_MAX);
  if (reviewStarSymbolCount(value) > 1 || STAR_PATTERNS.some((p) => p.test(scanned))) {
    problems.push(STAR_PROBLEM);
  }
  const withoutHarmless = scanned.replace(HARMLESS_REWARD_WORDS, " ");
  if (REWARD_PATTERNS.some((p) => p.test(withoutHarmless))) {
    problems.push("A review request cannot offer a discount, prize or any other reward.");
  }
  if (LINK_PATTERN.test(scanned)) {
    problems.push("Leave web links out of the wording. The review button is the only link.");
  }
  const placeholders = value.match(/\{[^{}]*\}/g) ?? [];
  if (placeholders.some((p) => p !== "{First Name}")) {
    problems.push("{First Name} is the only placeholder that can be used.");
  }
  if (/[{}]/.test(value.replace(/\{First Name\}/g, ""))) {
    problems.push("Remove the stray { or } character.");
  }
  return [...new Set(problems)];
}

/** Every problem in one stage's email wording, keyed by field. */
export function reviewEmailWordingProblems(w: ReviewEmailWording): Partial<Record<keyof ReviewEmailWording, string[]>> {
  const out: Partial<Record<keyof ReviewEmailWording, string[]>> = {};
  const limits: Record<keyof ReviewEmailWording, number> = {
    subject: REVIEW_LIMITS.subjectMax,
    heading: REVIEW_LIMITS.headingMax,
    message: REVIEW_LIMITS.messageMax,
    button: REVIEW_LIMITS.buttonMax,
    closing: REVIEW_LIMITS.closingMax,
  };
  for (const field of Object.keys(limits) as Array<keyof ReviewEmailWording>) {
    const value = String(w[field] ?? "").trim();
    const problems = reviewWordingProblems(value);
    if (!value) problems.unshift("This cannot be empty.");
    if (value.length > limits[field]) problems.push(`Keep this to ${limits[field]} characters or fewer.`);
    if (field !== "message" && /\n/.test(value)) problems.push("Keep this on one line.");
    if (field === "button" && value.includes("{First Name}")) problems.push("Keep the first name out of the button.");
    if (problems.length) out[field] = problems;
  }
  // One star symbol is decoration. A star in most parts of the same email adds up to a row of them.
  const fields = Object.keys(limits) as Array<keyof ReviewEmailWording>;
  if (fields.reduce((total, field) => total + reviewStarSymbolCount(String(w[field] ?? "")), 0) > 2) {
    for (const field of fields) {
      if (reviewStarSymbolCount(String(w[field] ?? "")) > 0 && !(out[field] ?? []).includes(STAR_PROBLEM)) out[field] = [...(out[field] ?? []), STAR_PROBLEM];
    }
  }
  return out;
}

export type ReviewSettingsInputResult =
  | { ok: true; settings: ReviewSequenceSettings }
  | { ok: false; errors: string[] };

/**
 * Validate what the dashboard sends. Unlike normalizeReviewSequenceSettings this refuses bad
 * input instead of repairing it, so the owner sees why a change was not saved. `engine`,
 * `engineSince`, `bookingNotice.since` and `updatedAt` are stamped by the server, never trusted.
 */
export function parseReviewSequenceSettingsInput(raw: unknown, previous: ReviewSequenceSettings, nowIso: string): ReviewSettingsInputResult {
  const errors: string[] = [];
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!body) return { ok: false, errors: ["Review settings are missing."] };
  const stagesRaw = body.stages && typeof body.stages === "object" ? (body.stages as Record<string, unknown>) : null;
  if (!stagesRaw) errors.push("The three stages are missing.");
  const stages = {} as Record<ReviewStageNo, ReviewStageSettings>;
  for (const n of REVIEW_STAGE_NUMBERS) {
    const s = stagesRaw?.[String(n)] && typeof stagesRaw[String(n)] === "object" ? (stagesRaw[String(n)] as Record<string, unknown>) : {};
    const label = REVIEW_STAGE_LABELS[n];
    if (typeof s.enabled !== "boolean") errors.push(`${label}: choose on or off.`);
    if (s.channel !== "email" && s.channel !== "whatsapp") errors.push(`${label}: choose Email or WhatsApp.`);
    const hours = numberOf(s.delayHours);
    const [min, max] =
      n === 1 ? [0, REVIEW_LIMITS.stage1MaxHours] : n === 2 ? [REVIEW_LIMITS.stage2MinHours, REVIEW_LIMITS.stage2MaxHours] : [REVIEW_LIMITS.stage3MinHours, REVIEW_LIMITS.stage3MaxHours];
    if (!Number.isFinite(hours) || hours < min || hours > max) {
      errors.push(
        n === 1
          ? `${label}: the delay must be between 0 and ${max} hours.`
          : `${label}: the delay must be between ${min / 24} and ${max / 24} days.`,
      );
    } else if (n === 1 ? Math.abs(hours * 2 - Math.round(hours * 2)) > 1e-9 : !Number.isInteger(hours)) {
      errors.push(n === 1 ? `${label}: use half-hour steps.` : `${label}: use whole hours.`);
    }
    stages[n] = { enabled: s.enabled === true, channel: channelOf(s.channel, previous.stages[n].channel), delayHours: Number.isFinite(hours) ? hours : previous.stages[n].delayHours };
  }
  if (!errors.length) {
    const gap = REVIEW_LIMITS.minGapBetweenStagesHours;
    if (stages[2].delayHours < stages[1].delayHours + gap) errors.push("The first reminder must be at least a day after the initial request.");
    if (stages[3].delayHours < stages[2].delayHours + gap) errors.push("The final reminder must be at least a day after the first reminder.");
  }
  if (typeof body.whatsappEmailFallback !== "boolean") errors.push("Email fallback: choose on or off.");
  const cooldown = numberOf(body.cooldownDays);
  if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > REVIEW_LIMITS.cooldownMaxDays) {
    errors.push(`The repeat-customer cooldown must be between 0 and ${REVIEW_LIMITS.cooldownMaxDays} days.`);
  }
  const from = hhmm(body.sendFrom, "");
  const until = hhmm(body.sendUntil, "");
  if (!from || !until) errors.push("Enter the sending hours as HH:MM, for example 09:00 and 20:00.");
  else if ((wallClockMinutes(until) ?? 0) - (wallClockMinutes(from) ?? 0) < 60) errors.push("The latest sending time must be at least an hour after the earliest.");
  const cost = numberOf(body.whatsappCostGbp);
  if (!Number.isFinite(cost) || cost < 0 || cost > 1) errors.push("The WhatsApp cost per message must be between £0 and £1.");
  const notice = body.bookingNotice && typeof body.bookingNotice === "object" ? (body.bookingNotice as Record<string, unknown>) : null;
  if (!notice || typeof notice.enabled !== "boolean") errors.push("Booking-form line: choose on or off.");

  const wordingRaw = body.wording && typeof body.wording === "object" ? ((body.wording as Record<string, unknown>).email as Record<string, unknown> | undefined) : undefined;
  const wording = { email: {} as Record<ReviewStageNo, ReviewEmailWording> };
  for (const n of REVIEW_STAGE_NUMBERS) {
    const w = wordingRaw?.[String(n)];
    if (w === undefined) {
      wording.email[n] = previous.wording.email[n];
      continue;
    }
    const b = w && typeof w === "object" ? (w as Record<string, unknown>) : {};
    const candidate: ReviewEmailWording = {
      subject: String(b.subject ?? "").replace(/\r\n?/g, "\n").trim(),
      heading: String(b.heading ?? "").replace(/\r\n?/g, "\n").trim(),
      message: String(b.message ?? "").replace(/\r\n?/g, "\n").trim(),
      button: String(b.button ?? "").replace(/\r\n?/g, "\n").trim(),
      closing: String(b.closing ?? "").replace(/\r\n?/g, "\n").trim(),
    };
    const problems = reviewEmailWordingProblems(candidate);
    for (const [field, list] of Object.entries(problems)) {
      for (const p of list ?? []) errors.push(`${REVIEW_STAGE_LABELS[n]} email, ${field}: ${p}`);
    }
    wording.email[n] = candidate;
  }

  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  const noticeOn = notice!.enabled === true;
  return {
    ok: true,
    settings: {
      // The engine switch has its own action (it cancels or hands over pending work).
      engine: previous.engine,
      engineSince: previous.engineSince,
      stages,
      whatsappEmailFallback: body.whatsappEmailFallback === true,
      cooldownDays: cooldown,
      sendFrom: from,
      sendUntil: until,
      whatsappCostGbp: Math.round(cost * 10000) / 10000,
      bookingNotice: {
        enabled: noticeOn,
        // Kept from the first switch-on, so a save that leaves it on does not move the date.
        since: noticeOn ? (previous.bookingNotice.enabled && previous.bookingNotice.since ? previous.bookingNotice.since : nowIso) : null,
      },
      wording,
      updatedAt: nowIso,
    },
  };
}

/**
 * The initial request can only go by WhatsApp to a customer who was shown the review line on the
 * booking form. While that line is not live nobody has been, so with the email fallback off every
 * completed journey would get nothing at all. That combination is refused. null = fine.
 */
export function reviewInitialWhatsAppProblem(settings: Pick<ReviewSequenceSettings, "stages" | "whatsappEmailFallback">, noticeLive: boolean): string | null {
  if (!settings.stages[1].enabled || settings.stages[1].channel !== "whatsapp" || settings.whatsappEmailFallback || noticeLive) return null;
  return "Initial request: WhatsApp can only be used for customers who were shown the review line on the booking form, and that line is not live. Choose Email, or switch on “Email if WhatsApp can’t be used”.";
}

// ---------------------------------------------------------------------------
// Sending hours (UK local time, clock changes handled by the date library)
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** True when `ms` falls inside the sending hours, to the minute (09:00 to 20:00 includes 20:00). */
export function withinSendingHours(ms: number, sendFrom: string, sendUntil: string): boolean {
  const now = wallClockMinutes(nowLondonTime(new Date(ms)));
  const from = wallClockMinutes(sendFrom);
  const until = wallClockMinutes(sendUntil);
  if (now === null || from === null || until === null) return false;
  return now >= from && now <= until;
}

/**
 * The first moment at or after `ms` that is inside the sending hours. A time before the start
 * waits for today's start, a time after the end waits for tomorrow's start.
 */
export function nextSendTime(ms: number, sendFrom: string, sendUntil: string): number {
  if (withinSendingHours(ms, sendFrom, sendUntil)) return ms;
  const from = wallClockMinutes(sendFrom);
  const now = wallClockMinutes(nowLondonTime(new Date(ms)));
  let date = todayLondonDate(new Date(ms));
  if (from !== null && now !== null && now > from) {
    // After today's hours: tomorrow, counted on the UK calendar (noon avoids clock-change edges).
    date = new Date(Date.parse(`${date}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  }
  const start = parseLondonLocalDateTime(date, sendFrom);
  // Never earlier than asked, even if the date library disagrees.
  return start ? Math.max(start.getTime(), ms) : ms;
}

// ---------------------------------------------------------------------------
// Sequence records
// ---------------------------------------------------------------------------

export type ReviewStageStatus =
  /** Waiting for its time. */
  | "scheduled"
  /** Handed to the email or WhatsApp service; outcome not saved yet. Never sent twice. */
  | "claimed"
  | "sent"
  | "failed"
  | "skipped"
  | "cancelled"
  /** Never scheduled: the stage was off, or the customer was not shown the booking-form line. */
  | "off";

export type ReviewStageSkipReason =
  | "stage_off"
  | "no_notice"
  | "overdue"
  | "no_email"
  | "no_mobile"
  | "no_permission"
  | "email_failed"
  | "whatsapp_failed"
  | "template_not_approved"
  | "whatsapp_not_configured"
  | "email_centre_off"
  | "unknown_outcome";

/** Plain words for the owner's screens. */
export const REVIEW_SKIP_LABELS: Record<ReviewStageSkipReason, string> = {
  stage_off: "This message is switched off",
  no_notice: "The customer was not shown the booking-form line",
  overdue: "More than 24 hours late, so it was not sent",
  no_email: "No email address on the booking",
  no_mobile: "No mobile number on the booking",
  no_permission: "No permission to use WhatsApp",
  email_failed: "An earlier email to this address could not be delivered",
  whatsapp_failed: "WhatsApp could not deliver it",
  template_not_approved: "Meta has not approved the WhatsApp template",
  whatsapp_not_configured: "The business WhatsApp is not connected",
  email_centre_off: "The Email Centre is switched off",
  unknown_outcome: "The outcome could not be confirmed",
};

export type ReviewDelivery = "accepted" | "delivered" | "read" | "bounced" | "complained" | "failed";

export type ReviewStageRecord = {
  stage: ReviewStageNo;
  /** Channel planned when the sequence started. */
  channel: ReviewChannel;
  /** Completion time plus the delay, before the sending hours were applied. */
  plannedAt: string;
  /** When it may be sent (inside the sending hours). Moves when a send is deferred. */
  dueAt: string;
  status: ReviewStageStatus;
  skipReason?: ReviewStageSkipReason;
  /** Channel actually used. Differs from `channel` only for an email fallback. */
  sentVia?: ReviewChannel;
  fallbackReason?: ReviewStageSkipReason;
  claimedAt?: string;
  sentAt?: string;
  delivery?: ReviewDelivery;
  deliveredAt?: string;
  readAt?: string;
  failedAt?: string;
  /** When a waiting message was cancelled (its sequence stopped, or its stage was switched off). */
  cancelledAt?: string;
  /** Short provider error with any phone number removed. */
  error?: string;
  /** Random token carried by this message's links. */
  token?: string;
  /** Email Centre send key or WhatsApp message id. */
  sendKey?: string;
  messageId?: string;
  attempts?: number;
  /** A manual send by the owner from the booking. */
  byOwner?: boolean;
};

export type ReviewStopReason =
  | "clicked"
  | "already_reviewed"
  | "opted_out"
  | "owner_cancelled"
  | "suppressed"
  | "booking_cancelled"
  | "booking_refunded"
  | "journey_reopened"
  | "automation_off"
  | "emergency_stop"
  | "no_channel"
  | "finished";

export const REVIEW_STOP_LABELS: Record<ReviewStopReason, string> = {
  clicked: "Clicked review link",
  already_reviewed: "Already reviewed (customer said)",
  opted_out: "Opted out",
  owner_cancelled: "Cancelled by you",
  suppressed: "Customer suppressed by you",
  booking_cancelled: "Booking cancelled",
  booking_refunded: "Booking refunded",
  journey_reopened: "Journey reopened",
  automation_off: "Automation switched off",
  emergency_stop: "Emergency stop",
  no_channel: "No way to reach the customer",
  finished: "All messages sent",
};

export type ReviewOptOutSource = "email_link" | "whatsapp_stop" | "booking_form" | "marketing_unsubscribe" | "spam_complaint" | "owner";

export type ReviewSequenceRecord = {
  /** One per booking: the booking's payment reference when it has one, else the journey token. */
  id: string;
  /** Booking reference for the owner's screens. Never placed in a link. */
  ref?: string;
  /** Payment reference of the paid booking, re-read before every send (cancelled or refunded?). */
  payRef?: string;
  /** Journey (tracking) tokens of the booking, the final journey first. */
  tokens: string[];
  createdAt: string;
  /** When the final journey was completed. */
  completedAt: string;
  firstName: string;
  email?: string;
  mobile?: string;
  /** One-way hashes used for the cooldown and stop lists. */
  contactKeys: string[];
  /** The customer was shown the booking-form line, so reminders are allowed. */
  noticeShown: boolean;
  isTest?: boolean;
  stages: Record<ReviewStageNo, ReviewStageRecord>;
  status: "active" | "ended";
  endedAt?: string;
  endReason?: ReviewStopReason;
  /** Extra detail for the owner, e.g. the reason picked for a manual cancel. */
  endNote?: string;
  /** First genuine tap on a review link. A click, not a review. */
  click?: { at: string; stage: ReviewStageNo; via: ReviewChannel };
  /** Hits that looked automated (email security scanners). Shown apart, never counted. */
  suspectedHits?: Array<{ at: string; stage: ReviewStageNo; why: string }>;
  optOut?: { at: string; source: ReviewOptOutSource };
  /** Short audit trail for the booking history. */
  events: Array<{ at: string; text: string }>;
};

export type ReviewNoStartReason =
  | "engine_legacy"
  | "master_off"
  | "initial_off"
  | "not_completed"
  | "not_final_journey"
  | "test_booking"
  | "cancelled"
  | "refunded"
  | "unsuccessful_pickup"
  | "completed_late"
  | "no_contact"
  | "opted_out"
  | "suppressed"
  | "already_reviewed"
  | "cooldown"
  | "no_channel"
  | "already_requested"
  | "duplicate";

export const REVIEW_NO_START_LABELS: Record<ReviewNoStartReason, string> = {
  engine_legacy: "Sequence not switched on",
  master_off: "Review automation off",
  initial_off: "Initial request off",
  not_completed: "Journey not completed",
  not_final_journey: "Waiting for the booking's final journey (or it never took place)",
  test_booking: "Test booking",
  cancelled: "Booking cancelled",
  refunded: "Booking refunded",
  unsuccessful_pickup: "Unsuccessful pickup (no-show)",
  completed_late: "Marked completed more than three days after pickup",
  no_contact: "No email or mobile on the booking",
  opted_out: "Customer opted out",
  suppressed: "Customer suppressed by you",
  already_reviewed: "Customer said they already left a review",
  cooldown: "Repeat customer inside the cooldown",
  no_channel: "No permitted way to send the first request",
  already_requested: "Today's single request was already sent for this journey",
  duplicate: "Sequence already started for this booking",
};

/** A journey marked Completed more than this long after its pickup time starts no sequence. */
export const REVIEW_LATE_COMPLETION_MS = 3 * DAY_MS;
/** A stage this far past its time is skipped, never sent late (also the retry limit). */
export const REVIEW_OVERDUE_MS = DAY_MS;
/** Two review messages to one customer are never closer together than this. */
export const REVIEW_MIN_GAP_MS = DAY_MS;

// ---------------------------------------------------------------------------
// Contact matching (cooldown, stop lists)
// ---------------------------------------------------------------------------

export function normalizeReviewEmail(value: string | null | undefined): string {
  const email = String(value ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

/**
 * Customer mobile in international digits (UK 07… → 447…, Irish 08… → 3538…). Mirrors the
 * WhatsApp recipient rule so the same number always gives the same key. "" when unsure.
 */
export function normalizeReviewPhone(value: string | null | undefined): string {
  const raw = String(value ?? "").trim();
  let digits = raw.replace(/\D/g, "");
  const international = raw.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (/^440\d{10}$/.test(digits)) digits = `44${digits.slice(3)}`;
  if (/^3530\d{8,10}$/.test(digits)) digits = `353${digits.slice(4)}`;
  if (/^44\d{10}$/.test(digits) || /^353\d{8,10}$/.test(digits)) return digits;
  if (/^07\d{9}$/.test(digits)) return `44${digits.slice(1)}`;
  if (/^08[3-9]\d{7}$/.test(digits)) return `353${digits.slice(1)}`;
  if (international && /^[1-9]\d{7,14}$/.test(digits)) return digits;
  return "";
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One-way keys for a customer's email and mobile ("e:<hash>", "p:<hash>"). Empty when neither is usable. */
export async function reviewContactKeys(email: string | null | undefined, mobile: string | null | undefined): Promise<string[]> {
  const keys: string[] = [];
  const e = normalizeReviewEmail(email);
  const p = normalizeReviewPhone(mobile);
  if (e) keys.push(`e:${await sha256Hex(`matni-review-contact:${e}`)}`);
  if (p) keys.push(`p:${await sha256Hex(`matni-review-contact:${p}`)}`);
  return keys;
}

/** What is known about a customer across bookings (joined over their email and mobile keys). */
export type ReviewContactFacts = {
  /** Start of their most recent sequence. */
  lastSequenceAt: string | null;
  /** Last review message sent to them (any booking). */
  lastMessageAt: string | null;
  /** Last review reminder sent to them on WhatsApp. */
  lastWhatsAppAt: string | null;
  /** They said they already left a review. */
  reviewedAt: string | null;
  /** They asked for no review messages. */
  optedOutAt: string | null;
  /** The owner suppressed them. */
  suppressedAt: string | null;
  /** They were shown the booking-form line (and did not say no). */
  noticeShownAt: string | null;
  emailFailedAt: string | null;
  whatsappFailedAt: string | null;
};

export function emptyReviewContactFacts(): ReviewContactFacts {
  return { lastSequenceAt: null, lastMessageAt: null, lastWhatsAppAt: null, reviewedAt: null, optedOutAt: null, suppressedAt: null, noticeShownAt: null, emailFailedAt: null, whatsappFailedAt: null };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export function planReviewStages(input: {
  completedAtMs: number;
  settings: Pick<ReviewSequenceSettings, "stages" | "sendFrom" | "sendUntil">;
  noticeShown: boolean;
}): Record<ReviewStageNo, ReviewStageRecord> {
  const out = {} as Record<ReviewStageNo, ReviewStageRecord>;
  for (const n of REVIEW_STAGE_NUMBERS) {
    const cfg = input.settings.stages[n];
    const planned = input.completedAtMs + cfg.delayHours * HOUR_MS;
    const due = nextSendTime(planned, input.settings.sendFrom, input.settings.sendUntil);
    const off: ReviewStageSkipReason | null = !cfg.enabled ? "stage_off" : n > 1 && !input.noticeShown ? "no_notice" : null;
    out[n] = {
      stage: n,
      channel: cfg.channel,
      plannedAt: new Date(planned).toISOString(),
      dueAt: new Date(due).toISOString(),
      status: off ? "off" : "scheduled",
      ...(off ? { skipReason: off } : {}),
    };
  }
  return out;
}

export type ReviewChannelFacts = {
  /** Usable customer email, or "". */
  email: string;
  /** Usable WhatsApp number in international digits, or "". */
  whatsapp: string;
  emailFailed: boolean;
  whatsappFailed: boolean;
  /** WhatsApp permission: the customer was shown the booking-form line and did not say no. */
  whatsappPermission: boolean;
  /** null = not checked yet (when a sequence starts). */
  templateApproved: boolean | null;
  whatsappConfigured: boolean | null;
};

export type ReviewChannelChoice =
  | { via: ReviewChannel; fallbackReason?: ReviewStageSkipReason }
  | { via: null; reason: ReviewStageSkipReason };

/** Which channel a stage can really use. Only WhatsApp falls back, and only to email. */
export function resolveReviewStageChannel(channel: ReviewChannel, fallbackOn: boolean, facts: ReviewChannelFacts): ReviewChannelChoice {
  const emailBlock: ReviewStageSkipReason | null = !facts.email ? "no_email" : facts.emailFailed ? "email_failed" : null;
  if (channel === "email") return emailBlock ? { via: null, reason: emailBlock } : { via: "email" };
  const whatsappBlock: ReviewStageSkipReason | null = !facts.whatsapp
    ? "no_mobile"
    : !facts.whatsappPermission
    ? "no_permission"
    : facts.whatsappFailed
    ? "whatsapp_failed"
    : facts.whatsappConfigured === false
    ? "whatsapp_not_configured"
    : facts.templateApproved === false
    ? "template_not_approved"
    : null;
  if (!whatsappBlock) return { via: "whatsapp" };
  if (fallbackOn && !emailBlock) return { via: "email", fallbackReason: whatsappBlock };
  return { via: null, reason: whatsappBlock };
}

export type ReviewJourneyFacts = {
  /** Journey status of the final journey ("completed" to qualify). */
  status: string;
  completedAtMs: number | null;
  /** Booked pickup time of that journey, when known. */
  pickupAtMs: number | null;
  isFinalJourney: boolean;
  cancelled: boolean;
  refunded: boolean;
  unsuccessfulPickup: boolean;
  testBooking: boolean;
};

export type ReviewStartDecision =
  | { start: true; noticeShown: boolean; stages: Record<ReviewStageNo, ReviewStageRecord> }
  | { start: false; reason: ReviewNoStartReason };

/**
 * Should a completed journey start a sequence? The same rules for every customer: nothing here
 * depends on the journey itself, the fare, the driver or anything the customer said about it.
 */
export function decideReviewSequenceStart(input: {
  settings: EffectiveReviewSettings;
  nowMs: number;
  journey: ReviewJourneyFacts;
  contact: ReviewContactFacts;
  channels: ReviewChannelFacts;
  /** The email address unsubscribed from marketing, or the number sent STOP on WhatsApp. */
  unsubscribed: boolean;
}): ReviewStartDecision {
  const { settings, journey, contact } = input;
  if (settings.engine !== "sequence") return { start: false, reason: "engine_legacy" };
  if (!settings.masterEnabled) return { start: false, reason: "master_off" };
  if (!settings.stages[1].enabled) return { start: false, reason: "initial_off" };
  if (journey.testBooking) return { start: false, reason: "test_booking" };
  if (journey.unsuccessfulPickup) return { start: false, reason: "unsuccessful_pickup" };
  if (journey.cancelled) return { start: false, reason: "cancelled" };
  if (journey.refunded) return { start: false, reason: "refunded" };
  if (journey.status !== "completed" || journey.completedAtMs === null) return { start: false, reason: "not_completed" };
  if (!journey.isFinalJourney) return { start: false, reason: "not_final_journey" };
  if (journey.pickupAtMs !== null && journey.completedAtMs - journey.pickupAtMs > REVIEW_LATE_COMPLETION_MS) {
    return { start: false, reason: "completed_late" };
  }
  if (!input.channels.email && !input.channels.whatsapp) return { start: false, reason: "no_contact" };
  if (contact.suppressedAt) return { start: false, reason: "suppressed" };
  if (contact.optedOutAt || input.unsubscribed) return { start: false, reason: "opted_out" };
  if (contact.reviewedAt) return { start: false, reason: "already_reviewed" };
  const lastMs = contact.lastSequenceAt ? Date.parse(contact.lastSequenceAt) : NaN;
  if (settings.cooldownDays > 0 && Number.isFinite(lastMs) && input.nowMs - lastMs < settings.cooldownDays * DAY_MS) {
    return { start: false, reason: "cooldown" };
  }
  const noticeMs = contact.noticeShownAt ? Date.parse(contact.noticeShownAt) : NaN;
  const noticeShown = settings.bookingNotice.enabled && Number.isFinite(noticeMs) && noticeMs <= journey.completedAtMs;
  const first = resolveReviewStageChannel(settings.stages[1].channel, settings.whatsappEmailFallback, {
    ...input.channels,
    whatsappPermission: noticeShown,
  });
  if (first.via === null) return { start: false, reason: "no_channel" };
  return { start: true, noticeShown, stages: planReviewStages({ completedAtMs: journey.completedAtMs, settings, noticeShown }) };
}

export type ReviewSendDecision =
  | { action: "send"; via: ReviewChannel; fallbackReason?: ReviewStageSkipReason }
  | { action: "defer"; untilMs: number; why: "outside_hours" | "min_gap" }
  | { action: "skip"; reason: ReviewStageSkipReason }
  | { action: "stop"; reason: ReviewStopReason };

/**
 * Last check before a stage is sent, run on freshly read facts. Order matters: anything that
 * ends the whole sequence is checked before anything that only affects this stage.
 */
export function decideReviewStageSend(input: {
  settings: EffectiveReviewSettings;
  nowMs: number;
  stage: ReviewStageRecord;
  /** Stage 1 was sent (reminders only follow a first request that really went). */
  firstRequestSent: boolean;
  booking: { cancelled: boolean; refunded: boolean; completed: boolean };
  contact: ReviewContactFacts;
  unsubscribed: boolean;
  channels: ReviewChannelFacts;
}): ReviewSendDecision {
  const { settings, stage, contact } = input;
  if (settings.engine !== "sequence" || !settings.masterEnabled) return { action: "stop", reason: "automation_off" };
  if (input.booking.cancelled) return { action: "stop", reason: "booking_cancelled" };
  if (input.booking.refunded) return { action: "stop", reason: "booking_refunded" };
  if (!input.booking.completed) return { action: "stop", reason: "journey_reopened" };
  if (contact.suppressedAt) return { action: "stop", reason: "suppressed" };
  if (contact.optedOutAt || input.unsubscribed) return { action: "stop", reason: "opted_out" };
  if (contact.reviewedAt) return { action: "stop", reason: "already_reviewed" };
  if (!settings.stages[stage.stage].enabled) return { action: "skip", reason: "stage_off" };
  if (stage.stage > 1 && !input.firstRequestSent) return { action: "stop", reason: "no_channel" };
  const dueMs = Date.parse(stage.dueAt);
  if (Number.isFinite(dueMs) && input.nowMs - dueMs > REVIEW_OVERDUE_MS) return { action: "skip", reason: "overdue" };
  if (!withinSendingHours(input.nowMs, settings.sendFrom, settings.sendUntil)) {
    return { action: "defer", untilMs: nextSendTime(input.nowMs, settings.sendFrom, settings.sendUntil), why: "outside_hours" };
  }
  const lastMs = contact.lastMessageAt ? Date.parse(contact.lastMessageAt) : NaN;
  if (Number.isFinite(lastMs) && input.nowMs - lastMs < REVIEW_MIN_GAP_MS) {
    return { action: "defer", untilMs: nextSendTime(lastMs + REVIEW_MIN_GAP_MS, settings.sendFrom, settings.sendUntil), why: "min_gap" };
  }
  const choice = resolveReviewStageChannel(stage.channel, settings.whatsappEmailFallback, input.channels);
  if (choice.via === null) return { action: "skip", reason: choice.reason };
  return { action: "send", via: choice.via, ...(choice.fallbackReason ? { fallbackReason: choice.fallbackReason } : {}) };
}

/** True when nothing is left to send. */
export function reviewSequenceHasPending(seq: Pick<ReviewSequenceRecord, "stages">): boolean {
  return REVIEW_STAGE_NUMBERS.some((n) => seq.stages[n].status === "scheduled" || seq.stages[n].status === "claimed");
}

// ---------------------------------------------------------------------------
// Link hits: genuine taps vs email security scanners
// ---------------------------------------------------------------------------

const SCANNER_AGENT = /bot\b|crawler|spider|scanner|preview|proofpoint|mimecast|barracuda|symantec|trend ?micro|forcepoint|fireeye|trellix|sophos|ironport|zscaler|safelinks|urldefense|headless|phantomjs|python|curl\/|wget|go-http|java\/|okhttp|libwww|httpclient/i;
const SCANNER_NETWORK = /proofpoint|mimecast|barracuda|symantec|broadcom|trend micro|forcepoint|fireeye|trellix|sophos|ironport|zscaler|fortinet|palo alto|check point|microsoft/i;
/** An email link opened this soon after sending is treated as a scanner. Not used for WhatsApp. */
export const REVIEW_SCANNER_WINDOW_MS = 10_000;

/** "human", or the reason a hit looks automated. Cautious on purpose: a missed scanner can only end a sequence early. */
export function classifyReviewLinkHit(input: {
  via: ReviewChannel;
  sentAtMs: number | null;
  nowMs: number;
  userAgent: string | null | undefined;
  /** Network owner of the visitor, when the platform reports it. */
  network?: string | null;
}): "human" | string {
  const agent = String(input.userAgent ?? "").trim();
  if (!agent) return "no browser details";
  if (SCANNER_AGENT.test(agent)) return "automated browser";
  if (input.via === "email") {
    if (input.network && SCANNER_NETWORK.test(input.network)) return "email security network";
    if (input.sentAtMs !== null && input.nowMs - input.sentAtMs < REVIEW_SCANNER_WINDOW_MS) return "opened within seconds of sending";
  }
  return "human";
}

// ---------------------------------------------------------------------------
// Report (never presents clicks as reviews)
// ---------------------------------------------------------------------------

export type ReviewReportRow = { stage: ReviewStageNo; via: ReviewChannel; fallback: boolean; sent: number; delivered: number; read: number; clicks: number };

export type ReviewReport = {
  from: string;
  to: string;
  /** Sequences started in the period (final journey completed in it). */
  eligibleBookings: number;
  /** Completed journeys in the period that started nothing, by reason. */
  notStarted: Array<{ reason: ReviewNoStartReason; label: string; count: number }>;
  initialEmailsSent: number;
  whatsappRemindersSent: number;
  finalEmailsSent: number;
  emailFallbacks: number;
  /** One per customer per sequence. Clicks, not reviews. */
  uniqueClicks: number;
  suspectedAutomatedHits: number;
  rows: ReviewReportRow[];
  /** Waiting to be sent right now, whatever the period. */
  pendingNow: number;
  stopped: Array<{ reason: ReviewStopReason; label: string; count: number }>;
  /** Messages that were waiting and were cancelled when their sequence stopped, or their stage was switched off. */
  cancelledMessages: number;
  optOuts: { total: number; bySource: Partial<Record<ReviewOptOutSource, number>> };
  deliveryFailures: { permanent: number; temporary: number };
  whatsapp: { sent: number; delivered: number; costGbp: number; spendGbp: number; costPerClickGbp: number | null };
  costPerClickOverallGbp: number | null;
};

function inPeriod(iso: string | undefined, fromMs: number, toMs: number): boolean {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) && ms >= fromMs && ms < toMs;
}

/**
 * Figures for a period. Messages are counted by when they were sent, clicks by when they were
 * tapped and stops by when they happened, so a week's report shows that week's activity.
 */
export function summariseReviewSequences(
  sequences: ReviewSequenceRecord[],
  noStarts: Array<{ at: string; reason: ReviewNoStartReason }>,
  optOutEvents: Array<{ at: string; source: ReviewOptOutSource }>,
  opts: { fromMs: number; toMs: number; costGbp: number },
): ReviewReport {
  const { fromMs, toMs } = opts;
  const rows = new Map<string, ReviewReportRow>();
  const row = (stage: ReviewStageNo, via: ReviewChannel, fallback: boolean) => {
    const key = `${stage}:${via}:${fallback ? 1 : 0}`;
    if (!rows.has(key)) rows.set(key, { stage, via, fallback, sent: 0, delivered: 0, read: 0, clicks: 0 });
    return rows.get(key)!;
  };
  let eligible = 0;
  let uniqueClicks = 0;
  let suspected = 0;
  let pendingNow = 0;
  let permanent = 0;
  let temporary = 0;
  let cancelledMessages = 0;
  const stopped = new Map<ReviewStopReason, number>();
  for (const seq of sequences) {
    if (seq.isTest) continue;
    if (inPeriod(seq.completedAt, fromMs, toMs)) eligible += 1;
    for (const n of REVIEW_STAGE_NUMBERS) {
      const st = seq.stages[n];
      if (st.status === "scheduled" || st.status === "claimed") pendingNow += 1;
      const via = st.sentVia ?? st.channel;
      if (st.status === "sent" && inPeriod(st.sentAt, fromMs, toMs)) {
        const r = row(n, via, Boolean(st.fallbackReason));
        r.sent += 1;
        if (st.delivery === "delivered" || st.delivery === "read") r.delivered += 1;
        if (st.delivery === "read") r.read += 1;
      }
      if (st.status === "sent" && (st.delivery === "bounced" || st.delivery === "complained" || st.delivery === "failed") && inPeriod(st.failedAt ?? st.sentAt, fromMs, toMs)) {
        permanent += 1;
      }
      if (st.status === "failed" && inPeriod(st.failedAt, fromMs, toMs)) temporary += 1;
      if (st.status === "cancelled" && inPeriod(st.cancelledAt ?? seq.endedAt, fromMs, toMs)) cancelledMessages += 1;
    }
    if (seq.click && inPeriod(seq.click.at, fromMs, toMs)) {
      uniqueClicks += 1;
      const st = seq.stages[seq.click.stage];
      row(seq.click.stage, seq.click.via, Boolean(st.fallbackReason)).clicks += 1;
    }
    suspected += (seq.suspectedHits ?? []).filter((h) => inPeriod(h.at, fromMs, toMs)).length;
    if (seq.status === "ended" && seq.endReason && seq.endReason !== "finished" && inPeriod(seq.endedAt, fromMs, toMs)) {
      stopped.set(seq.endReason, (stopped.get(seq.endReason) ?? 0) + 1);
    }
  }
  const list = [...rows.values()].sort((a, b) => a.stage - b.stage || (a.via === b.via ? Number(a.fallback) - Number(b.fallback) : a.via === "whatsapp" ? -1 : 1));
  const sum = (pick: (r: ReviewReportRow) => boolean, field: "sent" | "delivered" | "clicks") => list.filter(pick).reduce((t, r) => t + r[field], 0);
  const waSent = sum((r) => r.via === "whatsapp", "sent");
  const waDelivered = sum((r) => r.via === "whatsapp", "delivered");
  const waClicks = sum((r) => r.via === "whatsapp", "clicks");
  const exactSpend = waDelivered * opts.costGbp;
  const spend = Math.round(exactSpend * 100) / 100;
  const notStarted = new Map<ReviewNoStartReason, number>();
  for (const n of noStarts) if (inPeriod(n.at, fromMs, toMs)) notStarted.set(n.reason, (notStarted.get(n.reason) ?? 0) + 1);
  const bySource: Partial<Record<ReviewOptOutSource, number>> = {};
  let optOutTotal = 0;
  for (const o of optOutEvents) {
    if (!inPeriod(o.at, fromMs, toMs)) continue;
    optOutTotal += 1;
    bySource[o.source] = (bySource[o.source] ?? 0) + 1;
  }
  // Worked out from the exact spend, then rounded once (rounding twice can be a penny out).
  const perClick = (clicks: number) => (clicks > 0 ? Math.round((exactSpend / clicks) * 100) / 100 : null);
  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    eligibleBookings: eligible,
    notStarted: [...notStarted.entries()].map(([reason, count]) => ({ reason, label: REVIEW_NO_START_LABELS[reason], count })).sort((a, b) => b.count - a.count),
    initialEmailsSent: sum((r) => r.stage === 1 && r.via === "email", "sent"),
    whatsappRemindersSent: waSent,
    finalEmailsSent: sum((r) => r.stage === 3 && r.via === "email", "sent"),
    emailFallbacks: sum((r) => r.fallback, "sent"),
    uniqueClicks,
    suspectedAutomatedHits: suspected,
    rows: list,
    pendingNow,
    stopped: [...stopped.entries()].map(([reason, count]) => ({ reason, label: REVIEW_STOP_LABELS[reason], count })).sort((a, b) => b.count - a.count),
    cancelledMessages,
    optOuts: { total: optOutTotal, bySource },
    deliveryFailures: { permanent, temporary },
    whatsapp: { sent: waSent, delivered: waDelivered, costGbp: opts.costGbp, spendGbp: spend, costPerClickGbp: perClick(waClicks) },
    costPerClickOverallGbp: perClick(uniqueClicks),
  };
}

// ---------------------------------------------------------------------------
// WhatsApp reminder (approved template only)
// ---------------------------------------------------------------------------

/** Template name. Kept OUT of the public template list so it cannot be submitted by accident. */
export const REVIEW_REMINDER_TEMPLATE = "mat_review_reminder";
/** The owner's wording (19 Dec 2026). {{1}} is the customer's first name. */
export const REVIEW_REMINDER_BODY = [
  "Hi {{1}} 👋",
  "Thank you again for travelling with My Airport Taxi NI.",
  "If you have a spare minute, we’d really appreciate an honest Google review. As a small local business, every review makes a difference. 💚",
  "If you’ve already left one, thank you!",
  "Reply STOP to opt out of review reminders.",
].join("\n\n");
export const REVIEW_REMINDER_BUTTON = "Leave a review";
/** One short confirmation after STOP. Free-form, sent inside the customer's own reply window. */
export const REVIEW_STOP_CONFIRMATION = "You won’t receive any more review reminders from My Airport Taxi NI. Thank you.";

/**
 * A reply saying they have already left a review. Kept narrow: anything else is left to the
 * assistant. "explicit" names a review. "short" is a bare "done", which only means a review when
 * it directly answers a WhatsApp reminder (people say "done" about many things).
 */
export function reviewedReplyKind(text: string | null | undefined): "explicit" | "short" | null {
  const t = String(text ?? "").trim().toLowerCase().replace(/[.!\s]+$/g, "").replace(/[’]/g, "'");
  if (!t) return null;
  if (/^(reviewed|already reviewed|left one|i left one|i've left one|left a review|i left a review|i've left a review|i have left a review|already left a review|already left one)$/.test(t)) return "explicit";
  if (/^(done|all done|already done|done already|i've done it|ive done it|i did|did it)$/.test(t)) return "short";
  return null;
}

export function isReviewedReply(text: string | null | undefined): boolean {
  return reviewedReplyKind(text) !== null;
}

// ---------------------------------------------------------------------------
// Public page
// ---------------------------------------------------------------------------

export const REVIEW_PAGE_PATH = "/review/";
/** Booking-form line (owner approves the final wording from a preview). */
export const REVIEW_NOTICE_TEXT = "After your journey we may email or WhatsApp you to ask for a Google review.";
export const REVIEW_NOTICE_OPT_OUT_LABEL = "No thanks";

export function reviewLinkUrl(siteUrl: string, token: string, action?: "reviewed" | "stop"): string {
  const base = `${siteUrl.replace(/\/$/, "")}${REVIEW_PAGE_PATH}?t=${encodeURIComponent(token)}`;
  return action ? `${base}&a=${action}` : base;
}

/** `{First Name}` filled in. The name is placed as it is: nothing in it is read as a pattern. */
export function fillReviewFirstName(text: string, firstName: string): string {
  return String(text ?? "").replace(/\{First Name\}/g, () => firstName || "there");
}

/** Message text with the first name filled in, as paragraphs. */
export function reviewMessageParagraphs(message: string, firstName: string): string[] {
  return fillReviewFirstName(message, firstName)
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean);
}
