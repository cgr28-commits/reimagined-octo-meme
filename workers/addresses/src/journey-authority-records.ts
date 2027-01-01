/** The lock's link to today's job and booking records (#1411). See journey-authority.ts. */
import type { TrackingJobRecord } from "../shared/tracking";
import { getBookingJob } from "./booking-job-store";
import {
  authorityMode, holderOfBookingJob, holderOfTracking, journeyLeg, journeyReference, NOBODY, readHolder, repairJob,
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
