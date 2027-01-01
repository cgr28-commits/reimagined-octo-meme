/**
 * The owner's offer on a phone quotation (#1458). Olivia follows the WhatsApp switches: the general 10% offer (WhatsApp
 * Message Centre → 10% price offer), and for Belfast ⇄ Dublin that route's own WhatsApp switch and percentage.
 *
 * Get Quote tells the caller the full price, the offer price and how long it will last, and claims nothing: the offer
 * belongs to whoever the link goes to, and that isn't known yet. Send Booking Link knows, so it claims the offer
 * there, in the table every channel shares, and sends the offer's own link. If it can't be given after all, nothing is
 * sent at another price until the caller has been told and agreed.
 */
import { promotionalOfferUntilLabel } from "../shared/promotional-offer";
import { buildQuickQuoteCustomerUrl, type QuickQuoteRecord } from "../shared/quick-quote";
import { spokenGbp } from "../shared/voice-quote";
import { issueSpokenPriceOffer, settleWhatsAppPriceOffer, type SpokenPriceOffer } from "./price-offer";
import { getBookingJob } from "./booking-job-store";
import { offerDb, promotionalOfferContactHash, secretOf } from "./promotional-offer";
import { promotionalOfferContact, type LivePromotionalOffer } from "./promotional-offer-store";
import type { PromoEnv } from "./promo-store";
import { getQuickQuote } from "./quick-quote-store";

/** What a phone quote priced, so "send me the link" can only send links that endpoint made. */
export type VoiceQuoteMemo = {
  amountLabel: string;
  journeyLabel: string;
  whenLabel: string;
  heldFor: string;
  bookingUrl?: string;
  /** The offer the caller was told about. Gone once it can't be given: the full price is then the only one. */
  offer?: SpokenPriceOffer;
  /** Claimed, for the contact the link went to. */
  claimed?: ClaimedOffer;
};
type ClaimedOffer = { live: LivePromotionalOffer; quoteId: string; amountLabel: string };
export const VOICE_MEMO_TTL_SECONDS = 3 * 60 * 60;
export const voiceMemoKey = (id: string) => `voice:quote:${id}`;
const saveMemo = (store: KVNamespace, quoteId: string, memo: VoiceQuoteMemo) => store.put(voiceMemoKey(quoteId), JSON.stringify(memo), { expirationTtl: VOICE_MEMO_TTL_SECONDS });

type Env = PromoEnv & { TRACKING_STORE?: KVNamespace; SITE_ORIGIN?: string; OWNER_APPROVAL_WHATSAPP?: string };

/** The link to send, and what it says. quoteId is the one in the link. */
export type VoiceLink = {
  ok: true;
  quoteId: string;
  bookingUrl: string;
  amountLabel: string;
  heldFor: string;
  offer?: { amounts: SpokenPriceOffer["amounts"]; untilLabel: string };
  /** Tell it what became of the message. Certainly not sent: the offer is free for another number or address. */
  settle: (outcome: "accepted" | "uncertain" | "not_sent") => Promise<void>;
};

/** "£51.30": the price the caller was told, for the owner's alerts. */
export const spokenAmountLabel = (memo: VoiceQuoteMemo): string => (memo.offer ? `£${(memo.offer.amounts.totalPence / 100).toFixed(memo.offer.amounts.totalPence % 100 ? 2 : 0)}` : memo.amountLabel);

/** What the offers table says about this call's offer now: the only answer that counts, as another quotation may have taken it over. Throws when it can't be read. */
export async function claimedOfferNow(env: Env, memo: VoiceQuoteMemo, now = new Date(Date.now())): Promise<{ contactHash: string; delivery: string } | null> {
  const live = memo.claimed?.live, db = offerDb(env);
  if (!live || Date.parse(live.expiresAt) <= now.getTime()) return null;
  if (!db) throw new Error("no offers table");
  const claim = await promotionalOfferContact(db, live.id);
  return claim && (claim.status === "issued" || claim.status === "checkout") ? claim : null;
}

/** The booking held on the phone for this quotation, if there is one. */
export const provisionalKey = (quoteId: string) => `voice:provisional:${quoteId}`;
/**
 * Is a booking held for this quotation, and is it still waiting for payment? Read only, always: storage has no way to change a record
 * only if the owner hasn't just changed it, so an offer never writes to one. "closed": paid, cancelled, or priced by the owner himself. Throws
 * when it can't be read: no link goes out on a guess.
 */
async function heldBooking(store: KVNamespace, quoteId: string): Promise<"none" | "closed" | "open"> {
  const reference = await store.get(provisionalKey(quoteId));
  if (!reference) return "none";
  const job = await getBookingJob(store, reference);
  if (!job) throw new Error("the held booking could not be read");
  return job.status !== "awaiting_payment" || job.sentQuoteReference ? "closed" : "open";
}

const CHECK_FAILED = { ok: false as const, say: "I'm sorry, I couldn't check that offer just now. Would you like me to try again?" };
/** The owner has already dealt with the booking held for this call: no other price or payment link goes out for it. */
const HOLD_CLOSED = { ok: false as const, say: "Our team has already updated that booking, so I won't send another payment link for it. Would you like me to take a message for them?" };

