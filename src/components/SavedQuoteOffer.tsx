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
import { saveQuote, type SaveQuoteResult } from "@/lib/saved-quote-api";
import type { SaveQuoteSettings } from "../../shared/save-quote-settings";
import type { SavedQuotePromotionalOfferPublic } from "../../shared/saved-quote";
import { formatOfferPence, promotionalOfferDurationLabel, promotionalOfferScope, type WebsiteQuoteOffer } from "../../shared/promotional-offer";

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

export function SavedQuoteOfferPanel({ offer, claimed, atBooking = false, onOpen }: {
  offer: WebsiteQuoteOffer | null;
  claimed: ClaimedQuoteOffer | null;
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
  if (!offer) return null;
  return (
    <section data-saved-quote-offer="open" data-sqo-at={atBooking ? "booking" : undefined} aria-label="Optional offer">
      <p data-sqo="prices"><strong>{formatOfferPence(offer.totalPence)}</strong> <span>instead of {formatOfferPence(offer.originalPence)}</span></p>
      <button type="button" data-sqo-open aria-haspopup="dialog" onClick={onOpen}>{atBooking ? `Save ${offer.percent}% and book at ${formatOfferPence(offer.totalPence)}` : `Save ${offer.percent}% — send me my quote`}</button>
      <p data-sqo="small">{promotionalOfferScope(offer)} Optional, and lasts up to {promotionalOfferDurationLabel(offer.minutes)}.</p>
    </section>
  );
}

export function SavedQuoteOfferDialog({ offer, settings, atBooking = false, typed, buildPayload, onBusyChange, onClose, onClaimed }: {
  offer: WebsiteQuoteOffer;
  settings: SaveQuoteSettings;
  atBooking?: boolean;
  /** What they have already typed on the booking details page. */
  typed?: { email: string; mobile: string };
  buildPayload: () => BuildSaveQuotePayloadResult;
  /** True from the moment it is asked for until the server answers. */
  onBusyChange: (busy: boolean) => void;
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
      onBusyChange(false);
      onClaimed(
        { offer: saved.offer, token: saved.token, message: saved.offerMessage === "sent" ? "sent" : "not_confirmed", sentTo: to },
        channel === "email" ? { email: to } : { mobile: to },
      );
    } catch (err) {
      const slow = err instanceof Error && /Timeout|Abort/.test(err.name);
      setError(slow ? "That took too long, so we don’t know whether it was sent. Please check your messages before trying again." : err instanceof Error ? err.message : "Something went wrong. Please try again.");
      sending.current = false;
      onBusyChange(false);
      setBusy(false);
    }
  }

  const email = channel === "email";
  return (
    <QuoteActionDialog title={atBooking ? `Save ${offer.percent}% on this booking` : `Save ${offer.percent}%: send me my quote`} onClose={() => { if (!busy) onClose(); }} closeDisabled={busy}>
      <form className="space-y-4 text-sm text-white" data-saved-quote-offer-dialog onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <p>
          We’ll send this quote once, at <strong>{formatOfferPence(offer.totalPence)}</strong> instead of {formatOfferPence(offer.originalPence)}. {atBooking ? "You’ll then go straight on to book at that price. " : ""}The offer lasts up to {promotionalOfferDurationLabel(offer.minutes)}.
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

/**
 * What they typed on the page where they claimed the offer, for that quotation's booking page. In this browser tab only,
 * never in the address or a log, and dropped when the offer ends. Terms are always agreed again, at the new price.
 */
export type OfferContact = { name?: string; email?: string; mobile?: string; heardAbout?: string; marketingOptIn?: boolean; noReviewRequest?: boolean };
const CONTACT_PREFIX = "mat-offer-contact:";
export function rememberOfferContact(quoteId: string, contact: OfferContact, until: string): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(CONTACT_PREFIX)) sessionStorage.removeItem(key);
    sessionStorage.setItem(CONTACT_PREFIX + quoteId, JSON.stringify({ ...contact, until }));
  } catch { /* they type it again */ }
}
export function forgetOfferContact(quoteId: string): void {
  try { sessionStorage.removeItem(CONTACT_PREFIX + quoteId); } catch { /* nothing was kept */ }
}
export function recallOfferContact(quoteId: string): OfferContact {
  try {
    const raw = JSON.parse(sessionStorage.getItem(CONTACT_PREFIX + quoteId) ?? "{}") as Record<string, unknown>;
    if (!(Date.parse(String(raw.until)) > Date.now())) { forgetOfferContact(quoteId); return {}; }
    const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : undefined);
    return { name: text("name"), email: text("email"), mobile: text("mobile"), heardAbout: text("heardAbout"), marketingOptIn: raw.marketingOptIn === true, noReviewRequest: raw.noReviewRequest === true };
  } catch { return {}; }
}
