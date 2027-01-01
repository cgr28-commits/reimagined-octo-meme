/**
 * WhatsApp quote follow-up: one message when a customer got a price but hasn't
 * booked — a reminder with their original booking link (no discount; the 5% "book now"
 * follow-up offer was stopped by the owner, 11 Nov 2026). Sent once, an hour after their last message, and only inside
 * WhatsApp's 24-hour customer service window (so it is a free reply).
 *
 * Since 20 Dec 2026 (owner) it is the branded quotation message: the same personal picture, the same
 * "Book now" button and the same "What's included" list as the quotation, with reminder wording and
 * the time the quotation actually has left. Nothing is re-priced and the link is the original one.
 */

import { quoteBenefitsForQuotedJourney } from "../shared/quote-benefits";
import { QUICK_REMINDER_QUESTION } from "../shared/price-offer";
import { promotionalOfferUntilLabel } from "../shared/promotional-offer";
import type { WhatsAppBenefitsJourney } from "../shared/whatsapp-quote-bot";
import {
  QUOTE_CARD_BODY_MAX,
  QUOTE_CARD_BUTTON_LABEL,
  QUOTE_CARD_FOOTER_MAX,
  buildQuoteCardFacts,
  quoteCardBenefitLines,
  quoteCardTimeLine,
  type QuoteCardJourney,
} from "../shared/whatsapp-quote-card";

export type WhatsAppFollowUp = {
  phone: string;
  name?: string;
  quoteId: string;
  amountLabel: string;
  bookingUrl: string;
  /** e.g. "BT9 5AB → Belfast International Airport, Fri 30 Oct at 05:00". */
  journeyLabel?: string;
  /** The owner's five-minute reminder (#1398): his question and the fare, nothing else. */
  quick?: true;
  dueAt: string;
  lastCustomerAt: string;
};

const FOLLOW_UP_PREFIX = "whatsapp:followup:";
const FOLLOW_UP_TTL_SECONDS = 60 * 60 * 24;
/** Stay well inside the 24h window measured from the customer's last message. */
export const WHATSAPP_FOLLOW_UP_WINDOW_MS = 23 * 60 * 60 * 1000;
export const WHATSAPP_FOLLOW_UP_DEFAULT_MINUTES = 60;

const followUpKey = (phone: string) => `${FOLLOW_UP_PREFIX}${phone}`;

/**
 * Minutes to wait after the customer's last message (env WHATSAPP_FOLLOW_UP_MINUTES);
 * 0 or "off" turns follow-ups off. Sent by the 5-minute cron, so up to 5 minutes later.
 */
export function whatsAppFollowUpDelayMs(raw: string | undefined): number | null {
  const value = raw?.trim().toLowerCase();
  if (!value) return WHATSAPP_FOLLOW_UP_DEFAULT_MINUTES * 60 * 1000;
  if (value === "off" || value === "false") return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return Math.min(minutes, 20 * 60) * 60 * 1000;
}

async function save(store: KVNamespace, record: WhatsAppFollowUp): Promise<void> {
  await store.put(followUpKey(record.phone), JSON.stringify(record), {
    expirationTtl: FOLLOW_UP_TTL_SECONDS,
    metadata: { dueAt: record.dueAt },
  });
}

export async function scheduleWhatsAppFollowUp(
  store: KVNamespace,
  input: Omit<WhatsAppFollowUp, "dueAt" | "lastCustomerAt">,
  delayMs: number,
  now: Date = new Date(),
): Promise<void> {
  await save(store, {
    ...input,
    dueAt: new Date(now.getTime() + delayMs).toISOString(),
    lastCustomerAt: now.toISOString(),
  });
}

/** The customer is still chatting: push the nudge back so it never interrupts them. */
export async function deferWhatsAppFollowUp(
  store: KVNamespace,
  phone: string,
  delayMs: number,
  now: Date = new Date(),
): Promise<void> {
  const current = await store.get<WhatsAppFollowUp>(followUpKey(phone), "json");
  if (!current) return;
  await save(store, {
    ...current,
    dueAt: new Date(now.getTime() + delayMs).toISOString(),
    lastCustomerAt: now.toISOString(),
  });
}

export async function cancelWhatsAppFollowUp(store: KVNamespace, phone: string): Promise<void> {
  await store.delete(followUpKey(phone));
}