/** Whole hours, or the minutes, that are really left: never more than there is. Under an hour, to the nearest minute. */
function timeLeft(expiresAt: string, now: Date): string {
  const minutes = Math.round((Date.parse(expiresAt) - now.getTime()) / 60_000);
  const [n, unit] = minutes >= 60 ? [Math.floor(minutes / 60), "hour"] : [minutes, "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

export async function voiceLinkFor(
  env: Env,
  store: KVNamespace,
  quoteId: string,
  memo: VoiceQuoteMemo & { bookingUrl: string },
  to: { channel: "whatsapp" | "email"; contact: string; callerPhone: string },
  now = new Date(Date.now()),
): Promise<VoiceLink | { ok: false; say: string }> {
  if (!memo.offer) {
    return { ok: true, quoteId, bookingUrl: memo.bookingUrl, amountLabel: memo.amountLabel, heldFor: memo.heldFor, settle: async () => undefined };
  }
  const offerEnv = { ...env, TRACKING_STORE: store };
  const link = (quote: QuickQuoteRecord, settle: VoiceLink["settle"]): VoiceLink => ({
    ok: true,
    quoteId: quote.id,
    bookingUrl: buildQuickQuoteCustomerUrl(quote.id, env.SITE_ORIGIN?.trim() || undefined),
    amountLabel: quote.quotedAmountLabel,
    heldFor: timeLeft(quote.expiresAt!, now),
    offer: { amounts: memo.offer!.amounts, untilLabel: promotionalOfferUntilLabel(quote.expiresAt!, now) },
    settle,
  });
  const before = memo.claimed;
  const contactHash = await promotionalOfferContactHash(to.channel, to.channel === "whatsapp" ? `+${to.contact}` : to.contact, secretOf(env));
  /** Null: the link may go. Asked before anything is claimed, and again just before it is handed over. */
  const holdStops = async () => {
    try {
      return (await heldBooking(store, quoteId)) === "closed" ? HOLD_CLOSED : null;
    } catch (error) {
      console.error(JSON.stringify({ event: "voice_hold_not_read", error: error instanceof Error ? error.message : String(error) }));
      return CHECK_FAILED;
    }
  };
  const stopped = await holdStops();
  if (stopped) return stopped;
  if (before) {
    let claim: Awaited<ReturnType<typeof claimedOfferNow>>;
    try {
      claim = await claimedOfferNow(env, memo, now);
    } catch {
      return CHECK_FAILED;
    }
    // The same link to the same place again (a repeated request), while the table still says it is theirs: never a second offer.
    const sent = claim && contactHash && contactHash === claim.contactHash ? await getQuickQuote(store, before.quoteId) : null;
    if (sent && sent.status !== "cancelled" && sent.status !== "paid") {
      // A refusal this time says nothing about the first one, which may have arrived.
      return link(sent, async (outcome) => { if (outcome === "accepted") await settleWhatsAppPriceOffer(offerEnv, sent, outcome); });
    }
  }
  const full = await getQuickQuote(store, quoteId);
  const issued = full ? await issueSpokenPriceOffer(offerEnv, full, memo.offer, { ...to, follows: before?.live }, now) : { ok: false as const, reason: "not_open" };
  if (!issued.ok && issued.reason === "not_known") return CHECK_FAILED;
  if (!issued.ok) {
    console.log(JSON.stringify({ event: "voice_offer_not_given", reason: issued.reason, idSuffix: quoteId.slice(-6) }));
    const { offer: _offer, claimed: _claimed, ...ordinary } = memo;
    await saveMemo(store, quoteId, ordinary);
    return {
      ok: false,
      say: `I'm sorry, I can't apply that offer to this booking after all. The full fixed price is ${spokenGbp(memo.offer.amounts.originalPence / 100)}. Would you still like me to send you the link for that?`,
    };
  }
  const { quote } = issued, held = quote.promotionalOffer!;
  const claimed: ClaimedOffer = { quoteId: quote.id, amountLabel: quote.quotedAmountLabel, live: { id: held.claimId, source: "whatsapp", channel: to.channel, contactHash, amounts: held.amounts, expiresAt: quote.expiresAt! } };
  /** Not sent: the offer is closed, or returned to the link it came from. */
  const undo = async () => {
    await settleWhatsAppPriceOffer(offerEnv, quote, "not_sent", issued.follows);
    await saveMemo(store, quoteId, { ...memo, claimed: before && issued.follows?.id === before.live.id ? before : undefined });
  };
  // Kept before anything is sent, so a repeated request finds it. If it can't be, or the hold has changed meanwhile, nothing goes.
  const stop = await saveMemo(store, quoteId, { ...memo, claimed }).then(holdStops, () => CHECK_FAILED);
  if (stop) {
    await undo().catch(() => undefined);
    return stop;
  }
  return link(quote, (outcome) => (outcome === "not_sent" ? undo() : settleWhatsAppPriceOffer(offerEnv, quote, outcome)));
}
