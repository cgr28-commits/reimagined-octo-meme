/** Connects unsuccessful pickups to Stripe, the diary, the Email Centre, owner alerts and the refund route. */
import { closePickupReportEscalation, raisePickupReportEscalation, type DriverJobsDeps } from "./driver-jobs";
import type { DriverAccountsEnv } from "./driver-accounts";
import { listEmailsForBooking, type EmailCentreEnv } from "./email-centre";
import { emailCentreDeps } from "./email-centre-wiring";
import { getCalendarEvent, getGoogleAccessToken, markCalendarEventUnsuccessful, unmarkCalendarEventUnsuccessful, parseServiceAccountJson } from "./google-calendar";
import { journeyEmailLive, sendJourneyEmailViaCentre } from "./journey-email-centre";
import { handleRefundRequest, recordRefundFailedAtProcessor, type RefundEnv } from "./refund-handlers";
import type { StripeRefund, UnsuccessfulPickupDeps } from "./unsuccessful-pickups";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { isStripePaymentIntentId, retrieveStripePaymentIntent, stripeConfigured, stripeModeFromKey } from "../shared/stripe-payments";
import { UNSUCCESSFUL_PICKUP_EMAIL_TYPE, UNSUCCESSFUL_PICKUP_RELEVANCE } from "../shared/unsuccessful-pickup-email";
import type { ProcessorFacts } from "../shared/unsuccessful-pickup-report";

/** The parts of a Stripe charge used as evidence. Everything is optional: only what came back is reported. */
type ChargeFacts = {
  created?: number;
  amount_captured?: number;
  amount_refunded?: number;
  disputed?: boolean;
  outcome?: { risk_level?: string } | null;
  payment_method_details?: {
    type?: string;
    /** Wallets such as Revolut Pay report the card behind them here, when there is one. */
    [method: string]: unknown;
    card?: {
      brand?: string;
      last4?: string;
      checks?: { cvc_check?: string | null; address_postal_code_check?: string | null } | null;
      three_d_secure?: { result?: string | null } | null;
      wallet?: { type?: string } | null;
    };
  };
};

const words = (value: string | null | undefined) => (value ? value.replace(/_/g, " ") : undefined);

export async function stripeFactsFor(record: PaidBookingRecord, secretKey: string | undefined, now = new Date()): Promise<ProcessorFacts | null> {
  if (!stripeConfigured() || !isStripePaymentIntentId(record.transactionId)) return null;
  const pi = await retrieveStripePaymentIntent(record.transactionId!);
  const charge = (pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : {}) as ChargeFacts;
  const card = charge.payment_method_details?.card;
  const facts: ProcessorFacts = {
    checkedAt: now.toISOString(),
    provider: "Stripe",
    paymentId: pi.id,
    mode: stripeModeFromKey(secretKey ?? ""),
    status: words(pi.status) ?? "unknown",
    amountGbp: pi.amount / 100,
    capturedGbp: (charge.amount_captured ?? pi.amount_received) / 100,
    refundedGbp: (charge.amount_refunded ?? 0) / 100,
    paidAt: new Date((charge.created ?? pi.created) * 1000).toISOString(),
  };
  const type = charge.payment_method_details?.type;
  const label = words(type);
  if (label) facts.method = label.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  if (card?.brand || card?.last4) facts.card = `${(words(card.brand) ?? "card").replace(/^./, (c) => c.toUpperCase())} ending ${card.last4 ?? "unknown"}`;
  if (card?.wallet?.type) facts.wallet = words(card.wallet.type);
  if (card?.three_d_secure?.result) facts.threeDSecure = words(card.three_d_secure.result);
  if (card?.checks?.cvc_check) facts.cvcCheck = words(card.checks.cvc_check);
  if (card?.checks?.address_postal_code_check) facts.postcodeCheck = words(card.checks.address_postal_code_check);
  if (charge.outcome?.risk_level) facts.riskLevel = words(charge.outcome.risk_level);
  if (charge.disputed) facts.disputed = true;
  return facts;
}

