/**
 * Golf manual payments: wording and the duplicate-job check run before a manually
 * paid golf booking creates its jobs.
 *
 * A "possible duplicate" is an existing, not cancelled job (Owner Jobs tracking
 * job, or an owner-created job still awaiting payment) on the same date as a
 * journey, within two hours of its pickup time, for the same customer (email,
 * phone or full name). The owner must cancel it, or confirm it is a different
 * job, before the golf jobs are created.
 */

import type { BespokeQuoteRecord, ManualPaymentMethod } from "./bespoke-quote";
import { MANUAL_PAYMENT_METHOD_LABELS } from "./bespoke-quote";

export type ExistingJobCandidate = {
  /** "job" = Owner Jobs tracking job (token); "booking" = owner-created job awaiting payment (id). */
  source: "job" | "booking";
  id: string;
  customerName: string;
  customerEmail?: string;
  customerPhone?: string;
  date: string;
  time: string;
  pickup: string;
  dropoff: string;
  /** Reference shown to the owner (MAT-…, payment reference or job id). */
  label: string;
};

export type PossibleDuplicateJob = {
  /** Stable key the owner acknowledges: "job:<token>:J02". */
  key: string;
  journeyNumber: number;
  candidate: ExistingJobCandidate;
};

const WINDOW_MINUTES = 120;

function minutes(time: string): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(time.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function phoneTail(value: string | undefined): string {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= 9 ? digits.slice(-9) : "";
}

function nameKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z\s]/g, "").replace(/\s+/g, " ").trim();
}

function sameCustomer(record: BespokeQuoteRecord, c: ExistingJobCandidate): boolean {
  const email = record.customer.email.trim().toLowerCase();
  if (email && c.customerEmail && c.customerEmail.trim().toLowerCase() === email) return true;
  const phone = phoneTail(record.customer.phone);
  if (phone && phoneTail(c.customerPhone) === phone) return true;
  const name = nameKey(record.customer.name);
  return name.includes(" ") && nameKey(c.customerName) === name;
}

export function findPossibleDuplicateJobs(
  record: BespokeQuoteRecord,
  candidates: readonly ExistingJobCandidate[],
): PossibleDuplicateJob[] {
  const out: PossibleDuplicateJob[] = [];
  for (const journey of record.golf?.journeys ?? []) {
    const jt = minutes(journey.time);
    for (const c of candidates) {
      if (c.date !== journey.date || !sameCustomer(record, c)) continue;
      const ct = minutes(c.time);
      if (jt !== null && ct !== null && Math.abs(jt - ct) > WINDOW_MINUTES) continue;
      out.push({
        key: `${c.source}:${c.id}:J${String(journey.number).padStart(2, "0")}`,
        journeyNumber: journey.number,
        candidate: c,
      });
    }
  }
  return out;
}

export function manualMethodsLabel(methods: readonly ManualPaymentMethod[]): string {
  return methods.map((m) => MANUAL_PAYMENT_METHOD_LABELS[m].toLowerCase()).join(" and ");
}
