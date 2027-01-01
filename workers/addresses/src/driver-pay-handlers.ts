/**
 * Owner-only driver payment ledger.
 * Records money the owner has already paid. Does not send money.
 */

import type { AuthorityEnv } from "./journey-authority";
import { closedJourney, correctPayment, jobAsHeld, livePayment, paidJourney, paymentsLocked, recordPayment, repairSavedJob, samePayment, type DriverPaymentRecord, type PaidJourney } from "./journey-authority-records";
import { corsHeaders } from "../shared/google-places";
import {
  correctDriverPayToUnpaid,
  driverPayAmountLabel,
  durableRecordToSummaryJob,
  formatDriverPayFromPence,
  mutateDriverPayFields,
  recordDriverAsPaid,
  summariseDriverPay,
  toDurableDriverPayRecord,
  type DriverPayLedgerState,
  type DriverPayPeriod,
  type DurableDriverPayRecord,
} from "../shared/driver-pay-ledger";
import { journeyStatusOf, type TrackingJobRecord } from "../shared/tracking";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { enrichDriverJob } from "./driver-booking-handlers";
import { getDurableDriverPay, listDurableDriverPay, upsertDriverPayLedger } from "./driver-pay-store";
import { syncDurableDriverPayFromTracking } from "./driver-pay-sync";
import { getPaidBookingRecord, paidBookingStoreConfigured } from "./paid-booking-store";
import {
  getTrackingJob,
  isTrackingJobCancelled,
  saveTrackingJob,
  trackingStoreConfigured,
} from "./tracking-store";

type Env = DriverAuthEnv & {
  TRACKING_STORE?: KVNamespace;
};

function jsonResponse(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
    },
  });
}

export function isOwnerDriverPaymentsPath(pathname: string): boolean {
  return pathname === "/owner/driver-payments" || pathname === "/api/owner/driver-payments";
}

export function isOwnerDriverPaymentsRecordPath(pathname: string): boolean {
  return (
    pathname === "/owner/driver-payments/record" ||
    pathname === "/api/owner/driver-payments/record"
  );
}

export function isOwnerDriverPaymentsCorrectPath(pathname: string): boolean {
  return (
    pathname === "/owner/driver-payments/correct" ||
    pathname === "/api/owner/driver-payments/correct"
  );
}

function parsePeriod(value: string): DriverPayPeriod {
  if (value === "week" || value === "year" || value === "month") return value;
  return "month";
}

async function journeyCancelled(store: KVNamespace, job: TrackingJobRecord): Promise<boolean> {
  if (isTrackingJobCancelled(job)) return true;
  const paymentReference = job.paymentReference?.trim();
  if (!paymentReference || !paidBookingStoreConfigured(store)) return false;
  const paid = await getPaidBookingRecord(store, paymentReference);
  return paid?.status === "cancelled" || paid?.status === "refunded";
}

export async function handleOwnerDriverPaymentsSummaryRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  const period = parsePeriod(new URL(request.url).searchParams.get("period")?.trim() || "month");
  const store = env.TRACKING_STORE;
  const records = await listDurableDriverPay(store);
  const summary = summariseDriverPay(records.map(durableRecordToSummaryJob), period);
  return jsonResponse({ ok: true, ...summary }, 200, origin);
}

function ledgerFromDurable(record: DurableDriverPayRecord): DriverPayLedgerState {
  return {
    driverPayAmount: formatDriverPayFromPence(record.driverPayAmountPence),
    driverPayAmountPence: record.driverPayAmountPence,
    driverPayStatus: record.status,
    driverPayPaidAt: record.paidAt,
    driverPayMethod: record.paymentMethod,
    driverPayProviderReference: record.paymentReference,
    driverPayStatusUpdatedAt: record.statusUpdatedAt,
    driverPayDriverProfileKey: record.driverProfileKey,
    driverPayDriverName: record.driverName,
  };
}

function applyLedgerToDurable(
  existing: DurableDriverPayRecord,
  ledger: DriverPayLedgerState,
): DurableDriverPayRecord | null {
  return toDurableDriverPayRecord({
    token: existing.trackingToken,
    tripDate: existing.tripDate,
    pickupLabel: existing.pickupLabel,
    dropoffLabel: existing.dropoffLabel,
    journeyLeg: existing.journeyLeg,
    bookingReference: existing.bookingReference,
    driverPayAmount: ledger.driverPayAmount,
    driverPayAmountPence: ledger.driverPayAmountPence,
    driverPayStatus: ledger.driverPayStatus,
    driverPayPaidAt: ledger.driverPayPaidAt,
    driverPayMethod: ledger.driverPayMethod,
    driverPayProviderReference: ledger.driverPayProviderReference,
    driverPayStatusUpdatedAt: ledger.driverPayStatusUpdatedAt,
    driverPayDriverProfileKey: ledger.driverPayDriverProfileKey ?? existing.driverProfileKey,
    driverPayDriverName: ledger.driverPayDriverName ?? existing.driverName,
  });
}

