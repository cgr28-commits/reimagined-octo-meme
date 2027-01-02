"use client";
/**
 * The optional 10% saved-quote offer on the quote screen (issue #1407): a compact box beside the selected
 * vehicle's price (#1435), before any personal details. Tapping it opens a small email or WhatsApp picker.
 * Once the quote is sent the same box shows the new price and exactly when it ends, and the page's
 * own "Continue to booking details" carries it on. Booking at the ordinary price never needs any of it.
 *
 * Every figure comes from the server. Styled by its own attributes (src/app/saved-quote-offer.css),
 * like the fare comparison, because the quote pages recolour ordinary text.
 */
import { useId, useRef, useState } from "react";
import QuoteActionDialog from "@/components/QuoteActionDialog";
import type { BuildSaveQuotePayloadResult } from "@/lib/save-quote-payload";
import { saveQuote, SaveQuoteRefused, type SaveQuoteResult } from "@/lib/saved-quote-api";
import type { SaveQuoteSettings } from "../../shared/save-quote-settings";
import type { SavedQuotePromotionalOfferPublic } from "../../shared/saved-quote";
import { formatOfferPence, promotionalOfferDurationLabel, promotionalOfferScope, promotionalOfferUntilLabel, type WebsiteQuoteOffer } from "../../shared/promotional-offer";

export type ClaimedQuoteOffer = {
  offer: SavedQuotePromotionalOfferPublic;
  token: string;
  /** The message was accepted for sending, or it isn't known whether it was. */
  message: "sent" | "not_confirmed";
  /** Where it went: the customer's own typing, kept only on this page. */
  sentTo: string;
};

/**
 * An offer this page never got hold of. "given": the server has recorded one for this journey, which doesn't prove the
 * message arrived. "uncertain": no answer at all. Neither is ever called sent or received.
 */
export type UnsettledOffer = { kind: "given" | "uncertain"; totalPence: number; fullPence: number; /** The latest it could still stand; the message has the real deadline. */ until: number };
const NOTHING_ARRIVED = "If nothing arrives in a few minutes, message us on WhatsApp @belfasttaxi and we’ll help.";

/** "Offer valid until Wednesday 30 December, 10:30am (UK time)": the date, the time and "(UK time)" each stay whole. */
export function OfferDeadline({ label }: { label: string }) {
  const [day = "", time = ""] = label.split(/, (?=\d{1,2}:)/);
  const [weekday = "", ...date] = day.split(" ");
  return <>Offer valid until {weekday} <span data-sqo-kept>{date.join(" ")},</span> <span data-sqo-kept>{time}</span> <span data-sqo-kept>(UK time)</span></>;
}

/** Owner, 1 Jan 2027. The same words wherever it can be claimed. */
export const claimOfferLabel = (offer: Pick<WebsiteQuoteOffer, "percent">) => `Claim your ${offer.percent}% discount`;

export function SavedQuoteOfferPanel({ offer, claimed, unsettled = null, atBooking = false, onOpen }: {
  offer: WebsiteQuoteOffer | null;
  claimed: ClaimedQuoteOffer | null;
  /** Asked for, but this page never got the answer, or it was sent before. */
  unsettled?: UnsettledOffer | null;
  /** On the booking details page, where claiming it goes straight on to book at that price. */
  atBooking?: boolean;
  onOpen: () => void;
}) {
  if (claimed) {
    const o = claimed.offer;
    return (
      <section data-saved-quote-offer="claimed" aria-label="Your offer" role="status">
        <p data-sqo="title">{o.percent}% off added</p>
        <p data-sqo="prices"><strong>{formatOfferPence(o.totalPence)}</strong> <span>was {formatOfferPence(o.originalPence)}</span></p>
        <p data-sqo="deadline"><OfferDeadline label={o.untilLabel} /></p>
        <p data-sqo="text">
          {claimed.message === "sent"
            ? `Sent to ${claimed.sentTo}. `
            : `We couldn’t confirm the message reached ${claimed.sentTo}, but your price is ready here. `}
          Continue to booking details to book at this price now, or open the message before it ends.
        </p>
      </section>
    );
  }
  if (unsettled) {
    return (
      <section data-saved-quote-offer="unsettled" data-sqo-at={atBooking ? "booking" : undefined} aria-label="Your offer" role="status">
        <p data-sqo="title">Your offer may have been sent</p>
        <p data-sqo="text">Please check your messages. The link there is for your original quote, at {formatOfferPence(unsettled.totalPence)}, until the time it gives. Later changes aren’t included. {unsettled.kind === "given" ? NOTHING_ARRIVED : ""}</p>
        {unsettled.kind === "uncertain" && offer ? <button type="button" data-sqo-open aria-haspopup="dialog" onClick={onOpen}>Ask for it again</button> : null}
      </section>
    );
  }
  if (!offer) return null;
  return (
    <section data-saved-quote-offer="open" data-sqo-at={atBooking ? "booking" : undefined} aria-label="Optional offer">
      <p data-sqo="saving">Save {formatOfferPence(offer.savingPence)} on this journey</p>
      <p data-sqo="prices"><strong>{formatOfferPence(offer.totalPence)}</strong> <span>instead of {formatOfferPence(offer.originalPence)}</span></p>
      <button type="button" data-sqo-open aria-haspopup="dialog" onClick={onOpen}>{claimOfferLabel(offer)}</button>
      <p data-sqo="small">{/* With no airport charge or toll in the price, the saving above already says it all. */}{offer.originalPence === offer.vehicleFarePence ? "" : `${promotionalOfferScope(offer)} `}Valid for up to {promotionalOfferDurationLabel(offer.minutes)} from claiming.</p>
      {/* A line of its own: when the whole promotion ends is not how long their own offer lasts. */}
      {offer.promotionEndsAt ? <p data-sqo="small" data-sqo-ends>{offer.percent}% offer ends {promotionalOfferUntilLabel(offer.promotionEndsAt)}.</p> : null}
    </section>
  );
}

