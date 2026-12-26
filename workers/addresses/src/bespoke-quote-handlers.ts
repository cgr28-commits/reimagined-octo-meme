/**
 * HTTP routes for bespoke (manually priced) quote requests.
 *
 * Public (only when BESPOKE_QUOTES_ENABLED = "1"; 404 otherwise):
 *   POST /bespoke-quotes/request   submit an Event / Business Class request
 *   POST /bespoke-quotes/view      { token } → customer-safe quote view
 *   POST /bespoke-quotes/decline   { token } → customer declines the quote
 *
 * Owner (X-Owner-Key HEADER only — a `key` query parameter is refused):
 *   GET  /owner/bespoke-quotes                 list (KV index)
 *   GET  /owner/bespoke-quotes/detail?reference=
 *   POST /owner/bespoke-quotes/action          { reference, expectedVersion, idempotencyKey, action }
 *
 * Every path also works with an /api prefix.
 *
 * Phase 2 adds: once-only email notifications, quote email + link resend, and the
 * expiry sweep (runBespokeExpirySweep, called from the 5-minute cron, flag-gated).
 * Still NOT here (needs separate approval): checkout creation and payment
 * finalisation. The Durable Object already supports the system_* transitions those
 * will call through applyBespokeSystemAction.
 */

import { waitingPolicyFor } from "../shared/event-instant-booking";
import type { BespokePaymentEntry } from "../shared/bespoke-quote";
import { buildGolfCancellationBrandedEmail, GOLF_CANCELLATION_EMAIL_TYPE } from "../shared/cancellation-emails-branded";
import { buildBookingConfirmationBrandedEmail, BUSINESS_CLASS_BOOKING_CONFIRMATION_EMAIL_TYPE, GOLF_BOOKING_CONFIRMATION_EMAIL_TYPE } from "../shared/quotation-emails-branded";
import { corsHeaders } from "../shared/google-places";
import { BUSINESS_MAILBOX, BUSINESS_WEBSITE } from "../shared/business-email";
import {
  createBespokeQuoteRecord,
  bespokeQuoteFingerprint,
  generateBespokeCustomerToken,
  generateBespokeQuoteReference,
  activeManualPayments,
  applyBespokeQuoteAction,
  golfPaidPayment,
  isBespokeQuoteExpired,
  isBespokeQuoteReference,
  manualPaymentTotals,
  parseBespokeCustomerToken,
  sha256Hex,
  timingSafeEqualHex,
  toBespokeQuoteOwnerView,
  toBespokeQuotePublicView,
  validateBespokeQuoteRequest,
  BESPOKE_QUOTE_CATEGORIES,
  BESPOKE_QUOTE_STATUSES,
  type BespokeQuoteAction,
  type BespokeQuoteSmartBasis,
  type BespokeQuoteRecord,
  type BespokeQuoteStatus,
} from "../shared/bespoke-quote";
import {
  BESPOKE_QUOTATION_PATH,
  bespokeQuotationUrl,
  buildBespokeOwnerNewRequestEmail,
  buildBespokeQuotationEmail,
  buildBespokeOwnerQuotationCopyEmail,
  buildBespokeQuotationExpiredEmail,
  buildBespokeRequestAcknowledgementEmail,
  buildGolfCancellationEmail,
  buildBespokeBookingConfirmationEmail,
  type BespokeEmail,
} from "../shared/bespoke-quote-emails";
import { parseOwnerTestEmails } from "../shared/golf-enquiry";
import { parseTurnstileHostnames, verifyTurnstileToken } from "../shared/turnstile";
import type { BespokeDeliveryEvent, BespokeNotificationEntry, CoordinatorApplyResponse } from "./bespoke-quote-coordinator";
import { verifyResendWebhookSignature } from "./owner-inbox-store";
import { listBespokeIndex, writeBespokeIndexEntry } from "./bespoke-quote-store";
import { possibleDuplicateJobs } from "./golf-manual-payment";
import {
  buildQuotationBrandedEmail,
  buildQuotationExpiredBrandedEmail,
  BUSINESS_CLASS_QUOTATION_EMAIL_TYPE,
  BUSINESS_CLASS_QUOTATION_EXPIRED_EMAIL_TYPE,
  GOLF_QUOTATION_EMAIL_TYPE,
  GOLF_QUOTATION_EXPIRED_EMAIL_TYPE,
  quotationProduct,
} from "../shared/quotation-emails-branded";
import { centralEmailStatus, EMAIL_OUTCOME_PENDING, routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";
import type { RenderedBrandedEmail } from "../shared/branded-email-template";
import { buildGolfAcknowledgementBrandedEmail } from "../shared/golf-acknowledgement-branded";
import { bespokeAckType, buildBespokeAcknowledgementBrandedEmail } from "../shared/bespoke-acknowledgement-branded";
import {
  EVENT_CONFIRMATION_EMAIL_TYPE,
  EVENT_QUOTATION_EMAIL_TYPE,
  buildEventBookingConfirmationBrandedEmail,
  buildEventQuotationBrandedEmail,
  isEventEmailRecord,
} from "../shared/event-emails-branded";
import { closeCancelledGolfBooking } from "./golf-cancel";
import { eventJobsSummary, type EventJobSummary } from "./event-journeys";
import { isMultiJourneyEvent } from "../shared/event-journeys";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { getBelfastEvent } from "./belfast-events-handlers";
import type { LogPaidBookingCalendarFn } from "./finalize-paid-checkout";
import {
  bespokeOnlinePaymentAvailable,
  bespokeCalendarStatus,
  completeBespokeBooking,
  expireBespokeCheckoutAfterCancel,
  retryBespokeCalendar,
  finalizeBespokeCheckoutViaSharedPath,
  finalizeBespokeDirect,
  reconcileBespokeAttempt,
  reconcileCancelledCheckout,
  runBespokeStripeBackstop,
  startBespokeCheckout,
  type BespokePaymentEnv,
} from "./bespoke-payment";
import { getPendingCheckout } from "./pending-checkout-store";
import {
  trySendOwnerOperationalEmail,
  trySendResendOnlyCustomerEmail,
  type EmailPayload,
  type EmailSendResult,
  type WorkerEmailEnv,
} from "./worker-email";

export type BespokeQuoteEnv = DriverAuthEnv &
  WorkerEmailEnv & {
    TRACKING_STORE?: KVNamespace;
    BESPOKE_QUOTE_COORDINATOR?: DurableObjectNamespace;
    /** "1" turns on the PUBLIC routes, customer emails and the expiry sweep. Default off. */
    BESPOKE_QUOTES_ENABLED?: string;
    /** Set only by wrangler.bespoke-preview.toml. */
    PREVIEW_ENVIRONMENT?: string;
    /** Preview only: "1" accepts Cloudflare's always-pass Turnstile test keys. */
    TURNSTILE_TEST_KEYS?: string;
    TURNSTILE_SECRET_KEY?: string;
    /** Comma-separated hostnames Turnstile tokens may come from. Defaults to the live site. */
    TURNSTILE_ALLOWED_HOSTNAMES?: string;
    /** Site origin for customer links (defaults to the live site). */
    SITE_ORIGIN?: string;
    /**
     * Signing secret of a SEPARATE Resend webhook used only for delivery events
     * (email.delivered / bounced / complained / delivery_delayed / failed).
     * Unset = the delivery webhook route is disabled (404).
     */
    RESEND_DELIVERY_WEBHOOK_SECRET?: string;
    /**
     * Preview safety: comma-separated recipient allowlist. When set, bespoke emails
     * to any other address are NOT sent (logged as skipped). Never set in production.
     */
    BESPOKE_EMAIL_ALLOWLIST?: string;
    /** "1" accepts PUBLIC golf enquiries (category "golf"). Default off — separate from the switch above. */
    GOLF_ENQUIRIES_ENABLED?: string;
    /**
     * Concerts & Events requests (category "event") have their own switch, separate from
     * Business Class: "0" refuses NEW public event requests while everything else carries on
     * (Business Class requests, existing event quotations, payments and the dashboard).
     * Unset or any other value = event requests follow BESPOKE_QUOTES_ENABLED, as before.
     * Production sets "0" until the owner activates Events (wrangler.toml).
     */
    EVENT_REQUESTS_ENABLED?: string;
    /** Comma-separated owner test addresses: golf enquiries from them never report a conversion. */
    GOLF_TEST_EMAILS?: string;
    /** "0" turns off the several-days request type only (rollback switch). Default on with golf. */
    GOLF_SEVERAL_DAYS_ENABLED?: string;
    /**
     * "1" lets customers pay golf quotations online (Stripe) and creates the paid golf
     * booking and jobs automatically. Anything else = golf quotes are accepted by
     * contacting us (manual), until sandbox end-to-end testing has passed (owner, 6 Dec 2026).
     */
    GOLF_PAYMENTS_ENABLED?: string;
  };

export type BespokeQuoteDeps = {
  fetchImpl?: typeof fetch;
  /** Injected in tests. Defaults to the existing Worker email functions. */
  sendCustomerEmail?: (env: WorkerEmailEnv, payload: EmailPayload) => Promise<EmailSendResult>;
  sendOwnerEmail?: (env: WorkerEmailEnv, payload: EmailPayload) => Promise<EmailSendResult>;
  /** Existing Google Calendar logger (passed in from index.ts) for paid bespoke bookings. */
  logPaidBookingCalendar?: LogPaidBookingCalendarFn;
  /** Email Centre deps (tests inject a mock provider and clock). */
  emailCentre?: EmailCentreDeps;
};

/**
 * Stage 1: an email this sender may hand to the Email Centre. Used only when
 * routeToEmailCentre() passes every gate; otherwise the old sender is used as today.
 */
export type EmailCentreHandover = {
  type: string;
  isTest: boolean;
  build: () => RenderedBrandedEmail;
  /** A held or retried email re-checks this before sending (see email-centre-wiring.ts). */
  relevance?: { kind: string; ref: string };
  /** Never send after this time (ISO). */
  notAfter?: string;
};

export const BESPOKE_TURNSTILE_ACTION = "bespoke_quote_request";
export const BESPOKE_RATE_LIMITS = {
  requestPerIpPerHour: 5,
  requestPerEmailPerDay: 3,
  viewPerIpPerHour: 30,
} as const;
const DEDUPE_WINDOW_SECONDS = 24 * 60 * 60;
const MAX_BODY_BYTES = 16 * 1024;
const REGISTRY_NAME = "registry:open-quotes";
const OPEN_STATUSES: readonly BespokeQuoteStatus[] = ["QUOTED", "PAYMENT_STARTED"];

const ROUTE = /^\/(?:api\/)?(owner\/)?bespoke-quotes(?:\/([a-z-]+))?\/?$/;

export function isBespokeQuotePath(pathname: string): boolean {
  return ROUTE.test(pathname);
}

export function golfEnquiriesEnabled(env: Pick<BespokeQuoteEnv, "GOLF_ENQUIRIES_ENABLED">): boolean {
  return env.GOLF_ENQUIRIES_ENABLED === "1";
}

/** New public Concerts & Events requests: on unless switched off on their own ("0"). */
export function eventRequestsEnabled(env: Pick<BespokeQuoteEnv, "EVENT_REQUESTS_ENABLED">): boolean {
  return env.EVENT_REQUESTS_ENABLED !== "0";
}

export function golfPaymentsEnabled(env: Pick<BespokeQuoteEnv, "GOLF_PAYMENTS_ENABLED">): boolean {
  return env.GOLF_PAYMENTS_ENABLED === "1";
}

export function bespokeFeatureEnabled(env: Pick<BespokeQuoteEnv, "BESPOKE_QUOTES_ENABLED">): boolean {
  return env.BESPOKE_QUOTES_ENABLED === "1";
}

function respond(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
    },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function callCoordinator<T>(ns: DurableObjectNamespace, name: string, action: string, body: unknown): Promise<T> {
  const response = await ns.get(ns.idFromName(name)).fetch(`https://bespoke-quote/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await response.json()) as T;
}

export async function rateAllowed(ns: DurableObjectNamespace, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const name = `rate:${await sha256Hex(key)}`;
  const result = await callCoordinator<{ allowed?: boolean }>(ns, name, "rate", { limit, windowSeconds });
  return result.allowed === true;
}

export async function getBespokeQuoteState(
  ns: DurableObjectNamespace,
  reference: string,
): Promise<{ record: BespokeQuoteRecord | null; notifications: BespokeNotificationEntry[] }> {
  const result = await callCoordinator<{ record?: BespokeQuoteRecord | null; notifications?: BespokeNotificationEntry[] }>(
    ns,
    `quote:${reference}`,
    "get",
    {},
  );
  return { record: result.record ?? null, notifications: result.notifications ?? [] };
}

export async function getBespokeQuoteRecord(
  ns: DurableObjectNamespace,
  reference: string,
): Promise<BespokeQuoteRecord | null> {
  return (await getBespokeQuoteState(ns, reference)).record;
}

type ReadyEnv = BespokeQuoteEnv & { BESPOKE_QUOTE_COORDINATOR: DurableObjectNamespace };
export type BespokeReadyEnv = ReadyEnv;

// ---------------------------------------------------------------------------
// Notifications — each key is claimed once in the Durable Object before sending
// ---------------------------------------------------------------------------

export type NotificationOutcome = {
  key: string;
  /** "accepted" means the provider accepted the message — NOT proof of delivery. */
  status: BespokeNotificationEntry["status"] | "already_claimed";
  entry?: BespokeNotificationEntry;
};

/**
 * Why a resend must wait, or null when it is safe. "Uncertain" means an earlier copy of this
 * email may still reach the customer:
 *  - an old-sender claim still "sending" (the Worker stopped mid-send: outcome unknown);
 *  - an Email Centre email whose outcome is not known yet (queued, retrying, uncertain,
 *    needs review, accepted or delayed) — or the Email Centre cannot be read (fail closed).
 * Known outcomes (failed before sending, refused, skipped, delivered, bounced) allow a resend.
 */
async function earlierCopyUncertain(
  env: ReadyEnv,
  reference: string,
  notifications: BespokeNotificationEntry[],
  kind: string,
): Promise<string | null> {
  for (const n of notifications) {
    if (n.kind !== kind) continue;
    if (n.status === "sending") return `${n.key}: sending, outcome unknown`;
    if (n.provider === "email-centre" && n.status === "accepted") {
      const sendKey = `bq-${reference}-${n.key}`.replace(/[^A-Za-z0-9_-]/g, "-");
      let status: string | null;
      try {
        status = await centralEmailStatus(env as unknown as EmailCentreEnv, sendKey);
      } catch {
        return `${n.key}: Email Centre unavailable, outcome unknown`;
      }
      if (status === null || (EMAIL_OUTCOME_PENDING as readonly string[]).includes(status)) return `${n.key}: Email Centre ${status ?? "record missing"}`;
    }
  }
  return null;
}

/**
 * Migration Stage 1: the request ACKNOWLEDGEMENT (only) may be handed to the Email Centre —
 * golf ("golf_ack"), Business Class ("business_class_ack") and Events ("event_ack"). Whether it
 * is, is decided by routeToEmailCentre() and the production settings.
 */
function ackHandover(env: BespokeQuoteEnv, record: BespokeQuoteRecord): EmailCentreHandover | undefined {
  if (record.golf) return { type: "golf_ack", isTest: record.golf.isTest === true, build: () => buildGolfAcknowledgementBrandedEmail(record) };
  const type = bespokeAckType(record);
  if (!type) return undefined;
  // Business Class / Events have no test flag of their own: the owner's test addresses mark a test.
  const isTest = parseOwnerTestEmails(env.GOLF_TEST_EMAILS).includes(record.customer.email.trim().toLowerCase());
  return { type, isTest, build: () => buildBespokeAcknowledgementBrandedEmail(record) };
}

/**
 * Concerts & Events quotation and booking confirmation with the full outbound and return routes
 * (shared/event-emails-branded.ts). New Email Centre types: used only when routeToEmailCentre()
 * passes for the type (the owner switches it on); otherwise the existing email is sent by the
 * existing sender, unchanged. Golf and Business Class never get a hand-over here.
 */
export function eventQuotationHandover(env: BespokeQuoteEnv, record: BespokeQuoteRecord, quoteUrl: string): EmailCentreHandover | undefined {
  if (!isEventEmailRecord(record) || !record.quote) return undefined;
  const isTest = parseOwnerTestEmails(env.GOLF_TEST_EMAILS).includes(record.customer.email.trim().toLowerCase());
  return {
    type: EVENT_QUOTATION_EMAIL_TYPE,
    isTest,
    build: () => buildEventQuotationBrandedEmail(record, quoteUrl),
    // A held quotation email is only sent while THIS version of the quotation can still be paid.
    relevance: { kind: BESPOKE_QUOTE_OPEN_RELEVANCE, ref: `${record.reference}|${record.quote.version}` },
    notAfter: record.quote.expiresAt,
  };
}

export function eventConfirmationHandover(
  env: BespokeQuoteEnv,
  record: BespokeQuoteRecord,
  details: { bookingReference: string; amountPaidGbp: number },
): EmailCentreHandover | undefined {
  if (!isEventEmailRecord(record)) return undefined;
  const isTest = parseOwnerTestEmails(env.GOLF_TEST_EMAILS).includes(record.customer.email.trim().toLowerCase());
  return {
    type: EVENT_CONFIRMATION_EMAIL_TYPE,
    isTest,
    build: () => buildEventBookingConfirmationBrandedEmail(record, details),
    // A held confirmation is only sent while the booking is still confirmed (never after a cancellation).
    relevance: { kind: BESPOKE_BOOKING_CONFIRMED_RELEVANCE, ref: record.reference },
  };
}

/**
 * Stage 7 (owner order, 8 Dec 2026): the Golf and Business Class booking confirmation after
 * payment, branded, built from the existing email's content (payment lines, wording) and the
 * record's journeys. A held one is only sent while the booking is still confirmed.
 */
export function bespokeConfirmationHandover(
  env: BespokeQuoteEnv,
  record: BespokeQuoteRecord,
  details: { bookingReference: string; amountPaidGbp: number; payment?: BespokePaymentEntry },
): EmailCentreHandover | undefined {
  const product = quotationProduct(record);
  if (!product || isEventEmailRecord(record)) return undefined;
  return {
    type: product === "golf" ? GOLF_BOOKING_CONFIRMATION_EMAIL_TYPE : BUSINESS_CLASS_BOOKING_CONFIRMATION_EMAIL_TYPE,
    isTest: ownerTestRecord(env, record),
    build: () => buildBookingConfirmationBrandedEmail(record, buildBespokeBookingConfirmationEmail(record, details), details),
    relevance: { kind: BESPOKE_BOOKING_CONFIRMED_RELEVANCE, ref: record.reference },
  };
}

/**
 * Stage 2 group 2 part 2 (owner order, 8 Dec 2026): Golf and Business Class quotation and
 * quotation-expired emails in the branded template (shared/quotation-emails-branded.ts). Used
 * only when routeToEmailCentre() passes for the type; otherwise the existing email is sent by the
 * existing sender, unchanged. Concerts & Events never use these hand-overs.
 */
export function quotationHandover(env: BespokeQuoteEnv, record: BespokeQuoteRecord, quoteUrl: string): EmailCentreHandover | undefined {
  const product = quotationProduct(record);
  if (!product || !record.quote) return undefined;
  return {
    type: product === "golf" ? GOLF_QUOTATION_EMAIL_TYPE : BUSINESS_CLASS_QUOTATION_EMAIL_TYPE,
    isTest: ownerTestRecord(env, record),
    build: () => buildQuotationBrandedEmail(record, quoteUrl),
    // A held quotation is only sent while THIS version can still be paid (never once paid,
    // superseded, declined, cancelled or expired), and never after it expires.
    relevance: { kind: BESPOKE_QUOTE_OPEN_RELEVANCE, ref: `${record.reference}|${record.quote.version}` },
    notAfter: record.quote.expiresAt,
  };
}

/**
 * Email migration stage 5: the branded "Your golf transfers have been cancelled" email, built from
 * the existing email's content. No time limit or status re-check: the customer must always be told.
 */
export function golfCancellationHandover(env: BespokeQuoteEnv, record: BespokeQuoteRecord, bookingReference: string): EmailCentreHandover | undefined {
  if (!record.golf || !record.golfCancellation) return undefined;
  return {
    type: GOLF_CANCELLATION_EMAIL_TYPE,
    isTest: ownerTestRecord(env, record),
    build: () => buildGolfCancellationBrandedEmail(buildGolfCancellationEmail(record, bookingReference)),
  };
}

export function quotationExpiredHandover(env: BespokeQuoteEnv, record: BespokeQuoteRecord): EmailCentreHandover | undefined {
  const product = quotationProduct(record);
  if (!product) return undefined;
  const version = record.quote?.version ?? 0;
  return {
    type: product === "golf" ? GOLF_QUOTATION_EXPIRED_EMAIL_TYPE : BUSINESS_CLASS_QUOTATION_EXPIRED_EMAIL_TYPE,
    isTest: ownerTestRecord(env, record),
    build: () => buildQuotationExpiredBrandedEmail(record),
    // A held expiry notice is only sent while the request is still expired with THIS quotation
    // (never after a new quotation or a booking), and never more than a day late.
    relevance: { kind: BESPOKE_QUOTE_EXPIRED_RELEVANCE, ref: `${record.reference}|${version}` },
    notAfter: new Date(Date.now() + 24 * 3600_000).toISOString(),
  };
}

function ownerTestRecord(env: BespokeQuoteEnv, record: BespokeQuoteRecord): boolean {
  if (record.golf?.isTest === true) return true;
  return parseOwnerTestEmails(env.GOLF_TEST_EMAILS).includes(record.customer.email.trim().toLowerCase());
}

/** Relevance kinds checked by emailStillRelevant() before a held email is sent. */
export const BESPOKE_QUOTE_OPEN_RELEVANCE = "bespoke_quote_open";
export const BESPOKE_BOOKING_CONFIRMED_RELEVANCE = "bespoke_booking_confirmed";
export const BESPOKE_QUOTE_EXPIRED_RELEVANCE = "bespoke_quote_expired";

export function ownerInbox(env: BespokeQuoteEnv): string {
  return env.BOOKING_NOTIFICATION_EMAIL?.trim() || env.BOOKING_TO_EMAIL?.trim() || BUSINESS_MAILBOX;
}

export function siteOrigin(env: BespokeQuoteEnv): string {
  const origin = env.SITE_ORIGIN?.trim();
  return origin && /^https:\/\//.test(origin) ? origin.replace(/\/+$/, "") : BUSINESS_WEBSITE;
}

/**
 * Send one notification at most once per key.
 * - The key is claimed atomically first. A retry, a double-click, a second cron
 *   run or a duplicate submission finds the claim and does NOT send again.
 * - Resend also receives the key as its Idempotency-Key (24h provider-side dedupe).
 * - A claim left "sending" (Worker died mid-send) is never auto-retried, because
 *   the email may have been delivered; the owner can deliberately resend.
 */
export async function sendOnce(
  env: ReadyEnv,
  deps: BespokeQuoteDeps,
  reference: string,
  key: string,
  kind: string,
  audience: "customer" | "owner",
  build: () => (BespokeEmail & { to: string; toName?: string }) | null,
  centre?: EmailCentreHandover,
): Promise<NotificationOutcome> {
  const claim = await callCoordinator<{ claimed?: boolean; entry?: BespokeNotificationEntry }>(
    env.BESPOKE_QUOTE_COORDINATOR,
    `quote:${reference}`,
    "notify-begin",
    { key, kind },
  );
  if (!claim.claimed) return { key, status: "already_claimed", entry: claim.entry };

  const finish = async (
    status: "accepted" | "failed" | "skipped",
    extra: { provider?: string; error?: string; providerMessageId?: string } = {},
  ) => {
    const done = await callCoordinator<{ entry?: BespokeNotificationEntry }>(
      env.BESPOKE_QUOTE_COORDINATOR,
      `quote:${reference}`,
      "notify-finish",
      { key, status, ...extra },
    ).catch(() => ({ entry: undefined }));
    return { key, status, entry: done.entry } as NotificationOutcome;
  };

  if (audience === "customer" && !bespokeFeatureEnabled(env)) return finish("skipped", { error: "feature_off" });

  let email: ReturnType<typeof build>;
  try {
    email = build();
  } catch (error) {
    return finish("failed", { error: error instanceof Error ? error.message : "build_failed" });
  }
  if (!email) return finish("skipped", { error: "nothing_to_send" });
  const allowlist = (env.BESPOKE_EMAIL_ALLOWLIST ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
  if (allowlist.length > 0 && !allowlist.includes(email.to.trim().toLowerCase())) {
    return finish("skipped", { error: "recipient_not_in_preview_allowlist" });
  }

  // Golf test bookings (owner decision, 8 Dec 2026): customer emails only ever go to the owner's
  // approved test addresses (GOLF_TEST_EMAILS), and are marked Test in the Email Centre.
  if (audience === "customer" && centre?.isTest && !parseOwnerTestEmails(env.GOLF_TEST_EMAILS).includes(email.to.trim().toLowerCase())) {
    return finish("skipped", { error: "test_recipient_not_approved" });
  }

  const idempotencyKey = `bq-${reference}-${key}`.replace(/[^A-Za-z0-9_-]/g, "-");

  // Stage 1: hand over to the Email Centre ONLY when every gate passes. Exactly one
  // sender is used for this claim: never the old sender as well, and never as a fallback.
  if (audience === "customer" && centre && routeToEmailCentre(env as unknown as EmailCentreEnv, centre.type, { to: email.to, isTest: centre.isTest })) {
    let branded: RenderedBrandedEmail;
    try {
      branded = centre.build();
    } catch (error) {
      return finish("failed", { provider: "email-centre", error: `email_centre_build_failed: ${error instanceof Error ? error.message : "unknown"}`.slice(0, 200) });
    }
    let handed: Awaited<ReturnType<typeof sendCentralEmail>>;
    try {
      handed = await sendCentralEmail(
        env as unknown as EmailCentreEnv,
        deps.emailCentre ?? {
          alertOwner: (_e, alert) => trySendOwnerOperationalEmail(env, { to: ownerInbox(env), subject: alert.subject, body: alert.body }),
        },
        {
          // Same key as the old sender's Resend Idempotency-Key: even a mistake cannot
          // produce a second copy within Resend's 24-hour window.
          sendKey: idempotencyKey,
          type: centre.type,
          to: email.to,
          ...(email.toName ? { toName: email.toName } : {}),
          ref: reference,
          isTest: centre.isTest,
          email: branded,
          ownerCopy: false,
          ...(centre.relevance ? { relevance: centre.relevance } : {}),
          ...(centre.notAfter ? { notAfter: centre.notAfter } : {}),
        },
      );
    } catch (error) {
      // Unknown outcome: the claim stays "sending" (visible, never auto-retried, owner decides).
      console.error("email centre hand-over threw", reference, key, error instanceof Error ? error.message : "unknown");
      return { key, status: "sending" };
    }
    if (!handed.ok) {
      // Could not be queued (e.g. Email Centre storage unavailable): nothing was sent, and the
      // old sender is NOT used. Recorded as failed so the owner sees it and can resend.
      return finish("failed", { provider: "email-centre", error: `email_centre_not_sent: ${handed.error ?? handed.status}`.slice(0, 200) });
    }
    return finish("accepted", { provider: "email-centre", ...(handed.id ? { providerMessageId: handed.id } : {}) });
  }

  const payload: EmailPayload = {
    to: email.to,
    ...(email.toName ? { toName: email.toName } : {}),
    subject: email.subject,
    body: email.text,
    htmlBody: email.html,
    idempotencyKey,
    // No hidden owner copy: quote links stay with the customer only.
    ownerCopy: false,
  };
  let result: EmailSendResult;
  try {
    result =
      audience === "customer"
        ? await (deps.sendCustomerEmail ?? trySendResendOnlyCustomerEmail)(env, payload)
        : await (deps.sendOwnerEmail ?? trySendOwnerOperationalEmail)(env, payload);
  } catch (error) {
    // Unknown outcome: leave the claim as "sending" so it is never auto-retried.
    console.error("bespoke email threw", reference, key, error instanceof Error ? error.message : "unknown");
    return { key, status: "sending" };
  }
  if (!result.sent) return finish("failed", { provider: result.provider, error: result.error ?? "send_failed" });
  if (result.resendId && env.TRACKING_STORE) {
    // Lets signed delivery events find this notification. Best effort.
    await env.TRACKING_STORE.put(
      resendMessageKey(result.resendId),
      JSON.stringify({ reference, key }),
      { expirationTtl: 60 * 60 * 24 * 30 },
    ).catch(() => undefined);
  }
  return finish("accepted", { provider: result.provider, ...(result.resendId ? { providerMessageId: result.resendId } : {}) });
}

function resendMessageKey(messageId: string): string {
  return `bq:resend:${messageId}`;
}

// ---------------------------------------------------------------------------
// Delivery events (separate, signed Resend webhook — disabled unless configured)
// ---------------------------------------------------------------------------

const DELIVERY_WEBHOOK_ROUTE = /^\/(?:api\/)?webhooks\/resend-bespoke-delivery\/?$/;

export function isBespokeDeliveryWebhookPath(pathname: string): boolean {
  return DELIVERY_WEBHOOK_ROUTE.test(pathname);
}

const RESEND_EVENT_MAP: Record<string, BespokeDeliveryEvent> = {
  "email.delivered": "delivered",
  "email.delivery_delayed": "delayed",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.failed": "failed",
};

/**
 * Records delivery outcomes for bespoke emails only. Events for any other email
 * (airport bookings etc.) are acknowledged and ignored — nothing else changes.
 */
export async function handleBespokeDeliveryWebhook(request: Request, env: BespokeQuoteEnv): Promise<Response> {
  const secret = env.RESEND_DELIVERY_WEBHOOK_SECRET?.trim();
  if (!secret || !env.BESPOKE_QUOTE_COORDINATOR || !env.TRACKING_STORE) return new Response("Not found", { status: 404 });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const body = await request.text();
  if (body.length > 64 * 1024) return new Response("Too large", { status: 413 });
  const valid = await verifyResendWebhookSignature({
    secret,
    id: request.headers.get("svix-id"),
    timestamp: request.headers.get("svix-timestamp"),
    signatureHeader: request.headers.get("svix-signature"),
    body,
  });
  if (!valid) return new Response("invalid signature", { status: 401 });
  let event: { type?: string; created_at?: string; data?: { email_id?: string } };
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const mapped = event.type ? RESEND_EVENT_MAP[event.type] : undefined;
  const messageId = String(event.data?.email_id ?? "").trim();
  if (!mapped || !/^[A-Za-z0-9_-]{1,100}$/.test(messageId)) return new Response("ignored", { status: 200 });
  const target = await env.TRACKING_STORE.get<{ reference?: string; key?: string }>(resendMessageKey(messageId), "json");
  if (!target?.reference || !target.key || !isBespokeQuoteReference(target.reference)) {
    return new Response("ignored", { status: 200 });
  }
  await callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, `quote:${target.reference}`, "notify-delivery", {
    key: target.key,
    event: mapped,
    providerMessageId: messageId,
    at: event.created_at,
  });
  return new Response("ok", { status: 200 });
}

function quoteEmailKey(record: BespokeQuoteRecord, suffix = ""): string {
  return `quote:v${record.quote?.version ?? 0}${suffix}`;
}

async function sendQuotationEmail(
  env: ReadyEnv,
  deps: BespokeQuoteDeps,
  record: BespokeQuoteRecord,
  token: string,
  keySuffix = "",
): Promise<NotificationOutcome> {
  const quoteUrl = bespokeQuotationUrl(token, siteOrigin(env));
  return sendOnce(
    env,
    deps,
    record.reference,
    quoteEmailKey(record, keySuffix),
    "quotation",
    "customer",
    () => ({
      ...buildBespokeQuotationEmail(record, quoteUrl),
      to: record.customer.email,
      toName: record.customer.name,
    }),
    eventQuotationHandover(env, record, quoteUrl) ?? quotationHandover(env, record, quoteUrl),
  );
}

// ---------------------------------------------------------------------------
// Applying transitions (Durable Object = authoritative state)
// ---------------------------------------------------------------------------

async function updateRegistry(env: ReadyEnv, record: BespokeQuoteRecord): Promise<void> {
  const open = OPEN_STATUSES.includes(record.status) && record.quote;
  // PAID = money recorded but booking not yet created: keep it due so every sweep
  // retries the booking until it exists (then CONFIRMED clears it).
  // PAYMENT_STARTED tracks the 30-minute ATTEMPT expiry (not the quote's, which can
  // be days away), so a payment that was never recorded (tab closed, webhook lost)
  // is found by checking Stripe within ~30 minutes.
  // Cancelled/declined while a Stripe session existed: keep it due until Stripe
  // confirms that session was paid (recorded) or expired (attempt closed).
  const cancelledWithCheckout = (record.status === "CANCELLED" || record.status === "DECLINED") && Boolean(record.paymentAttempt);
  const expiresAt =
    record.status === "PAID" || cancelledWithCheckout
      ? record.updatedAt
      : record.status === "PAYMENT_STARTED" && record.paymentAttempt
        ? record.paymentAttempt.expiresAt
        : open
          ? record.quote!.expiresAt
          : null;
  await callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, REGISTRY_NAME, "registry-set", {
    reference: record.reference,
    expiresAt,
  });
}

export async function applyAction(
  env: ReadyEnv,
  deps: BespokeQuoteDeps,
  reference: string,
  action: BespokeQuoteAction,
  options: { expectedVersion?: number; idempotencyKey?: string } = {},
): Promise<CoordinatorApplyResponse> {
  const result = await callCoordinator<CoordinatorApplyResponse>(
    env.BESPOKE_QUOTE_COORDINATOR,
    `quote:${reference}`,
    "apply",
    { action, ...options },
  );
  if (!result.ok || !result.changed) return result;

  // Read models — best effort; the Durable Object stays authoritative.
  if (env.TRACKING_STORE) {
    await writeBespokeIndexEntry(env.TRACKING_STORE, result.record).catch((error) =>
      console.error("bespoke index update failed", reference, error instanceof Error ? error.message : "unknown"),
    );
  }
  await updateRegistry(env, result.record).catch((error) =>
    console.error("bespoke registry update failed", reference, error instanceof Error ? error.message : "unknown"),
  );

  // Transition hooks.
  const last = result.record.history[result.record.history.length - 1];
  // Expired either directly or after an abandoned checkout was released.
  // A customer who left the payment page of an online event booking asked for no quotation, so gets no expiry email.
  if (last && !result.record.instant && (last.fromStatus === "QUOTED" || last.fromStatus === "PAYMENT_STARTED") && last.toStatus === "EXPIRED") {
    await sendOnce(env, deps, reference, quoteEmailKey(result.record, ":expired"), "quotation_expired", "customer", () => ({
      ...buildBespokeQuotationExpiredEmail(result.record),
      to: result.record.customer.email,
      toName: result.record.customer.name,
    }), quotationExpiredHandover(env, result.record)).catch((error) =>
      console.error("bespoke expiry email failed", reference, error instanceof Error ? error.message : "unknown"),
    );
  }
  return result;
}

/**
 * Internal entry point for later phases (checkout, payment finalisation).
 * Only system_* actions are accepted here.
 */
export async function applyBespokeSystemAction(
  env: BespokeQuoteEnv,
  reference: string,
  action: Extract<BespokeQuoteAction, { type: `system_${string}` }>,
  deps: BespokeQuoteDeps = {},
): Promise<CoordinatorApplyResponse> {
  if (!env.BESPOKE_QUOTE_COORDINATOR) {
    return { ok: false, code: "not_configured", error: "Bespoke quotes are not configured.", status: 503 };
  }
  if (!action.type.startsWith("system_")) {
    return { ok: false, code: "invalid_action", error: "Only system actions are allowed.", status: 400 };
  }
  return applyAction({ ...env, BESPOKE_QUOTE_COORDINATOR: env.BESPOKE_QUOTE_COORDINATOR }, deps, reference, action);
}

// ---------------------------------------------------------------------------
// Expiry sweep (5-minute cron)
// ---------------------------------------------------------------------------

export type BespokeExpirySweepResult = {
  ran: boolean;
  checked: number;
  expired: number;
  awaitingPaymentCheck: number;
  /** Abandoned checkouts checked with Stripe this run. */
  paymentChecks: number;
  paymentsFound: number;
  attemptsReleased: number;
  /** Paid requests whose booking creation is retried this run. */
  bookingRetries: number;
  bookingsCompleted: number;
  /** Hourly Stripe backstop. */
  backstopRan: boolean;
  backstopRecovered: number;
  errors: number;
};

/**
 * Expires due quotations. The Durable Object decides: a quotation whose customer
 * is at checkout (PAYMENT_STARTED) is NEVER expired here — the DO answers
 * "needs_provider_check" and the reference is flagged so it is not retried every
 * 5 minutes. Phase 3 checks the payment provider for those.
 */
export async function runBespokeExpirySweep(
  env: BespokeQuoteEnv,
  deps: BespokeQuoteDeps = {},
  options: { limit?: number; now?: Date } = {},
): Promise<BespokeExpirySweepResult> {
  const result: BespokeExpirySweepResult = {
    ran: false,
    checked: 0,
    expired: 0,
    awaitingPaymentCheck: 0,
    paymentChecks: 0,
    paymentsFound: 0,
    attemptsReleased: 0,
    bookingRetries: 0,
    bookingsCompleted: 0,
    backstopRan: false,
    backstopRecovered: 0,
    errors: 0,
  };
  if (!bespokeFeatureEnabled(env) || !env.BESPOKE_QUOTE_COORDINATOR) return result;
  const ready: ReadyEnv = { ...env, BESPOKE_QUOTE_COORDINATOR: env.BESPOKE_QUOTE_COORDINATOR };
  result.ran = true;
  const due = await callCoordinator<{ due?: string[]; recheck?: string[] }>(ready.BESPOKE_QUOTE_COORDINATOR, REGISTRY_NAME, "registry-due", {
    limit: options.limit ?? 50,
  });
  const toFlag: string[] = [];
  // The customer was at checkout: ask Stripe (paid → recorded; unpaid → session
  // expired, attempt released). Inconclusive → flagged and re-checked in 30 min.
  const checkPayment = async (reference: string) => {
    result.paymentChecks += 1;
    let outcome: string = await reconcileBespokeAttempt(env as BespokePaymentEnv, deps, reference).catch(() => "wait");
    if (outcome === "nothing") {
      const cancelled = await reconcileCancelledCheckout(env as BespokePaymentEnv, deps, reference).catch(() => "wait" as const);
      outcome = cancelled === "closed" ? "released" : cancelled;
    }
    if (outcome === "paid") result.paymentsFound += 1;
    else if (outcome === "released") result.attemptsReleased += 1;
    else if (outcome === "wait") toFlag.push(reference);
  };
  for (const reference of due.recheck ?? []) {
    if (isBespokeQuoteReference(reference)) await checkPayment(reference);
  }
  for (const reference of due.due ?? []) {
    if (!isBespokeQuoteReference(reference)) continue;
    result.checked += 1;
    try {
      const applied = await applyAction(ready, deps, reference, { type: "system_expire" });
      if (!applied.ok) {
        if (applied.code === "not_found") {
          await callCoordinator(ready.BESPOKE_QUOTE_COORDINATOR, REGISTRY_NAME, "registry-set", { reference, expiresAt: null });
        } else result.errors += 1;
        continue;
      }
      if ((applied.record.status === "CANCELLED" || applied.record.status === "DECLINED") && applied.record.paymentAttempt) {
        result.awaitingPaymentCheck += 1;
        await checkPayment(reference);
        continue;
      }
      if (applied.record.status === "PAID") {
        result.bookingRetries += 1;
        const booked = await completeBespokeBooking(env as BespokePaymentEnv, deps, reference);
        if (booked.ok) result.bookingsCompleted += 1;
        continue;
      }
      if (applied.changed && applied.record.status === "EXPIRED") result.expired += 1;
      else if (applied.outcome === "needs_provider_check") {
        result.awaitingPaymentCheck += 1;
        await checkPayment(reference);
      } else if (!OPEN_STATUSES.includes(applied.record.status)) {
        // Registry was stale (status moved on without an update): clear it.
        await updateRegistry(ready, applied.record);
      } else if (applied.outcome === "not_due") {
        // Expiry moved (re-quoted): refresh the registry entry.
        await updateRegistry(ready, applied.record);
      }
    } catch (error) {
      result.errors += 1;
      console.error("bespoke expiry sweep error", reference, error instanceof Error ? error.message : "unknown");
    }
  }
  if (toFlag.length > 0) {
    await callCoordinator(ready.BESPOKE_QUOTE_COORDINATOR, REGISTRY_NAME, "registry-due", { limit: 1, flag: toFlag });
  }
  // Once an hour: Stripe itself is checked for completed bespoke sessions we have
  // not recorded (independent of registry, index and pending records).
  const hourBucket = Math.floor((options.now ?? new Date()).getTime() / 3_600_000);
  const claim = await callCoordinator<{ claimed?: boolean }>(ready.BESPOKE_QUOTE_COORDINATOR, `backstop:${hourBucket}`, "claim", {
    value: "stripe-backstop",
    ttlSeconds: 7200,
  }).catch(() => ({ claimed: false }));
  if (claim.claimed) {
    const backstop = await runBespokeStripeBackstop(env as BespokePaymentEnv, deps).catch(() => null);
    if (backstop) {
      result.backstopRan = backstop.ran;
      result.backstopRecovered = backstop.recovered;
      result.errors += backstop.errors;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function handleBespokeQuoteRoute(
  request: Request,
  env: BespokeQuoteEnv,
  origin: string | null,
  deps: BespokeQuoteDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const match = ROUTE.exec(url.pathname);
  if (!match) return respond({ error: "Not found" }, 404, origin);
  const isOwner = Boolean(match[1]);
  const sub = match[2] ?? "";

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });

  if (isOwner) {
    // Header-only owner authentication. The shared helper also accepts ?key=,
    // which can leak into logs and history — refuse it outright on these routes.
    if (url.searchParams.has("key")) {
      return respond({ error: "Send the owner key in the X-Owner-Key header, not the URL." }, 400, origin);
    }
    if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized — owner access required." }, 401, origin);
    if (!env.BESPOKE_QUOTE_COORDINATOR) return respond({ error: "Bespoke quotes are not configured." }, 503, origin);
    const ownerEnv: ReadyEnv = { ...env, BESPOKE_QUOTE_COORDINATOR: env.BESPOKE_QUOTE_COORDINATOR };
    if (sub === "" && request.method === "GET") return ownerList(url, ownerEnv, origin);
    if (sub === "detail" && request.method === "GET") return ownerDetail(url, ownerEnv, origin, deps);
    if (sub === "action" && request.method === "POST") return ownerAction(request, ownerEnv, origin, deps);
    if (sub === "quote-preview" && request.method === "POST") return ownerQuotePreview(request, ownerEnv, origin);
    return respond({ error: "Not found" }, 404, origin);
  }

  // Public routes stay dark until the owner switches the feature on.
  if (!bespokeFeatureEnabled(env)) return respond({ error: "Not found" }, 404, origin);
  if (!env.BESPOKE_QUOTE_COORDINATOR) return respond({ error: "This service is temporarily unavailable." }, 503, origin);
  const publicEnv: ReadyEnv = { ...env, BESPOKE_QUOTE_COORDINATOR: env.BESPOKE_QUOTE_COORDINATOR };
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405, origin);
  if (sub === "instant-quote" || sub === "instant-book") {
    const m = await import("./event-instant-booking");
    return (sub === "instant-quote" ? m.handleInstantQuote : m.handleInstantBook)(request, publicEnv, origin, deps);
  }
  if (sub === "request") return publicRequest(request, publicEnv, origin, deps);
  if (sub === "view") return publicView(request, publicEnv, origin, deps);
  if (sub === "decline") return publicDecline(request, publicEnv, origin, deps);
  if (sub === "checkout") return publicCheckout(request, publicEnv, origin, deps);
  if (sub === "payment-status") return publicPaymentStatus(request, publicEnv, origin, deps);
  return respond({ error: "Not found" }, 404, origin);
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

async function publicRequest(
  request: Request,
  env: ReadyEnv,
  origin: string | null,
  deps: BespokeQuoteDeps,
): Promise<Response> {
  const ns = env.BESPOKE_QUOTE_COORDINATOR;
  if (!env.TURNSTILE_SECRET_KEY?.trim()) {
    // Fail closed: never accept public requests without bot protection.
    return respond({ error: "This service is temporarily unavailable. Please call or WhatsApp us." }, 503, origin);
  }
  const body = await readJsonBody(request);
  if (!body) return respond({ error: "Invalid request." }, 400, origin);

  // Honeypot: a hidden field real visitors never fill. Answer like a success so bots learn nothing.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return respond({ ok: true, status: "received" }, 200, origin);
  }

  // Golf enquiries have their own switch (off until the owner approves go-live).
  const isGolf = body.category === "golf";
  if (isGolf && !golfEnquiriesEnabled(env)) return respond({ error: "Not found" }, 404, origin);
  // Concerts & Events requests have their own switch too, independent of Business Class.
  if (body.category === "event" && !eventRequestsEnabled(env)) return respond({ error: "Not found" }, 404, origin);

  const ip = clientIp(request);
  if (!(await rateAllowed(ns, `bq-request-ip:${ip}`, BESPOKE_RATE_LIMITS.requestPerIpPerHour, 3600))) {
    return respond({ error: "Too many requests. Please try again later or contact us directly." }, 429, origin);
  }

  const turnstile = await verifyTurnstileToken({
    secret: env.TURNSTILE_SECRET_KEY,
    token: body.turnstileToken,
    remoteIp: ip === "unknown" ? null : ip,
    expectedAction: BESPOKE_TURNSTILE_ACTION,
    allowedHostnames: parseTurnstileHostnames(env.TURNSTILE_ALLOWED_HOSTNAMES),
    fetchImpl: deps.fetchImpl,
    // Only the isolated preview Worker may use Cloudflare's always-pass test keys.
    allowTestingKey: env.PREVIEW_ENVIRONMENT === "bespoke-preview" && env.TURNSTILE_TEST_KEYS === "1",
  });
  if (!turnstile.ok) {
    return respond({ error: "We could not verify this request. Please refresh the page and try again." }, 403, origin);
  }

  const validated = validateBespokeQuoteRequest(body, new Date(), {
    previewEnvironment: env.PREVIEW_ENVIRONMENT === "bespoke-preview",
    ownerTestEmails: parseOwnerTestEmails(env.GOLF_TEST_EMAILS),
    severalDaysEnabled: env.GOLF_SEVERAL_DAYS_ENABLED !== "0",
  });
  if (!validated.ok) return respond({ error: "Please check the highlighted fields.", errors: validated.errors }, 400, origin);

  // A group that needs the 7-Seater on a day the owner has blocked it (Dashboard → Pricing → Block 7-Seater only) can't be
  // carried, so the request is refused with the reason instead of being sent (owner request, 22 Dec 2026).
  const j = validated.value.journey;
  if (body.category === "event" && j.passengers >= 5) {
    const { sevenSeaterFull } = await import("./event-instant-booking");
    const full = (await sevenSeaterFull(env.TRACKING_STORE, j.date, [j.time])) ?? (j.returnJourney && j.returnDate ? await sevenSeaterFull(env.TRACKING_STORE, j.returnDate, [j.returnTime ?? ""]) : null);
    if (full) return respond({ error: `${full}.`, code: "seven_seater_full", errors: { passengers: `${full}.` } }, 409, origin);
  }

  // A request for a LISTED event takes the event details from the approved listing
  // (never from the browser), and is refused while the event is postponed/cancelled.
  // An unknown id is dropped: the customer's typed event details are kept.
  const listedId = validated.value.event?.eventId;
  if (listedId && validated.value.event && env.TRACKING_STORE) {
    const listed = await getBelfastEvent(env.TRACKING_STORE, listedId).catch(() => null);
    if (!listed || listed.status === "draft") {
      delete validated.value.event.eventId;
    } else if (listed.status !== "published") {
      return respond(
        { error: `This event is ${listed.status}. Please contact us about your plans.`, errors: { eventId: `Event ${listed.status}.` } },
        400,
        origin,
      );
    } else {
      validated.value.event = { eventId: listed.id, title: listed.title, venue: listed.venueName, date: listed.date };
    }
  }

  if (
    !(await rateAllowed(
      ns,
      `bq-request-email:${validated.value.customer.email}`,
      BESPOKE_RATE_LIMITS.requestPerEmailPerDay,
      86400,
    ))
  ) {
    return respond({ error: "Too many requests for this email address today. Please contact us directly." }, 429, origin);
  }

  // Duplicate prevention: the first submission claims the fingerprint for 24h and
  // fixes the reference. Retries and double-clicks get the same reference, and the
  // create below is idempotent, so a half-finished earlier attempt is completed.
  const fingerprint = await bespokeQuoteFingerprint(validated.value);
  const claim = await callCoordinator<{ claimed?: boolean; value?: string }>(ns, `dedupe:${fingerprint}`, "claim", {
    value: generateBespokeQuoteReference(),
    ttlSeconds: DEDUPE_WINDOW_SECONDS,
  });
  const reference = claim.value;
  if (!isBespokeQuoteReference(reference)) {
    return respond({ error: "This service is temporarily unavailable." }, 503, origin);
  }

  const policy = waitingPolicyFor(validated.value.event, body.waitingPolicyVersion);
  const record = { ...createBespokeQuoteRecord({ reference, request: validated.value, fingerprint }), ...(policy ? { waitingPolicy: policy } : {}) };
  const created = await callCoordinator<{ created?: boolean; record?: BespokeQuoteRecord }>(
    ns,
    `quote:${reference}`,
    "create",
    { record },
  );
  const stored = created.record;
  if (!stored) return respond({ error: "This service is temporarily unavailable." }, 503, origin);
  if (created.created && env.TRACKING_STORE) {
    await writeBespokeIndexEntry(env.TRACKING_STORE, stored).catch((error) =>
      console.error("bespoke index write failed", reference, error instanceof Error ? error.message : "unknown"),
    );
  }

  // Notifications are keyed per request, so a duplicate or retried submission
  // never sends a second acknowledgement or owner alert. Email failure never
  // loses the request: it is stored first and the owner sees the failure.
  await sendOnce(
    env,
    deps,
    reference,
    "ack",
    "request_acknowledgement",
    "customer",
    () => ({
      ...buildBespokeRequestAcknowledgementEmail(stored),
      to: stored.customer.email,
      toName: stored.customer.name,
    }),
    ackHandover(env, stored),
  ).catch(() => undefined);
  await sendOnce(env, deps, reference, "owner_new", "owner_new_request", "owner", () => ({
    ...buildBespokeOwnerNewRequestEmail(stored, `${siteOrigin(env)}/owner/`),
    to: ownerInbox(env),
  })).catch(() => undefined);

  // Golf: claim the once-only "Golf enquiry" conversion marker. Only a genuinely new,
  // non-test enquiry claims it; retries, duplicates and refreshes get nothing to report.
  let conversion: { transactionId: string } | undefined;
  if (isGolf && created.created && claim.claimed === true && stored.golf && !stored.golf.isTest) {
    const claimed = await applyAction(env, deps, reference, { type: "system_claim_golf_conversion", kind: "enquiry", isTest: false }).catch(
      () => null,
    );
    if (claimed?.ok && claimed.outcome === "claimed") conversion = { transactionId: reference };
  }

  // Only the reference goes back. Never echo stored customer details.
  return respond(
    {
      ok: true,
      reference,
      status: "received",
      duplicate: claim.claimed !== true || created.created !== true,
      ...(conversion ? { conversion } : {}),
    },
    created.created ? 201 : 200,
    origin,
  );
}

const LINK_INVALID = "This quotation link is invalid or no longer available.";

/** Valid customer token → record and the token's hash (constant-time checked). */
export async function resolveTokenWithHash(
  env: ReadyEnv,
  token: unknown,
): Promise<{ record: BespokeQuoteRecord; tokenHash: string } | null> {
  const parsed = parseBespokeCustomerToken(token);
  if (!parsed) return null;
  const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, parsed.reference);
  if (!record?.quote) return null;
  const tokenHash = await sha256Hex(parsed.secret);
  return timingSafeEqualHex(record.quote.tokenHash, tokenHash) ? { record, tokenHash } : null;
}

async function resolveToken(env: ReadyEnv, token: unknown): Promise<BespokeQuoteRecord | null> {
  const parsed = parseBespokeCustomerToken(token);
  if (!parsed) return null;
  const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, parsed.reference);
  if (!record?.quote) return null;
  const tokenHash = await sha256Hex(parsed.secret);
  return timingSafeEqualHex(record.quote.tokenHash, tokenHash) ? record : null;
}

async function publicView(request: Request, env: ReadyEnv, origin: string | null, deps: BespokeQuoteDeps): Promise<Response> {
  if (!(await rateAllowed(env.BESPOKE_QUOTE_COORDINATOR, `bq-view-ip:${clientIp(request)}`, BESPOKE_RATE_LIMITS.viewPerIpPerHour, 3600))) {
    return respond({ error: "Too many requests. Please try again later." }, 429, origin);
  }
  const body = await readJsonBody(request);
  let record = await resolveToken(env, body?.token);
  if (!record) return respond({ error: LINK_INVALID }, 404, origin);
  const now = new Date();
  if (record.status === "QUOTED" && isBespokeQuoteExpired(record, now)) {
    const expired = await applyAction(env, deps, record.reference, { type: "system_expire" });
    if (expired.ok) record = expired.record;
  }
  // Online payment is Phase 3; until then the page shows how to accept by phone.
  return respond({ ok: true, quote: toBespokeQuotePublicView(record, now), paymentAvailable: paymentAvailableFor(env, record) }, 200, origin);
}

async function publicDecline(request: Request, env: ReadyEnv, origin: string | null, deps: BespokeQuoteDeps): Promise<Response> {
  if (!(await rateAllowed(env.BESPOKE_QUOTE_COORDINATOR, `bq-view-ip:${clientIp(request)}`, BESPOKE_RATE_LIMITS.viewPerIpPerHour, 3600))) {
    return respond({ error: "Too many requests. Please try again later." }, 429, origin);
  }
  const body = await readJsonBody(request);
  const parsed = parseBespokeCustomerToken(body?.token);
  if (!parsed) return respond({ error: LINK_INVALID }, 404, origin);
  const result = await applyAction(env, deps, parsed.reference, {
    type: "customer_decline",
    tokenHash: await sha256Hex(parsed.secret),
  });
  if (!result.ok) {
    return respond({ error: result.status === 404 ? LINK_INVALID : result.error }, result.status === 404 ? 404 : 409, origin);
  }
  return respond({ ok: true, quote: toBespokeQuotePublicView(result.record, new Date()), paymentAvailable: false }, 200, origin);
}

/** "Accept and pay" is offered for an open quotation when Stripe can take the payment. */
function paymentAvailableFor(env: ReadyEnv, record: BespokeQuoteRecord): boolean {
  if (record.golf && !golfPaymentsEnabled(env)) return false;
  // Paid (in part or in full) by bank transfer / cash: never offer a card payment.
  if (activeManualPayments(record).length > 0) return false;
  const open =
    (record.status === "QUOTED" && !isBespokeQuoteExpired(record, new Date()) && record.owner.availability !== "unavailable") ||
    record.status === "PAYMENT_STARTED";
  return open && bespokeOnlinePaymentAvailable(env as BespokePaymentEnv, record.customer.email);
}

async function publicCheckout(request: Request, env: ReadyEnv, origin: string | null, deps: BespokeQuoteDeps): Promise<Response> {
  if (!(await rateAllowed(env.BESPOKE_QUOTE_COORDINATOR, `bq-checkout-ip:${clientIp(request)}`, BESPOKE_RATE_LIMITS.viewPerIpPerHour, 3600))) {
    return respond({ error: "Too many requests. Please try again later." }, 429, origin);
  }
  const body = await readJsonBody(request);
  const started = await startBespokeCheckout(env as BespokePaymentEnv, deps, body?.token);
  if (!started.ok) return respond({ error: started.error, code: started.code }, started.status, origin);
  // Only the payment page URL goes back. The amount is never taken from the browser.
  return respond({ ok: true, paymentUrl: started.paymentUrl, checkoutId: started.checkoutId }, 200, origin);
}

/**
 * Customer returns from payment. Triggers the shared finaliser for that checkout
 * (idempotent, per-checkout claim) and reports the quotation's status. Without a
 * valid token only a minimal "received" status is returned — no details.
 */
async function publicPaymentStatus(request: Request, env: ReadyEnv, origin: string | null, deps: BespokeQuoteDeps): Promise<Response> {
  if (!(await rateAllowed(env.BESPOKE_QUOTE_COORDINATOR, `bq-view-ip:${clientIp(request)}`, BESPOKE_RATE_LIMITS.viewPerIpPerHour, 3600))) {
    return respond({ error: "Too many requests. Please try again later." }, 429, origin);
  }
  const body = await readJsonBody(request);
  const checkoutId = typeof body?.checkoutId === "string" && /^cs_[A-Za-z0-9_]{4,200}$/.test(body.checkoutId) ? body.checkoutId : "";
  let isBespokeCheckout = false;
  if (checkoutId && env.TRACKING_STORE) {
    const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId).catch(() => null);
    if (pending?.checkoutKind === "bespoke") {
      isBespokeCheckout = true;
      await finalizeBespokeCheckoutViaSharedPath(env as BespokePaymentEnv, deps, checkoutId).catch((error) =>
        console.error("bespoke payment-status finalize failed", error instanceof Error ? error.message : "unknown"),
      );
      // Shared lock busy or stuck: finish through the direct (idempotent) path.
      const ref = pending.bespokeQuoteReference;
      const recorded = ref
        ? (await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, ref)).record?.payments.some((p) => p.checkoutId === checkoutId)
        : true;
      if (!recorded) await finalizeBespokeDirect(env as BespokePaymentEnv, deps, checkoutId).catch(() => false);
    }
  }
  const record = await resolveToken(env, body?.token);
  if (record) {
    const fresh = (await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, record.reference)).record ?? record;
    const conversion = await claimGolfBookingConversion(env, deps, fresh);
    const paidBooking = instantPaidBooking(env, fresh);
    return respond(
      { ok: true, quote: toBespokeQuotePublicView(fresh, new Date()), paymentAvailable: false, ...(conversion ? { conversion } : {}), ...(paidBooking ? { paidBooking } : {}) },
      200,
      origin,
    );
  }
  if (isBespokeCheckout) return respond({ ok: true, status: "received" }, 200, origin);
  return respond({ error: LINK_INVALID }, 404, origin);
}

/**
 * An event booked and paid online: what the website's existing "Paid Booking" conversion reports (owner approval, 22 Dec
 * 2026). The Stripe-verified amount and the booking's MAT reference, only once the booking exists. The reference is the
 * transaction id, so refreshes and other tabs count once. Stripe test mode and previews never report.
 */
function instantPaidBooking(env: ReadyEnv, record: BespokeQuoteRecord): { transactionId: string; valueGbp: number; currency: "GBP" } | undefined {
  if (!record.instant || record.status !== "CONFIRMED" || !record.bookingReference || env.PREVIEW_ENVIRONMENT) return undefined;
  const payment = [...record.payments].reverse().find((p) => p.outcome === "accepted" && !p.refundedManuallyAt);
  if (!payment || /^cs_test_/.test(payment.checkoutId ?? "")) return undefined;
  return { transactionId: record.bookingReference, valueGbp: payment.amountGbp, currency: "GBP" };
}

/**
 * "Golf booking paid": reported once per master booking, whatever the number of
 * journeys. Value = the Stripe-verified amount stored on the accepted payment
 * (never a browser value). Stripe test mode, preview and flagged tests never claim.
 * The Stripe webhook never calls this; only the customer's return page does.
 */
async function claimGolfBookingConversion(
  env: ReadyEnv,
  deps: BespokeQuoteDeps,
  record: BespokeQuoteRecord,
): Promise<{ transactionId: string; valueGbp: number; currency: "GBP" } | undefined> {
  if (!record.golf || record.status !== "CONFIRMED" || record.golf.conversion?.bookingClaimedAt) return undefined;
  const payment = [...record.payments].reverse().find((p) => p.outcome === "accepted" && !p.refundedManuallyAt);
  if (!payment) return undefined;
  const stripeTest = /^cs_test_/.test(payment.checkoutId ?? "") || /^cs_test_/.test(payment.paymentReference);
  const isTest = stripeTest || env.PREVIEW_ENVIRONMENT === "bespoke-preview" || record.golf.isTest;
  const claimed = await applyAction(env, deps, record.reference, { type: "system_claim_golf_conversion", kind: "booking", isTest }).catch(
    () => null,
  );
  if (!claimed?.ok || claimed.outcome !== "claimed") return undefined;
  return { transactionId: record.bookingReference ?? record.reference, valueGbp: payment.amountGbp, currency: "GBP" };
}

// ---------------------------------------------------------------------------
// Owner
// ---------------------------------------------------------------------------

async function ownerList(url: URL, env: ReadyEnv, origin: string | null): Promise<Response> {
  if (!env.TRACKING_STORE) return respond({ error: "Storage is not configured" }, 503, origin);
  const category = url.searchParams.get("category");
  const status = url.searchParams.get("status");
  if (category && !(BESPOKE_QUOTE_CATEGORIES as readonly string[]).includes(category)) {
    return respond({ error: "Unknown category" }, 400, origin);
  }
  if (status && !(BESPOKE_QUOTE_STATUSES as readonly string[]).includes(status)) {
    return respond({ error: "Unknown status" }, 400, origin);
  }
  const page = await listBespokeIndex(env.TRACKING_STORE, {
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit: Number(url.searchParams.get("limit") ?? "50") || 50,
  });
  // Golf enquiries have their own dashboard panel: the Event & Business Class list
  // (no category asked for) never shows them, so that panel stays exactly as it was.
  const items = page.items.filter(
    (item) =>
      (category ? item.category === category : item.category !== "golf") && (!status || item.status === status),
  );
  return respond(
    { ok: true, items, ...(page.cursor ? { cursor: page.cursor } : {}), publicEnabled: bespokeFeatureEnabled(env) },
    200,
    origin,
  );
}

async function ownerDetail(url: URL, env: ReadyEnv, origin: string | null, deps: BespokeQuoteDeps): Promise<Response> {
  const reference = url.searchParams.get("reference") ?? "";
  if (!isBespokeQuoteReference(reference)) return respond({ error: "Invalid reference" }, 400, origin);
  let { record, notifications } = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
  if (!record) return respond({ error: "Request not found" }, 404, origin);
  if (record.status === "QUOTED" && isBespokeQuoteExpired(record, new Date())) {
    const expired = await applyAction(env, deps, reference, { type: "system_expire" });
    if (expired.ok) {
      ({ record, notifications } = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference));
    }
  }
  const calendar = await bespokeCalendarStatus(env as BespokePaymentEnv, record!).catch(() => null);
  const eventJobs = await ownerEventJobs(env, record!).catch(() => [] as EventJobSummary[]);
  return respond(
    { ok: true, request: toBespokeQuoteOwnerView(record!), notifications, ...(calendar ? { calendar } : {}), ...(eventJobs.length ? { eventJobs } : {}) },
    200,
    origin,
  );
}

/**
 * Concerts & Events bookings with more than one journey: one line per driver job (read-only),
 * so the owner sees each journey's date, driver and status next to the quotation.
 */
async function ownerEventJobs(env: ReadyEnv, record: BespokeQuoteRecord): Promise<EventJobSummary[]> {
  if (!env.TRACKING_STORE || !isMultiJourneyEvent(record)) return [];
  if (record.status !== "CONFIRMED" && record.status !== "PAID") return [];
  const payment = [...record.payments].reverse().find((p) => p.outcome === "accepted" && !p.refundedManuallyAt);
  if (!payment) return [];
  return eventJobsSummary(env.TRACKING_STORE, record, payment);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** Rebuild the action from known fields only — never pass a browser object through. */
type OwnerOnlyAction =
  | { type: "resend_quote_email" }
  | { type: "resend_notification"; kind: "acknowledgement" | "expiry" }
  | { type: "retry_calendar" }
  /** Golf: read-only check before recording a manual payment (outstanding, possible duplicate jobs). */
  | { type: "check_manual_payment"; amountGbp?: number; agreedAmountGbp?: number }
  /** Paid but the booking/jobs were not created yet: try again now (idempotent). */
  | { type: "retry_booking" }
  /** Golf: finish closing a recorded cancellation (jobs, calendar, records). Idempotent. */
  | { type: "retry_golf_cancellation" };

function buildOwnerAction(raw: Record<string, unknown>): BespokeQuoteAction | OwnerOnlyAction | null {
  switch (raw.type) {
    case "owner_start_review":
      return { type: "owner_start_review" };
    case "owner_update_availability":
      return {
        type: "owner_update_availability",
        availability: str(raw.availability) as never,
        availabilityNote: str(raw.availabilityNote),
        driverName: str(raw.driverName),
        vehicleNote: str(raw.vehicleNote),
      };
    case "owner_set_costs":
      return {
        type: "owner_set_costs",
        estimatedDriverCostGbp: raw.estimatedDriverCostGbp === null ? null : num(raw.estimatedDriverCostGbp),
        estimatedOtherCostsGbp: raw.estimatedOtherCostsGbp === null ? null : num(raw.estimatedOtherCostsGbp),
        internalNotes: str(raw.internalNotes),
      };
    case "owner_issue_quote":
      return {
        type: "owner_issue_quote",
        amountGbp: num(raw.amountGbp) ?? Number.NaN,
        validityHours: num(raw.validityHours) ?? Number.NaN,
        customerMessage: str(raw.customerMessage),
        tokenHash: "", // replaced server-side below
        ...(raw.confirmIdenticalReissue === true ? { confirmIdenticalReissue: true } : {}),
        ...(typeof raw.expiresAt === "string" ? { expiresAt: raw.expiresAt.slice(0, 40) } : {}),
      };
    case "resend_quote_email":
      return { type: "resend_quote_email" };
    case "retry_calendar":
      return { type: "retry_calendar" };
    case "resend_notification": {
      const kind = raw.kind === "acknowledgement" || raw.kind === "expiry" ? raw.kind : null;
      return kind ? { type: "resend_notification", kind } : null;
    }
    case "owner_decline":
      return { type: "owner_decline", note: str(raw.note) };
    case "owner_cancel":
      return { type: "owner_cancel", note: str(raw.note) };
    case "owner_resolve_review":
      return {
        type: "owner_resolve_review",
        resolution: str(raw.resolution) as never,
        note: str(raw.note) ?? "",
      };
    case "owner_update_golf_journeys":
      return { type: "owner_update_golf_journeys", journeys: raw.journeys };
    case "owner_set_golf_busy":
      return { type: "owner_set_golf_busy", busyPeriod: raw.busyPeriod === true };
    case "retry_booking":
      return { type: "retry_booking" };
    case "retry_golf_cancellation":
      return { type: "retry_golf_cancellation" };
    case "owner_cancel_golf_booking":
      return {
        type: "owner_cancel_golf_booking",
        requestId: str(raw.requestId) ?? "",
        mode: raw.mode === "external_refund" ? "external_refund" : raw.mode === "no_refund" ? "no_refund" : (str(raw.mode) as never),
        refundAmountGbp: num(raw.refundAmountGbp),
        refundMethod: str(raw.refundMethod) as never,
        refundedDate: str(raw.refundedDate),
        refundedTime: str(raw.refundedTime),
        refundReference: str(raw.refundReference),
        note: str(raw.note) ?? "",
        moneyReturnedConfirmed: raw.moneyReturnedConfirmed === true,
        notifyCustomer: raw.notifyCustomer === true,
        confirmed: raw.confirmed === true,
      };
    case "check_manual_payment":
      return { type: "check_manual_payment", amountGbp: num(raw.amountGbp), agreedAmountGbp: num(raw.agreedAmountGbp) };
    case "owner_record_manual_payment":
      return {
        type: "owner_record_manual_payment",
        requestId: str(raw.requestId) ?? "",
        agreedAmountGbp: num(raw.agreedAmountGbp) ?? Number.NaN,
        amountGbp: num(raw.amountGbp) ?? Number.NaN,
        method: str(raw.method) as never,
        receivedDate: str(raw.receivedDate) ?? "",
        receivedTime: str(raw.receivedTime) ?? "",
        reference: str(raw.reference),
        internalNote: str(raw.internalNote),
        confirmed: raw.confirmed === true,
      };
    case "owner_void_manual_payment":
      return { type: "owner_void_manual_payment", entryId: str(raw.entryId) ?? "", note: str(raw.note) ?? "" };
    case "owner_record_manual_refund":
      return {
        type: "owner_record_manual_refund",
        paymentReference: str(raw.paymentReference) ?? "",
        note: str(raw.note) ?? "",
      };
    default:
      return null;
  }
}

/**
 * The quotation email exactly as "Send quotation" would build it now, for the owner to read first. The real
 * transition runs on a copy, so its checks, wording and expiry are the same; nothing is saved, minted or sent, and the
 * button in the preview goes nowhere.
 */
async function ownerQuotePreview(request: Request, env: ReadyEnv, origin: string | null): Promise<Response> {
  const body = await readJsonBody(request);
  const reference = str(body?.reference) ?? "";
  if (!body || !isBespokeQuoteReference(reference)) return respond({ error: "Invalid reference" }, 400, origin);
  const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
  if (!state.record) return respond({ error: "Request not found" }, 404, origin);
  const outcome = applyBespokeQuoteAction(
    state.record,
    {
      type: "owner_issue_quote",
      amountGbp: num(body.amountGbp) ?? Number.NaN,
      validityHours: num(body.validityHours) ?? Number.NaN,
      customerMessage: str(body.customerMessage),
      tokenHash: "0".repeat(64),
      confirmIdenticalReissue: true,
    },
    new Date(),
  );
  if (!outcome.ok) return respond({ error: outcome.error, code: outcome.code }, outcome.status, origin);
  const link = `${siteOrigin(env)}${BESPOKE_QUOTATION_PATH}#preview`;
  const email =
    eventQuotationHandover(env, outcome.record, link)?.build() ??
    quotationHandover(env, outcome.record, link)?.build() ??
    buildBespokeQuotationEmail(outcome.record, link);
  return respond(
    { ok: true, version: state.record.version, subject: email.subject, html: email.html, text: email.text, amountGbp: outcome.record.quote!.amountGbp, expiresAt: outcome.record.quote!.expiresAt, customerMessage: outcome.record.quote!.customerMessage ?? "" },
    200,
    origin,
  );
}

async function ownerAction(request: Request, env: ReadyEnv, origin: string | null, deps: BespokeQuoteDeps): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return respond({ error: "Invalid request." }, 400, origin);
  const reference = str(body.reference) ?? "";
  if (!isBespokeQuoteReference(reference)) return respond({ error: "Invalid reference" }, 400, origin);
  const expectedVersion = num(body.expectedVersion);
  if (expectedVersion === undefined || !Number.isInteger(expectedVersion)) {
    return respond({ error: "expectedVersion is required." }, 400, origin);
  }
  const idempotencyKey = str(body.idempotencyKey);
  if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) {
    return respond({ error: "idempotencyKey is required." }, 400, origin);
  }
  const raw = body.action;
  const built = raw && typeof raw === "object" ? buildOwnerAction(raw as Record<string, unknown>) : null;
  if (!built) return respond({ error: "Unknown action." }, 400, origin);

  if (built.type === "retry_calendar") {
    // Safe to repeat: the calendar event id is derived from the payment reference.
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    if (!state.record) return respond({ error: "Request not found" }, 404, origin);
    if (state.record.golf?.isTest) {
      // Test golf bookings never write to the owner's real diary.
      return respond({ error: "Test bookings are never added to the calendar.", code: "test_booking" }, 409, origin);
    }
    const retried = await retryBespokeCalendar(env as BespokePaymentEnv, state.record, idempotencyKey);
    const calendar = await bespokeCalendarStatus(env as BespokePaymentEnv, state.record).catch(() => null);
    return respond(
      { ok: retried.ok, changed: false, calendarResult: retried.status, request: toBespokeQuoteOwnerView(state.record), notifications: state.notifications, ...(calendar ? { calendar } : {}) },
      retried.ok ? 200 : 409,
      origin,
    );
  }

  if (built.type === "resend_notification") {
    return ownerResendNotification(env, deps, origin, reference, built.kind, idempotencyKey);
  }

  if (built.type === "retry_golf_cancellation") {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    if (!state.record?.golfCancellation) return respond({ error: "There is no cancellation to finish.", code: "invalid_status" }, 409, origin);
    const finished = await finishGolfCancellation(env, deps, reference);
    const after = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    return respond(
      { ok: finished.ok, changed: finished.ok, ...(finished.ok ? {} : { error: `Cancellation not finished yet (${finished.error}).`, code: "cancellation_pending" }), request: toBespokeQuoteOwnerView(after.record ?? state.record), notifications: after.notifications },
      finished.ok ? 200 : 409,
      origin,
    );
  }

  if (built.type === "retry_booking") {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    if (!state.record) return respond({ error: "Request not found" }, 404, origin);
    if (state.record.status !== "PAID") return respond({ error: "Only a paid request without its booking can be retried.", code: "invalid_status" }, 409, origin);
    const booked = await completeBespokeBooking(env as BespokePaymentEnv, deps, reference);
    const after = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    return respond(
      { ok: booked.ok, changed: booked.ok, ...(booked.ok ? {} : { error: `Booking not created yet (${booked.error}).`, code: "booking_pending" }), request: toBespokeQuoteOwnerView(after.record ?? state.record), notifications: after.notifications },
      booked.ok ? 200 : 409,
      origin,
    );
  }

  if (built.type === "check_manual_payment") {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    if (!state.record) return respond({ error: "Request not found" }, 404, origin);
    const totals = manualPaymentTotals(state.record);
    const agreed = totals.agreedAmountGbp ?? built.agreedAmountGbp;
    const outstanding = totals.outstandingGbp ?? agreed;
    const completes =
      outstanding !== undefined && built.amountGbp !== undefined && Math.round(built.amountGbp * 100) === Math.round(outstanding * 100);
    const duplicates = completes ? await possibleDuplicateJobs(env.TRACKING_STORE, state.record) : [];
    return respond({ ok: true, totals, completes, journeys: state.record.golf?.journeys.length ?? 0, duplicates }, 200, origin);
  }

  // Golf manual payment that completes the agreed amount: check for existing jobs
  // for the same customer/date/time first. Each must be cancelled or confirmed by
  // the owner as a different job before the golf jobs are created.
  if (built.type === "owner_record_manual_payment") {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    if (!state.record) return respond({ error: "Request not found" }, 404, origin);
    const totals = manualPaymentTotals(state.record);
    const outstanding = totals.outstandingGbp ?? built.agreedAmountGbp;
    const alreadyRecorded = (state.record.manualPayments ?? []).some((p) => p.requestId === built.requestId);
    if (!alreadyRecorded && Number.isFinite(outstanding) && Math.round(built.amountGbp * 100) === Math.round(outstanding * 100)) {
      const acknowledged = new Set(
        Array.isArray((raw as Record<string, unknown>).acknowledgedDuplicates)
          ? ((raw as Record<string, unknown>).acknowledgedDuplicates as unknown[]).filter((k): k is string => typeof k === "string")
          : [],
      );
      const duplicates = await possibleDuplicateJobs(env.TRACKING_STORE, state.record);
      const open = duplicates.filter((d) => !acknowledged.has(d.key));
      if (open.length > 0) {
        return respond(
          {
            error: "Possible duplicate jobs found. Cancel them in Jobs, or confirm each is a different job.",
            code: "possible_duplicates",
            duplicates,
          },
          409,
          origin,
        );
      }
    }
  }

  // Filled in from the recommended fare (Smart Quote): the fare is worked out again now and must be the one the owner
  // used, and any suggested explanation must still fit it. Checked before anything is saved, minted or sent.
  const basedOn = built.type === "owner_issue_quote" ? (raw as Record<string, unknown>).basedOn : undefined;
  // What the server itself checked, kept with the quotation so the dashboard reopens the fare as it was sent.
  let smartQuote: BespokeQuoteSmartBasis | undefined;
  if (built.type === "owner_issue_quote" && basedOn !== undefined) {
    const b = basedOn && typeof basedOn === "object" ? (basedOn as Record<string, unknown>) : null;
    if (!b || typeof b.revision !== "string" || (b.explanation !== undefined && typeof b.explanation !== "string")) {
      return respond({ error: "Invalid request." }, 400, origin);
    }
    const { revalidateQuotationBasis } = await import("./owner-fare-recommendation");
    const checked = await revalidateQuotationBasis(
      env as Parameters<typeof revalidateQuotationBasis>[0],
      request,
      reference,
      { revision: b.revision, overrides: b.overrides ?? {}, ...(b.explanation ? { explanation: b.explanation } : {}), explanationAtOwnPrice: b.explanationAtOwnPrice === true },
      { amountGbp: built.amountGbp, customerMessage: built.customerMessage ?? "" },
    ).catch(() => ({ ok: false as const, code: "recommendation_changed", error: "The recommended fare couldn't be checked again. Nothing was sent." }));
    if (!checked.ok) return respond({ error: checked.error, code: checked.code }, 409, origin);
    smartQuote = checked.basis;
  }

  // A new link is minted for a new quote, or to resend (the old secret is never stored).
  let action: BespokeQuoteAction;
  let token: string | undefined;
  if (built.type === "owner_issue_quote" || built.type === "resend_quote_email") {
    const minted = await generateBespokeCustomerToken(reference);
    token = minted.token;
    action =
      built.type === "owner_issue_quote"
        ? { ...built, tokenHash: minted.tokenHash, ...(smartQuote ? { smartQuote } : {}) }
        : { type: "owner_rotate_link", tokenHash: minted.tokenHash };
  } else {
    action = built;
  }

  const result = await applyAction(env, deps, reference, action, { expectedVersion, idempotencyKey });
  if (!result.ok) {
    return respond(
      { error: result.error, code: result.code, ...(result.currentVersion ? { currentVersion: result.currentVersion } : {}) },
      result.status,
      origin,
    );
  }

  // Email only when THIS call actually changed the quote. A replayed idempotency
  // key (double-click, network retry) sends nothing and mints nothing.
  let email: NotificationOutcome | undefined;
  const fresh = result.changed && !result.replayed && token;
  let ownerCopyKey = "";
  if (fresh && built.type === "owner_issue_quote") {
    email = await sendQuotationEmail(env, deps, result.record, token!);
    ownerCopyKey = `${quoteEmailKey(result.record)}:owner-copy`;
  } else if (fresh && built.type === "resend_quote_email") {
    email = await sendQuotationEmail(env, deps, result.record, token!, `:resend-${idempotencyKey}`);
    ownerCopyKey = `${quoteEmailKey(result.record, `:resend-${idempotencyKey}`)}:owner-copy`;
  }
  // Owner's copy (no private link) once the customer's email has actually gone out.
  if (ownerCopyKey && email?.status === "accepted") {
    const record = result.record;
    await sendOnce(env, deps, record.reference, ownerCopyKey, "quotation_owner_copy", "owner", () => ({
      ...buildBespokeOwnerQuotationCopyEmail(record, `${siteOrigin(env)}/owner/`),
      to: ownerInbox(env),
    })).catch(() => undefined);
  }

  if (result.changed && !result.replayed) {
    // Cancelled while the customer was at checkout: close the Stripe session so it
    // can no longer be paid (a payment that still lands goes to owner review).
    if (built.type === "owner_cancel" && result.record.paymentAttempt?.checkoutId) {
      await expireBespokeCheckoutAfterCancel(env as BespokePaymentEnv, result.record);
    }
    // Owner accepted a reviewed payment, or recorded the final manual payment:
    // create the booking (Jobs + Calendar + confirmation email), then confirm.
    if (built.type === "owner_cancel_golf_booking" && result.record.golfCancellation && !result.record.golfCancellation.completedAt) {
      const finished = await finishGolfCancellation(env, deps, reference);
      if (!finished.ok) console.error("golf cancellation not finished", reference, finished.error);
    }
    if ((built.type === "owner_resolve_review" || built.type === "owner_record_manual_payment") && result.record.status === "PAID") {
      const booked = await completeBespokeBooking(env as BespokePaymentEnv, deps, reference);
      if (!booked.ok) console.error("bespoke booking after review failed", reference, booked.error);
    }
  }

  const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
  return respond(
    {
      ok: true,
      changed: result.changed,
      ...(result.replayed ? { replayed: true } : {}),
      request: toBespokeQuoteOwnerView(state.record ?? result.record),
      notifications: state.notifications,
      ...(email ? { email } : {}),
      // Shown once to the owner (e.g. to share by phone if email failed). Not stored.
      ...(fresh ? { customerLink: bespokeQuotationUrl(token!, siteOrigin(env)) } : {}),
    },
    200,
    origin,
  );
}

