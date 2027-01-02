"use client";

/**
 * Smart Journey fare on the quote screen (owner decision, 22 Dec 2026). The discounted fare is shown BEFORE the
 * customer books or enters any details: the original fare, the Smart Journey fare, the saving in pounds and per
 * cent, any changed pickup or collection time, a gently glowing Smart Journey button and the original fare as the
 * other choice.
 *
 * Design reused from the earlier Dublin "Empty Run" special price (QuoteCard renderEmptyRunNotice): the same
 * bordered green panel and its glowing button (.empty-run-glow in globals.css, still on unless the device asks for
 * reduced motion), in the brand emerald with navy button text (brand palette, owner 6 Dec 2026).
 *
 * Both buttons send the quote form on like the Book button, so every existing check of the Book button still runs
 * (they are not submit buttons themselves, so Enter in a field never chooses a fare). QuoteCard keeps the choice and
 * carries the fare and the agreed time through booking and payment; the server checks the signed offer again when the
 * payment page is made. Nothing here prices anything.
 */
import { useEffect } from "react";
import { reportSmartJourneyOfferShown, type SmartJourneyCustomerOffer } from "@/lib/smart-journey-offer-api";
import { smartJourneyReason, smartJourneyTimeLine } from "@/components/SmartJourneyOfferCard";

const gbp = (n: number) => `£${n.toFixed(2).replace(/\.00$/, "")}`;

/** Shown when a chosen Smart Journey fare runs out before payment: the server's own wording (SJ_OFFER_GONE_MESSAGE). */
export const SMART_JOURNEY_FARE_GONE_MESSAGE = "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.";

/** Per cent saved on the fare, rounded to a whole number and never shown as 0 while there is a saving. */
export function smartJourneySavingPercent(offer: Pick<SmartJourneyCustomerOffer, "savingGbp" | "normalFareGbp">): number | null {
  if (!(offer.normalFareGbp > 0) || !(offer.savingGbp > 0)) return null;
  return Math.max(1, Math.round((offer.savingGbp / offer.normalFareGbp) * 100));
}

/**
 * Sends the quote form on, as its Book button does, from a button that is NOT a submit button: the Smart Journey
 * buttons must never be the form's default button, which Enter in a field would press (independent review, 22 Dec 2026).
 */
