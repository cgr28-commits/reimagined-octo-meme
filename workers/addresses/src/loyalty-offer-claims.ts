/**
 * One loyalty offer, one booking. The 5% is held for a single payment page (or request awaiting the
 * owner) at a time, and spent only once a booking is paid and saved.
 *
 *   checkout started  → claimLoyaltyOffer (short temporary hold) → moveLoyaltyClaim (the payment page)
 *   short-notice      → moveLoyaltyClaim("sn:<ref>") until the owner decides
 *   booking paid      → redeemLoyaltyOfferForBooking
 *   page expired      → releaseLoyaltyOfferForCheckout (or the hold simply lapses)
 *
 * A customer who goes back and changes their journey gets a new page: their earlier unpaid page is closed
 * first, so two discounted pages can never both be paid. If the store can't be reached the discount is
 * refused, never given unchecked.
 */
import { expireStripeCheckoutSession, isStripeCheckoutId, retrieveStripeCheckoutSession } from "../shared/stripe-payments";
import { callBookingChanges, type OfferHolder, type OfferState } from "./booking-changes-do";
import { getPendingCheckout } from "./pending-checkout-store";
import { markReturnOfferRedeemed } from "./return-offer-store";
import { getShortNoticeByReference } from "./short-notice-store";

export type LoyaltyClaimEnv = { BOOKING_CHANGES?: DurableObjectNamespace; TRACKING_STORE?: KVNamespace };
export type LoyaltyClaim = { offerRef: string; key: string };

/** Long enough to create a payment page; it is then moved onto the page itself. */
const TEMPORARY_HOLD_MS = 5 * 60_000;
const PAGE_GRACE_MS = 15 * 60_000;
/** Stripe's own limit for a payment page without a shorter one set. */
const DEFAULT_PAGE_MS = 24 * 60 * 60_000;

type PageOps = {
  retrieve: (id: string) => Promise<{ status: "open" | "complete" | "expired" | null }>;
  expire: (id: string) => Promise<void>;
};
const stripeOps: PageOps = { retrieve: retrieveStripeCheckoutSession, expire: expireStripeCheckoutSession };

const instance = (offerRef: string) => `offer:${offerRef.trim()}`;

export async function loyaltyOfferState(env: LoyaltyClaimEnv, offerRef: string): Promise<OfferState> {
  return callBookingChanges<OfferState>(env.BOOKING_CHANGES, instance(offerRef), "offer-state");
}

/** True when the page or request that held the offer can no longer turn into a booking. */
async function holderIsFinished(env: LoyaltyClaimEnv, holder: OfferHolder, ops: PageOps): Promise<boolean> {
  if (holder.checkoutId) {
    if (!isStripeCheckoutId(holder.checkoutId)) return false;
    const session = await ops.retrieve(holder.checkoutId);
    if (session.status === "expired") return true;
    if (session.status !== "open") return false; // paid or authorised: being turned into a booking now
    await ops.expire(holder.checkoutId);
    return (await ops.retrieve(holder.checkoutId)).status === "expired";
  }
  if (holder.key.startsWith("sn:")) {
    const request = env.TRACKING_STORE ? await getShortNoticeByReference(env.TRACKING_STORE, holder.key.slice(3)) : null;
    return Boolean(request) && /DECLINED|EXPIRED|CANCELLED/i.test(String(request!.status)) && !request!.paidAt;
  }
  // A page still being created: whoever moves the claim first wins, and the other page is closed.
  return true;
}

