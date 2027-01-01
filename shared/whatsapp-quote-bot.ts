/**
 * WhatsApp quote assistant — conversation logic (no network, no storage).
 *
 * Collects journey details over one or more customer messages, asks the customer
 * to confirm a summary, then hands off to the Worker which prices the journey
 * with the website pricing engine and replies with a Quick Quote booking link.
 * Never invents a fare: prices only come from the Worker's authoritative quote.
 */

import { earliestOvernightPickup } from "./owner-quiet-hours";
import {
  airportLabel,
  parseAirportCode,
  parseNaturalDate,
  parseQuickQuoteMessage,
  parseRelativeDateWord,
  parseUkTime,
  stripWhatsAppMarkdown,
  type QuickQuoteAirportCode,
} from "./quick-quote-parse";
import { QUICK_QUOTE_MINIBUS_MAX_PASSENGERS, QUICK_QUOTE_SALOON_MAX_PASSENGERS } from "./quick-quote";
import {
  formatQuoteBenefitLines,
  quoteBenefitsForQuotedJourney,
  type QuoteWaitingKind,
  type QuotedJourneyFacts,
} from "./quote-benefits";
import { findKnownPlaces, normaliseForKnownPlaces } from "./belfast-landmarks";
import { parseLondonLocalDateTime, todayLondonDate } from "./uk-time";

export type WhatsAppQuoteDraft = {
  pickupAddress?: string;
  dropoffAddress?: string;
  airportCode?: QuickQuoteAirportCode | null;
  fromAirport?: boolean;
  returnJourney?: boolean;
  outboundDate?: string;
  outboundTime?: string;
  returnDate?: string;
  returnTime?: string;
  passengers?: number;
  suitcases?: number;
  /** Only when the return group differs from the outward one (e.g. 6 out, 4 back). */
  returnPassengers?: number;
  returnSuitcases?: number;
  flightNumber?: string;
  /** Google place of a customer-confirmed address (cleared if that address changes). */
  pickupPlaceId?: string;
  dropoffPlaceId?: string;
};

export type WhatsAppAddressField = "pickupAddress" | "dropoffAddress";

/** One Google match offered to the customer: full address with postcode. */
export type WhatsAppAddressOption = { placeId: string; address: string };

/** Waiting for the customer to confirm / choose the address they typed. */
export type WhatsAppAddressCheck = {
  field: WhatsAppAddressField;
  typed: string;
  options: WhatsAppAddressOption[];
};

/** A confirmed address: applied to the draft with its Google place. */
export type WhatsAppAddressPick = { field: WhatsAppAddressField } & WhatsAppAddressOption;

export type WhatsAppQuoteField =
  | "pickupAddress"
  | "dropoffAddress"
  | "outboundDate"
  | "outboundTime"
  | "returnJourney"
  | "returnDate"
  | "returnTime"
  | "passengers"
  | "suitcases";

export type WhatsAppConversation = {
  stage: "collecting" | "confirming" | "quoted";
  /**
   * The customer mentioned golf bags or golf clubs: never priced automatically.
   * The owner reviews luggage and vehicle availability (whatsapp-golf.ts).
   */
  golfEquipment?: boolean;
  draft: WhatsAppQuoteDraft;
  /** The single field the last question asked for — bare replies fill it. */
  awaiting?: WhatsAppQuoteField;
  lastQuoteUrl?: string;
  lastQuoteAmountLabel?: string;
  /** The one-time 5% "book now" offer was made for this journey (only after "too expensive"). */
  discountOffered?: boolean;
  /**
   * The 10% offer (#1398). checking: acknowledged, and the offer or a plain "no" is on its way. issued: sent,
   * with the full-price quotation it came from. none: there is no discount for this journey.
   */
  priceOffer?:
    | { state: "none"; quoteId: string }
    /** objectionAt: when the check was promised (missing on one promised before #1455). told: they chased, and were told it is still being checked. */
    | { state: "checking"; quoteId: string; objectionAt?: string; told?: true }
    | { state: "issued"; quoteId: string; url: string; expiresAt: string; originalUrl: string; originalAmountLabel: string };
  /** A promised price check that could not be answered when it was due (#1455): still owed for this quotation, and nothing has been offered. */
  priceCheckOwed?: { quoteId: string; objectionAt: string };
  /** Quick Quote the fare explanation already went with (#1390): it is sent once for a quotation, never repeated. */
  fareExplainedFor?: string;
  /** The last price was two one-way quotes (the return group needs a different vehicle). */
  splitQuote?: boolean;
  /** Google matches shown for an address the customer typed, awaiting their tap. */
  addressCheck?: WhatsAppAddressCheck;
  /** Typed addresses already looked up (no match, declined or moved on) — never asked twice. */
  addressChecked?: string[];
  /** How many "Which is your address?" lists were sent per field — a second one sends the quote form instead. */
  addressListsShown?: Partial<Record<WhatsAppAddressField, number>>;
  /**
   * Addresses the customer already confirmed in this chat (normalised text → Google place id).
   * Kept across "New quote", so a restored journey isn't confirmed all over again (11 Dec 2026).
   */
  knownPlaces?: Record<string, string>;
  /**
   * False while no evening, night or weekend surcharge is on: the date and time cannot change
   * the price, so the chat does not ask for them and the booking link collects them.
   * Missing means they are asked, as before.
   */
  scheduleUpFront?: boolean;
  /**
   * "Are you looking to make a booking?" is waiting (owner, 31 Dec 2026): the tag of its
   * buttons. Only a tap with this tag, or a typed yes/no, answers it; a yes sends the quote form.
   */
  bookingAsked?: string;
  updatedAt: string;
};

/**
 * answer: the Worker writes the reply with AI (Claude-led chat); `reply` is the fallback
 * when AI is unavailable. Journey details are still parsed here and prices only ever
 * come from the quote engine.
 */
export type WhatsAppBotAction = "none" | "quote" | "handoff" | "answer" | "discount";

/** Tap-to-reply button; ids starting "txt:" are read back as if the customer typed them. */
export type WhatsAppBotButton = { id: string; title: string };

export const WHATSAPP_BUTTONS = {
  yes: { id: "txt:yes", title: "✅ Yes, get price" },
  newQuote: { id: "txt:new", title: "🆕 New quote" },
  oneWay: { id: "txt:one way", title: "➡️ One way" },
  return: { id: "txt:return", title: "🔁 Return" },
  menuQuote: { id: "txt:menu quote", title: "🚕 Get a quote" },
  menuQuestion: { id: "txt:menu question", title: "💬 Ask a question" },
  menuBooking: { id: "txt:menu booking", title: "📋 My booking" },
  today: { id: "txt:today", title: "📅 Today" },
  tomorrow: { id: "txt:tomorrow", title: "📅 Tomorrow" },
} as const satisfies Record<string, WhatsAppBotButton>;

/** Tap-to-choose list (max 10 rows) behind one button. */
export type WhatsAppBotList = {
  button: string;
  rows: Array<{ id: string; title: string; description?: string }>;
};

// Rows send full phrases ("2 passengers", "to Dublin Airport"), not bare numbers, so a tap on
// an older list further up the chat still fills the right detail.
export const WHATSAPP_PASSENGER_LIST: WhatsAppBotList = {
  button: "Choose passengers",
  rows: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
    const label = `${n} ${n === 1 ? "passenger" : "passengers"}`;
    return { id: `txt:${label}`, title: label };
  }),
};

export const WHATSAPP_SUITCASE_LIST: WhatsAppBotList = {
  button: "Choose suitcases",
  rows: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
    const label = n === 0 ? "No suitcases" : `${n} ${n === 1 ? "suitcase" : "suitcases"}`;
    return { id: `txt:${label}`, title: label };
  }),
};

export const WHATSAPP_AIRPORT_LIST: WhatsAppBotList = {
  button: "Choose airport",
  rows: [
    { id: "txt:to Belfast International Airport", title: "Belfast International", description: "Aldergrove (BFS)" },
    { id: "txt:to George Best Belfast City Airport", title: "Belfast City Airport", description: "George Best (BHD)" },
    { id: "txt:to Dublin Airport", title: "Dublin Airport", description: "Dublin (DUB)" },
  ],
};

/** Quick-tap choices for the detail being asked for; typing the answer always works too. */
export function whatsAppChoicesForField(
  field: WhatsAppQuoteField,
  draft: WhatsAppQuoteDraft,
): { buttons?: WhatsAppBotButton[]; list?: WhatsAppBotList } {
  switch (field) {
    case "returnJourney":
      return { buttons: [WHATSAPP_BUTTONS.oneWay, WHATSAPP_BUTTONS.return] };
    case "outboundDate":
      return { buttons: [WHATSAPP_BUTTONS.today, WHATSAPP_BUTTONS.tomorrow] };
    case "passengers":
      return { list: WHATSAPP_PASSENGER_LIST };
    case "suitcases":
      return { list: WHATSAPP_SUITCASE_LIST };
    case "dropoffAddress":
      // Picked up at an airport means going to an address, so only offer airports otherwise.
      return draft.airportCode ? {} : { list: WHATSAPP_AIRPORT_LIST };
    default:
      return {};
  }
}

export type WhatsAppBotDecision = {
  conversation: WhatsAppConversation;
  reply: string;
  action: WhatsAppBotAction;
  /** Optional reply buttons (max 3); the reply text still works without them. */
  buttons?: WhatsAppBotButton[];
  /** Optional tap-to-choose list (instead of buttons); typing still works without it. */
  list?: WhatsAppBotList;
  /** With action "answer": what the AI reply should do besides responding naturally. */
  ai?: WhatsAppAiTask;
};

export type WhatsAppAiTask = {
  /** The one journey detail to ask for next (bare replies fill it). */
  askFor?: WhatsAppQuoteField;
  /** The customer's message just added journey details (acknowledge, then ask). */
  justUpdated?: boolean;
  /** The customer said the quoted price is too high. */
  priceObjection?: boolean;
  /** The customer no longer needs a taxi: say goodbye, ask nothing, offer no choices. */
  declined?: boolean;
};