export async function getWhatsAppFollowUp(store: KVNamespace, phone: string): Promise<WhatsAppFollowUp | null> {
  return store.get<WhatsAppFollowUp>(followUpKey(phone), "json");
}

/** Phones whose follow-up time has passed (from list metadata, no per-key reads). */
export async function listDueWhatsAppFollowUps(store: KVNamespace, now: Date, limit = 20): Promise<string[]> {
  const due: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list<{ dueAt?: string }>({ prefix: FOLLOW_UP_PREFIX, cursor, limit: 1000 });
    for (const key of page.keys) {
      const dueAt = Date.parse(key.metadata?.dueAt ?? "");
      if (Number.isFinite(dueAt) && dueAt <= now.getTime()) due.push(key.name.slice(FOLLOW_UP_PREFIX.length));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && due.length < limit);
  return due.slice(0, limit);
}

export function isInsideWhatsAppServiceWindow(record: WhatsAppFollowUp, now: Date): boolean {
  const last = Date.parse(record.lastCustomerAt);
  return Number.isFinite(last) && now.getTime() - last < WHATSAPP_FOLLOW_UP_WINDOW_MS;
}

/** "Stop", "no thanks", "booked elsewhere"… — never nudge after these. */
export function isWhatsAppFollowUpOptOut(text: string): boolean {
  return /\b(stop|unsubscribe|no thanks?|not (needed|required|interested)|booked (elsewhere|already|with someone else)|already booked|found (a|another) (taxi|driver|company))\b/i.test(
    text,
  );
}

/**
 * The quotation must still have this long left when the reminder goes, so the customer is not sent a
 * link that runs out as they open it (short-notice quotations last only 2 hours).
 */
export const WHATSAPP_FOLLOW_UP_MIN_REMAINING_MS = 15 * 60 * 1000;

/**
 * "23 hours", "1 hour", "40 minutes": the time the quotation really has left, rounded down so it never
 * promises more than there is. Null when the quotation has no time limit (or the time can't be read).
 */
