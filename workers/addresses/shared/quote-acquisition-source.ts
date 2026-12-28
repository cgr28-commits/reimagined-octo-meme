/** Owner-only label for an existing quote notification. No raw attribution values leave the browser for this feature. */
export const QUOTE_ACQUISITION_SOURCES = {
  organic_search: "Organic search",
  google_ads: "Google Ads",
  facebook_ads: "Facebook Ads",
  instagram_ads: "Instagram Ads",
  meta_ads: "Meta Ads (platform unknown)",
  facebook_organic: "Facebook (organic)",
  instagram_organic: "Instagram (organic)",
  direct_unknown: "Direct / unknown",
} as const;

export type QuoteAcquisitionSource = keyof typeof QUOTE_ACQUISITION_SOURCES;

export function normalizeQuoteAcquisitionSource(value: unknown): QuoteAcquisitionSource {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(QUOTE_ACQUISITION_SOURCES, value)
    ? value as QuoteAcquisitionSource
    : "direct_unknown";
}

export function quoteAcquisitionSourceLabel(value: unknown): string {
  return QUOTE_ACQUISITION_SOURCES[normalizeQuoteAcquisitionSource(value)];
}

type LandingEvidence = {
  gclid?: string | null;
  gbraid?: string | null;
  wbraid?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
};

const norm = (value: string | null | undefined) => (value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
const FACEBOOK = new Set(["fb", "facebook", "facebook.com", "m.facebook.com", "l.facebook.com"]);
const INSTAGRAM = new Set(["ig", "instagram", "instagram.com", "l.instagram.com"]);
const SEARCH = new Set(["google", "bing", "yahoo", "duckduckgo", "google.com", "google.co.uk", "bing.com", "duckduckgo.com"]);
const PAID = new Set(["cpc", "ppc", "paid", "paid_search", "paid_social", "paidsocial", "paidsearch", "cpm", "ads"]);
const ORGANIC_SOCIAL = new Set(["organic", "organic_social", "social_organic", "social", "social_media"]);
const SEARCH_HOSTS = new Set(["google.com", "www.google.com", "google.co.uk", "www.google.co.uk", "bing.com", "www.bing.com", "duckduckgo.com", "www.duckduckgo.com", "search.yahoo.com"]);

/** Read only the existing campaign markers; never transmit their values or the referrer. */
export function quoteLandingEvidence(search: string): LandingEvidence | undefined {
  const params = new URLSearchParams(search);
  const keys = ["gclid", "gbraid", "wbraid", "utm_source", "utm_medium"] as const;
  const evidence: LandingEvidence = {};
  for (const key of keys) {
    const value = params.get(key)?.trim();
    if (value) evidence[key] = value;
  }
  return Object.keys(evidence).length ? evidence : undefined;
}

/**
 * Classify explicit landing tags or a recognised external search referrer. Never infer
 * Facebook versus Instagram from a generic Meta tag, or organic from untagged social.
 * Contradictory click-ID/source/medium evidence remains unknown.
 */
export function classifyQuoteAcquisitionSource(input: {
  consented: boolean;
  landing?: LandingEvidence;
  referrerHost?: string;
  /** Retained paid attribution is not proof of a current organic visit. */
  retainedPaidEvidence?: boolean;
}): QuoteAcquisitionSource {
  if (!input.consented) return "direct_unknown";
  if (!input.landing) {
    return !input.retainedPaidEvidence && SEARCH_HOSTS.has(norm(input.referrerHost))
      ? "organic_search" : "direct_unknown";
  }
  const { gclid, gbraid, wbraid, utm_source, utm_medium } = input.landing;
  const source = norm(utm_source);
  const medium = norm(utm_medium);
  const google = source === "google" || source === "google_ads" || source === "google.com" || source === "google.co.uk";
  if (gclid || gbraid || wbraid) {
    return (!source || google) && (!medium || PAID.has(medium)) ? "google_ads" : "direct_unknown";
  }
  if (PAID.has(medium)) {
    if (google) return "google_ads";
    if (FACEBOOK.has(source)) return "facebook_ads";
    if (INSTAGRAM.has(source)) return "instagram_ads";
    if (source === "meta" || source === "meta_ads") return "meta_ads";
    return "direct_unknown";
  }
  if (ORGANIC_SOCIAL.has(medium)) {
    if (FACEBOOK.has(source)) return "facebook_organic";
    if (INSTAGRAM.has(source)) return "instagram_organic";
  }
  if ((medium === "organic" || medium === "organic_search") && SEARCH.has(source)) return "organic_search";
  return "direct_unknown";
}