async function readPayBody(
  request: Request,
  origin: string | null,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    return { ok: true, body };
  } catch {
    return { ok: false, response: jsonResponse({ error: "Invalid JSON" }, 400, origin) };
  }
}

const UNCLEAR_PAYMENT = "We couldn't confirm whether that was saved. Refresh and check this payment before trying again.";
const METHOD_WORDS: Record<string, string> = { bank_transfer: "bank transfer", cash: "cash" };

/** What was asked for, as the ledger names it: a job already marked as paid answers with its own method, not this one. */
const askedMethod = (method: string) => method.trim().toLowerCase().replace(/[\s-]+/g, "_");

/** The payment record comes first. A second, different payment for the same work is refused, never written over the first. */
async function keepPayment(
  env: Env, which: PaidJourney | DurableDriverPayRecord, facts: Parameters<typeof recordPayment>[2], alreadyPaid: boolean,
): Promise<{ payment: DriverPaymentRecord | null } | { error: string; status: 409 | 503 }> {
  try {
    const db = (env as AuthorityEnv).DRIVER_DB;
    if (!db) throw new Error("no driver database");
    const journey = "trackingToken" in which ? await closedJourney(env as AuthorityEnv, which) : which;
    // Marked as paid before the lock: there is no record to compare with, and none is made up.
    if (alreadyPaid) {
      const payment = await livePayment(db, journey);
      return payment && !samePayment(payment, facts) ? { error: alreadyRecorded(payment), status: 409 } : { payment };
    }
    const kept = await recordPayment(env as AuthorityEnv, journey, facts);
    if (!kept) return { error: "The driver on this job has changed. Nothing has been recorded. Refresh and check it again.", status: 409 };
    return kept.same ? { payment: kept.payment } : { error: alreadyRecorded(kept.payment), status: 409 };
  } catch {
    return { error: UNCLEAR_PAYMENT, status: 503 };
  }
}
const alreadyRecorded = (p: DriverPaymentRecord) =>
  `This is already recorded as £${(p.amountPence / 100).toFixed(2)} by ${METHOD_WORDS[p.method] ?? "another method"}${p.providerReference ? ` (${p.providerReference})` : ""}. If that's wrong, correct it first, then record it again.`;

async function undoPayment(env: Env, tracking: TrackingJobRecord, at: string): Promise<{ error: string; status: 409 | 503 } | null> {
  if (!(await paymentsLocked(env as never))) return null;
  const held = await jobAsHeld(env as never, tracking);
  if (!held.confirmed) return { error: "We can't confirm who has this job just now, so nothing has been changed. Please try again in a few minutes.", status: 503 };
  if (held.job !== tracking) {
    await repairSavedJob(env as never, tracking);
    return { error: "The driver on this job has changed. Nothing has been corrected. Refresh and check it again.", status: 409 };
  }
  try {
    await correctPayment(env as never, paidJourney(tracking), at);
    return null;
  } catch {
    return { error: UNCLEAR_PAYMENT, status: 503 };
  }
}