/**
 * Golf: close every journey of a recorded cancellation, then (once) email the
 * customer if the owner asked. Leased per quotation so two clicks never run it twice
 * at the same time; each step is idempotent so a retry only finishes what is left.
 */
async function finishGolfCancellation(
  env: ReadyEnv,
  deps: BespokeQuoteDeps,
  reference: string,
): Promise<{ ok: boolean; error?: string }> {
  const token = crypto.randomUUID();
  const lease = await callCoordinator<{ acquired?: boolean }>(env.BESPOKE_QUOTE_COORDINATOR, `quote:${reference}`, "lease", {
    name: "golf-cancel",
    token,
    ttlMs: 5 * 60_000,
  }).catch(() => ({ acquired: false }));
  if (!lease.acquired) return { ok: false, error: "cancellation_in_progress" };
  try {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
    const record = state.record;
    const c = record?.golfCancellation;
    if (!record || !c) return { ok: false, error: "not_found" };
    const payment = golfPaidPayment(record);
    if (!payment) return { ok: false, error: "no_payment" };
    if (!c.completedAt) {
      const closed = await closeCancelledGolfBooking(env as never, record, payment);
      if (!closed.ok) return { ok: false, error: closed.error ?? "close_failed" };
      const done = await applyAction(env, deps, reference, {
        type: "system_golf_cancellation_done",
        requestId: c.requestId,
        journeysCancelled: closed.journeysCancelled,
        calendarEventsCancelled: closed.calendarEventsCancelled,
        warnings: closed.warnings,
      });
      if (!done.ok) return { ok: false, error: `mark_done_${done.code}` };
    }
    if (c.notifyCustomer) {
      const latest = (await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference)).record ?? record;
      await sendOnce(env, deps, reference, `golf-cancellation:${c.requestId}`, "golf_cancellation", "customer", () => ({
        ...buildGolfCancellationEmail(latest, latest.bookingReference ?? reference),
        to: latest.customer.email,
        toName: latest.customer.name,
      }), golfCancellationHandover(env, latest, latest.bookingReference ?? reference)).catch(() => undefined);
    }
    return { ok: true };
  } finally {
    await callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, `quote:${reference}`, "lease-release", { name: "golf-cancel", token }).catch(() => undefined);
  }
}

