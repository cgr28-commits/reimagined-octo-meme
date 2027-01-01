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
import { promotionalOfferContactHash, secretOf } from "./promotional-offer";
import type { LivePromotionalOffer } from "./promotional-offer-store";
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
type ClaimedOffer = { live: LivePromotionalOffer; quoteId: string };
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
  if (before && Date.parse(before.live.expiresAt) > now.getTime()) {
    const contactHash = await promotionalOfferContactHash(to.channel, to.channel === "whatsapp" ? `+${to.contact}` : to.contact, secretOf(env));
    // The same link to the same place again (a repeated request): never a second offer.
    const sent = contactHash && contactHash === before.live.contactHash ? await getQuickQuote(store, before.quoteId) : null;
    if (sent?.status === "open") return link(sent, async () => undefined);
  }
  const full = await getQuickQuote(store, quoteId);
  const issued = full ? await issueSpokenPriceOffer(offerEnv, full, memo.offer, { ...to, follows: before?.live }, now) : { ok: false as const, reason: "not_open" };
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
  const contactHash = await promotionalOfferContactHash(to.channel, to.channel === "whatsapp" ? `+${to.contact}` : to.contact, secretOf(env));
  const claimed: ClaimedOffer = { quoteId: quote.id, live: { id: held.claimId, source: "whatsapp", channel: to.channel, contactHash, amounts: held.amounts, expiresAt: quote.expiresAt! } };
  // Kept before anything is sent, so a repeated request finds it.
  await saveMemo(store, quoteId, { ...memo, claimed });
  return link(quote, async (outcome) => {
    await settleWhatsAppPriceOffer(offerEnv, quote, outcome, before?.live);
    if (outcome === "not_sent") await saveMemo(store, quoteId, { ...memo, claimed: before });
  });
}
