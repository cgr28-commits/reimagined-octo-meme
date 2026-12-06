/**
 * Golf enquiry source details: partner link tag (after "#", e.g.
 * /golf-transfers-northern-ireland/#partner=bushmills-inn), landing page, referring
 * site's host name, and the Google Ads click id ONLY when measurement cookies were
 * accepted. Nothing personal is read.
 */
import { parseGolfPartnerTag } from "../../shared/golf-enquiry";
import { readConsentedAdsAttribution } from "@/lib/ads-attribution";
import { hasMarketingCookieConsent } from "@/lib/cookie-consent";

const PARTNER_KEY = "matni-golf-partner-v1";

/** Remember a partner tag for this browser tab (sessionStorage only). */
export function captureGolfPartnerTag(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const fromHash = parseGolfPartnerTag(window.location.hash);
  try {
    if (fromHash) window.sessionStorage.setItem(PARTNER_KEY, fromHash);
    return fromHash ?? window.sessionStorage.getItem(PARTNER_KEY) ?? undefined;
  } catch {
    return fromHash;
  }
}

export function golfSourceFields(): Record<string, string | boolean> {
  if (typeof window === "undefined") return {};
  const out: Record<string, string | boolean> = {};
  const partner = captureGolfPartnerTag();
  if (partner) out.partnerTag = partner;
  out.landingPage = window.location.pathname;
  try {
    const ref = document.referrer ? new URL(document.referrer).hostname.toLowerCase() : "";
    if (ref && ref !== window.location.hostname) out.referrer = ref;
  } catch {
    /* ignore */
  }
  if (hasMarketingCookieConsent()) {
    const gclid = readConsentedAdsAttribution()?.gclid;
    if (gclid) {
      out.gclid = gclid;
      out.measurementConsent = true;
    }
  }
  return out;
}