const NOT_NEEDED_PATTERNS: RegExp[] = [
  // "I don't need the taxi now", "won't be needing a cab after all", "no longer need a lift"
  /\b(don'?t|dont|do not|won'?t|wont|will not|no longer|not)\s+(?:be\s+)?(need|needing|want|wanting|require)\s+(the|a|that|this|my|your)?\s*(taxi|cab|lift|quote|transfer|ride|car anymore|car now|car after all)\b/,
  /\b(don'?t|dont|do not|no longer)\s+need\s+(it|you|one|you guys)\s*(now|anymore|any more|after all|thanks)?$/,
  /\b(taxi|cab|lift|quote|it)\s+(is\s+|isn'?t\s+|not\s+)?(not\s+)?(needed|required)\s*(now|anymore|any more|after all)?\b/,
  /\bno longer (needed|required|travell?ing|going)\b/,
  /\bchanged? (my|our) minds?\b/,
  /\b(got|getting|sorted|found|booked)\b.*\b(another|other|different) (taxi|cab|lift|way|firm|company)\b/,
  /^(nah|no|naw|na)?\s*(don'?t|dont) worry( about it)?\b/,
  /^(never ?mind|forget it|no thanks|no thank you|nah thanks|nah you'?re grand|you'?re grand|it'?s ok(ay)? now)\b/,
];

/**
 * The customer is calling the quote off ("I don't need the taxi now", "nah don't worry").
 * Asking them for a pickup address after that is the bot "going rogue" (6 Nov 2026).
 * Cancelling a booking they have already made is not this: that goes to the team.
 */
export function isWhatsAppNotNeeded(text: string): boolean {
  const k = stripWhatsAppMarkdown(text).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  if (!k) return false;
  if (/\bmat-?\d|\bbooking\b|\bbooked with you\b|\brefund\b/.test(k)) return false;
  return NOT_NEEDED_PATTERNS.some((p) => p.test(k));
}

/** First-message menu: quote, question, or an existing booking. */
export const WHATSAPP_MENU_BUTTONS = [
  WHATSAPP_BUTTONS.menuQuote,
  WHATSAPP_BUTTONS.menuQuestion,
  WHATSAPP_BUTTONS.menuBooking,
];

export type WhatsAppMenuChoice = "quote" | "question" | "booking";

/** A tapped menu button (also typed "menu quote" etc.). */
export function parseWhatsAppMenuChoice(text: string): WhatsAppMenuChoice | null {
  const m = stripWhatsAppMarkdown(text).trim().toLowerCase().match(/^menu (quote|question|booking)$/);
  return m ? (m[1] as WhatsAppMenuChoice) : null;
}

const GREETING =
  /^(hi+|hello+|hey+|hiya|howdy|yo|hallo|helo|morning|afternoon|evening|good (morning|afternoon|evening|day)|hi there|hello there|hey there|start|menu)$/;

/**
 * "Are you looking to make a booking?" (owner, 31 Dec 2026). Asked when a customer starts a new
 * quote, instead of "Where would you like to be picked up from?" and a list of guessed addresses.
 * Yes sends the WhatsApp quote form, where they enter every detail and pick their addresses.
 */
/** A tag for one booking question's buttons: "b" + 4 letters/digits. */
export function newWhatsAppBookingQuestionTag(random: () => number = Math.random): string {
  const letters = "abcdefghijkmnpqrstuvwxyz23456789";
  let out = "b";
  for (let i = 0; i < 4; i++) out += letters[Math.floor(random() * letters.length)]!;
  return out;
}

/** The Yes / No buttons for one booking question, tagged so a tap on an older one is told apart. */
export function buildWhatsAppBookingQuestionButtons(tag: string): WhatsAppBotButton[] {
  return [
    { id: `txt:booking yes ~${tag}`, title: "✅ Yes" },
    { id: `txt:booking no ~${tag}`, title: "No, something else" },
  ];
}

export function buildWhatsAppBookingQuestion(name?: string): string {
  const first = greetingName(name);
  return `No problem${first ? `, ${first}` : ""} 👍 Are you looking to make a booking?`;
}

/** Sent with the quote form after "Yes, I'm looking to make a booking". */
export const WHATSAPP_BOOKING_FORM_INTRO =
  "Great! Tap below to enter your journey: your pickup and destination (picked from a list), the date and time, passengers and luggage. Your fixed price will come straight back here.";

export const WHATSAPP_BOOKING_NOT_NOW_REPLY =
  "No problem. How can we help? Ask me anything, or send your booking reference (it starts with MAT-) if you've already booked.";

/** Sent with the quote form when a customer sends their journey in the chat (owner, 31 Dec 2026). */
export const WHATSAPP_JOURNEY_FORM_INTRO =
  "Thanks! To get your fixed price, tap below and enter your journey: pick your pickup and destination from a list, then the date, time, passengers and luggage. Your price will come straight back here.";

/**
 * A message that asks for a journey to be priced (owner, 31 Dec 2026: every journey request gets
 * the quote form). The website's prefilled request, or a message that names where from and where
 * to, or one end and a date. A question about one place ("Do you go to Dublin Airport?") is not.
 * Returns what was read from it, to prefill the form, or null.
 */
export function whatsAppJourneyRequestDraft(text: string, now = new Date()): WhatsAppQuoteDraft | null {
  const draft = decideWhatsAppReply(null, text, { now }).conversation.draft;
  const from = Boolean(draft.pickupAddress || (draft.airportCode && draft.fromAirport));
  const to = Boolean(draft.dropoffAddress || (draft.airportCode && !draft.fromAirport));
  if (isWhatsAppSendQuoteMessage(text) || (from && to) || ((from || to) && Boolean(draft.outboundDate))) return draft;
  return null;
}

/** A tap on a booking question that is no longer waiting: nothing changes. */
export const WHATSAPP_BOOKING_STALE_REPLY =
  "That question was from earlier, so nothing has changed. Just carry on here, or type *NEW* to start a new quote.";

/** The chat's own journey question (the welcome menu's "Get a quote", or when the form can't be sent). */
export const WHATSAPP_JOURNEY_QUESTION =
  "Lovely 🙂 Where would you like picking up from, and where are you heading? " +
  "A postcode or full address is perfect — you can send the date, time and number of passengers too if you have them.";

/**
 * The answer to "Are you looking to make a booking?". A button tap counts only when its tag is
 * the waiting question's; any other tap is "stale" and changes nothing. A typed yes or no
 * counts only while a question is waiting.
 */
export function parseWhatsAppBookingAnswer(text: string, pendingTag?: string): "yes" | "no" | "stale" | null {
  const tap = text.trim().toLowerCase().match(/^booking (yes|no)(?: ~([a-z0-9]{2,8}))?$/);
  if (tap) return pendingTag && tap[2] === pendingTag ? (tap[1] as "yes" | "no") : "stale";
  if (!pendingTag) return null;
  const k = keywordText(text);
  if (detectWhatsAppIntent(text) === "confirm" || /^(yes|yeah|yep|yes i am|i am|please|yes please)\b/.test(k)) return "yes";
  if (/^(no|nope|nah|no thanks|no thank you|not yet|not now|not really)$/.test(k)) return "no";
  return null;
}

/** "New" / "new quote" / "start again" (not "cancel"): the start of a fresh quote. */
export function isWhatsAppNewQuoteRequest(text: string): boolean {
  return detectWhatsAppIntent(text) === "reset" && keywordText(text) !== "cancel";
}

/** Just a hello — answered with the welcome menu rather than AI. */
export function isWhatsAppGreeting(text: string): boolean {
  const t = keywordText(text).replace(/[\p{Extended_Pictographic}\u{FE0F}]/gu, "").trim();
  return t === "" || GREETING.test(t);
}

/** "Don't need the taxi" from a customer who has a paid booking: a person handles it. */
export const WHATSAPP_BOOKED_NOT_NEEDED_REPLY =
  "Thanks for letting us know. As you have a booking with us, I've passed this to our team and they'll reply to you here shortly.";

/** Fixed goodbye when the customer no longer needs a taxi (the AI writes its own when available). */
export const WHATSAPP_NOT_NEEDED_REPLY =
  "No problem at all, thanks for letting us know. If you ever need a taxi again, just message us here. Safe travels! 😊";

export const WHATSAPP_CONFIRM_BUTTONS = [WHATSAPP_BUTTONS.yes, WHATSAPP_BUTTONS.newQuote];
const CONFIRM_BUTTONS = WHATSAPP_CONFIRM_BUTTONS;
export const WHATSAPP_QUOTED_BUTTONS = [WHATSAPP_BUTTONS.newQuote];

const BUSINESS_NAME = "My Airport Taxi NI";

export const WHATSAPP_BOT_KEYWORDS = {
  reset: ["new", "new quote", "start again", "start over", "restart", "reset", "cancel"],
  agent: ["agent", "human", "person", "staff", "speak to someone", "talk to someone", "operator"],
  confirm: ["yes", "y", "yes please", "yep", "yeah", "correct", "confirm", "ok", "okay", "that's right", "thats right", "go ahead"],
} as const;

export function newWhatsAppConversation(now = new Date()): WhatsAppConversation {
  return { stage: "collecting", draft: {}, updatedAt: now.toISOString() };
}

/** Emoji, skin tones, variation selectors and joiners: "Yes 😊" and "Yes 👍🏻" read as "yes". */
const EMOJI_CHARS = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0F}\u{200D}\u{20E3}]+/gu;
/** A message that is only one of these emoji is a yes (e.g. 👍 to "Reply YES to get your price"). */
const YES_EMOJI = new Set(["👍", "👌", "✅", "✔", "🆗", "💯", "🤙", "🤟"]);

function keywordText(text: string): string {
  return stripWhatsAppMarkdown(text)
    .toLowerCase()
    .replace(EMOJI_CHARS, " ")
    .replace(/[!.?,]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Only emoji, all of them a thumbs up / OK / tick (any skin tone). */
function isYesEmojiOnly(text: string): boolean {
  const parts = stripWhatsAppMarkdown(text)
    .replace(/[\p{Emoji_Modifier}\u{FE0F}\u{200D}\s]+/gu, "")
    .match(/\p{Extended_Pictographic}|\p{Regional_Indicator}|./gu);
  return Boolean(parts?.length) && parts!.every((p) => YES_EMOJI.has(p));
}

export function detectWhatsAppIntent(text: string): "reset" | "agent" | "confirm" | null {
  const k = keywordText(text);
  if (!k) return isYesEmojiOnly(text) ? "confirm" : null;
  if ((WHATSAPP_BOT_KEYWORDS.reset as readonly string[]).includes(k)) return "reset";
  if ((WHATSAPP_BOT_KEYWORDS.agent as readonly string[]).includes(k)) return "agent";
  if (/\b(speak|talk|chat)\s+(to|with)\s+(a\s+)?(human|person|someone|agent|staff)\b/.test(k)) {
    return "agent";
  }
  // The website's "Need help completing your booking?" button: a person should help.
  if (/\btrouble completing my (online )?booking\b/.test(k)) return "agent";
  if ((WHATSAPP_BOT_KEYWORDS.confirm as readonly string[]).includes(k)) return "confirm";
  return null;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function addDays(isoDate: string, delta: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** "Friday", "on fri", "next Tuesday" → next such day (1–7 days ahead, London date). */
export function parseWeekdayDate(text: string, now = new Date()): string | null {
  const match = text
    .toLowerCase()
    .match(/\b(next\s+)?(mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)(?:day|nesday|rsday|urday)?\b/);
  if (!match) return null;
  const index = WEEKDAYS.findIndex((day) => day.startsWith(match[2].slice(0, 3)));
  if (index < 0) return null;
  const today = todayLondonDate(now);
  const todayIndex = new Date(`${today}T12:00:00Z`).getUTCDay();
  const ahead = ((index - todayIndex + 7) % 7) || 7;
  return addDays(today, ahead);
}

/**
 * Clock times written unambiguously: "5am", "5.30 pm", "17:30", "05:00".
 * Bare 4-digit numbers are ignored so years like 2026 are never read as times.
 */
export function extractClockTimes(text: string): string[] {
  const found: Array<{ index: number; value: string }> = [];
  const meridiem = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)/gi;
  for (const m of text.matchAll(meridiem)) {
    const value = parseUkTime(`${m[1]}${m[2] ? `:${m[2]}` : ""}${m[3].replace(/\./g, "").toLowerCase()}`);
    if (value) found.push({ index: m.index ?? 0, value });
  }
  const colon = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b(?!\s*(?:am|pm|a\.m|p\.m))/gi;
  for (const m of text.matchAll(colon)) {
    // Skip dotted dates like 14.11.2026 — but a full stop ending the sentence ("leaving 09.00.") is fine.
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 2);
    if (/^[./]\d/.test(after)) continue;
    const value = parseUkTime(`${m[1]}:${m[2]}`);
    if (value) found.push({ index: m.index ?? 0, value });
  }
  return found.sort((a, b) => a.index - b.index).map((f) => f.value);
}

/**
 * "14/11" or "5-11" with no year (UK day/month): this year, or next year once the
 * date has passed. Dotted forms are skipped because "4.30" is usually a time.
 */
export function parseShortDayMonth(text: string, now = new Date()): string | null {
  const m = text.match(/(?<![\d/-])(\d{1,2})[/-](\d{1,2})(?![\d/-])(?!\s*(?:am|pm)\b)/i);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const today = todayLondonDate(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const build = (year: number) => {
    const iso = `${year}-${pad(month)}-${pad(day)}`;
    const d = new Date(`${iso}T12:00:00Z`);
    return d.getUTCMonth() + 1 === month && d.getUTCDate() === day ? iso : null;
  };
  const year = Number(today.slice(0, 4));
  const thisYear = build(year);
  if (!thisYear) return null;
  return thisYear >= today ? thisYear : build(year + 1);
}

function bareCount(text: string): number | null {
  const k = keywordText(text);
  if (/^(none|no|zero|nothing|no bags|no luggage|no suitcases|hand luggage only)$/.test(k)) return 0;
  const words: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  };
  // The whole reply must be the count ("3", "3 people", "two bags") — not "12 Main Street".
  const m = k.match(
    /^(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:passengers?|people|persons?|pax|adults?|of us|bags?|suitcases?|cases?|please))?$/,
  );
  if (!m) return null;
  return /^\d/.test(m[1]) ? Number(m[1]) : words[m[1]];
}

function parseJourneyType(text: string): boolean | null {
  const k = keywordText(text);
  if (/\b(return|both ways|there and back|coming back|round trip)\b/.test(k)) return true;
  if (/\b(one[\s-]?way|single|just one way|no return)\b/.test(k)) return false;
  return null;
}

function looksLikeAddress(text: string): boolean {
  const k = stripWhatsAppMarkdown(text).trim();
  return k.length >= 3 && k.length <= 200 && /[a-z]/i.test(k);
}

/**
 * The airport this address names, only when it plainly is one ("Dublin Airport", "DUB",
 * "Aldergrove", "George Best"). A place in a city ("The Mercantile Hotel, Dublin",
 * "Belfast city centre") is an address, not the airport (12 Nov 2026: a Dublin hotel
 * was quoted as Dublin Airport).
 */
export function explicitAirportCode(value: string): ReturnType<typeof parseAirportCode> {
  const n = value.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  const code = parseAirportCode(value);
  if (!code) return null;
  // Just "Dublin" on its own still means the airport, as it always has for this airport service.
  if (/\bairport\b/.test(n) || /^(?:bfs|bhd|dub|dublin)$/.test(n)) return code;
  if (code === "BFS" && /\b(?:belfast international|aldergrove)\b/.test(n)) return code;
  if (code === "BHD" && /\bgeorge best\b/.test(n)) return code;
  return null;
}

export function setAirportSide(draft: WhatsAppQuoteDraft, field: "pickupAddress" | "dropoffAddress", value: string) {
  const code = explicitAirportCode(value);
  if (code) {
    draft.airportCode = code;
    draft.fromAirport = field === "pickupAddress";
    draft[field] = airportLabel(code);
  } else {
    draft[field] = value;
  }
}

type RoutePlace = { index: number; length: number; label?: string; airportCode?: QuickQuoteAirportCode };

const AIRPORT_MENTIONS: Array<{ code: QuickQuoteAirportCode; pattern: RegExp }> = [
  { code: "BFS", pattern: /\b(?:belfast international(?: airport)?|aldergrove(?: airport)?|bfs)\b/g },
  {
    code: "BHD",
    pattern:
      /\b(?:george best(?: belfast city)?(?: airport)?|belfast city airport|belfast city(?! (?:hospital|centre|center|hall|council|cemetery|library))|city airport|bhd)\b/g,
  },
  { code: "DUB", pattern: /\b(?:dublin airport|dub)\b/g },
];

/** Known places and airports named in the text, in order (no overlaps). */
function findRoutePlaces(text: string): RoutePlace[] {
  const normalised = normaliseForKnownPlaces(text);
  const places: RoutePlace[] = findKnownPlaces(text).map((p) => ({ ...p }));
  for (const { code, pattern } of AIRPORT_MENTIONS) {
    for (const m of normalised.matchAll(pattern)) {
      const index = m.index ?? 0;
      const clash = places.some((p) => index < p.index + p.length && p.index < index + m[0].length);
      if (!clash) places.push({ index, length: m[0].length, airportCode: code });
    }
  }
  places.sort((a, b) => a.index - b.index);
  // One address naming the same place twice ("Belfast International Airport, Airport Rd,
  // Aldergrove BT29 4AB") is one place, not a trip from the airport to itself.
  const merged: RoutePlace[] = [];
  for (const place of places) {
    const prev = merged[merged.length - 1];
    const samePlace =
      prev &&
      ((prev.airportCode && prev.airportCode === place.airportCode) || (prev.label && prev.label === place.label));
    const between = prev ? normalised.slice(prev.index + prev.length, place.index) : "";
    if (samePlace && !/\n|\b(?:to|from|into|then|via|and|drop|pick|destination|return|back)\b/.test(between)) {
      prev.length = place.index + place.length - prev.index;
      continue;
    }
    merged.push(place);
  }
  return merged;
}

function applyRoutePlace(
  draft: WhatsAppQuoteDraft,
  field: "pickupAddress" | "dropoffAddress",
  place: RoutePlace,
) {
  if (place.airportCode) {
    draft.airportCode = place.airportCode;
    draft.fromAirport = field === "pickupAddress";
    draft[field] = airportLabel(place.airportCode);
  } else if (place.label) {
    draft[field] = place.label;
  }
}

/**
 * "Grand Central to Belfast City airport", "from the Europa to BFS",
 * "Belfast Grand Central Station transfer to the City Airport": work out the
 * pickup and drop-off from well-known places and airports, with or without
 * "from". Returns which fields it filled.
 */
function applyKnownPlaceRoute(
  draft: WhatsAppQuoteDraft,
  text: string,
  awaiting: WhatsAppQuoteField | undefined,
): { pickup: boolean; dropoff: boolean } {
  const places = findRoutePlaces(text);
  const result = { pickup: false, dropoff: false };
  if (places.length === 0) return result;
  const normalised = normaliseForKnownPlaces(text);
  const before = (place: RoutePlace) => normalised.slice(Math.max(0, place.index - 14), place.index);
  // "Arriving into / landing at Belfast International" is where we collect them.
  const saysArriving = (place: RoutePlace) =>
    /\b(?:arriv(?:e|es|ing)|land(?:s|ing)?|fly(?:ing)? (?:back )?(?:in)?to|flight (?:in)?to|coming (?:back )?in(?:to)?)\s+(?:in|into|at|to)?\s*(?:the\s+)?$/.test(
      normalised.slice(Math.max(0, place.index - 24), place.index),
    );
  const saysTo = (place: RoutePlace) =>
    !saysArriving(place) && /\b(?:to|into|towards|for|drop(?: off)? at|going to)\s+(?:the\s+)?$/.test(before(place));
  const saysFrom = (place: RoutePlace) =>
    saysArriving(place) ||
    /\b(?:from|pick(?: me)?(?: up)? (?:at|from)|collect(?: me)? (?:at|from))\s+(?:the\s+)?$/.test(before(place));

  if (places.length >= 2) {
    const [first, second] = places;
    // "to X from Y" reverses the order; otherwise the first named place is the pickup.
    const reversed = saysTo(first) && saysFrom(second);
    const pickup = reversed ? second : first;
    const dropoff = reversed ? first : second;
    applyRoutePlace(draft, "pickupAddress", pickup);
    applyRoutePlace(draft, "dropoffAddress", dropoff);
    return { pickup: true, dropoff: true };
  }

  const [only] = places;
  // "change the pickup to the Europa" / "destination is Grand Central": the field named wins.
  const lead = normalised.slice(0, only.index);
  const namesPickup = /\b(?:pick\s*-?up|pickup|collect(?:ion)?)\b(?!.*\b(?:drop\s*-?off|dropoff|destination)\b)/.test(lead);
  const namesDropoff = /\b(?:drop\s*-?off|dropoff|destination)\b(?!.*\b(?:pick\s*-?up|pickup|collect(?:ion)?)\b)/.test(lead);
  const field: "pickupAddress" | "dropoffAddress" | null = namesPickup && !namesDropoff
    ? "pickupAddress"
    : namesDropoff && !namesPickup
      ? "dropoffAddress"
      : saysTo(only)
    ? "dropoffAddress"
    : saysFrom(only)
      ? "pickupAddress"
      : awaiting === "pickupAddress" || awaiting === "dropoffAddress"
        ? awaiting
        : only.label
          ? // A landmark alone with no direction: fill whichever end is still missing.
            !draft.pickupAddress
            ? "pickupAddress"
            : !draft.dropoffAddress
              ? "dropoffAddress"
              : null
          : null;
  if (!field) return result;
  applyRoutePlace(draft, field, only);
  if (field === "pickupAddress") result.pickup = true;
  else result.dropoff = true;
  return result;
}

/**
 * Reply to "where should we pick you up?" that also carries other details
 * ("12 Main St, Lisburn at 15:25 tomorrow"): drop the time/date words and keep
 * the address part. Returns null when nothing address-like is left.
 */
function addressPartOf(text: string, now: Date): string | null {
  let rest = text
    .replace(/\b(?:at|for|around|about|approx\.?|@)?\s*\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)/gi, " ")
    .replace(/\b(?:at|for|around|about|@)?\s*(?:[01]?\d|2[0-3])[:.][0-5]\d\b/gi, " ")
    .replace(/\b(?:on\s+)?(?:today|tomorrow|tmrw|tonight|this (?:morning|afternoon|evening))\b/gi, " ")
    .replace(/\b(?:on\s+)?(?:next\s+)?(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\b/gi, " ")
    .replace(/\b(?:on\s+)?\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/gi, " ")
    .replace(/\b(?:on\s+)?\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, "")
    .replace(/\s+(?:at|on|for|please)$/i, "")
    .trim();
  if (!rest || rest === text.trim()) return null;
  if (bareCount(rest) != null || parseJourneyType(rest) != null) return null;
  if (parseNaturalDate(rest, now) || parseRelativeDateWord(rest, now).value) return null;
  rest = rest.replace(/^(?:from|pick(?:\s*-?up)?(?:\s+(?:at|from))?)\s+/i, "");
  return looksLikeAddress(rest) && rest.length >= 4 ? rest : null;
}

/** Fill airport-side address when only the airport (and direction) is known. */
export function completeAirportLegs(draft: WhatsAppQuoteDraft) {
  if (!draft.airportCode || typeof draft.fromAirport !== "boolean") return;
  const label = airportLabel(draft.airportCode);
  if (draft.fromAirport && !draft.pickupAddress) draft.pickupAddress = label;
  if (!draft.fromAirport && !draft.dropoffAddress) draft.dropoffAddress = label;
}

type RouteSide = { airportCode?: QuickQuoteAirportCode; label?: string; address?: string };

const ROUTE_SEPARATOR = /\s+(?:going\s+to|heading\s+to|over\s+to|to|->|→|–|—|-)\s+/i;
const ROUTE_LEAD =
  /^(?:.*?\b)?(?:from|pick(?:ed|ing)?\s*-?\s*up(?:\s+(?:at|from))?|collect(?:ed|ion)?(?:\s+(?:at|from))?)\s+(?:the\s+)?/i;
/** Words that say the pickup follows: "from", "pick (me) up at", "collect from". */
const PICKUP_LEAD_WORDS =
  /\b(?:from|pick(?:ed|ing)?\s*-?\s*(?:me\s+|us\s+)?up\s+(?:at|from|in)|collect(?:ed|ion)?(?:\s+(?:me|us))?\s+(?:at|from|in))\s+/i;
const NOT_AN_ADDRESS =
  /\b(?:need|want|wanting|trying|try|hoping|wondering|would|like|looking|taxi|cab|quote|price|book(?:ing)?|lift|transfer|hi|hello|how much|can i|could i|please|going|heading|travelling|traveling|getting|get|go|taken|picked)\b/i;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*";
const ADDRESS_TAIL = new RegExp(
  String.raw`\s*(?:,\s*)?\b(?:on|at|for|by|around|about|tomorrow|today|tonight|this|next|mon|tue|wed|thu|fri|sat|sun)[a-z]*\b.*$` +
    String.raw`|\s+\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\b.*$` +
    String.raw`|\s+\d{1,2}[/.-]\d{1,2}\b.*$` +
    String.raw`|\s+\d{1,2}(?:st|nd|rd|th)?(?:\s+of)?\s+${MONTH}\b.*$` +
    String.raw`|[\s,.!]+$`,
  "i",
);

/** An airport, a well-known place, or a plain address on one side of "X to Y". */
function readRouteSide(raw: string, isPickupSide: boolean): RouteSide | null {
  const side = isPickupSide ? raw.replace(ROUTE_LEAD, "") : raw;
  const places = findRoutePlaces(side);
  if (places.length === 1) {
    const p = places[0];
    return p.airportCode ? { airportCode: p.airportCode } : { label: p.label };
  }
  if (places.length > 1) return null;
  const code = parseAirportCode(side);
  if (code) return { airportCode: code };
  const address = side.replace(ADDRESS_TAIL, "").replace(/^(?:the\s+)/i, "").trim();
  if (!looksLikeAddress(address) || address.length < 3 || NOT_AN_ADDRESS.test(address)) return null;
  // A time or date on its own ("5am", "8th November") is not a place.
  if (/^\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?$/i.test(address) || new RegExp(String.raw`^\d{1,2}(?:st|nd|rd|th)?(?:\s+of)?\s+${MONTH}$`, "i").test(address)) {
    return null;
  }
  if (bareCount(address) != null || parseJourneyType(address) != null) return null;
  return { address };
}

/**
 * "Dublin airport to Belfast", "Dublin to Grand Central", "Grand Central going to BT36 7FU",
 * "Dublin airport T2 to Lisburn": when one side of "X to Y" is an airport or a well-known
 * place, the first side is the pickup and the second the drop-off.
 */
function applySimpleRoute(draft: WhatsAppQuoteDraft, text: string) {
  // e.g. "Trying to get a quote for a taxi pick up at [town] to Belfast City airport":
  // when the message says where the pickup is ("pick up at", "from"), the route's "to" is the one
  // after it, not an earlier "trying to / want to / need to".
  const lead = text.match(PICKUP_LEAD_WORDS);
  const searchFrom = lead?.index != null ? lead.index + lead[0].length : 0;
  const sepAfter = text.slice(searchFrom).match(ROUTE_SEPARATOR);
  const sep = sepAfter && sepAfter.index != null ? { index: sepAfter.index + searchFrom, 0: sepAfter[0] } : null;
  if (!sep) return;
  const left = text.slice(0, sep.index);
  const right = text.slice(sep.index + sep[0].length);
  if (/\bfrom\b/i.test(right) && !/\bfrom\b/i.test(left)) return; // "to X from Y" is handled elsewhere
  // "Change the pickup to the Europa": a correction, handled by the field-change logic.
  if (/\b(?:change|changing|instead|actually|switch|swap|make it|move)\b/i.test(left)) return;
  if (/\b(?:pick\s*-?\s*up|pickup|drop\s*-?\s*off|dropoff|destination|address)[\s,.]*$/i.test(left)) return;
  const from = readRouteSide(left, true);
  const to = readRouteSide(right, false);
  if (!from && !to) return;
  if (!(from?.airportCode || from?.label || to?.airportCode || to?.label)) {
    // Two plain addresses: only a clear postcode/house-number pickup, as before.
    if (from?.address && /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b|^\d+[a-z]?,?\s+\p{L}/iu.test(from.address)) {
      if (!draft.pickupAddress || from.address.toLowerCase().startsWith(draft.pickupAddress.toLowerCase())) {
        draft.pickupAddress = from.address;
      }
    }
    return;
  }
  const apply = (field: "pickupAddress" | "dropoffAddress", side: RouteSide | null) => {
    if (!side) return;
    if (side.airportCode) {
      draft.airportCode = side.airportCode;
      draft.fromAirport = field === "pickupAddress";
      draft[field] = airportLabel(side.airportCode);
    } else if (side.label) {
      draft[field] = side.label;
    } else if (side.address) {
      draft[field] = side.address;
    }
  };
  // The other field may hold an airport set the wrong way round by the general parser.
  if (from && !to && draft.dropoffAddress && draft.dropoffAddress === airportLabel(from.airportCode ?? "BFS") && from.airportCode) {
    delete draft.dropoffAddress;
  }
  if (to && !from && draft.pickupAddress && to.airportCode && draft.pickupAddress === airportLabel(to.airportCode)) {
    delete draft.pickupAddress;
  }
  apply("pickupAddress", from);
  apply("dropoffAddress", to);
}

const STREET_WORDS =
  /\b(?:road|rd|street|st|avenue|ave|lane|ln|drive|dr|way|crescent|cres|close|gardens|gdns|grove|hill|place|pl|terrace|court|ct|view|square|sq|manor|park|row|walk|mews|green|brae|heights|meadows|rise|vale|glen|wood|lodge|parade|boulevard|quay|wharf|estate|cottages|farm|town ?land)\b/i;
const BUSINESS_WORDS =
  /\b(?:hotel|inn|lodge|hospital|clinic|station|airport|port|terminal|harbour|ferry|university|college|school|campus|centre|center|arena|stadium|golf|club|church|chapel|bar|pub|restaurant|cafe|shop|store|tesco|asda|sainsbury'?s?|lidl|aldi|ltd|limited|house|hall|castle|museum|zoo|theatre|cinema|office|offices|depot|works|factory|marina|cathedral|abbey|leisure|spa|resort|retail|outlet|mall|plaza|exchange|barracks|prison|council|court ?house)\b/i;
const POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b|\b[AC-FHKNPRTV-Y]\d{2}\s?[0-9AC-FHKNPRTV-Y]{4}\b/i;

/**
 * Just a town or city ("Lisburn", "Belfast", "Newry") — not precise enough to price a
 * pickup. Postcodes, house numbers, streets, airports, well-known places and businesses
 * (hotel, hospital, station…) are fine.
 */
export function isWhatsAppTownOnlyAddress(value: string | undefined): boolean {
  const v = (value ?? "").trim();
  // "Dublin city" / "Dublin, Ireland" is a city, not the airport (12 Nov 2026).
  if (!v || explicitAirportCode(v) || findKnownPlaces(v).length) return false;
  if (/\d/.test(v) || POSTCODE.test(v) || STREET_WORDS.test(v) || BUSINESS_WORDS.test(v)) return false;
  const words = v.replace(/[,.]/g, " ").split(/\s+/).filter(Boolean);
  return words.length <= 3;
}

/**
 * "My drop off is 14D Sample Road, Antrim", "My destination from the airport would be:
 * <address>", "Pickup address: 12 Main St": the address after a labelled pickup / drop-off.
 */
function applyLabelledAddresses(draft: WhatsAppQuoteDraft, text: string) {
  const labels: Array<["pickupAddress" | "dropoffAddress", RegExp]> = [
    ["pickupAddress", /\b(?:pick\s*-?\s*up|collection)(?:\s+(?:address|point|location|place))?(?:\s+(?:is|will be|would be|=))?\s*[:\-]?\s*/gi],
    [
      "dropoffAddress",
      /\b(?:drop\s*-?\s*off|destination)(?:\s+(?:address|point|location|place))?(?:\s+from\s+the\s+airport)?(?:\s+(?:is|will be|would be|=))?\s*[:\-]?\s*/gi,
    ],
  ];
  for (const [field, pattern] of labels) {
    for (const m of text.matchAll(pattern)) {
      // Label words only: "is/would be" or a colon must follow, so "pick up time" etc. are skipped.
      if (!/(?:is|be|=|:|-)\s*$/i.test(m[0])) continue;
      const after = text.slice((m.index ?? 0) + m[0].length).replace(/^\s+/, "");
      const value = (after.split(/\n/)[0] ?? "").replace(/[\s.,;!]+$/, "").trim();
      if (value.length < 3 || value.length > 160 || !looksLikeAddress(value) || NOT_AN_ADDRESS.test(value)) continue;
      if (/^(?:time|date|at)\b/i.test(value)) continue;
      // The same street again without the postcode: keep the fuller address we already have.
      const existing = draft[field];
      const key = (v: string) => v.toLowerCase().replace(/\broad\b/g, "rd").replace(/\bstreet\b/g, "st").replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 3).join(" ");
      if (existing && POSTCODE.test(existing) && !POSTCODE.test(value) && key(existing) === key(value)) break;
      setAirportSide(draft, field, value);
      if (field === "dropoffAddress" && draft.pickupAddress && draft.pickupAddress === draft.dropoffAddress) delete draft.pickupAddress;
      break;
    }
  }
}

/**
 * Merge one customer message into the draft. Returns true when anything changed.
 */
export function applyCustomerMessage(
  conversation: WhatsAppConversation,
  rawText: string,
  now = new Date(),
): boolean {
  const text = stripWhatsAppMarkdown(rawText).trim();
  if (!text) return false;
  const before = JSON.stringify(conversation.draft);
  const draft: WhatsAppQuoteDraft = { ...conversation.draft };
  const parsed = parseQuickQuoteMessage(text, now);
  const awaiting = conversation.awaiting;
  const hasRouteWords = /\b(from|to|pick\s*-?up|drop\s*-?off|destination)\b/i.test(text);

  // Addresses — a bare reply to "what's your pickup address?" is the whole address.
  if ((awaiting === "pickupAddress" || awaiting === "dropoffAddress") && !hasRouteWords) {
    const otherDetail =
      bareCount(text) != null ||
      extractClockTimes(text).length > 0 ||
      parseJourneyType(text) != null ||
      Boolean(parsed.outboundDate.value || parseRelativeDateWord(text, now).value || parseWeekdayDate(text, now));
    if (looksLikeAddress(text) && !otherDetail) {
      setAirportSide(draft, awaiting, text);
    } else if (otherDetail) {
      // "Belfast grand central at 15:25": keep the address, the time is read below.
      const address = addressPartOf(text, now);
      if (address) setAirportSide(draft, awaiting, address);
    }
  } else {
    if (parsed.pickupAddress.value) draft.pickupAddress = parsed.pickupAddress.value;
    if (parsed.dropoffAddress.value) draft.dropoffAddress = parsed.dropoffAddress.value;
    if (parsed.airportCode.value) draft.airportCode = parsed.airportCode.value;
    if (typeof parsed.fromAirport.value === "boolean") draft.fromAirport = parsed.fromAirport.value;
  }

  // We asked for the full address after just a town: keep the town with the street.
  if (awaiting === "pickupAddress" || awaiting === "dropoffAddress") {
    const before = conversation.draft[awaiting];
    const after = draft[awaiting];
    if (before && after && after !== before && isWhatsAppTownOnlyAddress(before) &&
        !after.toLowerCase().includes(before.toLowerCase()) && !parseAirportCode(after) && !findKnownPlaces(after).length &&
        !POSTCODE.test(after)) {
      draft[awaiting] = `${after.replace(/[\s,]+$/, "")}, ${before}`;
    }
  }

  // Well-known places ("Grand Central", "the Europa") and "X to Y" without "from".
  applyKnownPlaceRoute(draft, text, awaiting);
  applySimpleRoute(draft, text);
  applyLabelledAddresses(draft, text);
  for (const field of ["pickupAddress", "dropoffAddress"] as const) {
    // A typed reply that names a known place ("belfast grand central") uses its full address.
    const value = draft[field];
    if (value && value !== conversation.draft[field]) {
      const places = findKnownPlaces(value);
      if (places.length === 1 && !parseAirportCode(value)) draft[field] = places[0].label;
    }
  }

  // Journey type — the parser defaults to one-way; only take what the customer said.
  const journeyType = parseJourneyType(text);
  if (journeyType != null) draft.returnJourney = journeyType;
  if (draft.returnJourney === false) {
    delete draft.returnDate;
    delete draft.returnTime;
  }

  // "Make it a return on 2/11 at 9pm" — once the outward leg is known, a message that
  // switches to a return with a single date/time is about the return leg.
  const returnLegOnly =
    awaiting === "returnDate" ||
    awaiting === "returnTime" ||
    (journeyType === true && Boolean(conversation.draft.outboundDate) && !parsed.returnDate.value);

  // Dates.
  const explicitDate =
    parsed.outboundDate.value ??
    parseNaturalDate(text, now) ??
    parseQuickQuoteMessage(text.replace(/(\d)(st|nd|rd|th)?\s+of\s+/gi, "$1$2 "), now).outboundDate.value ??
    parseRelativeDateWord(text, now).value ??
    parseWeekdayDate(text, now) ??
    parseShortDayMonth(text, now);
  // "Late tonight (1.40am, so technically Sunday 1st November)" on a one-way trip: the
  // calendar date is what they mean, not a second (return) date.
  const oneWay = draft.returnJourney !== true && journeyType !== true;
  const relativeOutbound = /^(?:today|tonight|tomorrow)$/i.test(String(parsed.outboundDate.raw ?? ""));
  const calendarDate = oneWay && relativeOutbound && parsed.returnDate.value ? parsed.returnDate.value : null;
  if (returnLegOnly) {
    if (explicitDate) draft.returnDate = explicitDate;
  } else if (calendarDate) {
    draft.outboundDate = calendarDate;
  } else {
    if (explicitDate) draft.outboundDate = explicitDate;
    if (parsed.returnDate.value && !oneWay) draft.returnDate = parsed.returnDate.value;
  }

  // Times — first clock time is the pickup, a second one on a return is the return pickup.
  const times = extractClockTimes(text).filter((t) => t !== parsed.flightTime.value);
  const bareTime = times.length === 0 && awaiting ? parseUkTime(text) : null;
  if (returnLegOnly) {
    const value = times[0] ?? (awaiting === "returnTime" ? bareTime : null);
    if (value) draft.returnTime = value;
  } else if (times.length > 0) {
    draft.outboundTime = times[0];
    if (times[1] && (draft.returnJourney || journeyType)) draft.returnTime = times[1];
  } else if (bareTime && awaiting === "outboundTime") {
    draft.outboundTime = bareTime;
  }

  // Counts.
  if (parsed.passengers.value != null) draft.passengers = parsed.passengers.value;
  if (parsed.suitcases.value != null) draft.suitcases = parsed.suitcases.value;
  else if (/\b(?:no|zero|0)\s+(?:luggage|bags?|suitcases?|cases)\b|\bhand luggage only\b/i.test(text)) draft.suitcases = 0;
  if (awaiting === "passengers" && parsed.passengers.value == null) {
    const n = bareCount(text);
    if (n != null && n > 0) draft.passengers = n;
  }
  if (awaiting === "suitcases" && parsed.suitcases.value == null) {
    const n = bareCount(text);
    if (n != null) draft.suitcases = n;
  }

  if (parsed.flightNumber.value) draft.flightNumber = parsed.flightNumber.value;

  completeAirportLegs(draft);
  conversation.draft = draft;
  return JSON.stringify(draft) !== before;
}

/**
 * The next detail a price still needs. `scheduleUpFront` false = the date and time are not
 * needed before the price (no evening, night or weekend surcharge is on); a date or time the
 * customer gives anyway is still kept and used.
 */
export function nextMissingField(draft: WhatsAppQuoteDraft, scheduleUpFront = true): WhatsAppQuoteField | null {
  if (!draft.pickupAddress) return "pickupAddress";
  if (!draft.dropoffAddress) return "dropoffAddress";
  if (scheduleUpFront && !draft.outboundDate) return "outboundDate";
  if (scheduleUpFront && !draft.outboundTime) return "outboundTime";
  if (draft.passengers == null) return "passengers";
  if (draft.suitcases == null) return "suitcases";
  if (draft.returnJourney == null) return "returnJourney";
  if (scheduleUpFront && draft.returnJourney && !draft.returnDate) return "returnDate";
  if (scheduleUpFront && draft.returnJourney && !draft.returnTime) return "returnTime";
  return null;
}

/** Whether this chat asks for the date and time before the price (see WhatsAppConversation.scheduleUpFront). */
export function conversationAsksSchedule(
  conversation: Pick<WhatsAppConversation, "scheduleUpFront"> | null | undefined,
): boolean {
  return conversation?.scheduleUpFront !== false;
}

const QUESTIONS: Record<WhatsAppQuoteField, string> = {
  pickupAddress: "Where should we pick you up? Please send the full address with postcode, or the airport name.",
  dropoffAddress: "And where are you going? Please send the full address with postcode, or the airport name.",
  outboundDate: "What date do you need the taxi? (e.g. 14/11 or Friday)",
  outboundTime: "What time should we pick you up? (e.g. 5am or 17:30)",
  passengers: "How many passengers?",
  suitcases: "How many suitcases? (reply 0 if none)",
  returnJourney: "Is this one way, or do you need a return journey too?",
  returnDate: "What date is your return journey?",
  returnTime: "What time should we pick you up for the return?",
};

export function buildWhatsAppQuestion(field: WhatsAppQuoteField): string {
  return QUESTIONS[field];
}

const FIELD_LABELS: Record<WhatsAppQuoteField, string> = {
  pickupAddress: "the pickup address or postcode",
  dropoffAddress: "where they are going (address, postcode or airport)",
  outboundDate: "the date of the journey",
  outboundTime: "the pickup time",
  passengers: "how many passengers",
  suitcases: "how many suitcases (0 is fine)",
  returnJourney: "whether it is one way or a return",
  returnDate: "the date of the return journey",
  returnTime: "the pickup time for the return journey",
};

/** Plain description of a journey detail, for the AI prompt. */
export function describeWhatsAppField(field: WhatsAppQuoteField): string {
  return FIELD_LABELS[field];
}

/** Only the details collected so far (no placeholders), for the AI prompt. */
export function describeWhatsAppDraft(draft: WhatsAppQuoteDraft): string {
  const lines = [
    draft.pickupAddress && `From: ${draft.pickupAddress}`,
    draft.dropoffAddress && `To: ${draft.dropoffAddress}`,
    draft.outboundDate && `Date: ${displayDate(draft.outboundDate)}`,
    draft.outboundTime && `Pickup time: ${draft.outboundTime}`,
    draft.passengers != null && `Passengers: ${draft.passengers}`,
    draft.suitcases != null && `Suitcases: ${draft.suitcases}`,
    draft.returnJourney === false && "One way",
    draft.returnJourney === true &&
      `Return: ${draft.returnDate ? displayDate(draft.returnDate) : "date to confirm"}${draft.returnTime ? ` at ${draft.returnTime}` : ""}`,
    draft.flightNumber && `Flight: ${draft.flightNumber}`,
  ].filter(Boolean);
  return lines.join("\n");
}

/** First name for the greeting, skipping business-style profile names ("My Airport Taxi NI"). */
function greetingName(name?: string): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  if (/\b(taxis?|cabs?|ltd|limited|services?|airport|transfers?|travel|tours?|company|co)\b/i.test(trimmed)) {
    return null;
  }
  const first = trimmed.split(/\s+/)[0];
  return /^\p{L}[\p{L}'-]{1,}$/u.test(first) ? first : null;
}

export function buildWhatsAppWelcome(name?: string): string {
  const first = greetingName(name);
  const greeting = first ? `Hi ${first}` : "Hi";
  return (
    `${greeting}, thanks for messaging ${BUSINESS_NAME} 🚕\n\n` +
    `How can I help today? Tap an option below, or just type your message — ask me anything, ` +
    `tell me about a journey for a fixed price, or send your booking reference.`
  );
}

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-10-30" → "Fri 30 Oct 2026" (no locale/ICU dependence). */
function displayDate(isoDate: string): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return `${SHORT_DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function buildWhatsAppSummary(draft: WhatsAppQuoteDraft): string {
  const lines = [
    `📍 *From:* ${draft.pickupAddress}`,
    `🏁 *To:* ${draft.dropoffAddress}`,
  ];
  // No date or time yet (they are only asked for when a time-based surcharge is on): leave the
  // line out rather than show "— at —". The customer chooses them on the booking link.
  if (draft.outboundDate || draft.outboundTime) {
    lines.push(
      `📅 *Pickup:* ${draft.outboundDate ? displayDate(draft.outboundDate) : "—"} at ${draft.outboundTime ?? "—"}`,
    );
  }
  if (draft.returnJourney) {
    lines.push(
      draft.returnDate || draft.returnTime
        ? `🔁 *Return:* ${draft.returnDate ? displayDate(draft.returnDate) : "—"} at ${draft.returnTime ?? "—"}`
        : "🔁 *Return journey*",
    );
  } else {
    lines.push("➡️ *One way*");
  }
  lines.push(`👥 *Passengers:* ${draft.passengers}   🧳 *Suitcases:* ${draft.suitcases}`);
  if (whatsAppReturnGroupDiffers(draft)) {
    lines.push(
      `👥 *Return:* ${whatsAppReturnPassengers(draft)} passengers   🧳 *Suitcases:* ${whatsAppReturnSuitcases(draft)}`,
    );
  }
  if (draft.flightNumber) lines.push(`✈️ *Flight:* ${draft.flightNumber}`);
  return lines.join("\n");
}

/** Problems that stop us quoting automatically. `handoff` means pass to the team. */
export function validateWhatsAppDraft(
  draft: WhatsAppQuoteDraft,
  now = new Date(),
): { message: string; handoff?: boolean; clear?: WhatsAppQuoteField[]; keep?: boolean; ask?: WhatsAppQuoteField } | null {
  const today = todayLondonDate(now);
  // "From Belfast International to Belfast International": ask for the other address.
  const samePlace =
    draft.pickupAddress &&
    draft.dropoffAddress &&
    (draft.pickupAddress.trim().toLowerCase() === draft.dropoffAddress.trim().toLowerCase() ||
      // Only places that plainly are the airport: a Dublin hotel isn't Dublin Airport (12 Nov 2026).
      (explicitAirportCode(draft.pickupAddress) != null &&
        explicitAirportCode(draft.pickupAddress) === explicitAirportCode(draft.dropoffAddress)));
  if (samePlace) {
    const place = draft.pickupAddress!;
    return {
      message:
        `Your pickup and drop-off are both ${place}. If we're collecting you there, where are you going? ` +
        `If you're going there, where should we pick you up? A postcode or full address is perfect.`,
      clear: draft.fromAirport === false ? ["pickupAddress"] : ["dropoffAddress"],
    };
  }
  for (const field of ["pickupAddress", "dropoffAddress"] as const) {
    const town = draft[field];
    if (town && isWhatsAppTownOnlyAddress(town)) {
      return {
        message:
          field === "pickupAddress"
            ? `Thanks! What's the full pickup address in ${town}? A house number and street, or a postcode, is perfect.`
            : `Thanks! What's the full address you're going to in ${town}? A house number and street, or a postcode — or the name of the hotel or business.`,
        keep: true,
        ask: field,
      };
    }
  }
  if (draft.outboundDate && draft.outboundDate < today) {
    return {
      message: "That date looks like it's in the past. What date do you need the taxi?",
      clear: ["outboundDate"],
    };
  }
  if (draft.returnJourney && draft.returnDate && draft.outboundDate && draft.returnDate < draft.outboundDate) {
    return {
      message: "The return date is before the outward date. What date is your return journey?",
      clear: ["returnDate"],
    };
  }
  // Up to 8 passengers are priced by the booking system, or handed to the team when the minibus is on request; bigger groups go to the team.
  const largest = Math.max(draft.passengers ?? 0, draft.returnJourney ? (draft.returnPassengers ?? 0) : 0);
  if (largest > WHATSAPP_MAX_PASSENGERS) {
    return {
      message:
        `For groups of more than ${WHATSAPP_MAX_PASSENGERS} we'll check which vehicles are available for you. ` +
        `A member of our team will reply here with a price shortly.`,
      handoff: true,
    };
  }
  return null;
}