/**
 * Manual resend of the acknowledgement or expiry email. No state change: the
 * click's idempotency key is part of the notification key, so a double-click or
 * network retry sends at most one extra email. Quotation resends use
 * "resend_quote_email" (which also replaces the link).
 */
async function ownerResendNotification(
  env: ReadyEnv,
  deps: BespokeQuoteDeps,
  origin: string | null,
  reference: string,
  kind: "acknowledgement" | "expiry",
  idempotencyKey: string,
): Promise<Response> {
  const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
  const record = state.record;
  if (!record) return respond({ error: "Request not found" }, 404, origin);
  if (kind === "expiry" && record.status !== "EXPIRED") {
    return respond({ error: "The expiry email can only be resent for an expired quotation.", code: "invalid_status" }, 409, origin);
  }
  const key = kind === "acknowledgement" ? `ack:resend-${idempotencyKey}` : `${quoteEmailKey(record, ":expired")}:resend-${idempotencyKey}`;
  // A tap replayed with the same key returns the earlier result (sendOnce); any NEW resend is
  // refused while an earlier copy may still be on its way — whatever the dashboard shows.
  // Acknowledgements only (golf, Business Class, Events: the migrated Stage 1 emails); the
  // quotation-expired resend is unchanged.
  const uncertain = kind !== "acknowledgement" || state.notifications.some((n) => n.key === key)
    ? null
    : await earlierCopyUncertain(env, reference, state.notifications, kind === "acknowledgement" ? "request_acknowledgement" : "quotation_expired");
  if (uncertain) {
    return respond(
      {
        error: "Not resent: an earlier copy may still be delivered. Check the Email Centre (or with the customer) first.",
        code: "delivery_uncertain",
        detail: uncertain,
        notifications: state.notifications,
      },
      409,
      origin,
    );
  }
  const email = await sendOnce(
    env,
    deps,
    reference,
    key,
    kind === "acknowledgement" ? "request_acknowledgement" : "quotation_expired",
    "customer",
    () => ({
      ...(kind === "acknowledgement" ? buildBespokeRequestAcknowledgementEmail(record) : buildBespokeQuotationExpiredEmail(record)),
      to: record.customer.email,
      toName: record.customer.name,
    }),
    kind === "acknowledgement" ? ackHandover(env, record) : undefined,
  );
  const after = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, reference);
  return respond(
    {
      ok: true,
      changed: false,
      ...(email.status === "already_claimed" ? { replayed: true } : {}),
      request: toBespokeQuoteOwnerView(after.record ?? record),
      notifications: after.notifications,
      email,
    },
    200,
    origin,
  );
}