export function SavedQuoteOfferDialog({ offer, settings, atBooking = false, typed, buildPayload, onBusyChange, onUnsettled, onClose, onClaimed }: {
  offer: WebsiteQuoteOffer;
  settings: SaveQuoteSettings;
  atBooking?: boolean;
  /** What they have already typed on the booking details page. */
  typed?: { email: string; mobile: string };
  buildPayload: () => BuildSaveQuotePayloadResult;
  /** True from the moment it is asked for until the server answers. */
  onBusyChange: (busy: boolean) => void;
  /** The offer exists, or may: the full price is then only paid if they say so. */
  onUnsettled: (kind: UnsettledOffer["kind"]) => void;
  onClose: () => void;
  onClaimed: (claimed: ClaimedQuoteOffer, contact: { email?: string; mobile?: string }) => void;
}) {
  const id = useId();
  const both = settings.emailEnabled && settings.whatsappEnabled && offer.whatsapp;
  // By WhatsApp only once it has approved a message for this offer.
  const [channel, setChannel] = useState<"email" | "whatsapp">(settings.emailEnabled ? "email" : "whatsapp");
  const [contact, setContact] = useState({ email: typed?.email ?? "", whatsapp: typed?.mobile ?? "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);

  async function send() {
    if (sending.current) return;
    const built = buildPayload();
    if (!built.ok) { setError(built.message); return; }
    const to = contact[channel].trim();
    sending.current = true;
    onBusyChange(true);
    setBusy(true);
    setError("");
    let unanswered = false;
    try {
      const payload = built.payload;
      const ask = (): Promise<SaveQuoteResult> => saveQuote({
        ...payload,
        channel: channel === "email" ? "email" : "whatsapp_send",
        customerEmail: channel === "email" ? to : "",
        ...(channel === "whatsapp" ? { mobile: to } : {}),
        claimOffer: true,
        offerTotalPence: offer.totalPence,
      });
      // No answer: it may or may not have got there. Asking once more settles it, because the server gives a journey one
      // offer only: either this one goes through, or it says the first did.
      const saved = await ask().catch((err) => {
        if (err instanceof SaveQuoteRefused) throw err;
        unanswered = true;
        return ask();
      });
      if (!saved.offer) throw new Error("We couldn’t add the offer. Your fixed price is unchanged and you can still book it.");
      onBusyChange(false);
      onClaimed(
        { offer: saved.offer, token: saved.token, message: saved.offerMessage === "sent" ? "sent" : "not_confirmed", sentTo: to },
        channel === "email" ? { email: to } : { mobile: to },
      );
    } catch (err) {
      const alreadySent = err instanceof SaveQuoteRefused && err.code === "offer_used" && /for this journey/.test(err.message);
      const unknown = !alreadySent && (unanswered || !(err instanceof SaveQuoteRefused));
      if (alreadySent || unknown) onUnsettled(alreadySent ? "given" : "uncertain");
      setError(
        alreadySent ? `Your offer may have been sent. Please check your messages and use the link there. ${NOTHING_ARRIVED}`
        : unknown ? "We lost the connection, so we don’t know whether your offer was sent. Please check your messages before trying again."
        : err instanceof Error ? err.message : "Something went wrong. Please try again.");
      sending.current = false;
      onBusyChange(false);
      setBusy(false);
    }
  }

  const email = channel === "email";
  return (
    <QuoteActionDialog title={claimOfferLabel(offer)} onClose={() => { if (!busy) onClose(); }} closeDisabled={busy}>
      <form className="space-y-4 text-sm text-white" data-saved-quote-offer-dialog onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <p>
          We’ll send this quote once, at <strong>{formatOfferPence(offer.totalPence)}</strong> instead of {formatOfferPence(offer.originalPence)}. {atBooking ? "You’ll then go straight on to book at that price. " : ""}The offer lasts up to {promotionalOfferDurationLabel(offer.minutes)} from now.
        </p>
        {both ? (
          <div role="radiogroup" aria-label="How should we send it?" className="flex flex-wrap gap-2">
            {([["email", "Email"], ["whatsapp", "WhatsApp"]] as const).map(([value, label]) => (
              <button key={value} type="button" role="radio" aria-checked={channel === value} data-offer-channel={value} disabled={busy}
                onClick={() => { setChannel(value); setError(""); }}
                className={`min-h-12 flex-[1_1_7rem] rounded-xl border-2 px-1 text-base font-semibold text-white ${channel === value ? "border-emerald bg-emerald/15" : "border-white/25"}`}>
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <div className="space-y-2">
          <label className="block" htmlFor={`${id}-contact`}>{email ? "Email address" : "Mobile number (WhatsApp)"}</label>
          <input
            key={channel}
            id={`${id}-contact`}
            type={email ? "email" : "tel"}
            inputMode={email ? "email" : "tel"}
            autoComplete={email ? "email" : "tel"}
            placeholder={email ? undefined : "07xxx xxxxxx"}
            required
            maxLength={email ? 254 : 24}
            value={contact[channel]}
            onChange={(event) => setContact({ ...contact, [channel]: event.target.value })}
            disabled={busy}
            className="quote-text-input min-h-12 w-full rounded-xl bg-navy px-3 text-base"
          />
          <p className="text-xs text-white/70">Please book with the same {email ? "email address" : "number"}.</p>
        </div>
        <button type="submit" disabled={busy} data-offer-send className="btn-primary w-full">{busy ? "Sending…" : atBooking ? `Send it and continue at ${formatOfferPence(offer.totalPence)}` : `Send my quote with ${offer.percent}% off`}</button>
        {error ? <p role="alert" data-sqo-error>{error}</p> : null}
        <p className="text-xs text-white/70">We only use this to send your quote. No marketing and no follow-up messages. Nothing is booked yet.</p>
      </form>
    </QuoteActionDialog>
  );
}

/** Before the full price is paid for a journey whose offer was sent, or may have been: their choice, in plain words. */
export function UnsettledOfferDialog({ unsettled, totalPence, onClose, onFullPrice }: {
  unsettled: UnsettledOffer;
  /** The total on the page now: what the full-price button says, and what is then charged. */
  totalPence: number;
  onClose: () => void;
  onFullPrice: () => void;
}) {
  return (
    <QuoteActionDialog title="Before you pay the full price" onClose={onClose}>
      <div className="space-y-4 text-sm text-white" data-unsettled-offer-dialog>
        <p>
          Your offer may already have been sent. The link in that message is for your original quote, at <strong>{formatOfferPence(unsettled.totalPence)}</strong> instead of {formatOfferPence(unsettled.fullPence)}, until the time it gives. Later changes aren’t included.
        </p>
        {totalPence !== unsettled.fullPence ? <p data-unsettled-changed>Your total here is now {formatOfferPence(totalPence)}.</p> : null}
        {unsettled.kind === "given" ? <p>{NOTHING_ARRIVED}</p> : null}
        <button type="button" className="btn-primary w-full" onClick={onClose}>I’ll check my messages</button>
        <button type="button" data-pay-full-price className="min-h-12 w-full rounded-xl border-2 border-white/25 px-3 text-base font-semibold text-white" onClick={onFullPrice}>Book at {formatOfferPence(totalPence)} instead</button>
      </div>
    </QuoteActionDialog>
  );
}