/** Booking links normally last 24 hours. */
export const WHATSAPP_QUOTE_LINK_HOURS = 24;
/** Pickups less than 24 hours away: the link lasts 2 hours, because availability changes fast. */
export const WHATSAPP_SHORT_NOTICE_LINK_HOURS = 2;

/** Hours the booking link stays valid: 2 when the pickup is under 24 hours away, otherwise 24. */
export function whatsAppQuoteLinkHours(draft: WhatsAppQuoteDraft, now = new Date()): number {
  if (!draft.outboundDate || !draft.outboundTime) return WHATSAPP_QUOTE_LINK_HOURS;
  const pickup = parseLondonLocalDateTime(draft.outboundDate, draft.outboundTime);
  if (!pickup) return WHATSAPP_QUOTE_LINK_HOURS;
  const hoursAway = (pickup.getTime() - now.getTime()) / 3_600_000;
  return hoursAway < 24 ? WHATSAPP_SHORT_NOTICE_LINK_HOURS : WHATSAPP_QUOTE_LINK_HOURS;
}

function linkValidityLabel(hours: number): string {
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/**
 * Which pickups the booking has: at an airport, at an address, or one of each (returns).
 * "unverified": flagged as an airport pickup, but the pickup address is somewhere else.
 */
export type WhatsAppPickupWaiting = QuoteWaitingKind;

/**
 * The quoted journey as the benefits need it: both addresses as well as the airport code and
 * direction, the pickup date and time (for the cancellation window) and what the fare contains.
 * A WhatsApp draft and a priced Quick Quote journey both fit.
 */
export type WhatsAppBenefitsJourney = QuotedJourneyFacts;

/** Worked out by shared/quote-benefits.ts, from the addresses first and the flags second. */
export function whatsAppPickupWaiting(journey: WhatsAppBenefitsJourney, now: Date = new Date()): WhatsAppPickupWaiting {
  return quoteBenefitsForQuotedJourney(journey, now).waiting;
}

/**
 * What this booking includes — shown with the price and when a customer says it's too much.
 * The lines come from shared/quote-benefits.ts, the one source every quotation channel uses.
 */
export function buildWhatsAppBookingBenefits(journey: WhatsAppBenefitsJourney, now: Date = new Date()): string {
  return [`*What's included:*`, ...formatQuoteBenefitLines(quoteBenefitsForQuotedJourney(journey, now))].join("\n");
}

/** Largest group the chat prices itself: the 8-Seater Minibus carries up to 8. */
export const WHATSAPP_MAX_PASSENGERS = QUICK_QUOTE_MINIBUS_MAX_PASSENGERS;
/** The public quote tool's top suitcase choice for the 7 Seater ("5 or more"). */
const SEVEN_SEATER_SUITCASE_CAP = 5;

/** 5–8 passengers, or more than 4 suitcases, need the 8-Seater Minibus (cars take up to 4 and 4). */
export function whatsAppNeedsSevenSeater(passengers?: number, suitcases?: number): boolean {
  return (passengers ?? 0) > QUICK_QUOTE_SALOON_MAX_PASSENGERS || (suitcases ?? 0) > QUICK_QUOTE_SALOON_MAX_PASSENGERS;
}

export function whatsAppReturnPassengers(draft: WhatsAppQuoteDraft): number | undefined {
  return draft.returnPassengers ?? draft.passengers;
}

export function whatsAppReturnSuitcases(draft: WhatsAppQuoteDraft): number | undefined {
  return draft.returnSuitcases ?? draft.suitcases;
}

/** A return where the group coming back is a different size from the group going out. */
export function whatsAppReturnGroupDiffers(draft: WhatsAppQuoteDraft): boolean {
  if (!draft.returnJourney) return false;
  return (
    whatsAppReturnPassengers(draft) !== draft.passengers || whatsAppReturnSuitcases(draft) !== draft.suitcases
  );
}

/**
 * The quotes one WhatsApp price needs. Normally one. When the return group needs a different
 * vehicle from the outward group (e.g. 6 out in the 7 Seater, 4 back in a car), the two legs
 * are priced as separate one-way journeys, as the team does by hand.
 */
export function whatsAppQuoteLegs(draft: WhatsAppQuoteDraft): Array<{ leg: "both" | WhatsAppJourneyLeg; draft: WhatsAppQuoteDraft }> {
  if (!whatsAppReturnGroupDiffers(draft)) return [{ leg: "both", draft }];
  const backPassengers = whatsAppReturnPassengers(draft);
  const backSuitcases = whatsAppReturnSuitcases(draft);
  if (
    whatsAppNeedsSevenSeater(draft.passengers, draft.suitcases) ===
    whatsAppNeedsSevenSeater(backPassengers, backSuitcases)
  ) {
    // Same vehicle both ways: one return quote sized for the bigger group.
    return [
      {
        leg: "both",
        draft: {
          ...draft,
          passengers: Math.max(draft.passengers ?? 0, backPassengers ?? 0),
          suitcases: Math.max(draft.suitcases ?? 0, backSuitcases ?? 0),
        },
      },
    ];
  }
  const base: WhatsAppQuoteDraft = { ...draft, returnJourney: false };
  delete base.returnDate;
  delete base.returnTime;
  delete base.returnPassengers;
  delete base.returnSuitcases;
  // The flight number belongs to whichever leg collects at the airport.
  const outbound: WhatsAppQuoteDraft = { ...base };
  if (draft.fromAirport !== true) delete outbound.flightNumber;
  const back: WhatsAppQuoteDraft = {
    ...base,
    pickupAddress: draft.dropoffAddress,
    dropoffAddress: draft.pickupAddress,
    pickupPlaceId: draft.dropoffPlaceId,
    dropoffPlaceId: draft.pickupPlaceId,
    fromAirport: draft.airportCode ? draft.fromAirport !== true : draft.fromAirport,
    outboundDate: draft.returnDate,
    outboundTime: draft.returnTime,
    passengers: backPassengers,
    suitcases: backSuitcases,
  };
  if (!back.pickupPlaceId) delete back.pickupPlaceId;
  if (!back.dropoffPlaceId) delete back.dropoffPlaceId;
  if (!back.outboundDate) delete back.outboundDate;
  if (!back.outboundTime) delete back.outboundTime;
  if (draft.fromAirport === true) delete back.flightNumber;
  return [
    { leg: "outbound", draft: outbound },
    { leg: "return", draft: back },
  ];
}

/** Body for createPricedQuickQuote — website pricing engine, no discount. */
export function whatsAppDraftToQuoteBody(draft: WhatsAppQuoteDraft, now = new Date()): Record<string, unknown> {
  const linkHours = whatsAppQuoteLinkHours(draft, now);
  const sevenSeater = whatsAppNeedsSevenSeater(draft.passengers, draft.suitcases);
  return {
    pickupAddress: draft.pickupAddress,
    dropoffAddress: draft.dropoffAddress,
    // Confirmed addresses price from the exact Google place, as on the website.
    ...(draft.pickupPlaceId ? { pickupPlaceId: draft.pickupPlaceId } : {}),
    ...(draft.dropoffPlaceId ? { dropoffPlaceId: draft.dropoffPlaceId } : {}),
    airportCode: draft.airportCode ?? null,
    fromAirport: draft.fromAirport ?? null,
    journeyMode: draft.returnJourney ? "return" : "one-way",
    outboundDate: draft.outboundDate,
    outboundTime: draft.outboundTime,
    returnDate: draft.returnJourney ? draft.returnDate : "",
    returnTime: draft.returnJourney ? draft.returnTime : "",
    passengers: draft.passengers,
    // The 7 Seater's largest luggage choice is "5 or more", as on the website.
    suitcases: sevenSeater ? Math.min(draft.suitcases ?? 0, SEVEN_SEATER_SUITCASE_CAP) : draft.suitcases,
    flightNumber: draft.flightNumber ?? "",
    // Groups of 5–7 (or more than 4 cases) price the 7 Seater, as on the website.
    vehicleChoice: sevenSeater ? "Minibus" : "Saloon",
    // Quote the fare without the optional Express terminal (barrier) fee; the
    // customer can add it on the booking page.
    expressDropOffSelected: false,
    priceSource: "website-pricing-engine",
    // Short-notice pickups: a 2-hour link (ttlSeconds is used when validityMode is omitted).
    ...(linkHours === WHATSAPP_QUOTE_LINK_HOURS
      ? { validityMode: "24h" }
      : { ttlSeconds: linkHours * 60 * 60 }),
  };
}

/** Matches whatsAppSendQuoteHref's first line (src/lib/whatsapp-journey-context.ts). */
export function isWhatsAppSendQuoteMessage(text: string): boolean {
  return /^\s*hi,?\s+please send me this quote\b/i.test(text);
}

export function shortNoticeNote(linkHours?: number): string {
  return linkHours === WHATSAPP_SHORT_NOTICE_LINK_HOURS
    ? `⏳ Your pickup is less than 24 hours away and availability changes quickly, so this price is held for ${linkValidityLabel(linkHours)}.\n\n`
    : "";
}

export function buildWhatsAppQuoteReply(input: {
  amountLabel: string;
  bookingUrl: string;
  /** The quoted journey: decides which waiting time is shown. */
  journey?: WhatsAppBenefitsJourney;
  /** For tests: the time the quotation is made (decides whether free cancellation is still open). */
  now?: Date;
  /** How long the booking link lasts (24, or 2 for pickups under 24 hours away). */
  linkHours?: number;
  /** Kept for callers; the optional Express fee is shown on the booking page, not in the chat. */
  optionalExpressFeeLabel?: string | null;
  /** Short notice or a request-only period: the link sends a request we confirm first. */
  requestOnly?: boolean;
  /** False when the customer has not given a date and time: they choose them on the booking link. */
  scheduleChosen?: boolean;
  /** Set for a group in the 7 Seater, so the customer knows which vehicle the price is for. */
  sevenSeater?: boolean;
}): string {
  const priceLine = input.sevenSeater
    ? `Your fixed price in an *8-Seater Minibus* is *${input.amountLabel}* ✅`
    : `Your fixed price is *${input.amountLabel}* ✅`;
  const toBook =
    input.scheduleChosen === false
      ? "To book, choose your pickup date and time and pay securely here"
      : "To book, check your details and pay securely here";
  if (input.requestOnly) {
    return (
      `${priceLine}\n\n` +
      `${buildWhatsAppBookingBenefits(input.journey ?? {}, input.now)}\n\n` +
      `⏳ Book now and we'll confirm your booking shortly. Your card is held for the fare and only charged once we confirm. If we can't do it, the funds are released right away.\n\n` +
      `${toBook} (link valid for ${linkValidityLabel(input.linkHours ?? WHATSAPP_QUOTE_LINK_HOURS)}):\n${input.bookingUrl}\n\n` +
      `Need to change something? Just tell me. Reply *NEW* for a new quote.`
    );
  }
  return (
    `${priceLine}\n\n` +
    `${buildWhatsAppBookingBenefits(input.journey ?? {}, input.now)}\n\n` +
    shortNoticeNote(input.linkHours) +
    `${toBook} (link valid for ${linkValidityLabel(input.linkHours ?? WHATSAPP_QUOTE_LINK_HOURS)}):\n${input.bookingUrl}\n\n` +
    `Need to change something? Just tell me (e.g. "3 passengers" or "make it a return"). Reply *NEW* for a new quote.`
  );
}

/** A 7 Seater price the booking system couldn't give online: the team prices it. */
/**
 * A group for the 8-Seater Minibus (more than 4 passengers or suitcases), as on the website: the
 * starting price first, then the exact fare and availability confirmed by the owner (owner,
 * 31 Dec 2026: "Make sure they know the from price"). The starting price is only named when it is
 * believable for the journey (#1429 rule: above what a Saloon costs, owner's pricing loaded);
 * otherwise the line names the vehicle only.
 */
export function buildWhatsAppLargeGroupFromLine(fromGbp: number | null = null): string {
  return fromGbp
    ? `For groups of more than 4, or more than 4 suitcases, we use our 8-Seater Minibus, which starts from *£${fromGbp}*.`
    : "For groups of more than 4, or more than 4 suitcases, we use our 8-Seater Minibus.";
}

/** The 8-Seater Minibus couldn't be priced online (it's on request): the starting price, then the owner confirms. */
export function buildWhatsAppLargeGroupRequestReply(fromGbp: number | null = null): string {
  return (
    `Thanks! ${buildWhatsAppLargeGroupFromLine(fromGbp)} ` +
    "Your exact price depends on the journey: we'll check availability and send it to you here shortly."
  );
}

export const WHATSAPP_SEVEN_SEATER_HANDOFF_REPLY =
  "Thanks! For your group we'll check our 8-Seater Minibus is available. A member of our team will reply here with a price shortly.";

/** Two one-way prices: the return group needs a different vehicle from the outward group. */
export function buildWhatsAppSplitQuoteReply(input: {
  legs: Array<{
    leg: WhatsAppJourneyLeg;
    amountLabel: string;
    bookingUrl: string;
    passengers?: number;
    sevenSeater: boolean;
    linkHours: number;
  }>;
  journey?: WhatsAppBenefitsJourney;
  /** For tests: the time the quotation is made (decides whether free cancellation is still open). */
  now?: Date;
  requestOnly?: boolean;
  scheduleChosen?: boolean;
}): string {
  const vehicle = (sevenSeater: boolean) => (sevenSeater ? "8-Seater Minibus" : "car");
  const blocks = input.legs.map((leg) => {
    const title = leg.leg === "return" ? "Return journey" : "Outward journey";
    const who = leg.passengers != null ? `${leg.passengers} ${leg.passengers === 1 ? "passenger" : "passengers"}, ` : "";
    return (
      `*${title}* (${who}${vehicle(leg.sevenSeater)}): *${leg.amountLabel}* ✅\n` +
      `Book here (link valid for ${linkValidityLabel(leg.linkHours)}):\n${leg.bookingUrl}`
    );
  });
  const hold = input.legs.some((leg) => leg.linkHours === WHATSAPP_SHORT_NOTICE_LINK_HOURS)
    ? shortNoticeNote(WHATSAPP_SHORT_NOTICE_LINK_HOURS)
    : "";
  const request = input.requestOnly
    ? `⏳ Book now and we'll confirm your booking shortly. Your card is held for the fare and only charged once we confirm. If we can't do it, the funds are released right away.\n\n`
    : "";
  const howTo =
    input.scheduleChosen === false
      ? "As your group is a different size each way, each journey has its own fixed price. Choose your pickup date and time and pay for each one securely below."
      : "As your group is a different size each way, each journey has its own fixed price and booking link.";
  return (
    `${howTo}\n\n` +
    `${blocks.join("\n\n")}\n\n` +
    `${buildWhatsAppBookingBenefits(input.journey ?? {}, input.now)}\n\n` +
    request +
    hold +
    `Need to change something? Just tell me. Reply *NEW* for a new quote.`
  );
}

export function buildWhatsAppQuoteFailedReply(reason?: string): string {
  return (
    `Sorry, I couldn't price that journey automatically${reason ? ` (${reason.replace(/\.$/, "")})` : ""}.\n\n` +
    `Please check both addresses include a town or postcode and send me the corrected address.`
  );
}

export type WhatsAppJourneyLeg = "outbound" | "return";

const ALT_CHOICE = /^alt (out|ret) (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/;

function parseAlternativeTimeChoice(
  text: string,
): { leg: WhatsAppJourneyLeg; tripDate: string; tripTime: string } | null {
  const m = text.trim().toLowerCase().match(ALT_CHOICE);
  if (!m) return null;
  return { leg: m[1] === "ret" ? "return" : "outbound", tripDate: m[2], tripTime: m[3] };
}

/** "Fri 05:45" buttons for the nearest free times (max 3). */
export function buildWhatsAppAlternativeTimeButtons(
  leg: WhatsAppJourneyLeg,
  times: Array<{ tripDate: string; tripTime: string }>,
): WhatsAppBotButton[] {
  return times.slice(0, 3).map(({ tripDate, tripTime }) => ({
    id: `txt:alt ${leg === "return" ? "ret" : "out"} ${tripDate} ${tripTime}`,
    title: `🕐 ${displayDate(tripDate).split(" ").slice(0, 3).join(" ")} ${tripTime}`.slice(0, 20),
  }));
}

/** Reply when the requested time can't be booked. */
export function buildWhatsAppUnavailableReply(input: {
  leg: WhatsAppJourneyLeg;
  draft: WhatsAppQuoteDraft;
  reason: "booked" | "closed" | "notice" | "overnight";
  message?: string | null;
  noticeHours?: number;
  hasAlternatives: boolean;
  now?: Date;
  /** Too soon: the real earliest pickup, e.g. "07:30 tomorrow (Sat 12 Dec)" — said at once, with a button. */
  earliestLabel?: string;
  /**
   * False when no time button is sent with this reply. Airport collections get none: their
   * time is the flight arrival time and a one-tap time would replace it (Phase 0).
   */
  oneTap?: boolean;
}): string {
  const date = input.leg === "return" ? input.draft.returnDate : input.draft.outboundDate;
  const time = input.leg === "return" ? input.draft.returnTime : input.draft.outboundTime;
  const when = `${time ?? ""}${date ? ` on ${displayDate(date)}` : ""}`.trim();
  const legLabel = input.leg === "return" ? "return pickup" : "pickup";
  if ((input.reason === "overnight" || input.reason === "notice") && input.earliestLabel) {
    // Say the real earliest time straight away, so the customer never guesses times one by one.
    return (
      `Sorry, that's too soon for us to confirm a ${legLabel} at ${when}.\n\n` +
      `The earliest pickup we can take is *${input.earliestLabel}*. ` +
      (input.oneTap === false
        ? `Please send me that time or later.`
        : `Tap below to get your price for that time, or send me a later time.`)
    );
  }
  if (input.reason === "overnight") {
    const earliest = earliestOvernightPickup(input.now ?? new Date());
    return (
      `Sorry, we can't confirm a ${legLabel} at ${when}.\n\n` +
      `The earliest pickup we can take is ${earliest.time}${earliest.tomorrow ? " tomorrow" : ""}. ` +
      `Please send me that time or later.`
    );
  }
  if (input.reason === "notice") {
    return (
      `Sorry, we need at least ${input.noticeHours ?? 24} hours' notice to book online, so we can't confirm a ${legLabel} at ${when}.\n\n` +
      `Please send me a later date or time.`
    );
  }
  const opener =
    input.reason === "closed"
      ? input.message?.trim() || `Sorry, we're not available for a ${legLabel} at ${when}.`
      : `Sorry, we're already booked for a ${legLabel} at ${when}.`;
  return input.hasAlternatives
    ? `${opener}\n\nThe nearest times we can do are below. Tap one to get your price, or send me another time.`
    : `${opener}\n\nPlease send me another date or time and I'll check it for you.`;
}

export const WHATSAPP_HANDOFF_REPLY = `No problem, a member of our team will reply here shortly. 👍`;

/**
 * Handoff reply when the assistant runs on its own number and the team answers
 * from a different WhatsApp number (e.g. a 360dialog virtual number + the owner's app).
 * The link pre-fills the journey so the customer doesn't have to repeat it.
 */
export function buildWhatsAppTeamHandoffReply(teamNumber: string, draft: WhatsAppQuoteDraft): string {
  const digits = String(teamNumber).replace(/\D/g, "");
  const largeGroup = draft.passengers != null && draft.passengers > WHATSAPP_MAX_PASSENGERS;
  const details = [
    draft.pickupAddress && `From: ${draft.pickupAddress}`,
    draft.dropoffAddress && `To: ${draft.dropoffAddress}`,
    draft.outboundDate &&
      `Date: ${displayDate(draft.outboundDate)}${draft.outboundTime ? ` at ${draft.outboundTime}` : ""}`,
    draft.returnJourney &&
      `Return: ${draft.returnDate ? displayDate(draft.returnDate) : "yes"}${draft.returnTime ? ` at ${draft.returnTime}` : ""}`,
    draft.passengers != null && `Passengers: ${draft.passengers}`,
    draft.suitcases != null && `Suitcases: ${draft.suitcases}`,
    draft.flightNumber && `Flight: ${draft.flightNumber}`,
  ].filter(Boolean);
  const prefill = details.length
    ? `Hi, I'd like a quote please:\n${details.join("\n")}`
    : "Hi, I'd like some help with a booking please.";
  const link = `https://wa.me/${digits}?text=${encodeURIComponent(prefill)}`;
  const intro = largeGroup
    ? `For groups of more than ${WHATSAPP_MAX_PASSENGERS} we'll check which vehicles are available for you.`
    : "No problem! 👍";
  return `${intro}\n\nTap here to chat with our team directly:\n${link}`;
}

/**
 * Decide the reply to one inbound customer message.
 * `action: "quote"` means the Worker should now price `conversation.draft`.
 */
const PRICE_OBJECTION =
  /\b(?:too\s+(?:expensive|dear|much|pricey|high)|(?:very|bit|quite|really|so)\s+(?:expensive|dear|pricey)|expensive|pricey|overpriced|rip\s*-?\s*off|cheaper|(?:can|could)\s+you\s+do\s+(?:it\s+)?(?:for\s+)?less|any\s+discount|best\s+price|lower\s+(?:the\s+)?price|(?:got|get|found)\s+(?:it\s+)?(?:for\s+)?less)\b/i;

/** "That's too expensive", "can you do it cheaper?" */
export function isWhatsAppPriceObjection(text: string): boolean {
  return PRICE_OBJECTION.test(stripWhatsAppMarkdown(text));
}

const TOO_EXPENSIVE =
  /\b(?:too\s+(?:expensive|dear|much|pricey|high|steep)|(?:very|bit|quite|really|so|abit)\s+(?:expensive|dear|pricey|steep)|expensive|pricey|overpriced|rip\s*-?\s*off|daylight\s+robbery)\b/i;

/** Says the price is too expensive — the only trigger for the 5% offer (not "any discount?"). */
export function isWhatsAppTooExpensive(text: string): boolean {
  const t = stripWhatsAppMarkdown(text);
  return TOO_EXPENSIVE.test(t) && !/\bnot\s+(?:too\s+)?(?:expensive|dear|pricey)\b/i.test(t);
}

/** Percent off the 5% "book now" offer. */
export const WHATSAPP_BOOK_NOW_DISCOUNT_PERCENT = 5;

/** Reply with the discounted booking link after "too expensive". */
export function buildWhatsAppDiscountOfferReply(input: {
  previousAmountLabel?: string;
  amountLabel: string;
  bookingUrl: string;
  optionalExpressFeeLabel?: string | null;
  journey?: WhatsAppBenefitsJourney;
  /** For tests: the time the quotation is made (decides whether free cancellation is still open). */
  now?: Date;
  linkHours?: number;
}): string {
  const was = input.previousAmountLabel ? ` (was ${input.previousAmountLabel})` : "";
  const included = buildWhatsAppBookingBenefits(input.journey ?? {}, input.now)
    .split("\n")
    .slice(1)
    .join("\n");
  return (
    `I understand. Just so you know, your price includes:\n` +
    `${included}\n\n` +
    `If you book now, I can give you *${WHATSAPP_BOOK_NOW_DISCOUNT_PERCENT}% off* — your new price is *${input.amountLabel}*${was} 🎉\n\n` +
    `Book here (link valid for ${linkValidityLabel(input.linkHours ?? WHATSAPP_QUOTE_LINK_HOURS)}):\n${input.bookingUrl}`
  );
}

/**
 * Fixed reply to a price objection (the AI writes its own version when available).
 * The same facts as the "What's included" list, from shared/quote-benefits.ts.
 */
export function buildWhatsAppPriceValueReply(journey: WhatsAppBenefitsJourney, now: Date = new Date()): string {
  const facts = quoteBenefitsForQuotedJourney(journey, now);
  const waiting = facts.waiting;
  const access = facts.benefits.filter((benefit) =>
    ["meet-greet", "terminal-access", "dublin-airport", "derry-airport", "tolls"].includes(benefit.id),
  );
  return (
    `I understand. Just so you know what's included: it's a *fixed fare*, with no extra charge for traffic delays, ` +
    `and you have a *pre-booked driver* waiting for you. ` +
    access.map((benefit) => `${benefit.text}. `).join("") +
    (waiting === "airport"
      ? `We monitor your flight, and up to *60 minutes' waiting time* from landing is included. `
      : waiting === "address"
        ? `*10 minutes'* complimentary waiting is included at your pickup address. `
        : waiting === "both"
          ? `At the airport we monitor your flight with up to *60 minutes' waiting time* from landing included, and your address pickup includes *10 minutes'* complimentary waiting. `
          : `Airport collections include up to *60 minutes' waiting time* from landing, and other pickups *10 minutes'* complimentary waiting. `) +
    (facts.freeCancellationAvailable
      ? `You can cancel up to 24 hours before pickup for a full refund, so you can book with confidence.`
      : `You can book with confidence.`) +
    `\n\nIf you'd like to go ahead, your booking link is above.`
  );
}

const QUESTION_START =
  /^(what|whats|what's|how|do|does|did|can|could|is|are|was|will|would|where|when|why|which|who|should|any|have you|are there|is there)\b/i;

/** A question rather than journey details (journey changes are handled first). */
export function isWhatsAppQuestion(text: string): boolean {
  const t = stripWhatsAppMarkdown(text).trim();
  return t.includes("?") || QUESTION_START.test(t);
}

export function decideWhatsAppReply(
  existing: WhatsAppConversation | null,
  text: string,
  options: WhatsAppDecideOptions = {},
): WhatsAppBotDecision {
  const decision = decideJourneyReply(existing, text, options);
  if (decision.action !== "none" || !decision.kind) return stripKind(decision);
  // Claude-led chat: the AI writes every conversational reply. Fixed replies stay for
  // a plain hello (menu), resets, validation problems and the confirm summary, so
  // prices and booking steps never depend on the model.
  switch (decision.kind) {
    case "welcome":
      return isWhatsAppGreeting(text) ? stripKind(decision) : { ...stripKind(decision), action: "answer", buttons: undefined, ai: {} };
    case "ask":
      return { ...stripKind(decision), action: "answer", ai: { askFor: decision.conversation.awaiting, justUpdated: true } };
    case "askRepeat":
      return { ...stripKind(decision), action: "answer", ai: { askFor: decision.conversation.awaiting, justUpdated: false } };
    case "quotedNoChange":
      if (isWhatsAppTooExpensive(text) && !decision.conversation.discountOffered) {
        return { ...stripKind(decision), action: "discount", buttons: undefined };
      }
      return isWhatsAppPriceObjection(text)
        ? { ...stripKind(decision), action: "answer", reply: buildWhatsAppPriceValueReply(decision.conversation.draft, options.now), ai: { priceObjection: true } }
        : { ...stripKind(decision), action: "answer", ai: {} };
    case "confirmNoChange":
      return { ...stripKind(decision), action: "answer", ai: {} };
    case "declined":
      return { ...stripKind(decision), action: "answer", buttons: undefined, list: undefined, ai: { declined: true } };
    default:
      return stripKind(decision);
  }
}

type ReplyKind = "welcome" | "ask" | "askRepeat" | "quotedNoChange" | "confirmNoChange" | "declined";
type KindedDecision = WhatsAppBotDecision & { kind?: ReplyKind };

function stripKind(decision: KindedDecision): WhatsAppBotDecision {
  const { kind: _kind, ...rest } = decision;
  return rest;
}

export type WhatsAppDecideOptions = {
  now?: Date;
  profileName?: string;
  /** Quick-tap choices when asking for details (default on); false keeps only one way / return. */
  quickChoices?: boolean;
  /** The message confirmed a looked-up address: apply it instead of parsing the text. */
  addressPick?: WhatsAppAddressPick;
  /** False = do not ask for the date and time before the price (no time-based surcharge is on). */
  scheduleUpFront?: boolean;
};

function decideJourneyReply(
  existing: WhatsAppConversation | null,
  text: string,
  options: WhatsAppDecideOptions = {},
): KindedDecision {
  const now = options.now ?? new Date();
  const conversation: WhatsAppConversation = existing
    ? { ...existing, draft: { ...existing.draft } }
    : newWhatsAppConversation(now);
  conversation.updatedAt = now.toISOString();
  if (options.scheduleUpFront != null) conversation.scheduleUpFront = options.scheduleUpFront;
  const askSchedule = conversationAsksSchedule(conversation);
  const intent = detectWhatsAppIntent(text);

  if (intent === "agent") {
    return { conversation, reply: WHATSAPP_HANDOFF_REPLY, action: "handoff" };
  }
  if (intent === "reset") {
    const fresh = newWhatsAppConversation(now);
    return {
      conversation: fresh,
      reply: buildWhatsAppWelcome(options.profileName),
      action: "none",
      buttons: WHATSAPP_MENU_BUTTONS,
    };
  }
  if (isWhatsAppNotNeeded(text)) {
    // Close the quote: nothing more is asked, and the next message starts afresh.
    return {
      conversation: newWhatsAppConversation(now),
      reply: WHATSAPP_NOT_NEEDED_REPLY,
      action: "none",
      kind: "declined",
    };
  }

  const menu = parseWhatsAppMenuChoice(text);
  if (menu === "quote") {
    const fresh = newWhatsAppConversation(now);
    fresh.awaiting = "pickupAddress";
    return {
      conversation: fresh,
      reply: WHATSAPP_JOURNEY_QUESTION,
      action: "none",
    };
  }
  if (menu === "question") {
    return { conversation, reply: "Of course — what would you like to know?", action: "none" };
  }
  if (menu === "booking") {
    return {
      conversation,
      reply: "Please send your booking reference (it starts with MAT-, e.g. MAT-1234) and I'll look it up for you.",
      action: "none",
    };
  }
  if (intent === "confirm" && conversation.stage === "confirming") {
    return { conversation, reply: "", action: "quote" };
  }

  // Tapped one of the "nearest free times" buttons: move that leg and price straight away.
  const alt = parseAlternativeTimeChoice(text);
  if (alt) {
    if (alt.leg === "return") {
      conversation.draft.returnDate = alt.tripDate;
      conversation.draft.returnTime = alt.tripTime;
    } else {
      conversation.draft.outboundDate = alt.tripDate;
      conversation.draft.outboundTime = alt.tripTime;
    }
    if (!nextMissingField(conversation.draft, askSchedule)) {
      conversation.stage = "confirming";
      delete conversation.awaiting;
      return { conversation, reply: "", action: "quote" };
    }
  }

  const isNew = !existing || Object.keys(existing.draft).length === 0;
  const pick = options.addressPick;
  let changed: boolean;
  if (pick) {
    conversation.draft[pick.field] = pick.address;
    conversation.draft[pick.field === "pickupAddress" ? "pickupPlaceId" : "dropoffPlaceId"] = pick.placeId;
    changed = true;
  } else {
    changed = applyCustomerMessage(conversation, text, now);
  }

  if (!changed) {
    if (isNew) {
      return {
        conversation,
        reply: buildWhatsAppWelcome(options.profileName),
        action: "none",
        buttons: WHATSAPP_MENU_BUTTONS,
        kind: "welcome",
      };
    }
    if (conversation.stage === "quoted") {
      return {
        conversation,
        reply:
          `Thanks! Your booking link is above${conversation.lastQuoteUrl ? `:\n${conversation.lastQuoteUrl}` : ""}.\n\n` +
          `Tell me anything you'd like to change, or reply *NEW* for a new quote.`,
        action: "none",
        buttons: WHATSAPP_QUOTED_BUTTONS,
        kind: "quotedNoChange",
      };
    }
    if (conversation.stage === "confirming") {
      return {
        conversation,
        reply: `Reply *YES* if these details are right, or tell me what to change.\n\n${buildWhatsAppSummary(conversation.draft)}`,
        action: "none",
        buttons: CONFIRM_BUTTONS,
        kind: "confirmNoChange",
      };
    }
  }

  const problem = validateWhatsAppDraft(conversation.draft, now);
  if (problem?.handoff) {
    return { conversation, reply: problem.message, action: "handoff" };
  }
  if (problem) {
    for (const field of problem.clear ?? []) delete conversation.draft[field as keyof WhatsAppQuoteDraft];
    conversation.stage = "collecting";
    conversation.awaiting = problem.ask ?? problem.clear?.[0];
    return { conversation, reply: problem.message, action: "none" };
  }

  const missing = nextMissingField(conversation.draft, askSchedule);
  if (missing) {
    conversation.stage = "collecting";
    const repeat = !changed && conversation.awaiting === missing;
    conversation.awaiting = missing;
    const question = buildWhatsAppQuestion(missing);
    return {
      conversation,
      reply: repeat ? `Sorry, I didn't catch that. ${question}` : question,
      action: "none",
      kind: changed ? "ask" : "askRepeat",
      ...(options.quickChoices === false
        ? missing === "returnJourney"
          ? { buttons: [WHATSAPP_BUTTONS.oneWay, WHATSAPP_BUTTONS.return] }
          : {}
        : whatsAppChoicesForField(missing, conversation.draft)),
    };
  }

  conversation.stage = "confirming";
  delete conversation.awaiting;
  // Sent from the website quote card: the customer already saw the price, so skip the YES step.
  if (isWhatsAppSendQuoteMessage(text)) {
    return { conversation, reply: "", action: "quote" };
  }
  return {
    conversation,
    reply:
      `Thanks! Here's your journey:\n\n${buildWhatsAppSummary(conversation.draft)}\n\n` +
      `Reply *YES* to get your fixed price, or tell me what to change.`,
    action: "none",
    buttons: CONFIRM_BUTTONS,
  };
}
