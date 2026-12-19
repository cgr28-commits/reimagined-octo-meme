/**
 * Public calls for the Google review sequence:
 *  - the /review/ page a customer reaches from a review email or WhatsApp reminder;
 *  - the review line on the booking forms (only in builds with NEXT_PUBLIC_REVIEW_NOTICE=1).
 * A random token is the only identifier sent from the page. Nothing here is a booking or a payment.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { DEFAULT_GOOGLE_REVIEW_URL } from "../../shared/google-business-profile";
import { parseStoredGoogleReviewUrl } from "../../shared/post-journey-requests";

export type ReviewLinkAction = "click" | "reviewed" | "stop";

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${resolveWorkerBaseUrl()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return ((await response.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
}

/** Only ever a Google "write a review" link: the saved one, or the business's standard one. */
export function safeGoogleReviewUrl(candidate: unknown): string {
  return parseStoredGoogleReviewUrl(candidate) ?? DEFAULT_GOOGLE_REVIEW_URL;
}

/** A tap on the review button. Returns where to go next (always a Google review link). */
export async function recordReviewLinkClick(token: string): Promise<string> {
  try {
    const out = await post("/review/hit", { t: token });
    return safeGoogleReviewUrl(out.url);
  } catch {
    // The customer still reaches the review page if the tap could not be recorded.
    return DEFAULT_GOOGLE_REVIEW_URL;
  }
}

/** "I've already left a review" or "Stop review reminders", after the customer confirms on the page. */
export async function confirmReviewLinkChoice(token: string, action: "reviewed" | "stop"): Promise<"done" | "expired" | "error"> {
  try {
    const out = await post("/review/hit", { t: token, a: action });
    return out.ok === true ? "done" : "expired";
  } catch {
    return "error";
  }
}

/* ------------------------------------------------------------------ */
/* Booking-form line                                                   */
/* ------------------------------------------------------------------ */

/** Built into the page only once the owner has approved the line for go-live. Off otherwise. */
export function reviewNoticeBuildEnabled(): boolean {
  return process.env.NEXT_PUBLIC_REVIEW_NOTICE === "1";
}

export type ReviewNoticeConfig = { notice: boolean; text: string; optOutLabel: string };

let configRequest: Promise<ReviewNoticeConfig | null> | null = null;

/** Whether the owner has the line switched on. One request per page visit, and none at all unless built in. */
export function fetchReviewNoticeConfig(): Promise<ReviewNoticeConfig | null> {
  if (!reviewNoticeBuildEnabled()) return Promise.resolve(null);
  configRequest ??= fetch(`${resolveWorkerBaseUrl()}/review/config`, { headers: { Accept: "application/json" } })
    .then(async (response) => {
      if (!response.ok) return null;
      const body = (await response.json().catch(() => null)) as Partial<ReviewNoticeConfig> | null;
      return body && body.notice === true && typeof body.text === "string" && typeof body.optOutLabel === "string"
        ? { notice: true, text: body.text, optOutLabel: body.optOutLabel }
        : null;
    })
    .catch(() => null);
  return configRequest;
}

/** What the customer saw and chose on this page. Set by the line itself; read when they confirm a booking. */
const shownState = { shown: false, noThanks: false };

export function setReviewNoticeState(next: { shown: boolean; noThanks: boolean }): void {
  shownState.shown = next.shown;
  shownState.noThanks = next.noThanks;
}

/**
 * Called when a customer confirms a booking. Records that they were shown the line (and whether
 * they ticked "No thanks"). Does nothing unless the line was actually on their screen. Never
 * throws and never delays the booking.
 */
export function noteReviewNotice(email: string | undefined, mobile: string | undefined): void {
  if (!reviewNoticeBuildEnabled() || !shownState.shown) return;
  const body = { email: String(email ?? "").trim(), mobile: String(mobile ?? "").trim(), noThanks: shownState.noThanks };
  if (!body.email && !body.mobile) return;
  void post("/review/notice", body).catch(() => undefined);
}
