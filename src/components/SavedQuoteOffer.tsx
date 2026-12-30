"use client";
/**
 * The optional 10% saved-quote offer on the quote screen (issue #1407): shown with the selected
 * vehicle's price, before any personal details. Tapping it opens a small email or WhatsApp picker.
 * Once the quote is sent the same box shows the new price and exactly when it ends, and the page's
 * own "Continue to booking details" carries it on. Booking at the ordinary price never needs any of it.
 *
 * Every figure comes from the server. Styled by its own attributes (src/app/saved-quote-offer.css),
 * like the fare comparison, because the quote pages recolour ordinary text.
 */
import { useId, useState } from "react";
import QuoteActionDialog from "@/components/QuoteActionDialog";
import type { BuildSaveQuotePayloadResult } from "@/lib/save-quote-payload";
import { saveQuote, type SaveQuoteResult } from "@/lib/saved-quote-api";
import type { SaveQuoteSettings } from "../../shared/save-quote-settings";
import type { SavedQuotePromotionalOfferPublic } from "../../shared/saved-quote";
import { formatOfferPence, promotionalOfferScope, type WebsiteQuoteOffer } from "../../shared/promotional-offer";

export type ClaimedQuoteOffer = {
  offer: SavedQuotePromotionalOfferPublic;
  token: string;
  /** The message was accepted for sending, or it isn't known whether it was. */
  message: "sent" | "not_confirmed";
  /** Where it went: the customer's own typing, kept only on this page. */
  sentTo: string;
};

/** "Offer valid until Wednesday 30 December, 10:30am (UK time)": the date, the time and "(UK time)" each stay whole. */
export function OfferDeadline({ label }: { label: string }) {
  const [day = "", time = ""] = label.split(/, (?=\d{1,2}:)/);
  const [weekday = "", ...date] = day.split(" ");
  return <>Offer valid until {weekday} <span data-sqo-kept>{date.join(" ")},</span> <span data-sqo-kept>{time}</span> <span data-sqo-kept>(UK time)</span></>;
}

export function SavedQuoteOfferPanel({ offer, claimed, onOpen }: {
  offer: WebsiteQuoteOffer | null;
  claimed: ClaimedQuoteOffer | null;
  onOpen: () => void;
}) {
  if (claimed) {
    const o = claimed.offer;
    return (
      <section data-saved-quote-offer="claimed" aria-label="Your 10% offer" role="status">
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
  if (!offer) return null;
  return (
    <section data-saved-quote-offer="open" aria-label="Optional 10% offer">
      <p data-sqo="title">Save {offer.percent}% on this journey</p>
      <p data-sqo="prices"><strong>{formatOfferPence(offer.totalPence)}</strong> <span>instead of {formatOfferPence(offer.originalPence)}</span></p>
      <p data-sqo="text">Ask us to send you this quote and get {promotionalOfferScope(offer)}</p>
      <button type="button" data-sqo-open aria-haspopup="dialog" onClick={onOpen}>Save {offer.percent}% — send me my quote</button>
      <p data-sqo="small">Optional. It lasts up to {offer.minutes} minutes, and your {formatOfferPence(offer.originalPence)} fixed price stays available.</p>
    </section>
  );
}

export function SavedQuoteOfferDialog({ offer, settings, buildPayload, onClose, onClaimed }: {
  offer: WebsiteQuoteOffer;
  settings: SaveQuoteSettings;
  buildPayload: () => BuildSaveQuotePayloadResult;
  onClose: () => void;
  onClaimed: (claimed: ClaimedQuoteOffer, contact: { email?: string; mobile?: string }) => void;
}) {
  const id = useId();
  const both = settings.emailEnabled && settings.whatsappEnabled && offer.whatsapp;
  // By WhatsApp only once it has approved a message for this offer.
  const [channel, setChannel] = useState<"email" | "whatsapp">(settings.emailEnabled ? "email" : "whatsapp");
  const [contact, setContact] = useState({ email: "", whatsapp: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send() {
    if (busy) return;
    const built = buildPayload();
    if (!built.ok) { setError(built.message); return; }
    const to = contact[channel].trim();
    setBusy(true);
    setError("");
    try {
      const saved: SaveQuoteResult = await saveQuote({
        ...built.payload,
        channel: channel === "email" ? "email" : "whatsapp_send",
        customerEmail: channel === "email" ? to : "",
        ...(channel === "whatsapp" ? { mobile: to } : {}),
        claimOffer: true,
        offerTotalPence: offer.totalPence,
      });
      if (!saved.offer) throw new Error("We couldn’t add the offer. Your fixed price is unchanged and you can still book it.");
      onClaimed(
        { offer: saved.offer, token: saved.token, message: saved.offerMessage === "sent" ? "sent" : "not_confirmed", sentTo: to },
        channel === "email" ? { email: to } : { mobile: to },
      );
    } catch (err) {
      const slow = err instanceof Error && /Timeout|Abort/.test(err.name);
      setError(slow ? "That took too long, so we don’t know whether it was sent. Please check your messages before trying again." : err instanceof Error ? err.message : "Something went wrong. Please try again.");
      setBusy(false);
    }
  }

  const email = channel === "email";
  return (
    <QuoteActionDialog title={`Save ${offer.percent}%: send me my quote`} onClose={() => { if (!busy) onClose(); }} closeDisabled={busy}>
      <form className="space-y-4 text-sm text-white" data-saved-quote-offer-dialog onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <p>
          We’ll send this quote once, at <strong>{formatOfferPence(offer.totalPence)}</strong> instead of {formatOfferPence(offer.originalPence)}. The offer lasts up to {offer.minutes} minutes.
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
        <button type="submit" disabled={busy} data-offer-send className="btn-primary w-full">{busy ? "Sending…" : `Send my quote with ${offer.percent}% off`}</button>
        {error ? <p role="alert" data-sqo-error>{error}</p> : null}
        <p className="text-xs text-white/70">We only use this to send your quote. No marketing and no follow-up messages. Nothing is booked yet.</p>
      </form>
    </QuoteActionDialog>
  );
}

/** Carries what they just typed to the booking page in this browser tab only, never in the address. */
const contactKey = (quoteId: string) => `mat-offer-contact:${quoteId}`;
export function rememberOfferContact(quoteId: string, contact: { email?: string; mobile?: string }): void {
  try { sessionStorage.setItem(contactKey(quoteId), JSON.stringify(contact)); } catch { /* they type it again */ }
}
export function recallOfferContact(quoteId: string): { email?: string; mobile?: string } {
  try {
    const raw = JSON.parse(sessionStorage.getItem(contactKey(quoteId)) ?? "{}") as Record<string, unknown>;
    return { ...(typeof raw.email === "string" ? { email: raw.email } : {}), ...(typeof raw.mobile === "string" ? { mobile: raw.mobile } : {}) };
  } catch { return {}; }
}