function submitQuoteForm(button: HTMLButtonElement) {
  const form = button.form;
  if (!form) return;
  if (typeof form.requestSubmit === "function") {
    form.requestSubmit();
    return;
  }
  // Older Safari (before 16): a hidden submit button does the same.
  const proxy = document.createElement("button");
  proxy.type = "submit";
  proxy.hidden = true;
  form.appendChild(proxy);
  proxy.click();
  proxy.remove();
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Airport services in whole pence: the total less the fare it contains. Null unless every amount is a real one and they fit. */
export function smartJourneyServicesPence(offer: Pick<SmartJourneyCustomerOffer, "priceGbp" | "normalFareGbp">, normalTotalGbp: number | null): number | null {
  const [total, normal, price] = [normalTotalGbp, offer.normalFareGbp, offer.priceGbp].map((gbp) =>
    typeof gbp === "number" && Number.isFinite(gbp) ? Math.round(gbp * 100) : NaN,
  );
  return price > 0 && price < normal && total >= normal ? total - normal : null;
}

/**
 * The offer, only when the whole amount to pay is certain. normalTotalGbp is what the customer would pay at the original
 * fare, airport services included: the buttons show the full amount to pay (owner decision, 23 Dec 2026), and the prices
 * above them compare the fares alone. Not known, or less than the fare the offer was worked out from (the quote has moved
 * on): nothing is shown or counted as shown, never part of the amount.
 */
export function SmartJourneyQuoteOffer({ normalTotalGbp, ...panel }: Omit<Parameters<typeof SmartJourneyOfferPanel>[0], "servicesGbp"> & { normalTotalGbp: number | null }) {
  const servicesPence = smartJourneyServicesPence(panel.offer, normalTotalGbp);
  return servicesPence == null ? null : <SmartJourneyOfferPanel {...panel} servicesGbp={servicesPence / 100} />;
}

function SmartJourneyOfferPanel({
  offer,
  servicesGbp,
  disabled = false,
  onChoose,
  onContinueOriginal,
}: {
  offer: SmartJourneyCustomerOffer;
  /** Airport services on top of the fare, the same at either price. */
  servicesGbp: number;
  disabled?: boolean;
  /** Runs just before the form is sent on: the Smart Journey fare is chosen. */
  onChoose: () => void;
  /** Runs just before the form is sent on: the original fare is chosen. */
  onContinueOriginal: () => void;
}) {
  // The offer is on screen: count it as displayed for the Smart Journey report (once per offer).
  useEffect(() => {
    reportSmartJourneyOfferShown(offer.token);
  }, [offer.token]);
  const percent = smartJourneySavingPercent(offer);
  const totalGbp = round(offer.priceGbp + servicesGbp);
  // Type sizes and spacing are inline on purpose: the desktop price panel restyles every text element inside it
  // (globals.css, "Price panel"), and the offer must read the same wherever it is placed.
  const NAVY = "#071C38";
  const GREEN_TEXT = "#16803C";
  const MUTED = "#4B5B70";
  return (
    <section
      data-smart-journey-quote-offer
      aria-label="Smart Journey fare"
      className="rounded-2xl border-2 text-left"
      style={{ borderColor: "#2FBF4A", background: "#F1FBF3", color: NAVY, margin: "0.25rem 0 0.75rem", padding: "0.75rem 1rem" }}
    >
      <p className="font-bold uppercase" style={{ color: GREEN_TEXT, fontSize: "0.75rem", lineHeight: 1.3, letterSpacing: "0.04em", margin: 0 }}>
        Smart Journey fare
      </p>
      <p className="flex flex-wrap items-baseline" style={{ columnGap: "0.5rem", margin: "0.25rem 0 0", lineHeight: 1.15 }} data-smart-journey-quote-prices>
        <span className="font-extrabold" style={{ fontSize: "1.75rem", lineHeight: 1.1, color: NAVY }} data-smart-journey-quote-price>
          {gbp(offer.priceGbp)}
        </span>
        <span className="font-semibold" style={{ fontSize: "1rem", lineHeight: 1.3, color: MUTED }}>
          instead of{" "}
          <s data-smart-journey-quote-original aria-label={`original fare ${gbp(offer.normalFareGbp)}`} style={{ fontSize: "1rem", color: MUTED }}>
            {gbp(offer.normalFareGbp)}
          </s>
        </span>
      </p>
      <p className="font-extrabold" style={{ color: GREEN_TEXT, fontSize: "1.0625rem", lineHeight: 1.35, margin: "0.25rem 0 0" }} data-smart-journey-quote-saving>
        You save {gbp(offer.savingGbp)}
        {percent != null ? ` (${percent}%)` : ""}
      </p>
      <p style={{ fontSize: "0.875rem", lineHeight: 1.4, margin: "0.125rem 0 0", color: NAVY }} data-smart-journey-quote-time>
        {smartJourneyReason(offer)} {smartJourneyTimeLine(offer)}
      </p>
      {servicesGbp > 0 ? (
        <p className="font-semibold" style={{ fontSize: "0.875rem", lineHeight: 1.4, margin: "0.5rem 0 0", color: NAVY }} data-smart-journey-quote-total>
          Total to pay {gbp(totalGbp)}, including {gbp(servicesGbp)} airport services.
        </p>
      ) : null}
      <button
        type="button"
        disabled={disabled}
        onClick={(event) => {
          onChoose();
          submitQuoteForm(event.currentTarget);
        }}
        data-smart-journey-book
        className="empty-run-glow inline-flex w-full items-center justify-center rounded-xl font-bold disabled:opacity-60"
        style={{ background: "#2FBF4A", color: NAVY, WebkitTextFillColor: NAVY, fontSize: "1rem", lineHeight: 1.25, minHeight: "3rem", padding: "0.5rem 1rem", marginTop: "0.75rem" }}
      >
        <span>
          Book Smart Journey <span className="whitespace-nowrap">fare · {gbp(totalGbp)}</span>
        </span>
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={(event) => {
          onContinueOriginal();
          submitQuoteForm(event.currentTarget);
        }}
        data-smart-journey-continue-original
        className="inline-flex w-full items-center justify-center rounded-xl border font-semibold disabled:opacity-60"
        style={{ borderColor: NAVY, background: "#FFFFFF", color: NAVY, WebkitTextFillColor: NAVY, fontSize: "0.875rem", lineHeight: 1.25, minHeight: "2.75rem", padding: "0.5rem 1rem", marginTop: "0.5rem" }}
      >
        <span>
          Continue at the original <span className="whitespace-nowrap">fare ({gbp(round(offer.normalFareGbp + servicesGbp))})</span>
        </span>
      </button>
      <p style={{ color: MUTED, fontSize: "0.75rem", lineHeight: 1.4, margin: "0.5rem 0 0" }}>
        Fixed price for this one-way journey. Same car and service. Held for about 20 minutes.
      </p>
    </section>
  );
}