/** Every refund on this payment, as Stripe has it now. Null when Stripe can't be asked. */
export async function stripeRefundsFor(record: PaidBookingRecord, secretKey: string | undefined): Promise<StripeRefund[] | null> {
  if (!secretKey?.trim() || !isStripePaymentIntentId(record.transactionId)) return null;
  const response = await fetch(`https://api.stripe.com/v1/refunds?payment_intent=${encodeURIComponent(record.transactionId!)}&limit=100`, { headers: { Authorization: `Bearer ${secretKey.trim()}` } });
  if (!response.ok) return null;
  const { data } = (await response.json()) as { data?: Array<{ id: string; amount: number; status: string | null; created: number; failure_reason?: string }> };
  return (data ?? []).map((r) => ({
    id: r.id,
    pence: r.amount,
    // Anything that isn't definitely finished counts as pending (Stripe also has "requires_action").
    status: r.status === "succeeded" ? "succeeded" : r.status === "failed" || r.status === "canceled" ? "failed" : "pending",
    createdMs: r.created * 1000,
    reason: (words(r.failure_reason) ?? "").replace("canceled", "cancelled"),
  }));
}

type Env = RefundEnv & DriverAccountsEnv & { STRIPE_SECRET_KEY?: string };

export function buildUnsuccessfulPickupDeps(
  env: Env,
  base: Pick<UnsuccessfulPickupDeps, "ownerAuthorized" | "corsHeaders">,
  driverJobsDeps: DriverJobsDeps,
): UnsuccessfulPickupDeps {
  const calendarId = env.GOOGLE_CALENDAR_ID?.trim() ?? "";
  const token = () => getGoogleAccessToken(parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!));
  const centreEnv = env as unknown as EmailCentreEnv;
  return {
    ...base,
    processorFacts: async (record) => stripeFactsFor(record, env.STRIPE_SECRET_KEY).catch(() => null),
    stripeRefunds: (record) => stripeRefundsFor(record, env.STRIPE_SECRET_KEY).catch(() => null),
    refundFailed: (paymentReference, failed) => recordRefundFailedAtProcessor(env, paymentReference, failed),
    emailEvidence: async (record, now) =>
      listEmailsForBooking(centreEnv, [record.customerReference ?? "", record.paymentReference], record.createdAt, now.toISOString()),
    calendar: {
      configured: Boolean(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() && calendarId),
      mark: async (eventId, note, incidentReference) => markCalendarEventUnsuccessful(await token(), calendarId, eventId, note, incidentReference),
      unmark: async (eventId, incidentReference, note) => unmarkCalendarEventUnsuccessful(await token(), calendarId, eventId, incidentReference, note),
      startOf: async (eventId) => (await getCalendarEvent(await token(), calendarId, eventId))?.start?.dateTime,
    },
    refund: (request, unsuccessfulPickup) => handleRefundRequest(request, env, request.headers.get("Origin"), { unsuccessfulPickup }),
    lastRefund: async (paymentReference) => {
      if (!env.REFUND_COORDINATOR) return null;
      const stub = env.REFUND_COORDINATOR.get(env.REFUND_COORDINATOR.idFromName(paymentReference.trim().toLowerCase()));
      const response = await stub.fetch(new Request("https://refund-coordinator/last", { method: "POST", body: JSON.stringify({ paymentReference }) }));
      return ((await response.json()) as { last: { idempotencyKey: string; state: string; updatedAt: string } | null }).last;
    },
    releaseRefundAttempt: async (paymentReference, idempotencyKey) => {
      if (!env.REFUND_COORDINATOR) return false;
      const stub = env.REFUND_COORDINATOR.get(env.REFUND_COORDINATOR.idFromName(paymentReference.trim().toLowerCase()));
      return (await stub.fetch(new Request("https://refund-coordinator/release", { method: "POST", body: JSON.stringify({ paymentReference, idempotencyKey }) }))).ok;
    },
    notice: {
      live: (to) => journeyEmailLive(env, UNSUCCESSFUL_PICKUP_EMAIL_TYPE, to),
      send: (input) =>
        sendJourneyEmailViaCentre(env, emailCentreDeps(env), {
          type: UNSUCCESSFUL_PICKUP_EMAIL_TYPE,
          sendKey: input.sendKey,
          to: input.to,
          toName: input.toName,
          ref: input.ref,
          email: input.email,
          relevance: { kind: UNSUCCESSFUL_PICKUP_RELEVANCE, ref: `${input.paymentReference}|${input.incidentId}` },
        }),
    },
    alertOwner: (input) => raisePickupReportEscalation(env, driverJobsDeps, input),
    closeOwnerAlert: (incidentId, note) => closePickupReportEscalation(env, driverJobsDeps, incidentId, note),
  };
}
