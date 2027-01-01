/** The lock's link to today's job and booking records (#1411). See journey-authority.ts. */
import type { D1Like } from "./driver-accounts";
import type { TrackingJobRecord } from "../shared/tracking";
import { getBookingJob } from "./booking-job-store";
import {
  authorityMode, holderOfBookingJob, holderOfTracking, FURTHEST_TRIP_DAYS, journeyLeg, journeyReference, NOBODY, readHolder, repairJob,
  type AuthorityEnv, type AuthorityMode, type ClaimResult, type Holder, type HolderRow, type Leg,
} from "./journey-authority";
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { findTrackingJobsByPaymentReference, getTrackingJob, saveTrackingJob } from "./tracking-store";

/** Who today's records say has a journey. The job is kept up to date by every route; the booking may lag, so it comes second. */
export async function recordedHolder(store: KVNamespace, reference: string, leg: Leg): Promise<Holder> {
  const jobs = await findTrackingJobsByPaymentReference(store, reference);
  if (!jobs.length && reference.startsWith("track-")) {
    const legacy = await getTrackingJob(store, reference.slice("track-".length));
    if (legacy) jobs.push(legacy);
  }
  const job = jobs.find((j) => journeyLeg(j) === leg);
  if (job) return holderOfTracking(job);
  const booking = await getBookingJob(store, reference);
  return booking && (!booking.assignedLeg || booking.assignedLeg === leg) ? holderOfBookingJob(booking) : NOBODY;
}

const LOCKED = new Set<AuthorityMode>(["enforce", "guarded"]);

/** Corrects a saved job that no longer matches the lock. Never throws. */
export async function repairSavedJob(env: AuthorityEnv & { TRACKING_STORE?: KVNamespace }, job: TrackingJobRecord): Promise<void> {
  if (!env.DRIVER_DB || !env.TRACKING_STORE) return;
  try {
    if (!LOCKED.has(await authorityMode(env))) return;
    const holder = await readHolder(env.DRIVER_DB, journeyReference(job), journeyLeg(job));
    const latest = await getTrackingJob(env.TRACKING_STORE, job.token);
    if (holder?.enforced && latest && repairJob(latest, holder)) await saveTrackingJob(env.TRACKING_STORE, latest);
  } catch (error) {
    console.error("journey repair", error instanceof Error ? error.message : "failed");
  }
}

/**
 * Jobs as the lock has them, for a screen or a message. Nothing is saved. `confirmed` is false when the lock couldn't be
 * read: the jobs are then only the last saved copy, and whoever shows or uses them has to say so or hold back.
 */
export async function jobsAsHeld(env: AuthorityEnv, jobs: TrackingJobRecord[]): Promise<{ jobs: TrackingJobRecord[]; confirmed: boolean }> {
  if (!jobs.length || !LOCKED.has(await authorityMode(env))) return { jobs, confirmed: true };
  const db = env.DRIVER_DB;
  if (!db) return { jobs, confirmed: false };
  try {
    const held = new Map<string, HolderRow | null>();
    const references = [...new Set(jobs.map(journeyReference))];
    for (let i = 0; i < references.length; i += 50) {
      const part = references.slice(i, i + 50);
      const found = await db
        .prepare(`SELECT booking_reference, leg, holder_kind, holder_id, holder_name, state, version, claim_id, enforced, details FROM journey_holders WHERE booking_reference IN (${part.map(() => "?").join(",")})`)
        .bind(...part)
        .all<{ booking_reference: string; leg: Leg; holder_kind: HolderRow["kind"]; holder_id: string; holder_name: string; state: HolderRow["state"]; version: number; claim_id: string; enforced: number; details: string }>();
      for (const r of found.results ?? []) {
        held.set(`${r.booking_reference}:${r.leg}`, {
          leg: r.leg, kind: r.holder_kind, id: r.holder_id, name: r.holder_name, state: r.state, version: Number(r.version),
          claimId: r.claim_id, enforced: Number(r.enforced) === 1, details: JSON.parse(r.details || "{}") as Record<string, unknown>,
        });
      }
    }
    return {
      confirmed: true,
      jobs: jobs.map((job) => {
        const holder = held.get(`${journeyReference(job)}:${journeyLeg(job)}`);
        if (!holder?.enforced) return job;
        const copy = { ...job };
        return repairJob(copy, holder) ? copy : job;
      }),
    };
  } catch (error) {
    console.error("journey list", error instanceof Error ? error.name : "failed");
    return { jobs, confirmed: false };
  }
}

