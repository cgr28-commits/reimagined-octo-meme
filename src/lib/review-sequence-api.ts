/**
 * Owner Dashboard → Google reviews: calls to the Worker's /owner/review-sequence routes.
 * Every setting is saved and enforced on the server; this file only carries them there and back.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type {
  ReviewChannel,
  ReviewDelivery,
  ReviewEmailWording,
  ReviewNoStartReason,
  ReviewReport,
  ReviewSequenceSettings,
  ReviewStageNo,
  ReviewStageSkipReason,
  ReviewStopReason,
} from "../../shared/review-sequence";

export type ReviewOverview = {
  /** False where the sequence store is not connected (preview Worker): everything stays on today's sender. */
  available: boolean;
  settings: ReviewSequenceSettings;
  masterEnabled: boolean;
  reviewUrl: string;
  /** What this screen loaded. Sent back with a save, which is refused if the settings changed elsewhere since. */
  version: string;
  /** The website shows the booking-form line. Until it does, the line cannot be switched on and reminders reach no one. */
  bookingNoticeOnWebsite: boolean;
  whatsappTemplatesEnabled: boolean;
  /** The owner's own mobile is saved on the server, so a test WhatsApp has somewhere to go. */
  testWhatsAppReady: boolean;
  limits: {
    stage1MaxHours: number;
    stage2MinHours: number;
    stage2MaxHours: number;
    stage3MinHours: number;
    stage3MaxHours: number;
    minGapBetweenStagesHours: number;
    cooldownMaxDays: number;
    subjectMax: number;
    headingMax: number;
    messageMax: number;
    buttonMax: number;
    closingMax: number;
  };
  stageLabels: Record<ReviewStageNo, string>;
  cancelReasons: string[];
  whatsapp: { template: string; status: string; body: string; button: string; bannerUrl: string };
  /** live[n]: stage n's email has had go-live approval. Until then it cannot be switched on. */
  emailCentre: { on: boolean; live: Record<ReviewStageNo, boolean> };
  pending: number;
  suppressed: number;
};

export type ReviewStageView = {
  stage: ReviewStageNo;
  label: string;
  channel: ReviewChannel;
  sentVia: ReviewChannel | null;
  fallbackReason: ReviewStageSkipReason | null;
  status: "scheduled" | "claimed" | "sent" | "skipped" | "failed" | "cancelled" | "off";
  skipReason: ReviewStageSkipReason | null;
  plannedAt: string;
  dueAt: string;
  heldForSendingHours: boolean;
  sentAt: string | null;
  delivery: ReviewDelivery | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  error: string | null;
  byOwner: boolean;
};

export type ReviewSequenceView = {
  id: string;
  ref: string | null;
  firstName: string;
  status: "active" | "ended";
  createdAt: string;
  completedAt: string;
  noticeShown: boolean;
  endedAt: string | null;
  endReason: ReviewStopReason | null;
  endReasonLabel: string | null;
  endNote: string | null;
  /** A tap on the review link. Never a confirmed review. */
  click: { at: string; stage: ReviewStageNo; via: ReviewChannel } | null;
  suspectedAutomatedHits: number;
  stages: ReviewStageView[];
  events: Array<{ at: string; text: string }>;
};

export type ReviewBookingHistory = {
  engine: "legacy" | "sequence";
  sequence: ReviewSequenceView | null;
  noStart: { at: string; reason: ReviewNoStartReason; label: string } | null;
};

export type ReviewGoogleCount = { date: string; count: number; rating?: number };

export type ReviewReportResponse = {
  report: ReviewReport;
  google: { latest: ReviewGoogleCount | null; atStart: ReviewGoogleCount | null; change: number | null };
};

export type ReviewPendingItem = { id: string; ref?: string; firstName: string; stage: ReviewStageNo; channel: ReviewChannel; dueAt: string };
export type ReviewSuppression = { key: string; label: string; note: string; at: string };

/** An answer the server refused. `payload` is what it sent back (a refused stale save carries the current settings). */
export class ReviewApiError extends Error {
  constructor(message: string, readonly payload: Record<string, unknown>) {
    super(message);
  }
}

