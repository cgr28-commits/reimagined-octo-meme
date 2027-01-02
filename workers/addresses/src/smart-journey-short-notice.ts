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
import { cancelledLegsOf, occupancyClaimsForBooking, OWNER_DRIVER } from "../shared/booking-occupancy";
import type { InvalidSource, Reservation } from "../shared/booking-reservations";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { SjMovement } from "../shared/smart-journey-diary";
import type { TrackingJobRecord } from "../shared/tracking";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { bytesToBase64Url, hmacSha256 } from "./quote-receipt";
import { identityOfTrackingJob, mobileDigits, ownerDriverVerdict, registrationKey } from "./owner-driver-identity";
import { getOwnerAccountProfile } from "./owner-profile-store";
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
/** A positive amount in whole pence. */
const isMoney = (n: unknown) => typeof n === "number" && Number.isFinite(n) && pence(n) > 0 && Math.abs(n * 100 - pence(n)) < 1e-6;

/** Why this booking can't carry a short-notice fare, or null when it can. */
export function shortNoticeAnchorProblem(record: PaidBookingRecord | null, leg: "outbound" | "return", nowMs: number): string | null {
  if (!record) return "not_a_website_booking";
  if (record.bookingType === "bespoke" || record.manualPayment) return "not_an_ordinary_booking";
  if (!isJourneyStillActive(record) || cancelledLegsOf(record).has(leg)) return "not_confirmed";
  if (leg === "return" && !record.returnJourney) return "not_confirmed";
  // Paid in full online, shown by the record itself: a deposit, an older record that doesn't say how it was paid, or an
  // amount that isn't a real sum of money never counts. Top-ups are added only when the online total is plainly the first
  // payment alone, so no money is ever counted twice.
  const topUps = record.additionalPayments ?? [];
  if (record.paymentMethod !== "FULL_ONLINE" || record.currency !== "GBP" || pence(record.cashBalanceDue ?? 0) !== 0) return "not_paid_in_full";
  if (![record.amount, record.onlineAmountPaid, ...topUps.map((p) => p.amount)].every(isMoney)) return "not_paid_in_full";
  const online = pence(record.onlineAmountPaid);
  const extra = isMoney(record.originalAmount) && pence(record.originalAmount) === online ? topUps.reduce((sum, p) => sum + pence(p.amount), 0) : 0;
  if (online + extra < pence(record.amount)) return "not_paid_in_full";
  if (pence(record.amountRefunded ?? 0) !== 0 || pence(record.refundDueAmount ?? 0) !== 0) return "refund";
  if (record.pendingAmendment) return "change_in_progress";
  const pickupMs = parseLondonLocalDateTime(String((leg === "return" ? record.returnDate : record.tripDate) ?? ""), String((leg === "return" ? record.returnTime : record.tripTime) ?? ""))?.getTime();
  if (!pickupMs) return "no_time";
  if (pickupMs <= nowMs) return "already_started";
  // At exactly 24 hours the customer can still cancel for a full refund.
  if (pickupMs - nowMs >= FREE_CANCELLATION_WINDOW_HOURS * 3_600_000) return "free_cancellation_open";
  return null;
}

/**
 * The accepted driver is the owner, proved by his own account: at least one of his email, mobile or registration on the job,
 * and none that differs. Stricter than the check that holds his time (any one match, or a shared name): that one errs
 * towards keeping his diary busy; this one errs towards no fare (#1473).
 */
async function ownerProved(store: KVNamespace, job: TrackingJobRecord): Promise<boolean> {
  const owner = await getOwnerAccountProfile(store);
  if (!owner) return false;
  const who = identityOfTrackingJob(job);
  const email = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const pairs = [
    [email(who.email), email(owner.email)],
    [mobileDigits(who.mobile), mobileDigits(owner.mobile)],
    [registrationKey(who.registration), registrationKey(owner.registration)],
  ].filter(([theirs]) => theirs);
  return pairs.length > 0 && pairs.every(([theirs, his]) => theirs === his) && (await ownerDriverVerdict(store, who)) === "owner";
}

/** Why the job sheet doesn't prove the owner is driving this booking, or shows its flight has changed. */
async function jobProblem(store: KVNamespace, job: TrackingJobRecord | undefined): Promise<string | null> {
  if (!job || job.assignmentStatus !== "accepted" || !(await ownerProved(store, job))) return "owner_not_confirmed";
  const flight = job.flightWatch;
  // Anything the job sheet says about the flight must say it is running to time. Flights that were never checked are
  // allowed: automatic checks start three hours before pickup and are off on the live site, so requiring one would
  // leave no fare to offer. Whether that is acceptable is the owner's decision (see the PR).
  if (flight) {
    if (flight.lastAlert?.kind === "cancelled" || flight.lastAlert?.kind === "diverted" || flight.lastError) return "flight_changed";
    if (flight.delayMinutes != null && !(Math.abs(flight.delayMinutes) < 15)) return "flight_changed";
  }
  return null;
}

