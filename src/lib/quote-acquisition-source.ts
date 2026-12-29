/** Classify the existing consented landing evidence for the owner quote alert. */
import { readConsentedAdsAttribution } from "@/lib/ads-attribution";
import { hasMarketingCookieConsent } from "@/lib/cookie-consent";
import {
  classifyQuoteAcquisitionSource,
  quoteLandingEvidence,
  type QuoteAcquisitionSource,
} from "../../shared/quote-acquisition-source";

type LandingWindow = Window & { __matniLandingSearch?: string };

export function currentQuoteAcquisitionSource(): QuoteAcquisitionSource {
  if (typeof window === "undefined" || !hasMarketingCookieConsent()) return "direct_unknown";
  try {
    const referrer = document.referrer ? new URL(document.referrer) : undefined;
    const internal = referrer?.origin === window.location.origin;
    // Use the existing early landing marker, or the current URL / immediately preceding
    // internal tagged URL. The 90-day attribution cookie may refer to an older visit:
    // don't label a later unrelated quote as paid based only on that retained cookie.
    const landing = quoteLandingEvidence(window.location.search)
      ?? quoteLandingEvidence((window as LandingWindow).__matniLandingSearch ?? "")
      ?? (internal && referrer ? quoteLandingEvidence(referrer.search) : undefined);
    const retained = readConsentedAdsAttribution();
    const retainedSource = classifyQuoteAcquisitionSource({ consented: true, landing: retained });
    // An untagged search referrer must not override evidence of a paid click.
    const retainedPaidEvidence = retainedSource === "google_ads" || retainedSource === "facebook_ads"
      || retainedSource === "instagram_ads" || retainedSource === "meta_ads"
      || Boolean(retained?.gclid || retained?.gbraid || retained?.wbraid);
    return classifyQuoteAcquisitionSource({
      consented: true,
      landing,
      referrerHost: internal ? undefined : referrer?.hostname,
      retainedPaidEvidence,
    });
  } catch {
    return "direct_unknown";
  }
}
