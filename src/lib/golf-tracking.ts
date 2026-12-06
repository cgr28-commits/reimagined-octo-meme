/**
 * Golf conversions (question C, approved 6 Dec 2026): "Golf enquiry" and "Golf booking paid".
 * Both SECONDARY in Google Ads, in no custom goal. Separate from every existing tracking file.
 *
 * Browser-side guard. The Worker decides whether anything may be reported (it claims a
 * once-only marker and never lets a flagged test claim). This file only sends what the
 * Worker said to send, and only when:
 *   - the label for that conversion is configured (empty = golf tracking switched off),
 *   - the page is on the live site (never on a preview),
 *   - the visitor accepted measurement cookies (Consent Mode),
 *   - this browser has not already sent that transaction id.
 * No customer details are ever sent.
 */
import { DEFAULT_GOOGLE_ADS_ID } from "@/lib/google-ads";
import { hasMarketingCookieConsent } from "@/lib/cookie-consent";

/** Filled in at stage 7, after the owner approves creating the two actions. */
export const GOLF_ENQUIRY_CONVERSION_LABEL = process.env.NEXT_PUBLIC_GOOGLE_ADS_GOLF_ENQUIRY_LABEL?.trim() ?? "";
export const GOLF_BOOKING_CONVERSION_LABEL = process.env.NEXT_PUBLIC_GOOGLE_ADS_GOLF_BOOKING_LABEL?.trim() ?? "";
const LIVE_HOSTS = new Set(["www.myairporttaxini.co.uk", "myairporttaxini.co.uk"]);
const SENT_PREFIX = "matni-golf-conv:";

type Gtag = (...args: unknown[]) => void;

function canSend(label: string, transactionId: string): boolean {
  if (typeof window === "undefined" || !label || !transactionId) return false;
  if (!LIVE_HOSTS.has(window.location.hostname)) return false;
  if (!hasMarketingCookieConsent()) return false;
  if (typeof (window as unknown as { gtag?: Gtag }).gtag !== "function") return false;
  try {
    if (window.localStorage.getItem(`${SENT_PREFIX}${transactionId}`)) return false;
  } catch {
    /* storage unavailable: Google's transaction id still de-duplicates */
  }
  return true;
}

function markSent(transactionId: string) {
  try {
    window.localStorage.setItem(`${SENT_PREFIX}${transactionId}`, new Date().toISOString());
  } catch {
    /* ignore */
  }
}

/** After the Worker stored a genuine enquiry and returned { conversion: { transactionId } }. */
export function reportGolfEnquiry(conversion: { transactionId?: string } | undefined): boolean {
  const id = conversion?.transactionId?.trim() ?? "";
  if (!canSend(GOLF_ENQUIRY_CONVERSION_LABEL, id)) return false;
  (window as unknown as { gtag: Gtag }).gtag("event", "conversion", {
    send_to: `${DEFAULT_GOOGLE_ADS_ID}/${GOLF_ENQUIRY_CONVERSION_LABEL}`,
    transaction_id: id,
  });
  markSent(id);
  return true;
}

/** After a Stripe-verified golf payment: value and id come from the Worker, never the page. */
export function reportGolfBookingPaid(
  conversion: { transactionId?: string; valueGbp?: number; currency?: string } | undefined,
): boolean {
  const id = conversion?.transactionId?.trim() ?? "";
  const value = conversion?.valueGbp;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
  if (!canSend(GOLF_BOOKING_CONVERSION_LABEL, id)) return false;
  (window as unknown as { gtag: Gtag }).gtag("event", "conversion", {
    send_to: `${DEFAULT_GOOGLE_ADS_ID}/${GOLF_BOOKING_CONVERSION_LABEL}`,
    transaction_id: id,
    value,
    currency: "GBP",
  });
  markSent(id);
  return true;
}