/** What the reservation ledger says now: the one place that is the same everywhere at once. */
export type LedgerNow = { reservations: Array<Reservation & { live: boolean }>; invalidSources?: InvalidSource[] };

/** Which journey of a booking an entry is for, from the key it was made with. Null: the key doesn't say. */
const legOfKey = (key: string) => /^(?:chk|paid):.+:(outbound|return)(?::\d+)?$/.exec(key)?.[1] ?? null;

/**
 * The ledger holds this exact journey as paid, on the owner and his car, from the time the booking needs. Exactly one
 * entry may be for this journey and it must be the only one of the booking's over its pickup: a second entry, one whose key
 * doesn't name the journey, or the other journey stretched over this time proves nothing.
 */
function heldInLedger(ledger: LedgerNow, record: PaidBookingRecord, id: string, leg: "outbound" | "return", pickupMs: number): boolean {
  if ((ledger.invalidSources ?? []).some((s) => s.sourceRef === id)) return false;
  const needs = occupancyClaimsForBooking(record, { reference: record.paymentReference }).filter((c) => c.legId === id);
  const mine = ledger.reservations.filter((x) => x.live && x.paymentReference === record.paymentReference);
  const named = mine.filter((x) => legOfKey(x.idempotencyKey) === leg);
  const over = mine.filter((x) => x.startMs <= pickupMs && x.endMs > pickupMs);
  const x = named[0];
  return needs.length === 1 && named.length === 1 && over.length === 1 && over[0] === x && x!.kind === "booking" && x!.stage === "confirmed" && !x!.conflict && x!.driver === OWNER_DRIVER && x!.vehicle === needs[0]!.vehicle && x!.startMs === needs[0]!.startMs &&
    // And for all of it: the airport wait, the drive and the margins as the booking needs them now. Longer is safe; shorter,
    // or a different record of the airport handover (older entries have none), is not.
    x!.endMs >= needs[0]!.endMs && JSON.stringify(x!.handover ?? null) === JSON.stringify(needs[0]!.handover ?? null);
}

/** Every anchor proved now, each with its stamp; or the first reason it can't be. Never throws. */
export async function proveShortNoticeAnchors(store: KVNamespace, ledger: LedgerNow, ids: string[], secret: string, nowMs: number): Promise<{ ok: true; anchors: ShortNoticeAnchor[] } | { ok: false; reason: string }> {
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
      const time = (leg === "return" ? r.returnTime : r.tripTime)!;
      if (!heldInLedger(ledger, r, id, leg, parseLondonLocalDateTime(date, time)!.getTime())) return { ok: false, reason: "not_in_ledger" };
      const jobs = (await listTrackingJobsForDateRange(store, date, date)).filter((j) => j.paymentReference?.trim() === reference && (j.journeyLeg === "return") === (leg === "return"));
      const unproved = jobs.length === 1 ? await jobProblem(store, jobs[0]) : "owner_not_confirmed";
      if (unproved) return { ok: false, reason: unproved };
      const facts = JSON.stringify([id, r.status, r.operationalStatus ?? null, pence(r.amount), r.tripDate, r.tripTime, r.returnDate ?? null, r.returnTime ?? null, r.pickupLabel, r.dropoffLabel, r.flightNumber ?? null, r.returnFlightNumber ?? null, r.vehicle ?? null, r.amendmentHistory?.length ?? 0, r.dateTimeAmendmentHistory?.length ?? 0, jobs[0]!.token, jobs[0]!.acceptedAt ?? null, identityOfTrackingJob(jobs[0]!)]);
      anchors.push({ id, stamp: bytesToBase64Url(await hmacSha256(secret, `sj-short-notice-anchor.${facts}`)) });
    }
    return { ok: true, anchors };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

/** At checkout: the same bookings, unchanged since the fare was offered, still proved now. */
export async function shortNoticeAnchorsUnchanged(store: KVNamespace, ledger: LedgerNow, offered: ShortNoticeAnchor[], secret: string, nowMs: number): Promise<{ ok: true } | { ok: false; reason: string }> {
  const now = await proveShortNoticeAnchors(store, ledger, offered.map((a) => a.id), secret, nowMs);
  if (!now.ok) return now;
  return now.anchors.every((a, i) => a.stamp === offered[i]!.stamp) ? { ok: true } : { ok: false, reason: "booking_changed" };
}
