/**
 * WhatsApp quote follow-up: one message when a customer got a price but hasn't
 * booked — a plain reminder with their booking link (no discount; the 5% "book now"
 * follow-up offer was stopped by the owner, 11 Nov 2026). Sent once, an hour after their last message, and only inside
 * WhatsApp's 24-hour customer service window (so it is a free reply).
 */

import { formatQuoteBenefitLines, quoteBenefitsForQuotedJourney } from "../shared/quote-benefits";
import type { WhatsAppBenefitsJourney } from "../shared/whatsapp-quote-bot";

export type WhatsAppFollowUp = {
  phone: string;
  name?: string;
  quoteId: string;
  amountLabel: string;
  bookingUrl: string;
  /** e.g. "BT9 5AB → Belfast International Airport, Fri 30 Oct at 05:00". */
  journeyLabel?: string;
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

/** Airport inclusions in the quoted fare (terminal access, Dublin parking and tolls, Meet & Greet). */
const FARE_INCLUSION_IDS = new Set(["meet-greet", "terminal-access", "dublin-airport", "derry-airport", "tolls"]);

/**
 * The plain reminder. Given the stored quotation's journey, it repeats the airport inclusions that
 * are in the fare (worked out again when the reminder is sent, by shared/quote-benefits.ts).
 */
export function buildWhatsAppFollowUpText(
  record: WhatsAppFollowUp,
  options: { journey?: WhatsAppBenefitsJourney | null; now?: Date } = {},
): string {
  const hi = record.name?.trim() ? `Hi ${record.name.trim().split(/\s+/)[0]}` : "Hi";
  const journey = record.journeyLabel ? ` for ${record.journeyLabel}` : "";
  const inclusions = options.journey
    ? formatQuoteBenefitLines(
        quoteBenefitsForQuotedJourney(options.journey, options.now).benefits.filter((benefit) =>
          FARE_INCLUSION_IDS.has(benefit.id),
        ),
      )
    : [];
  return (
    `${hi}, just checking in on your quote${journey}: *${record.amountLabel}* fixed price.\n\n` +
    (inclusions.length ? `${inclusions.join("\n")}\n\n` : "") +
    `It only takes a couple of minutes to book and pay securely here:\n${record.bookingUrl}\n\n` +
    `Any questions (luggage, child seats, flight delays), just reply here and I'll help.`
  );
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