async function call<T>(ownerKey: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${resolveWorkerBaseUrl()}/owner/review-sequence${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        "X-Owner-Key": ownerKey.trim(),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection and try again. Nothing was changed.");
  }
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new ReviewApiError(payload.error || "Could not reach the server. Nothing was changed.", payload as Record<string, unknown>);
  return payload;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * The owner's unsaved edits laid over the server's newest settings: a field is taken from `edited`
 * only where it differs from what this screen loaded (`loaded`). Everything else comes from
 * `fresh`, so a save can never put back a value that was changed somewhere else in the meantime.
 */
export function rebaseReviewEdits<T>(loaded: T, edited: T, fresh: T): T {
  if (isRecord(loaded) && isRecord(edited) && isRecord(fresh)) {
    const out: Record<string, unknown> = { ...fresh };
    for (const key of Object.keys(edited)) out[key] = rebaseReviewEdits(loaded[key], edited[key], fresh[key]);
    return out as T;
  }
  return Object.is(loaded, edited) || JSON.stringify(loaded) === JSON.stringify(edited) ? fresh : edited;
}

export const reviewApi = {
  overview: (ownerKey: string) => call<ReviewOverview>(ownerKey, ""),
  save: (ownerKey: string, input: { version: string; settings: ReviewSequenceSettings; reviewUrl: string }) =>
    call<ReviewOverview & { cancelled: Record<string, number> }>(ownerKey, "/settings", input),
  /** Review automation on or off. Saved at once; off cancels everything waiting. */
  setMaster: (ownerKey: string, enabled: boolean) => call<ReviewOverview & { cancelled: number }>(ownerKey, "/master", { enabled }),
  setEngine: (ownerKey: string, engine: "legacy" | "sequence") => call<ReviewOverview & { cancelled?: number }>(ownerKey, "/engine", { engine }),
  emergencyStop: (ownerKey: string) => call<ReviewOverview & { stopped: { sequences: number; messages: number } }>(ownerKey, "/emergency-stop", {}),
  cancelPending: (ownerKey: string) => call<ReviewOverview & { stopped: { sequences: number; messages: number } }>(ownerKey, "/cancel-pending", {}),
  restoreDefaults: (ownerKey: string) => call<ReviewOverview>(ownerKey, "/restore-defaults", {}),
  report: (ownerKey: string, period: { days: 7 | 30 | 90 } | { from: string; to: string }) =>
    call<ReviewReportResponse>(ownerKey, "days" in period ? `/report?days=${period.days}` : `/report?from=${encodeURIComponent(period.from)}&to=${encodeURIComponent(period.to)}`),
  pending: (ownerKey: string) => call<{ items: ReviewPendingItem[]; total: number }>(ownerKey, "/pending"),
  recent: (ownerKey: string) => call<{ items: ReviewSequenceView[] }>(ownerKey, "/recent"),
  booking: (ownerKey: string, target: { paymentReference?: string; token?: string }) =>
    call<ReviewBookingHistory>(
      ownerKey,
      `/booking?paymentReference=${encodeURIComponent(target.paymentReference ?? "")}&token=${encodeURIComponent(target.token ?? "")}`,
    ),
  cancelBooking: (ownerKey: string, paymentReference: string, reason: string) =>
    call<{ sequence: ReviewSequenceView | null }>(ownerKey, "/booking/cancel", { paymentReference, reason }),
  markReviewed: (ownerKey: string, paymentReference: string, undo = false) =>
    call<{ sequence: ReviewSequenceView | null; stillReviewed?: boolean }>(ownerKey, "/booking/reviewed", { paymentReference, ...(undo ? { undo: true } : {}) }),
  /** A customer who opted out asks to get review requests again. The owner confirms on the screen first. */
  undoOptOut: (ownerKey: string, value: string) => call<{ ok: boolean }>(ownerKey, "/opt-out/undo", { value, confirm: true }),
  suppressions: (ownerKey: string) => call<{ items: ReviewSuppression[] }>(ownerKey, "/suppressions"),
  suppress: (ownerKey: string, value: string, note: string) => call<{ items: ReviewSuppression[] }>(ownerKey, "/suppressions", { value, note }),
  unsuppress: (ownerKey: string, key: string) => call<{ items: ReviewSuppression[] }>(ownerKey, "/suppressions", { remove: true, key }),
  testEmail: (ownerKey: string, stage: ReviewStageNo) => call<{ ok: boolean; status: string; to: string; error?: string }>(ownerKey, "/test-email", { stage }),
  testWhatsApp: (ownerKey: string) => call<{ ok: boolean; error?: string }>(ownerKey, "/test-whatsapp", { confirm: true }),
  /** Sends the reminder's wording and banner to Meta for review, once. No message goes to anyone. */
  submitTemplate: (ownerKey: string) =>
    call<ReviewOverview & { submit: { ok: boolean; status: string; detail: string } }>(ownerKey, "/submit-template", { confirm: true }),
};

export type { ReviewEmailWording };
