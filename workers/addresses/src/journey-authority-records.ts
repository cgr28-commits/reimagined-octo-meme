/** The lock's link to today's job and booking records (#1411). See journey-authority.ts. */
import type { TrackingJobRecord } from "../shared/tracking";
import { getBookingJob } from "./booking-job-store";
import {
  authorityMode, holderOfBookingJob, holderOfTracking, journeyLeg, journeyReference, NOBODY, readHolder, repairJob,
  type AuthorityEnv, type ClaimResult, type Holder, type HolderRow, type Leg,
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

/** Corrects a saved job that no longer matches the lock. Never throws. */
export async function repairSavedJob(env: AuthorityEnv & { TRACKING_STORE?: KVNamespace }, job: TrackingJobRecord): Promise<void> {
  if (authorityMode(env) !== "enforce" || !env.DRIVER_DB || !env.TRACKING_STORE) return;
  try {
    const holder = await readHolder(env.DRIVER_DB, journeyReference(job), journeyLeg(job));
    const latest = await getTrackingJob(env.TRACKING_STORE, job.token);
    if (holder && holder.claimId !== "first" && latest && repairJob(latest, holder)) await saveTrackingJob(env.TRACKING_STORE, latest);
  } catch (error) {
    console.error("journey repair", error instanceof Error ? error.message : "failed");
  }
}

/** A list for a driver's or the owner's screen, shown as the lock has it. Nothing is saved. Falls back to the saved jobs. */
export async function jobsAsHeld(env: AuthorityEnv, jobs: TrackingJobRecord[]): Promise<TrackingJobRecord[]> {
  const db = env.DRIVER_DB;
  if (authorityMode(env) !== "enforce" || !db || !jobs.length) return jobs;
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
    return jobs.map((job) => {
      const holder = held.get(`${journeyReference(job)}:${journeyLeg(job)}`);
      if (!holder || holder.claimId === "first") return job;
      const copy = { ...job };
      return repairJob(copy, holder) ? copy : job;
    });
  } catch (error) {
    console.error("journey list", error instanceof Error ? error.message : "failed");
    return jobs;
  }
}

/** When the database is down, a driver is told to try again and the owner's phone is told why. */
export async function tellOwnerIfDown(env: unknown, result: ClaimResult): Promise<void> {
  if (result.ok || result.status !== 503) return;
  await notifyOwnerPush(
    env as OwnerPushEnv,
    { category: "drivers", title: "Drivers can't accept jobs just now", body: "The driver database isn't answering. Nothing has been changed. Drivers have been asked to try again.", url: "/owner/?ui=mobile#drivers", tag: "journey-authority-down" },
    fetch,
    { ignorePrefs: true },
  ).catch(() => undefined);
}
