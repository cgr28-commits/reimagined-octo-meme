/**
 * Cron (every 5 minutes): customers who reached the SumUp card page but didn't pay.
 * 10 minutes on, the owner gets an alert with their details and the customer gets one
 * "finish your booking" email with a link back to a fixed price. See shared/unfinished-payment.
 */
import { buildQuickQuoteCustomerUrl, parseQuickQuoteVehicleChoice } from "../shared/quick-quote";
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
import { trySendOwnerOperationalEmail, trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";

type Env = WorkerEmailEnv & {
  TRACKING_STORE?: KVNamespace;
  SUMUP_API_KEY?: string;
  SITE_ORIGIN?: string;
  GOOGLE_PLACES_API_KEY?: string;
  /** "off" on preview Workers that share the live booking store (env.preview). */
  UNFINISHED_PAYMENT_ALERTS?: string;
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

async function resumeLink(env: Env, pending: PendingCheckoutRecord): Promise<ResumeLink> {
  const origin = site(env);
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

/** Overlapping cron runs: a run claims a customer's alert for this long before sending. */
export const UNFINISHED_ALERT_CLAIM_MS = 10 * 60 * 1000;

/** Swappable for tests; production uses the real senders, SumUp and pricing. */
export type UnfinishedPaymentDeps = {
  resumeLink?: (env: Env, pending: PendingCheckoutRecord) => Promise<ResumeLink>;
  sendCustomer?: typeof trySendResendOnlyCustomerEmail;
  sendOwner?: typeof trySendOwnerOperationalEmail;
  getCheckout?: typeof getSumUpCheckout;
  claimToken?: () => string;
};

function claimIsLive(claim: string | undefined, now: Date): boolean {
  const at = Date.parse(String(claim ?? "").split("|")[1] ?? "");
  return Number.isFinite(at) && now.getTime() - at < UNFINISHED_ALERT_CLAIM_MS;
}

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

  for (const { latest, attempts } of groups.slice(0, 5)) {
    // Another run (overlapping cron) is already handling this customer: leave it to that run.
    if (claimIsLive(latest.unfinishedAlertClaim, now)) continue;
    const token = `${(deps.claimToken ?? (() => crypto.randomUUID()))()}|${now.toISOString()}`;
    await patchPendingCheckout(store, latest.checkoutId, { unfinishedAlertClaim: token });
    const reread = await getPendingCheckout(store, latest.checkoutId);
    if (reread?.unfinishedAlertClaim !== token || reread?.unfinishedAlertSentAt) continue;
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
      const ownerSent = await sendOwner(env, { to: OWNER_INBOX, subject: owner.subject, body: owner.body });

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
    }
  }
  return result;
}
