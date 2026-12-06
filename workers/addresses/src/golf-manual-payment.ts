/**
 * Golf manual payments (bank transfer / cash): the existing-job lookup the owner
 * sees before a fully paid golf booking creates its jobs. Read-only: it never
 * changes, links or cancels an existing job.
 */

import type { BespokeQuoteRecord } from "../shared/bespoke-quote";
import { findPossibleDuplicateJobs, type ExistingJobCandidate, type PossibleDuplicateJob } from "../shared/golf-manual-payment";
import { listBookingJobsForDate } from "./booking-job-store";
import { isTrackingJobCancelled, listTrackingJobsForDate } from "./tracking-store";

export async function listExistingJobCandidates(store: KVNamespace, record: BespokeQuoteRecord): Promise<ExistingJobCandidate[]> {
  const dates = [...new Set((record.golf?.journeys ?? []).map((j) => j.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  const out: ExistingJobCandidate[] = [];
  for (const date of dates) {
    for (const job of await listTrackingJobsForDate(store, date)) {
      if (isTrackingJobCancelled(job)) continue;
      // This golf booking's own jobs (a retry) are never "duplicates".
      if (job.bespokeQuoteReference === record.reference) continue;
      out.push({
        source: "job",
        id: job.token,
        customerName: job.customerName,
        customerEmail: job.customerEmail,
        customerPhone: job.customerMobile,
        date: job.tripDate,
        time: job.tripTime,
        pickup: job.pickupLabel,
        dropoff: job.dropoffLabel,
        label: job.paymentReference || job.token.slice(0, 8),
      });
    }
    for (const job of await listBookingJobsForDate(store, date)) {
      // Paid owner jobs already appear above as Owner Jobs; cancelled ones do not count.
      if (job.status !== "awaiting_payment") continue;
      out.push({
        source: "booking",
        id: job.id,
        customerName: job.customerName,
        customerEmail: job.customerEmail,
        customerPhone: job.customerMobile,
        date: job.tripDate,
        time: job.tripTime,
        pickup: job.pickupLabel,
        dropoff: job.dropoffLabel,
        label: job.sentQuoteReference || job.id,
      });
    }
  }
  return out;
}

export async function possibleDuplicateJobs(store: KVNamespace | undefined, record: BespokeQuoteRecord): Promise<PossibleDuplicateJob[]> {
  if (!store || !record.golf) return [];
  return findPossibleDuplicateJobs(record, await listExistingJobCandidates(store, record));
}
