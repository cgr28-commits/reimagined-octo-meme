/**
 * "Assign to me" in the Driver App (#1411): the owner takes one of his own unassigned journeys.
 *
 * His full fare is recorded beside the journey as his own work. It is never driver pay: nothing is
 * owed, paid, charged or transferred, and the driver payment ledger is not touched.
 *
 * Figures come only from the booking record. When they don't reconcile, there is no fare and the
 * journey can't be taken here: a wrong amount is worse than using the Owner Dashboard.
 */
import { gbpToPence } from "./gbp";
import type { PaidBookingRecord } from "./paid-booking-record";
import { separatelyRefundedExtraPaymentsGbp } from "./paid-booking-record";
import { ownerAirportChargeBreakdown, parseOwnerMoneyGbp, resolveOwnerCustomerTotalGbp } from "./owner-dashboard-ops";
import { jobAssignmentStatus, journeyStatusOf, type TrackingJobRecord } from "./tracking";

export type JourneyLeg = "outbound" | "return";

/** Kept on the journey itself. Separate from every driverPay* field. */
export type OwnerAllocation = {
  /** The whole journey fare, airport charges included, when he took it. */
  farePence: number;
  profileKey: string;
  at: string;
};

/** estimatedSplit: a return booking has no separate prices, so this is half the total. A guide only, never recorded. */
export type FullFare = { ok: true; farePence: number; estimatedSplit: boolean } | { ok: false; reason: string };

const FIGURES_UNCLEAR = "The payment figures on this booking need checking first. Use the Owner Dashboard.";
const near = (a: number, b: number) => Math.abs(a - b) <= 2;
const pence = (value: unknown) => gbpToPence(parseOwnerMoneyGbp(value));

/** The whole booking's agreed price in pence, after any refund, or null when the record doesn't reconcile. */
function agreedTotalPence(b: PaidBookingRecord, chargesPence: number): number | null {
  const refunded = pence(b.amountRefunded);
  if (separatelyRefundedExtraPaymentsGbp(b) > 0) return null;
  if (b.paymentMethod === "DEPOSIT_CASH" || b.paymentMethod === "DEPOSIT_CARD_BALANCE") {
    // A deposit is only part of the price, so the amount collected is never used here.
    const total = pence(b.totalFare);
    if (!total || refunded || b.meetGreetUpgrades?.length || b.amendmentHistory?.length) return null;
    if (b.paymentMethod === "DEPOSIT_CASH" && !near(pence(b.onlineAmountPaid) + pence(b.cashBalanceDue), total)) return null;
    return total;
  }
  const agreed = pence(b.amount);
  const collected = gbpToPence(resolveOwnerCustomerTotalGbp(b as never).totalGbp);
  if (!agreed || !collected) return null;
  if (near(agreed, collected)) return collected - refunded > 0 ? collected - refunded : null;
  if (!refunded && chargesPence > 0 && near(agreed + chargesPence, collected)) return collected;
  // A lower price agreed later, with the difference refunded or still to be refunded.
  const returned = refunded + pence(b.refundDueAmount);
  return returned > 0 && near(agreed + returned, collected) ? agreed : null;
}

