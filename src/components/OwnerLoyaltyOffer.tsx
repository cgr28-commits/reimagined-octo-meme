"use client";

import { useState } from "react";
import { ownerManualReturnOfferUi } from "../../shared/return-offer";
import { formatUkDate, formatUkInstant, todayLondonDate } from "../../shared/uk-time";
import { sendManualReturnOfferNow, type OwnerPaidBookingSummary } from "@/lib/paid-bookings-api";

type Offer = OwnerPaidBookingSummary["returnOffer"];

/**
 * 5% loyalty offer on a completed booking: email it, or prepare the WhatsApp message for the owner to send
 * himself. One offer per booking, used once, valid 12 months. Nothing is sent without a tap here.
 */
export default function OwnerLoyaltyOffer({
  ownerKey,
  booking,
  journeyCompleted,
  cancelledOrRefunded,
  showStatus = false,
  onOfferChange,
}: {
  ownerKey: string;
  booking: Pick<OwnerPaidBookingSummary, "paymentReference" | "customerEmail" | "returnOffer">;
  journeyCompleted: boolean;
  cancelledOrRefunded: boolean;
  showStatus?: boolean;
  onOfferChange: (offer: Offer) => void;
}) {
  const offer = booking.returnOffer;
  const ui = ownerManualReturnOfferUi({
    displayedLegCompleted: journeyCompleted,
    cancelledOrRefunded,
    customerEmail: booking.customerEmail,
    offerStatus: offer?.status,
    offerSentAt: offer?.sentAt,
  });
  const [busy, setBusy] = useState<"" | "email" | "whatsapp">("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [prepared, setPrepared] = useState<{ message: string; url?: string } | null>(null);

  if (!ui.showAction && !(showStatus && offer)) return null;

  async function run(channel: "email" | "whatsapp") {
    if (channel === "email" && !window.confirm(`Email the 5% loyalty offer to ${booking.customerEmail} now?\n\nIt can be used once, on any airport transfer, for 12 months.`)) return;
    setBusy(channel);
    setError("");
    setNote("");
    try {
      const result = await sendManualReturnOfferNow(ownerKey, booking.paymentReference, channel);
      if (result.returnOffer) onOfferChange(result.returnOffer);
      if (!result.ok) throw new Error(result.error || "The offer could not be prepared.");
      if (channel === "email") setNote(`5% loyalty offer emailed to ${result.customerEmail ?? booking.customerEmail}.`);
      else if (result.message) setPrepared({ message: result.message, url: result.whatsAppUrl });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The offer could not be prepared.");
    } finally {
      setBusy("");
    }
  }

  async function copy() {
    if (!prepared) return;
    try {
      await navigator.clipboard.writeText(prepared.message);
      setNote("Message copied.");
    } catch {
      setError("Couldn't copy it. Press and hold the message to copy it instead.");
    }
  }

  const button = "min-h-11 w-full rounded-xl border px-4 py-2.5 text-sm font-bold disabled:opacity-60";
  return (
    <div className="space-y-2" data-owner-loyalty-offer>
      {showStatus && offer ? (
        <div className="space-y-0.5 text-white/70">
          <p>
            {offer.redeemed
              ? `Used${offer.returnBookingPaymentReference ? ` on booking ${offer.returnBookingPaymentReference}` : ""}`
              : offer.status === "SENT"
                ? `Issued, not used yet${offer.expiresAt ? ` · valid until ${formatUkDate(todayLondonDate(new Date(offer.expiresAt)))}` : ""}`
                : "Not issued"}
          </p>
          {offer.sentAt ? <p>Emailed: {formatUkInstant(offer.sentAt)}</p> : null}
          {offer.whatsAppPreparedAt ? <p>Prepared for WhatsApp: {formatUkInstant(offer.whatsAppPreparedAt)}</p> : null}
          {offer.scheduledAt && !offer.sentAt ? <p>Automatic email due: {formatUkInstant(offer.scheduledAt)}</p> : null}
          {!ui.showAction && offer.sendBlockedReason ? <p className="text-xs">{offer.sendBlockedReason}</p> : null}
        </div>
      ) : null}
      {ui.showAction ? (
        <>
          <button type="button" disabled={Boolean(busy) || !ui.whatsAppEnabled} onClick={() => void run("whatsapp")} className={`${button} border-emerald/50 bg-emerald/20 text-emerald`}>
            {busy === "whatsapp" ? "Preparing…" : "5% loyalty offer for WhatsApp"}
          </button>
          <button type="button" disabled={Boolean(busy) || !ui.enabled} onClick={() => void run("email")} className={`${button} border-white/20 text-white`}>
            {busy === "email" ? "Sending…" : ui.label}
          </button>
          {ui.explanation ? <p className="text-xs leading-snug text-white/65">{ui.explanation}</p> : null}
        </>
      ) : null}
      {prepared ? (
        <div className="space-y-2 rounded-xl border border-white/15 bg-white/5 p-3" data-loyalty-whatsapp-message>
          <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed text-white/85 [overflow-wrap:anywhere]">{prepared.message}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {prepared.url ? (
              <a href={prepared.url} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center justify-center rounded-xl bg-[#25D366] px-4 py-2.5 text-sm font-bold text-[#071c38]">
                Open in WhatsApp
              </a>
            ) : null}
            <button type="button" onClick={() => void copy()} className={`${button} border-white/20 text-white`}>Copy message</button>
          </div>
          {prepared.url ? null : <p className="text-xs text-amber-100/90">No WhatsApp number we can open on this booking. Copy the message instead.</p>}
        </div>
      ) : null}
      {note ? <p className="text-xs font-semibold text-emerald" role="status">{note}</p> : null}
      {error ? <p className="text-xs text-red-200" role="alert">{error}</p> : null}
    </div>
  );
}
