/**
 * What a customer typed on the page where they claimed the 10% offer, for that quotation's booking page (#1407). In this
 * browser tab only, never in the address or a log; dropped when the offer ends or the booking is paid. Terms are always
 * agreed again, at the new price.
 */
export type OfferContact = {
  name?: string; email?: string; mobile?: string; heardAbout?: string;
  /** They ticked "occasional offers" on the page before, so the tick box is shown again. */
  marketingShown?: boolean;
  /** Ticked still: only when the offer went to the very contact who ticked it. Anyone else is asked afresh. */
  marketingOptIn?: boolean;
  noReviewRequest?: boolean;
};
const PREFIX = "mat-offer-contact:";

export function forgetAllOfferContacts(): void {
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key); } catch { /* nothing was kept */ }
}
export function rememberOfferContact(quoteId: string, contact: OfferContact, until: string): void {
  forgetAllOfferContacts();
  try { sessionStorage.setItem(PREFIX + quoteId, JSON.stringify({ ...contact, until })); } catch { /* they type it again */ }
}
export function forgetOfferContact(quoteId: string): void {
  try { sessionStorage.removeItem(PREFIX + quoteId); } catch { /* nothing was kept */ }
}
export function recallOfferContact(quoteId: string): OfferContact {
  try {
    const raw = JSON.parse(sessionStorage.getItem(PREFIX + quoteId) ?? "{}") as Record<string, unknown>;
    if (!(Date.parse(String(raw.until)) > Date.now())) { forgetOfferContact(quoteId); return {}; }
    const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : undefined);
    return {
      name: text("name"), email: text("email"), mobile: text("mobile"), heardAbout: text("heardAbout"),
      marketingShown: raw.marketingShown === true, marketingOptIn: raw.marketingOptIn === true, noReviewRequest: raw.noReviewRequest === true,
    };
  } catch { return {}; }
}

/** The details page's choices beside the contact the offer went to: a marketing tick never moves to somebody else's contact. */
export function offerContactFrom(typed: OfferContact, sentTo: { email?: string; mobile?: string }): OfferContact {
  const same = (a?: string, b?: string) => a === undefined || a.replace(/\s+/g, "").toLowerCase() === (b ?? "").replace(/\s+/g, "").toLowerCase();
  return {
    ...typed, ...sentTo,
    marketingShown: typed.marketingOptIn === true,
    marketingOptIn: typed.marketingOptIn === true && same(sentTo.email, typed.email) && same(sentTo.mobile, typed.mobile),
  };
}
