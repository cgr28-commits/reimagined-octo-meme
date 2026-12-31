/**
 * Cron (every 5 minutes): customers who reached the SumUp card page but didn't pay.
 * 10 minutes on, the owner gets an alert with their details and the customer gets one
 * "finish your booking" email with a link back to a fixed price. See shared/unfinished-payment.
 */
import { bookedPromotionalOffer } from "../shared/promotional-offer";
import { buildQuickQuoteCustomerUrl, parseQuickQuoteVehicleChoice, quickQuoteStandsAt } from "../shared/quick-quote";
import { buildSavedQuoteCustomerUrl } from "../shared/saved-quote";
import { buildA2aQuotePayUrl } from "./a2a-quote-handlers";
import { getSumUpCheckout, isSumUpCheckoutPaid } from "../shared/sumup-checkout";
import { isUsableEmailAddress } from "../shared/email-typo";
import {
  buildCustomerFinishBookingEmail,
  buildOwnerUnfinishedPaymentEmail,
  selectUnfinishedCheckouts,
} from "../shared/unfinished-payment";
import type { MainQuoteEnv } from "./main-quote-pricing";
import { getPendingCheckout, listRecentPendingCheckouts, patchPendingCheckout, type PendingCheckoutRecord } from "./pending-checkout-store";
import { createPricedQuickQuote } from "./quick-quote-handlers";
import { getQuickQuote } from "./quick-quote-store";
import { trySendOwnerOperationalEmail, trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";

type Env = WorkerEmailEnv & {
  TRACKING_STORE?: KVNamespace;
  SUMUP_API_KEY?: string;
  SITE_ORIGIN?: string;
  GOOGLE_PLACES_API_KEY?: string;
  /** "off" on preview Workers that share the live booking store (env.preview). */
  UNFINISHED_PAYMENT_ALERTS?: string;
  /** Email Centre ledger Durable Object: its lease is atomic across every Worker instance. */
  EMAIL_LEDGER?: DurableObjectNamespace;
} & NonNullable<MainQuoteEnv>;

const OWNER_INBOX = "bookings@myairporttaxini.co.uk";

function site(env: Env): string {
  return (env.SITE_ORIGIN?.trim() || "https://www.myairporttaxini.co.uk").replace(/\/+$/, "");
}

function hoursUntil(date?: string, time?: string, now = new Date()): number {
  const at = Date.parse(`${date ?? ""}T${(time || "12:00").slice(0, 5)}:00Z`);
  return Number.isFinite(at) ? (at - now.getTime()) / 3_600_000 : Infinity;
}

/** A link that opens a fixed price for this journey: their own quote link, or a fresh one. */
type ResumeLink = { url: string; priceLabel?: string; /** Fresh quote links only: when the held price ends. */ expiresAt?: string | null };

/** Reuse a stored link only while it has this long left, so a retry never emails an expired price. */
export const RESUME_LINK_MIN_REMAINING_MS = 30 * 60 * 1000;

export function reusableResumeLink(
  pending: Pick<PendingCheckoutRecord, "unfinishedResumeUrl" | "unfinishedResumePriceLabel" | "unfinishedResumeExpiresAt">,
  now: Date,
): ResumeLink | null {
  if (!pending.unfinishedResumeUrl) return null;
  const expires = pending.unfinishedResumeExpiresAt ? Date.parse(pending.unfinishedResumeExpiresAt) : NaN;
  if (Number.isFinite(expires) && expires - now.getTime() < RESUME_LINK_MIN_REMAINING_MS) return null;
  return { url: pending.unfinishedResumeUrl, priceLabel: pending.unfinishedResumePriceLabel };
}

export async function resumeLink(env: Env, pending: PendingCheckoutRecord): Promise<ResumeLink> {
  const origin = site(env);
  if (pending.quickQuoteId && bookedPromotionalOffer(pending.booking)) {
    // A 10% offer is never advertised after it ends (#1407): the same journey at its full price instead, if that still stands.
    const offer = env.TRACKING_STORE ? await getQuickQuote(env.TRACKING_STORE, pending.quickQuoteId) : null;
    const now = new Date();
    if (!offer || !quickQuoteStandsAt(offer, now)) {
      const full = offer?.promotionalOffer && env.TRACKING_STORE ? await getQuickQuote(env.TRACKING_STORE, offer.promotionalOffer.fullPriceQuoteId) : null;
      return full && quickQuoteStandsAt(full, now)
        ? { url: buildQuickQuoteCustomerUrl(full.id, origin), priceLabel: full.quotedAmountLabel, expiresAt: full.expiresAt }
        : { url: `${origin}/#quote` };
    }
    return { url: buildQuickQuoteCustomerUrl(offer.id, origin), priceLabel: offer.quotedAmountLabel, expiresAt: offer.expiresAt };
  }
  if (pending.quickQuoteId) return { url: buildQuickQuoteCustomerUrl(pending.quickQuoteId, origin), priceLabel: `£${pending.amount}` };
  if (pending.savedQuoteToken) return { url: buildSavedQuoteCustomerUrl(pending.savedQuoteToken, origin), priceLabel: `£${pending.amount}` };
  // Owner-approved personalised quote: send them back to that quote's own payment page, at the
  // approved price. Never re-price it from the standard engine (that quoted £707 against an approved £825).
  if (pending.a2aQuoteToken) return { url: buildA2aQuotePayUrl(origin, pending.a2aQuoteToken), priceLabel: `£${pending.amount}` };
  // Other owner-agreed prices (short-notice approval, personal quote code): no price claim, no re-pricing.
  if (pending.shortNoticeToken || pending.personalQuoteCode) return { url: `${origin}/#quote` };
  const b = pending.booking;
  const vehicle = String(b.vehicle ?? "");
  if (env.TRACKING_STORE && !/business|executive/i.test(vehicle)) {
    try {
      const shortNotice = hoursUntil(b.tripDate, b.tripTime) < 24;
      const priced = await createPricedQuickQuote(
        {
          pickupAddress: b.pickupLabel,
          dropoffAddress: b.dropoffLabel,
          airportCode: b.airportCode ?? null,
          fromAirport: typeof b.isFromAirport === "boolean" ? b.isFromAirport : null,
          journeyMode: b.returnJourney ? "return" : "one-way",
          outboundDate: b.tripDate,
          outboundTime: b.tripTime,
          returnDate: b.returnJourney ? b.returnDate : "",
          returnTime: b.returnJourney ? b.returnTime : "",
          passengers: b.passengers,
          suitcases: b.suitcases,
          flightNumber: b.flightNumber ?? "",
          vehicleChoice: parseQuickQuoteVehicleChoice(vehicle),
          expressDropOffSelected: Boolean(b.expressDropOffSelected),
          priceSource: "website-pricing-engine",
          ...(shortNotice ? { ttlSeconds: 2 * 60 * 60 } : { validityMode: "24h" }),
        },
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        { createdByOwner: false },
      );
      if (priced.ok) return { url: priced.bookingUrl, priceLabel: priced.record.quotedAmountLabel, expiresAt: priced.record.expiresAt };
    } catch (error) {
      console.error("Unfinished payment: quick quote failed", error instanceof Error ? error.message : error);
    }
  }
  return { url: `${origin}/#quote` };
}

/** Overlapping cron runs: a run holds a customer's alert lease for this long while sending. */
export const UNFINISHED_ALERT_LEASE_MS = 120 * 1000;

type Lease = { acquire: (key: string, token: string) => Promise<boolean>; release: (key: string, token: string) => Promise<void> };

/**
 * Atomic lease from the EmailLedger Durable Object (one instance per checkout, so every Worker
 * instance anywhere talks to the same single-threaded object; blockConcurrencyWhile inside).
 * KV is NOT used for this: it is eventually consistent, so two runs could both see "unclaimed".
 */
function durableLease(ns: DurableObjectNamespace): Lease {
  const call = async (key: string, action: string, body: Record<string, unknown>) =>
    ns.get(ns.idFromName(`lease:unfinished-payment:${key}`)).fetch(`https://email-ledger/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  return {
    acquire: async (key, token) => {
      const res = await call(key, "lease", { token, ttlMs: UNFINISHED_ALERT_LEASE_MS });
      const data = (await res.json().catch(() => ({}))) as { acquired?: boolean };
      return res.ok && data.acquired === true;
    },
    release: async (key, token) => {
      await call(key, "lease-release", { token }).catch(() => null);
    },
  };
}

/** Swappable for tests; production uses the real senders, SumUp and pricing. */
export type UnfinishedPaymentDeps = {
  resumeLink?: (env: Env, pending: PendingCheckoutRecord) => Promise<ResumeLink>;
  sendCustomer?: typeof trySendResendOnlyCustomerEmail;
  sendOwner?: typeof trySendOwnerOperationalEmail;
  getCheckout?: typeof getSumUpCheckout;
  claimToken?: () => string;
  lease?: Lease;
};

export async function processUnfinishedPayments(
  env: Env,
  now = new Date(),
  deps: UnfinishedPaymentDeps = {},
): Promise<{ alerted: number; customersEmailed: number; errors: number }> {
  const result = { alerted: 0, customersEmailed: 0, errors: 0 };
  const store = env.TRACKING_STORE;
  if (!store) return result;
  if (String(env.UNFINISHED_PAYMENT_ALERTS ?? "").trim().toLowerCase() === "off") return result;
  const records = (await listRecentPendingCheckouts(store, { limit: 80 })).filter(
    (r) => !r.isRefundTest && (r.checkoutKind ?? "booking") === "booking",
  );
  const groups = selectUnfinishedCheckouts(records, now);
  const apiKey = env.SUMUP_API_KEY?.trim() ?? "";

  const sendCustomer = deps.sendCustomer ?? trySendResendOnlyCustomerEmail;
  const sendOwner = deps.sendOwner ?? trySendOwnerOperationalEmail;
  const getCheckout = deps.getCheckout ?? getSumUpCheckout;
  const lease = deps.lease ?? (env.EMAIL_LEDGER ? durableLease(env.EMAIL_LEDGER) : null);
  if (!lease) {
    // Without the atomic lease two runs could both send, so this job does not run at all.
    console.error("Unfinished payment alerts skipped: EMAIL_LEDGER (atomic lease) is not bound");
    return result;
  }

  for (const { latest, attempts } of groups.slice(0, 5)) {
    // One run at a time per customer, across every Worker instance (atomic Durable Object lease).
    const token = (deps.claimToken ?? (() => crypto.randomUUID()))();
    if (!(await lease.acquire(latest.checkoutId, token).catch(() => false))) continue;
    // Inside the lease: re-read the newest record; another run may have just finished it.
    const fresh = await getPendingCheckout(store, latest.checkoutId);
    if (fresh?.unfinishedAlertSentAt || (fresh?.unfinishedAlertFailures ?? 0) > (latest.unfinishedAlertFailures ?? 0)) {
      await lease.release(latest.checkoutId, token);
      continue;
    }
    try {
      // The payment may have gone through without our finalize yet (recovery cron handles that).
      let status: string | undefined;
      let paidAlready = false;
      if (apiKey) {
        for (const attempt of attempts.slice(0, 6)) {
          const checkout = await getCheckout(apiKey, attempt.checkoutId).catch(() => null);
          if (checkout && isSumUpCheckoutPaid(checkout)) paidAlready = true;
          if (attempt === latest) status = checkout ? String(checkout.status ?? "").toUpperCase() : undefined;
        }
      }
      if (paidAlready) continue;

      // A retry reuses the link priced the first time: re-pricing costs paid Google address lookups.
      // Only while the held price still has 30+ minutes left; otherwise price it again (at most 3 tries in all).
      // Paying through the link re-checks expiry and availability on the server either way.
      let link: ResumeLink | null = reusableResumeLink(latest, now);
      if (!link) {
        link = await (deps.resumeLink ?? resumeLink)(env, latest);
        await patchPendingCheckout(store, latest.checkoutId, {
          unfinishedResumeUrl: link.url,
          unfinishedResumePriceLabel: link.priceLabel,
          unfinishedResumeExpiresAt: link.expiresAt ?? undefined,
        });
      }
      const email = String(latest.booking.customerEmail ?? "").trim();
      let customerEmailed = false;
      if (isUsableEmailAddress(email)) {
        const customer = buildCustomerFinishBookingEmail({ checkout: latest, resumeUrl: link.url, priceLabel: link.priceLabel });
        const sent = await sendCustomer(env, {
          to: email,
          subject: customer.subject,
          body: customer.text,
          htmlBody: customer.html,
          idempotencyKey: `unfinished-payment:${latest.checkoutId}`,
        });
        customerEmailed = sent.sent;
        if (sent.sent) result.customersEmailed++;
      }

      const owner = buildOwnerUnfinishedPaymentEmail({
        checkout: latest,
        attempts: attempts.length,
        sumUpStatus: status,
        customerEmailed,
        resumeUrl: link.url,
      });
      // Same provider idempotency key on every retry: Resend returns the first message instead of a second.
      const ownerSent = await sendOwner(env, {
        to: OWNER_INBOX,
        subject: owner.subject,
        body: owner.body,
        idempotencyKey: `unfinished-payment-owner:${latest.checkoutId}`,
      });

      // Mark every attempt so this customer is alerted once, even if one email failed.
      if (ownerSent.sent || customerEmailed) {
        const stamp = now.toISOString();
        for (const a of attempts) await patchPendingCheckout(store, a.checkoutId, { unfinishedAlertSentAt: stamp });
        result.alerted++;
      } else {
        // Neither email went: record it so the next try waits an hour, and give up after a few.
        const stamp = now.toISOString();
        for (const a of attempts) {
          await patchPendingCheckout(store, a.checkoutId, {
            unfinishedAlertFailedAt: stamp,
            unfinishedAlertFailures: (a.unfinishedAlertFailures ?? 0) + 1,
          });
        }
        result.errors++;
      }
      console.log(JSON.stringify({ event: "unfinished_payment_alert", attempts: attempts.length, ownerSent: ownerSent.sent, customerEmailed }));
    } catch (error) {
      result.errors++;
      console.error("Unfinished payment alert failed", error instanceof Error ? error.message : error);
      // Count a crash as a failed try too, so it backs off instead of repeating every run.
      const stamp = now.toISOString();
      for (const a of attempts) {
        await patchPendingCheckout(store, a.checkoutId, {
          unfinishedAlertFailedAt: stamp,
          unfinishedAlertFailures: (a.unfinishedAlertFailures ?? 0) + 1,
        }).catch(() => null);
      }
    } finally {
      await lease.release(latest.checkoutId, token);
    }
  }
  return result;
}
