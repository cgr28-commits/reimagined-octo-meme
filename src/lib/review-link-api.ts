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

async function post(path: string, body: unknown, keepalive = false): Promise<Record<string, unknown>> {
  const response = await fetch(`${resolveWorkerBaseUrl()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    // keepalive: the request still completes if the page moves on (to the payment step) straight after.
    ...(keepalive ? { keepalive: true } : {}),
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

/** For checks: forget the remembered answer, as a new page visit would. */
export function forgetReviewNoticeConfig(): void {
  configRequest = null;
}

/**
 * What the customer saw and chose on this page, kept per copy of the line (a page can hold more
 * than one booking form). Set by the line itself; read when they confirm a booking.
 */
const shownStates = new Map<string, { shown: boolean; noThanks: boolean }>();

export function setReviewNoticeState(id: string, next: { shown: boolean; noThanks: boolean } | null): void {
  if (next) shownStates.set(id, next);
  else shownStates.delete(id);
}

/**
 * The line's choice, to send INSIDE the booking: {} when the line was not on screen. The server
 * records it with the booking, so a "No thanks" never depends on the background save below.
 */
export function reviewNoticeFields(): { reviewNotice?: "shown" | "no_thanks" } {
  if (!reviewNoticeBuildEnabled()) return {};
  const states = [...shownStates.values()].filter((state) => state.shown);
  if (!states.length) return {};
  return { reviewNotice: states.some((state) => state.noThanks) ? "no_thanks" : "shown" };
}

/**
 * Called when a customer confirms a booking. Records that they were shown the line (and whether
 * they ticked "No thanks"). Does nothing unless the line was actually on their screen. A "No
 * thanks" on any copy of the line counts. Never throws and never delays the booking. This is only
 * the quick path: the same choice is sent inside the booking (reviewNoticeFields) and recorded by
 * the server, which queues and retries it if its store is busy, so a failure here loses nothing.
 */
export function noteReviewNotice(email: string | undefined, mobile: string | undefined): void {
  if (!reviewNoticeBuildEnabled()) return;
  const states = [...shownStates.values()].filter((state) => state.shown);
  if (!states.length) return;
  const body = { email: String(email ?? "").trim(), mobile: String(mobile ?? "").trim(), noThanks: states.some((state) => state.noThanks) };
  if (!body.email && !body.mobile) return;
  void post("/review/notice", body, true).catch(() => undefined);
}