/** The full fare of one journey. The two journeys of a return booking always add up to its total. */
export function fullFareForLeg(b: PaidBookingRecord, leg: JourneyLeg): FullFare {
  if ((b.golfJourneyCount ?? 0) > 1 || (b.eventJourneyCount ?? 0) > 1 || b.golfMasterPaymentReference || b.eventMasterPaymentReference)
    return { ok: false, reason: "This is one of several journeys sold at one price. Use the Owner Dashboard." };
  const charges = ownerAirportChargeBreakdown(b as never);
  const chargesPence = gbpToPence(charges.airportChargesUsedGbp);
  const total = agreedTotalPence(b, chargesPence);
  if (total === null) return { ok: false, reason: FIGURES_UNCLEAR };
  if (!b.returnJourney) return leg === "outbound" ? { ok: true, farePence: total, estimatedSplit: false } : { ok: false, reason: FIGURES_UNCLEAR };
  // A refund can belong to either journey, so it is not guessed.
  if (pence(b.amountRefunded) || pence(b.refundDueAmount))
    return { ok: false, reason: "Part of this return booking was refunded. Check its fare in the Owner Dashboard." };

  const split = (outbound: number, estimatedSplit: boolean): FullFare => ({
    ok: true,
    farePence: leg === "outbound" ? outbound : total - outbound,
    estimatedSplit,
  });
  const snap = b.quoteSnapshot ?? {};
  const pairs = [
    [b.outboundFare, b.returnFare],
    [snap.outboundAmount ?? snap.outboundFare ?? snap.outboundPrice, snap.returnAmount ?? snap.returnFare ?? snap.returnPrice],
  ].map(([o, r]) => [pence(o), pence(r)]);
  const outCharge = gbpToPence(charges.outboundAirportChargesGbp);
  const retCharge = gbpToPence(charges.returnAirportChargesGbp);
  for (const [o, r] of pairs) {
    if (!o || !r) continue;
    if (near(o + r, total)) return split(o, false);
    if (near(o + r + chargesPence, total) && outCharge + retCharge === chargesPence) return split(o + outCharge, false);
  }
  return split(Math.ceil(total / 2), true);
}

const CONFIRMED_PAYMENT = new Set(["paid", "partially_refunded"]);

/** Why the owner can't take this journey here, or null when he can. Who has it is checked separately. */
export function selfAssignBlock(
  job: TrackingJobRecord,
  booking: PaidBookingRecord | null,
  nowMs: number,
  pickupMs: number | null,
): string | null {
  const leg: JourneyLeg = job.journeyLeg === "return" ? "return" : "outbound";
  if (job.unsuccessfulPickup) return "This pickup was recorded as unsuccessful, so the job is closed.";
  if (job.refundedAt?.trim()) return "This booking was cancelled or refunded.";
  if (journeyStatusOf(job) === "completed") return "This journey is already completed.";
  if (!booking) return "There is no confirmed payment record for this journey.";
  if (booking.isRefundTest || booking.isAmendmentTestFixture) return "This is a test booking.";
  if (!CONFIRMED_PAYMENT.has(String(booking.status))) return "This booking is not confirmed and paid.";
  if (booking.operationalStatus && booking.operationalStatus !== "confirmed") return "This booking was cancelled.";
  if (booking.cancelledAt?.trim()) return "This booking was cancelled.";
  const cancelled = (l: JourneyLeg) =>
    Boolean(booking.cancelledLegs?.includes(l)) || Boolean((l === "return" ? booking.returnCancelledAt : booking.outboundCancelledAt)?.trim());
  if (cancelled(leg)) return "This journey was cancelled.";
  if (booking.returnJourney && cancelled(leg === "return" ? "outbound" : "return"))
    return "The other journey on this booking was cancelled. Check its fare in the Owner Dashboard.";
  if (booking.pendingAmendment?.status === "awaiting_payment") return "A change to this booking is waiting for payment.";
  const date = leg === "return" ? booking.returnDate : booking.tripDate;
  const time = leg === "return" ? booking.returnTime : booking.tripTime;
  if ((date && date !== job.tripDate) || (time && time !== job.tripTime))
    return "The date or time was changed and the journey hasn't caught up yet. Try again shortly.";
  if (pickupMs === null) return "This journey has no valid pickup time.";
  // The same hour as the no-show rule: a late start can still be taken.
  if (nowMs > pickupMs + 60 * 60_000) return "This pickup time has passed.";
  return null;
}

export type JourneyHolder = "nobody" | "me" | "other";

/** Who has the journey now. A declined offer leaves it with nobody. */
export function journeyHolder(job: TrackingJobRecord, ownProfileKeys: string[]): JourneyHolder {
  const status = jobAssignmentStatus(job);
  if (status !== "pending" && status !== "accepted") return "nobody";
  const key = job.assignedDriverProfileKey?.trim().toLowerCase();
  return status === "accepted" && key && ownProfileKeys.includes(key) ? "me" : "other";
}