export async function claimLoyaltyOffer(
  env: LoyaltyClaimEnv,
  offerRef: string,
  opts: { ops?: PageOps; onPageClosed?: (checkoutReference: string) => Promise<void> } = {},
): Promise<{ ok: true; claim: LoyaltyClaim } | { ok: false; reason: "redeemed" | "in_use" | "unavailable" }> {
  const key = `pending:${crypto.randomUUID()}`;
  const hold = (replacesKey?: string) =>
    callBookingChanges<{ ok: boolean; code?: string; holder?: OfferHolder }>(env.BOOKING_CHANGES, instance(offerRef), "offer-hold", {
      holder: { key, untilMs: Date.now() + TEMPORARY_HOLD_MS },
      ...(replacesKey ? { replacesKey } : {}),
    });
  try {
    let result = await hold();
    if (!result.ok && result.code === "held" && result.holder) {
      if (!(await holderIsFinished(env, result.holder, opts.ops ?? stripeOps))) return { ok: false, reason: "in_use" };
      if (result.holder.checkoutReference) await opts.onPageClosed?.(result.holder.checkoutReference).catch(() => undefined);
      result = await hold(result.holder.key);
    }
    if (result.ok) return { ok: true, claim: { offerRef, key } };
    return { ok: false, reason: result.code === "redeemed" ? "redeemed" : "in_use" };
  } catch (error) {
    console.error("[loyalty-offer] claim failed", error instanceof Error ? error.message : "");
    return { ok: false, reason: "unavailable" };
  }
}

/** False = another page took the offer meanwhile: the caller must close its page and refuse. */
export async function moveLoyaltyClaim(
  env: LoyaltyClaimEnv,
  claim: LoyaltyClaim,
  to: { key?: string; checkoutId?: string; checkoutReference?: string; untilMs?: number | null },
): Promise<boolean> {
  const holder: OfferHolder = {
    key: to.key ?? to.checkoutId ?? claim.key,
    untilMs: (to.untilMs ?? Date.now() + DEFAULT_PAGE_MS) + PAGE_GRACE_MS,
    ...(to.checkoutId ? { checkoutId: to.checkoutId } : {}),
    ...(to.checkoutReference ? { checkoutReference: to.checkoutReference } : {}),
  };
  try {
    const moved = await callBookingChanges<{ ok: boolean }>(env.BOOKING_CHANGES, instance(claim.offerRef), "offer-move", { fromKey: claim.key, holder });
    if (moved.ok) claim.key = holder.key;
    return moved.ok;
  } catch (error) {
    console.error("[loyalty-offer] move failed", error instanceof Error ? error.message : "");
    return false;
  }
}

export async function releaseLoyaltyClaim(env: LoyaltyClaimEnv, claim: LoyaltyClaim | null): Promise<void> {
  if (!claim) return;
  await callBookingChanges(env.BOOKING_CHANGES, instance(claim.offerRef), "offer-release", { key: claim.key }).catch(() => undefined);
}

/** A payment page closed without payment: the offer is free to use again. */
export async function releaseLoyaltyOfferForCheckout(env: LoyaltyClaimEnv, checkoutId: string): Promise<void> {
  if (!env.TRACKING_STORE) return;
  const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId).catch(() => null);
  const offerRef = pending?.booking?.returnOfferOriginalPaymentReference;
  if (offerRef) await releaseLoyaltyClaim(env, { offerRef, key: checkoutId });
}

/**
 * The booking is paid and saved: the offer is spent. Never throws, because the customer has already paid.
 * The booking store copy is what the dashboard and the offer page read.
 */
export async function redeemLoyaltyOfferForBooking(
  env: LoyaltyClaimEnv,
  input: { offerRef: string; bookingReference: string; alertOwner?: (subject: string, body: string) => Promise<void> },
): Promise<void> {
  try {
    const result = await callBookingChanges<{ ok: boolean; redeemedBy?: string }>(env.BOOKING_CHANGES, instance(input.offerRef), "offer-redeem", {
      bookingReference: input.bookingReference,
    });
    if (!result.ok) {
      await input.alertOwner?.(
        "A 5% offer was used twice",
        `Booking ${input.bookingReference} was paid with a 5% loyalty offer already used on booking ${result.redeemedBy ?? "(unknown)"}. The booking stands; please check it.`,
      );
    }
  } catch (error) {
    console.error("[loyalty-offer] redeem failed", error instanceof Error ? error.message : "");
  }
  if (env.TRACKING_STORE) {
    await markReturnOfferRedeemed(env.TRACKING_STORE, input.offerRef, input.bookingReference).catch((error) =>
      console.error("[loyalty-offer] redeemed mark failed", error instanceof Error ? error.message : ""),
    );
  }
}
