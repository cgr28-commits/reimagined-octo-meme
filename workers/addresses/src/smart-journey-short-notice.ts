/**
 * Smart Journey fares under 24 hours before pickup (owner, 2 Jan 2027: draft only, off until he switches it on).
 *
 * Only on a drive he is certain to make: every booking the drive rests on must be a website booking that is confirmed,
 * paid in full, past its free-cancellation time and accepted by him. Paid and non-refundable is not the same as certain:
 * it can still be cancelled or moved, so everything is checked when the fare is offered and again at checkout, and the
 * reservation ledger refuses the payment if his diary changed in between.
 *
 * Nothing here relaxes his ordinary minimum booking notice, or any other Smart Journey rule. Anything that can't be read
 * or proved means no fare; the customer still has the normal quote.
 */
import { FREE_CANCELLATION_WINDOW_HOURS } from "../shared/quote-benefits";
import { isJourneyStillActive } from "../shared/refund-ops";
import { cancelledLegsOf } from "../shared/booking-occupancy";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { SjMovement } from "../shared/smart-journey-diary";
import type { TrackingJobRecord } from "../shared/tracking";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { bytesToBase64Url, hmacSha256 } from "./quote-receipt";
import { identityOfTrackingJob, namedAsOwner, ownerDriverVerdict } from "./owner-driver-identity";
import { getPaidBookingRecord } from "./paid-booking-store";
import { listTrackingJobsForDateRange } from "./tracking-store";

/** One booking a short-notice fare rests on. The stamp changes if anything about the booking does; it reveals nothing. */
export type ShortNoticeAnchor = { id: string; stamp: string };

/** The bookings whose journeys make this drive happen: the ones right before and after it. Empty: not a drive this rule covers. */
export function shortNoticeAnchorIds(m: Pick<SjMovement, "kind" | "prevId" | "nextId">): string[] {
  const ids = m.kind === "empty_outbound" ? [m.nextId] : m.kind === "empty_return" ? [m.prevId] : m.kind === "between_bookings" ? [m.prevId, m.nextId] : [];
  return ids.every((id): id is string => Boolean(id)) ? (ids as string[]) : [];
}

const pence = (n: unknown) => Math.round(Number(n) * 100);

/** Why this booking can't carry a short-notice fare, or null when it can. */
export function shortNoticeAnchorProblem(record: PaidBookingRecord | null, leg: "outbound" | "return", nowMs: number): string | null {
  if (!record) return "not_a_website_booking";
  if (record.bookingType === "bespoke" || record.manualPayment) return "not_an_ordinary_booking";
  if (!isJourneyStillActive(record) || cancelledLegsOf(record).has(leg)) return "not_confirmed";
  if (leg === "return" && !record.returnJourney) return "not_confirmed";
  // Paid in full online, with nothing owed, refunded or waiting to be paid. A deposit booking never counts.
  if (record.paymentMethod && record.paymentMethod !== "FULL_ONLINE") return "not_paid_in_full";
  if (!(record.amount > 0) || record.currency !== "GBP" || pence(record.cashBalanceDue ?? 0) !== 0) return "not_paid_in_full";
  if (record.onlineAmountPaid != null) {
    const collected = pence(record.onlineAmountPaid) + (record.additionalPayments ?? []).reduce((sum, p) => sum + pence(p.amount), 0);
    if (!(collected >= pence(record.amount))) return "not_paid_in_full";
  }
  if (pence(record.amountRefunded ?? 0) !== 0 || pence(record.refundDueAmount ?? 0) !== 0) return "refund";
  if (record.pendingAmendment) return "change_in_progress";
  const pickupMs = parseLondonLocalDateTime(String((leg === "return" ? record.returnDate : record.tripDate) ?? ""), String((leg === "return" ? record.returnTime : record.tripTime) ?? ""))?.getTime();
  if (!pickupMs) return "no_time";
  if (pickupMs <= nowMs) return "already_started";
  // At exactly 24 hours the customer can still cancel for a full refund.
  if (pickupMs - nowMs >= FREE_CANCELLATION_WINDOW_HOURS * 3_600_000) return "free_cancellation_open";
  return null;
}

/** Why the job sheet doesn't prove the owner is driving this booking, and that its flight is running to time. */
async function jobProblem(store: KVNamespace, job: TrackingJobRecord | undefined): Promise<string | null> {
  if (!job || job.assignmentStatus !== "accepted") return "owner_not_confirmed";
  const who = identityOfTrackingJob(job);
  // A shared first name alone is enough to hold his time, but not to prove that he is the driver.
  const provable = namedAsOwner(who) || Boolean(who.email || who.mobile || who.registration);
  if (!provable || (await ownerDriverVerdict(store, who)) !== "owner") return "owner_not_confirmed";
  const flight = job.flightWatch;
  if (flight && (flight.lastAlert?.kind === "cancelled" || flight.lastAlert?.kind === "diverted" || Math.abs(Number(flight.delayMinutes ?? 0)) >= 15)) return "flight_changed";
  return null;
}

/** Every anchor proved now, each with its stamp; or the first reason it can't be. Never throws. */
export async function proveShortNoticeAnchors(store: KVNamespace, ids: string[], secret: string, nowMs: number): Promise<{ ok: true; anchors: ShortNoticeAnchor[] } | { ok: false; reason: string }> {
  try {
    if (!ids.length) return { ok: false, reason: "no_anchor" };
    const anchors: ShortNoticeAnchor[] = [];
    for (const id of ids) {
      const leg = id.endsWith(":return") ? "return" : "outbound";
      const reference = id.replace(/:return$/, "");
      const record = await getPaidBookingRecord(store, reference);
      const problem = shortNoticeAnchorProblem(record, leg, nowMs);
      if (problem) return { ok: false, reason: problem };
      const r = record!;
      const date = (leg === "return" ? r.returnDate : r.tripDate)!;
      const jobs = (await listTrackingJobsForDateRange(store, date, date)).filter((j) => j.paymentReference?.trim() === reference && (j.journeyLeg === "return") === (leg === "return"));
      const unproved = jobs.length === 1 ? await jobProblem(store, jobs[0]) : "owner_not_confirmed";
      if (unproved) return { ok: false, reason: unproved };
      const facts = JSON.stringify([id, r.status, r.operationalStatus ?? null, pence(r.amount), r.tripDate, r.tripTime, r.returnDate ?? null, r.returnTime ?? null, r.pickupLabel, r.dropoffLabel, r.flightNumber ?? null, r.returnFlightNumber ?? null, r.vehicle ?? null, r.amendmentHistory?.length ?? 0, r.dateTimeAmendmentHistory?.length ?? 0, jobs[0]!.token]);
      anchors.push({ id, stamp: bytesToBase64Url(await hmacSha256(secret, `sj-short-notice-anchor.${facts}`)) });
    }
    return { ok: true, anchors };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

/** At checkout: the same bookings, unchanged since the fare was offered, still proved now. */
export async function shortNoticeAnchorsUnchanged(store: KVNamespace, offered: ShortNoticeAnchor[], secret: string, nowMs: number): Promise<{ ok: true } | { ok: false; reason: string }> {
  const now = await proveShortNoticeAnchors(store, offered.map((a) => a.id), secret, nowMs);
  if (!now.ok) return now;
  return now.anchors.every((a, i) => a.stamp === offered[i]!.stamp) ? { ok: true } : { ok: false, reason: "booking_changed" };
}