/** One job as the lock has it. */
export async function jobAsHeld(env: AuthorityEnv, job: TrackingJobRecord): Promise<{ job: TrackingJobRecord; confirmed: boolean }> {
  const { jobs, confirmed } = await jobsAsHeld(env, [job]);
  return { job: jobs[0], confirmed };
}

/** When the database is down, a driver is told to try again and the owner's phone is told why. */
export async function tellOwnerIfDown(env: unknown, result: ClaimResult): Promise<void> {
  if (result.ok || result.status !== 503) return;
  await notifyOwnerPush(
    env as OwnerPushEnv,
    { category: "drivers", title: "Drivers can't accept jobs just now", body: `The driver database isn't answering. ${result.unclear ? "One answer may or may not have been saved, so check the job." : "Nothing has been changed."} Drivers have been asked to try again.`, url: "/owner/?ui=mobile#drivers", tag: "journey-authority-down" },
    fetch,
    { ignorePrefs: true },
  ).catch(() => undefined);
}

const UNCONFIRMED = "We can't confirm this job is still yours just now, so nothing has been changed and the customer hasn't been told.";

/**
 * May this driver act on the job now? Both the saved job and the lock must say so. When the lock can't be read the
 * answer is no: the driver is told, the time of a journey update is kept for the owner, and the owner is alerted.
 */
export async function driverMayAct(
  env: AuthorityEnv, role: string | undefined, job: TrackingJobRecord,
  allowed: (job: TrackingJobRecord) => string | null,
  update?: { action: string; driverName?: string },
): Promise<{ status: 409 | 503; error: string } | null> {
  if (role === "owner") return null;
  const held = await jobAsHeld(env, job);
  if (held.confirmed) {
    const error = allowed(held.job);
    return error ? { status: 409, error } : null;
  }
  if (!update || !env.TRACKING_STORE) return { status: 503, error: `${UNCONFIRMED} Please call the office.` };
  const at = new Date().toISOString();
  const noted = await env.TRACKING_STORE.put(`${UNCONFIRMED_UPDATE_PREFIX}${job.token}:${at}:${crypto.randomUUID().slice(0, 8)}`, JSON.stringify({ at, ...update }), { expirationTtl: 90 * 86_400 }).then(() => true, () => false);
  await notifyOwnerPush(
    env as OwnerPushEnv,
    { category: "drivers", title: "A driver's update couldn't be confirmed", body: "The driver database isn't answering, so the customer hasn't been told. Please check with the driver.", url: "/owner/?ui=mobile#drivers", tag: "journey-update-unconfirmed" },
    fetch,
    { ignorePrefs: true },
  ).catch(() => undefined);
  return { status: 503, error: `${UNCONFIRMED}${noted ? " The time has been noted." : ""} Please call the office.` };
}
const UNCONFIRMED_UPDATE_PREFIX = "journey-unconfirmed:";

/** Updates drivers tried to make while the lock couldn't be read. For the owner's journey record only. */
export async function unconfirmedUpdates(store: KVNamespace, token: string): Promise<unknown[]> {
  const { keys } = await store.list({ prefix: `${UNCONFIRMED_UPDATE_PREFIX}${token}:`, limit: 50 });
  return (await Promise.all(keys.map((k) => store.get(k.name, "json")))).filter(Boolean);
}

/** The trip's date as the job or, failing that, the booking has it now. Null when neither can be found; throws when unreadable. */
async function tripDateNow(store: KVNamespace, reference: string, leg: Leg): Promise<string | null> {
  const jobs = await findTrackingJobsByPaymentReference(store, reference);
  if (!jobs.length && reference.startsWith("track-")) {
    const legacy = await getTrackingJob(store, reference.slice("track-".length));
    if (legacy) jobs.push(legacy);
  }
  const booking = await getBookingJob(store, reference);
  const date = jobs.find((j) => journeyLeg(j) === leg)?.tripDate ?? (leg === "return" ? booking?.returnDate : booking?.tripDate);
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ? date : null;
}