export function whatsAppFollowUpValidityLabel(expiresAt: string | null | undefined, now: Date): string | null {
  const end = Date.parse(expiresAt ?? "");
  if (!Number.isFinite(end)) return null;
  const minutes = Math.max(0, Math.floor((end - now.getTime()) / 60_000));
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export type WhatsAppFollowUpWordsInput = {
  /** The stored quotation's journey (never re-priced). Without it, no benefit is claimed. */
  journey?: QuoteCardJourney | null;
  /** The stored quotation's expiry: the footer shows what is left, the clock is never restarted. */
  expiresAt?: string | null;
  now?: Date;
};

function firstName(record: WhatsAppFollowUp): string {
  return record.name?.trim() ? `Hi ${record.name.trim().split(/\s+/)[0]}` : "Hi";
}

/**
 * The reminder's words for the branded message (owner wording, 20 Dec 2026). With the picture above,
 * the dates, party and vehicle are in the picture; without it (banner) they are written out too.
 */
export function buildWhatsAppFollowUpCardText(
  record: WhatsAppFollowUp,
  input: WhatsAppFollowUpWordsInput,
  withPicture: boolean,
): { body: string; footer: string; button: string } {
  const now = input.now ?? new Date();
  if (record.quick) {
    const until = input.expiresAt ? promotionalOfferUntilLabel(input.expiresAt) : null;
    return {
      body: [QUICK_REMINDER_QUESTION, `Your fixed fare is *${record.amountLabel}*.`, until ? `*Quote valid until ${until}* (UK\u00A0time)` : ""].filter(Boolean).join("\n\n"),
      footer: "Tap Book now to pay securely.",
      button: QUOTE_CARD_BUTTON_LABEL,
    };
  }
  const lines: string[] = [];
  const journey = input.journey ?? null;
  const facts = journey ? buildQuoteCardFacts(journey, record.amountLabel, now) : null;
  const returnTrip = facts?.returnJourney === true;
  const route = facts ? ` from ${facts.from} to ${facts.to}` : record.journeyLabel ? ` (${record.journeyLabel})` : "";
  lines.push(
    `${firstName(record)}, just checking in to see if you would still like to book your ${returnTrip ? "return journey" : "journey"}${route}.`,
    "",
    `Your fixed ${returnTrip ? "return fare" : "fare"} is *${record.amountLabel}*.`,
  );
  if (facts && !withPicture) {
    for (const leg of facts.legs) {
      const time = quoteCardTimeLine(leg);
      lines.push(`${leg.heading ? `${leg.heading}: ` : ""}${leg.dateLabel}${time ? ` · ${time}` : ""}`);
    }
    const party = [facts.partyLabel, facts.vehicleLabel].filter(Boolean).join(" · ");
    if (party) lines.push(party);
  }
  if (journey) {
    // The same list as the quotation, worked out again now (so the cancellation line fits the time left).
    lines.push("", "*What's included*", ...quoteCardBenefitLines(quoteBenefitsForQuotedJourney(journey, now)));
  }
  lines.push("", "If you have any questions or need to change anything, just reply and we'll be happy to help.");
  const left = whatsAppFollowUpValidityLabel(input.expiresAt, now);
  return {
    body: lines.join("\n").slice(0, QUOTE_CARD_BODY_MAX),
    footer: (left ? `Tap Book now to pay securely. Valid for another ${left}.` : "Tap Book now to pay securely.").slice(
      0,
      QUOTE_CARD_FOOTER_MAX,
    ),
    button: QUOTE_CARD_BUTTON_LABEL,
  };
}

/**
 * The text-only reminder: used when picture quotations are switched off, or when WhatsApp refused the
 * branded message (nothing was delivered). The same words, with the original booking link written out.
 */
export function buildWhatsAppFollowUpText(record: WhatsAppFollowUp, options: WhatsAppFollowUpWordsInput = {}): string {
  const words = buildWhatsAppFollowUpCardText(record, options, false);
  const left = whatsAppFollowUpValidityLabel(options.expiresAt, options.now ?? new Date());
  return `${words.body}\n\nBook securely here${left ? ` (valid for another ${left})` : ""}:\n${record.bookingUrl}`;
}

/** Follow-up with the one-time 5% offer (a new booking link priced by the website engine). */
export function buildWhatsAppFollowUpDiscountText(
  record: WhatsAppFollowUp,
  offer: {
    amountLabel: string;
    bookingUrl: string;
    previousAmountLabel?: string;
    optionalExpressFeeLabel?: string | null;
    /** The quoted journey: decides which waiting time is mentioned. */
    journey?: WhatsAppBenefitsJourney;
    /** How long the new link lasts (24, or 2 for pickups under 24 hours away). */
    linkHours?: number;
    /** For tests: when the message is written (decides whether free cancellation is still open). */
    now?: Date;
  },
): string {
  const hi = record.name?.trim() ? `Hi ${record.name.trim().split(/\s+/)[0]}` : "Hi";
  const journey = record.journeyLabel ? ` for ${record.journeyLabel}` : "";
  const was = offer.previousAmountLabel ? ` (was ${offer.previousAmountLabel})` : "";
  // Same facts as the "What's included" list (shared/quote-benefits.ts), written as a sentence.
  const facts = quoteBenefitsForQuotedJourney(offer.journey ?? {}, offer.now);
  const waitingText =
    facts.waiting === "airport"
      ? "flight monitoring with up to 60 minutes' waiting from landing"
      : facts.waiting === "address"
        ? "10 minutes' complimentary waiting at your pickup address"
        : facts.waiting === "both"
          ? "flight monitoring with up to 60 minutes' waiting from landing at the airport, 10 minutes' waiting at your address pickup"
          : "up to 60 minutes' waiting from landing on airport collections, 10 minutes at other pickups";
  const hours = offer.linkHours ?? 24;
  return (
    `${hi}, just checking in on your quote${journey}.\n\n` +
    `If you're happy to book now, I can give you *5% off* — your new price is *${offer.amountLabel}*${was} 🎉\n\n` +
    `That includes a fixed price, a pre-booked driver` +
    (facts.freeCancellationAvailable
      ? `, ${waitingText} and free cancellation up to 24 hours before pickup.\n\n`
      : ` and ${waitingText}.\n\n`) +
    `Book here (link valid for ${hours} hour${hours === 1 ? "" : "s"}):\n${offer.bookingUrl}`
  );
}