export async function handleRecordDriverPaidRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  const parsed = await readPayBody(request, origin);
  if (!parsed.ok) return parsed.response;
  const token = String(parsed.body.token ?? "").trim();
  const method = String(parsed.body.method ?? "");
  const reference = parsed.body.reference == null ? undefined : String(parsed.body.reference);
  if (!token) {
    return jsonResponse({ error: "Missing token" }, 400, origin);
  }

  const store = env.TRACKING_STORE;
  const nowIso = new Date().toISOString();
  const tracking = await getTrackingJob(store, token);
  if (tracking) {
    // The saved job names the driver being paid, so it has to match the lock (#1411).
    const held = await jobAsHeld(env as never, tracking);
    if (!held.confirmed) return jsonResponse({ error: "We can't confirm who has this job just now, so no payment has been recorded. Please try again in a few minutes." }, 503, origin);
    if (held.job !== tracking) {
      await repairSavedJob(env as never, tracking);
      return jsonResponse({ error: "The driver on this job has changed. Nothing has been recorded. Refresh and check it again." }, 409, origin);
    }
    const result = recordDriverAsPaid(tracking, {
      method,
      reference,
      nowIso,
      journeyCompleted: journeyStatusOf(tracking) === "completed",
      cancelled: await journeyCancelled(store, tracking),
    });
    if (!result.ok) {
      const error = tracking.unsuccessfulPickup ? "This pickup was recorded as unsuccessful. If you pay the driver for the trip, keep your own record of it." : result.error;
      return jsonResponse({ error }, result.status, origin);
    }
    const locked = await paymentsLocked(env as never);
    const journey = paidJourney(tracking);
    const facts = { amountPence: result.record.driverPayAmountPence ?? 0, method: askedMethod(method), providerReference: reference?.trim() || undefined, paidAt: nowIso };
    let paid = result.record;
    if (locked) {
      const kept = await keepPayment(env, journey, facts, result.idempotent);
      if ("error" in kept) return jsonResponse({ error: kept.error }, kept.status, origin);
      // The job is marked with what the record says, so a retry after a failed save finishes it with the same facts.
      if (kept.payment) paid = { ...result.record, driverPayStatus: "paid", driverPayPaidAt: kept.payment.paidAt, driverPayMethod: kept.payment.method as never, driverPayProviderReference: kept.payment.providerReference };
    }
    if (!result.idempotent) {
      mutateDriverPayFields(tracking, paid);
      await saveTrackingJob(store, tracking);
    }
    const unchanged = await syncDurableDriverPayFromTracking(store, tracking, env);
    if (locked) {
      // The job can go to someone else while this is being saved. The payment belongs to the driver it was made to.
      const now = (await getTrackingJob(store, token)) ?? tracking;
      const after = await jobAsHeld(env as never, now);
      if (!unchanged || !after.confirmed || (after.job.assignmentVersion ?? 0) !== journey.version) {
        await repairSavedJob(env as never, now);
        const who = journey.driverName || "the driver";
        return jsonResponse({ error: after.confirmed
          ? `The driver on this job changed while you were recording this. Your payment to ${who} is kept on the journey record, and the new driver hasn't been marked as paid.`
          : `Your payment to ${who} is kept on the journey record, but we can't confirm the job just now. Refresh and check it.` }, after.confirmed ? 409 : 503, origin);
      }
    }
    const job = await enrichDriverJob(tracking, env, origin, "owner");
    return jsonResponse({ ok: true, idempotent: result.idempotent, job }, 200, origin);
  }

  const durable = await getDurableDriverPay(store, token);
  if (!durable) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }
  const settled = recordDriverAsPaid(ledgerFromDurable(durable), {
    method,
    reference,
    nowIso,
    journeyCompleted: durable.status === "unpaid" || durable.status === "paid",
    cancelled: false,
  });
  if (!settled.ok) {
    return jsonResponse({ error: settled.error }, settled.status, origin);
  }
  if (await paymentsLocked(env as never)) {
    const kept = await keepPayment(env, durable, {
      amountPence: settled.record.driverPayAmountPence ?? 0, method: askedMethod(method), providerReference: reference?.trim() || undefined, paidAt: nowIso,
    }, settled.idempotent);
    if ("error" in kept) return jsonResponse({ error: kept.error }, kept.status, origin);
  }
  if (!settled.idempotent) {
    const next = applyLedgerToDurable(durable, settled.record);
    if (!next) {
      return jsonResponse({ error: "This journey has no driver pay amount to record." }, 409, origin);
    }
    await upsertDriverPayLedger(store, next);
  }
  return jsonResponse({ ok: true, idempotent: settled.idempotent }, 200, origin);
}

export async function handleCorrectDriverPaidRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  const parsed = await readPayBody(request, origin);
  if (!parsed.ok) return parsed.response;
  const token = String(parsed.body.token ?? "").trim();
  if (!token) {
    return jsonResponse({ error: "Missing token" }, 400, origin);
  }

  const store = env.TRACKING_STORE;
  const nowIso = new Date().toISOString();
  const tracking = await getTrackingJob(store, token);
  if (tracking) {
    const result = correctDriverPayToUnpaid(tracking, {
      nowIso,
      journeyCompleted: journeyStatusOf(tracking) === "completed",
    });
    if (!result.ok) {
      return jsonResponse({ error: result.error }, result.status, origin);
    }
    const undone = await undoPayment(env, tracking, nowIso);
    if (undone) return jsonResponse({ error: undone.error }, undone.status, origin);
    mutateDriverPayFields(tracking, result.record);
    await saveTrackingJob(store, tracking);
    await syncDurableDriverPayFromTracking(store, tracking, env);
    const job = await enrichDriverJob(tracking, env, origin, "owner");
    return jsonResponse(
      {
        ok: true,
        job,
        driverPayAmount: driverPayAmountLabel(tracking),
      },
      200,
      origin,
    );
  }

  const durable = await getDurableDriverPay(store, token);
  if (!durable) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }
  const corrected = correctDriverPayToUnpaid(ledgerFromDurable(durable), {
    nowIso,
    journeyCompleted: true,
  });
  if (!corrected.ok) {
    return jsonResponse({ error: corrected.error }, corrected.status, origin);
  }
  if (await paymentsLocked(env as never)) {
    try {
      await correctPayment(env as never, await closedJourney(env as never, durable), nowIso);
    } catch {
      return jsonResponse({ error: UNCLEAR_PAYMENT }, 503, origin);
    }
  }
  const next = applyLedgerToDurable(durable, corrected.record);
  if (!next) {
    return jsonResponse({ error: "This journey has no driver pay amount to record." }, 409, origin);
  }
  await upsertDriverPayLedger(store, next);
  return jsonResponse(
    {
      ok: true,
      driverPayAmount: formatDriverPayFromPence(next.driverPayAmountPence),
    },
    200,
    origin,
  );
}