const addDays = (ymd: string, days: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Retention, from the driver portal's housekeeping. 30 days after a trip its driver's name and contact details are
 * cleared; 400 days after that the journey's rows, and any driver ID no journey uses, are deleted. The trip's date is
 * read again first, so a trip moved to later is never cleared early. At most 25 journeys a run.
 */
export async function keepLockTidy(env: AuthorityEnv, now: Date): Promise<void> {
  const { DRIVER_DB: db, TRACKING_STORE: store } = env;
  if (!db || !store || (await authorityMode(env)) === "off") return;
  const today = now.toISOString().slice(0, 10);
  const due = await db.prepare("SELECT booking_reference AS reference, leg, updated_at AS changed, version, keep_until AS until FROM journey_holders WHERE keep_until < ? AND (details <> '{}' OR holder_name <> '') ORDER BY keep_until LIMIT 25").bind(today).all<{ reference: string; leg: Leg; changed: string; version: number; until: string }>();
  for (const { reference, leg, changed, version, until: was } of due.results ?? []) {
    const trip = await tripDateNow(store, reference, leg);
    // No trip to be found isn't proof that it's over: keep the details and look again in a month, until no trip the site
    // can take a booking for could still be ahead.
    const until = trip ? addDays(trip, 30) : changed.slice(0, 10) > addDays(today, -FURTHEST_TRIP_DAYS) ? addDays(today, 30) : "";
    // Only the row that was looked at: a driver or date changed meanwhile has its own details and its own date.
    const same = "WHERE booking_reference = ? AND leg = ? AND version = ? AND updated_at = ? AND keep_until = ?";
    await (until >= today
      ? db.prepare(`UPDATE journey_holders SET keep_until = ? ${same}`).bind(until, reference, leg, version, changed, was)
      : db.prepare(`UPDATE journey_holders SET details = '{}', holder_name = '' ${same}`).bind(reference, leg, version, changed, was)
    ).run();
  }
  if (now.getUTCHours() !== 3) return; // Deleting needs a wider look, so once a night is enough.
  const old = addDays(today, -400);
  await db.batch([
    db.prepare("DELETE FROM journey_holders WHERE keep_until < ? AND keep_until <> '' AND details = '{}' AND holder_name = ''").bind(old),
    ...["journey_notices", "journey_claims"].map((t) => db.prepare(`DELETE FROM ${t} WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM journey_holders h WHERE h.booking_reference = ${t}.booking_reference AND h.leg = ${t}.leg)`).bind(old)),
    db.prepare("DELETE FROM journey_payments WHERE paid_at < ?").bind(addDays(today, -6 * 366)),
    db.prepare("DELETE FROM journey_driver_ids WHERE kind <> 'key' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM journey_holders h WHERE h.holder_id = journey_driver_ids.driver_id)").bind(old),
  ]);
}

export type DriverPaymentFacts = { amountPence: number; method: string; providerReference?: string; paidAt: string };
export type DriverPaymentRecord = DriverPaymentFacts & { id: string; driverName: string; version: number; correctedAt?: string };
/** `closed`: the live job has gone, so nobody can be given it any more and there is no holder to ask. */
export type PaidJourney = { reference: string; leg: Leg; version: number; token: string; driverName: string; closed?: true };

/** True when payments go through the database: once the lock has been enforced. */
export const paymentsLocked = async (env: AuthorityEnv): Promise<boolean> => LOCKED.has(await authorityMode(env));
export const paidJourney = (job: TrackingJobRecord): PaidJourney => ({
  reference: journeyReference(job), leg: journeyLeg(job), version: job.assignmentVersion ?? 0, token: job.token, driverName: job.assignedDriverName?.trim() || job.driverPayDriverName?.trim() || "",
});

type PaymentRow = { id: string; driver_name: string; version: number; amount_pence: number; method: string; provider_reference: string; paid_at: string; corrected_at: string };
const paymentFrom = (r: PaymentRow): DriverPaymentRecord => ({
  id: r.id, driverName: r.driver_name, version: Number(r.version), amountPence: Number(r.amount_pence), method: r.method, paidAt: r.paid_at,
  ...(r.provider_reference ? { providerReference: r.provider_reference } : {}), ...(r.corrected_at ? { correctedAt: r.corrected_at } : {}),
});
export async function livePayment(db: D1Like, j: PaidJourney): Promise<DriverPaymentRecord | null> {
  const row = await db.prepare("SELECT * FROM journey_payments WHERE booking_reference = ? AND leg = ? AND version = ? AND corrected_at = ''").bind(j.reference, j.leg, j.version).first<PaymentRow>();
  return row ? paymentFrom(row) : null;
}
export const samePayment = (a: DriverPaymentFacts, b: DriverPaymentFacts): boolean =>
  a.amountPence === b.amountPence && a.method === b.method && (a.providerReference ?? "") === (b.providerReference ?? "");

/**
 * Records a payment the owner says he has made, in one statement: only while that driver still has the journey, and only
 * once for that acceptance. Two attempts at the same moment leave one record, and the other is told what it says.
 * Null when the journey has changed hands. Throws when the database gives no clear answer.
 */
export async function recordPayment(env: AuthorityEnv, j: PaidJourney, facts: DriverPaymentFacts): Promise<{ payment: DriverPaymentRecord; same: boolean } | null> {
  const db = env.DRIVER_DB;
  if (!db) throw new Error("no driver database");
  const id = `pay_${crypto.randomUUID()}`;
  // No version: the driver was given the job before the lock, so nothing enforced may say otherwise.
  const held = j.closed ? "? <> '' AND ? <> '' AND ? >= 0" : j.version
    ? "EXISTS (SELECT 1 FROM journey_holders WHERE booking_reference = ? AND leg = ? AND version = ? AND holder_kind IN ('driver','owner'))"
    : "NOT EXISTS (SELECT 1 FROM journey_holders WHERE booking_reference = ? AND leg = ? AND version >= ? AND enforced = 1)";
  let failed: unknown = null;
  await db
    .prepare(
      `INSERT INTO journey_payments (id, booking_reference, leg, version, tracking_token, driver_id, driver_name, amount_pence, method, provider_reference, paid_at)
       SELECT ?, ?, ?, ?, ?, COALESCE((SELECT holder_id FROM journey_holders WHERE booking_reference = ? AND leg = ? AND version = ?), ''), ?, ?, ?, ?, ? WHERE ${held}
       ON CONFLICT (booking_reference, leg, version) WHERE corrected_at = '' DO NOTHING`,
    )
    .bind(id, j.reference, j.leg, j.version, j.token, j.reference, j.leg, j.version, j.driverName, facts.amountPence, facts.method, facts.providerReference ?? "", facts.paidAt, j.reference, j.leg, j.version)
    .run()
    .catch((error: unknown) => { failed = error; });
  const payment = await livePayment(db, j);
  if (payment) return { payment, same: payment.id === id || samePayment(payment, facts) };
  if (failed) throw failed;
  return null;
}

/** A journey whose live job has expired: the acceptance its last payment was recorded against, or its own when there is none. */
export async function closedJourney(env: AuthorityEnv, d: { trackingToken: string; journeyLeg?: Leg; driverName?: string }): Promise<PaidJourney> {
  if (!env.DRIVER_DB) throw new Error("no driver database");
  const last = await env.DRIVER_DB.prepare("SELECT booking_reference AS reference, leg, version, driver_name AS name FROM journey_payments WHERE tracking_token = ? ORDER BY version DESC, paid_at DESC LIMIT 1").bind(d.trackingToken).first<{ reference: string; leg: Leg; version: number; name: string }>();
  const driverName = d.driverName?.trim() ?? "";
  const mine = last && last.name === driverName;
  return { reference: mine ? last.reference : `track-${d.trackingToken}`, leg: mine ? last.leg : d.journeyLeg ?? "outbound", version: mine ? Number(last.version) : 0, token: d.trackingToken, driverName, closed: true };
}

/** Closes the live record when the owner says it was a mistake. The record itself stays. */
export async function correctPayment(env: AuthorityEnv, j: PaidJourney, at: string): Promise<void> {
  if (!env.DRIVER_DB) throw new Error("no driver database");
  await env.DRIVER_DB.prepare("UPDATE journey_payments SET corrected_at = ? WHERE booking_reference = ? AND leg = ? AND version = ? AND corrected_at = ''").bind(at, j.reference, j.leg, j.version).run();
}

/** Every payment recorded for a journey, to any driver, for the owner's journey record. */
export async function driverPayments(env: AuthorityEnv, job: TrackingJobRecord): Promise<DriverPaymentRecord[]> {
  if (!env.DRIVER_DB || !(await paymentsLocked(env))) return [];
  const { results } = await env.DRIVER_DB.prepare("SELECT * FROM journey_payments WHERE tracking_token = ? ORDER BY paid_at LIMIT 50").bind(job.token).all<PaymentRow>();
  return (results ?? []).map(paymentFrom);
}
