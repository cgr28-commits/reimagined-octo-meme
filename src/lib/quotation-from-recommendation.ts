/**
 * Smart Quote: what the quotation form may take from the recommended fare, and when it must stop and ask.
 *
 * Nothing here sends, saves or fills anything by itself. The owner presses "Use recommended fare" or "Use suggested
 * explanation"; these rules say what that does and what has to be looked at again before the email can go. The server
 * checks the same things again when he sends (revalidateQuotationBasis in owner-fare-recommendation.ts).
 */

/** The recommendation as the form sees it. */
export type FormRecommendation = {
  revision: string;
  fareGbp: number;
  /** Suggested wording for a higher date or event rate, or null when none was charged or it can't be verified. */
  wording: string | null;
  overrides: unknown;
};

/** What the owner took from a recommendation, and which one. */
export type FormUse = {
  revision: string;
  fareGbp: number;
  overrides: unknown;
  /** The explanation exactly as it was put in the message, if it was. */
  inserted: string | null;
};

export type QuotationFormCheck = {
  /** The recommendation he used has been worked out again with a different result, or has gone. */
  stale: boolean;
  /** The suggested wording is in the message, unedited. */
  explanationInMessage: boolean;
  /** That wording no longer matches the current fare: it must be removed or edited before sending. */
  explanationOutdated: boolean;
  /** The wording is current, but the price isn't the recommended fare: he must confirm it still applies. */
  explanationNeedsConfirm: boolean;
  /** Why the email can't be previewed or sent yet, or null. */
  blocked: string | null;
};

const pence = (n: number) => Math.round(n * 100);

export function checkQuotationForm(input: {
  use: FormUse | null;
  current: FormRecommendation | null;
  amountGbp: number | null;
  message: string;
  confirmedAtOwnPrice: boolean;
}): QuotationFormCheck {
  const { use, current, amountGbp, message } = input;
  const stale = Boolean(use) && (!current || current.revision !== use!.revision);
  const explanationInMessage = Boolean(use?.inserted) && message.includes(use!.inserted!);
  const explanationOutdated = explanationInMessage && (!current || current.wording !== use!.inserted);
  const offPrice = current !== null && amountGbp !== null && pence(amountGbp) !== pence(current.fareGbp);
  const explanationNeedsConfirm = explanationInMessage && !explanationOutdated && offPrice;
  const blocked = stale
    ? "The recommended fare has changed since you used it. Check it first."
    : explanationOutdated
      ? "The suggested explanation in your message no longer fits this fare. Remove or edit it first."
      : explanationNeedsConfirm && !input.confirmedAtOwnPrice
        ? "Your price isn't the recommended fare. Confirm the explanation still applies, or remove it."
        : null;
  return { stale, explanationInMessage, explanationOutdated, explanationNeedsConfirm, blocked };
}

/** The message with the wording added. An empty message takes it; anything already written is kept, with the wording after it. */
export function withExplanation(message: string, wording: string): string {
  if (message.includes(wording)) return message;
  return message.trim() === "" ? wording : `${message.replace(/\s+$/, "")}\n\n${wording}`;
}

/** The message without the wording, leaving everything the owner wrote himself. */
export function withoutExplanation(message: string, wording: string): string {
  if (!wording || !message.includes(wording)) return message;
  return message.split(wording).join("").replace(/\n{3,}/g, "\n\n").trim();
}

/** What goes to the server with the quotation, so it can check the fare and wording again. Null for a price he typed himself. */
export function quotationBasis(use: FormUse | null, message: string, confirmedAtOwnPrice: boolean) {
  if (!use) return null;
  const inserted = use.inserted && message.includes(use.inserted) ? use.inserted : null;
  return { revision: use.revision, overrides: use.overrides, ...(inserted ? { explanation: inserted, explanationAtOwnPrice: confirmedAtOwnPrice } : {}) };
}
