/**
 * Who has a journey (#1411). One row per booking and leg in the driver database decides it; the job and booking
 * records are copies. Every route that gives out or takes back a journey claims it here first.
 *
 * JOURNEY_AUTHORITY
 *   unset / "off"  nothing here runs and the tables aren't needed.
 *   "record"       observation only: claims are written and differences noted, but nothing is refused.
 *   "enforce"      a claim that loses is refused. If the database can't be read or written, nobody can be assigned or
 *                  accept (owner decision, 1 Jan 2027).
 *   "guarded"      the way back from "enforce": a journey claimed while enforced is still honoured, an outage still stops
 *                  every change, and only journeys never claimed while enforced are merely observed.
 * JOURNEY_AUTHORITY_PERMANENT = "1" must be deployed with "enforce" and never removed (check-journey-authority-config.ts).
 * Nothing can be claimed under "enforce" without it, and with it unset or "record" means "guarded", with nothing to look
 * up. A mark in the store and the claimed rows are second signs, for an older version of the site without the setting.
 *
 * What is kept: permanent history holds a booking reference and random IDs only. A driver's contact details are kept
 * with the live assignment, to repair its copy, and cleared 30 days after the trip (clearOldDetails).
 */
import type { D1Like, D1PreparedLike } from "./driver-accounts";
import { applyDriverPayAssignment, mutateDriverPayFields, oweDriverPayOnCompletion } from "../shared/driver-pay-ledger";
import type { TrackingJobRecord } from "../shared/tracking";
import { jobAssignmentStatus } from "../shared/tracking";

export type Leg = "outbound" | "return";
export type HolderKind = "none" | "owner" | "driver" | "portal_offer" | "portal";
export type Holder = { kind: HolderKind; id: string; name: string; state: "open" | "offered" | "accepted"; profileKey?: string; email?: string };
export type HolderRow = Holder & { leg: Leg; version: number; claimId: string; enforced: boolean; details: Record<string, unknown> };
export type AuthorityMode = "off" | "record" | "guarded" | "enforce";
export type AuthorityEnv = { DRIVER_DB?: D1Like; JOURNEY_AUTHORITY?: string; JOURNEY_AUTHORITY_PERMANENT?: string; PROMO_HASH_SECRET?: string; TRACKING_STORE?: KVNamespace };
/** Why a change is refused: shown to the person, and a code for the history, which holds no names. */
export type Refusal = { code: string; message: string };

export const NOBODY: Holder = { kind: "none", id: "", name: "", state: "open" };
export const AUTHORITY_DOWN = "Jobs can't be assigned or accepted just now. Nothing has been changed. Please try again in a few minutes.";
export const AUTHORITY_UNCLEAR = "We couldn't confirm whether that went through. Refresh and check this journey before doing anything else.";
/** Set by the first enforced claim and never removed by the site. */
export const ENFORCED_MARK = "journey-authority:enforced-since";

const permanent = (env: AuthorityEnv) => env.JOURNEY_AUTHORITY_PERMANENT?.trim() === "1";
function setting(env: AuthorityEnv): AuthorityMode {
  const value = env.JOURNEY_AUTHORITY?.trim().toLowerCase();
  return value === "enforce" || value === "guarded" || value === "record" ? value : "off";
}

/** How the lock behaves now. */
export async function authorityMode(env: AuthorityEnv): Promise<AuthorityMode> {
  const set = setting(env);
  if (set === "enforce" || set === "guarded") return set;
  if (permanent(env)) return "guarded";
  try {
    if (await env.TRACKING_STORE?.get(ENFORCED_MARK)) return "guarded";
  } catch {
    return "guarded";
  }
  // The database's own sign, for the seconds before the mark is seen everywhere. Without the permanent setting nothing can
  // have been enforced by this version, so no table or no answer leaves the setting as it is.
  const enforced = await env.DRIVER_DB?.prepare("SELECT 1 AS yes FROM journey_holders WHERE enforced = 1 LIMIT 1").first().catch(() => null);
  return enforced ? "guarded" : set;
}

/** The booking reference a journey is known by on every route. */
export const journeyReference = (job: Pick<TrackingJobRecord, "paymentReference" | "token">): string =>
  job.paymentReference?.trim() || `track-${job.token}`;
export const journeyLeg = (job: Pick<TrackingJobRecord, "journeyLeg">): Leg => (job.journeyLeg === "return" ? "return" : "outbound");

/** Keyed, so a stored alias can't be matched to an address by someone holding only the database. */
async function digest(env: AuthorityEnv, value: string): Promise<string> {
  const secret = env.PROMO_HASH_SECRET?.trim() ?? "";
  if (secret.length < 16) throw new Error("no key for driver ids");
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", key, text.encode(`journey-driver-id:v1:${value}`));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The driver's random permanent ID. A saved profile decides it; an email address only when there is no profile. A name
 * never identifies anyone: with nothing else, the ID belongs to that one journey. Only keyed hashes of the two are kept. If the
 * secret is ever changed, every claim stops (KEY_CHECK) until the old IDs are dealt with: nobody silently becomes someone new.
 */
const KEY_CHECK = "key-check";
async function driverId(env: AuthorityEnv, db: D1Like, h: Holder, reference: string): Promise<string> {
  const profile = h.profileKey?.trim().toLowerCase();
  const email = h.email?.trim().toLowerCase();
  if (!profile && !email) return `unnamed_${(await digest(env, `${reference}:${h.name.toLowerCase()}`)).slice(0, 32)}`;
  const keys = { profile: profile ? await digest(env, `profile:${profile}`) : "", email: email ? await digest(env, `email:${email}`) : "" };
  const check = await digest(env, KEY_CHECK);
  const storedKey = async () => (await db.prepare("SELECT driver_id FROM journey_driver_ids WHERE alias = ?").bind(KEY_CHECK).first<{ driver_id: string }>())?.driver_id;
  if (!(await storedKey())) await db.prepare("INSERT INTO journey_driver_ids (alias, kind, driver_id, created_at) VALUES (?, 'key', ?, ?) ON CONFLICT (alias) DO NOTHING").bind(KEY_CHECK, check, new Date().toISOString()).run();
  if ((await storedKey()) !== check) throw new Error("the key for driver ids has changed");
  const find = async (alias: string) => (alias ? (await db.prepare("SELECT driver_id FROM journey_driver_ids WHERE alias = ?").bind(alias).first<{ driver_id: string }>())?.driver_id : undefined);
  const add = (alias: string, kind: string, id: string) =>
    db.prepare("INSERT INTO journey_driver_ids (alias, kind, driver_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (alias) DO NOTHING").bind(alias, kind, id, new Date().toISOString());
  const known = await find(keys.profile || keys.email);
  if (known) return known;
  // A new profile for someone known only by email so far is the same driver, unless that email already has a profile.
  const byEmail = keys.profile ? await find(keys.email) : undefined;
  const taken = byEmail && (await db.prepare("SELECT 1 AS yes FROM journey_driver_ids WHERE driver_id = ? AND kind = 'profile'").bind(byEmail).first());
  const id = byEmail && !taken ? byEmail : `drv_${crypto.randomUUID()}`;
  await db.batch([...(keys.profile ? [add(keys.profile, "profile", id)] : []), ...(keys.email ? [add(keys.email, "email", id)] : [])]);
  const saved = await find(keys.profile || keys.email); // Someone else may have added them first.
  if (!saved) throw new Error("driver id missing");
  return saved;
}
const identify = async (env: AuthorityEnv, db: D1Like, h: Holder, reference: string): Promise<Holder> => (h.kind === "driver" ? { ...h, id: await driverId(env, db, h, reference) } : h);

const firstName = (name: string) => name.trim().split(/\s+/)[0] || "Another driver";

/** A trip more than 30 days ago. Its driver's details have been cleared, so an old link or screen can't bring it back. */
export const longPast = (tripDate: string | undefined, now = new Date()): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(tripDate ?? "") && Date.parse(`${tripDate}T00:00:00Z`) + 30 * 86_400_000 < now.getTime();

/** Who the job record says has it. */
export function holderOfTracking(job: TrackingJobRecord): Holder {
  const status = jobAssignmentStatus(job);
  if (status !== "pending" && status !== "accepted") return NOBODY;
  return { kind: "driver", id: "", name: job.assignedDriverName?.trim() || "Another driver", profileKey: job.assignedDriverProfileKey, email: job.assignedDriverEmail, state: status === "accepted" ? "accepted" : "offered" };
}

export function holderOfBookingJob(job: {
  driverAssignmentStatus?: string; driverAccountId?: string; driverProfileKey?: string; driverEmail?: string; driverFirstName?: string;
}): Holder {
  const status = job.driverAssignmentStatus;
  // A portal driver is known from the portal's own tables.
  if ((status !== "pending" && status !== "accepted") || job.driverAccountId?.trim()) return NOBODY;
  return { kind: "driver", id: "", name: job.driverFirstName?.trim() || "Another driver", profileKey: job.driverProfileKey, email: job.driverEmail, state: status === "accepted" ? "accepted" : "offered" };
}

const sameHolder = (a: Holder, b: Holder) => a.kind === b.kind && a.id === b.id;
/** Whether a holder read from a job or booking record is the one the lock has. */
export type IsHolder = (h: Holder) => Promise<boolean>;

type Row = {
  leg: Leg; holder_kind: HolderKind; holder_id: string; holder_name: string; state: Holder["state"];
  version: number; claim_id: string; enforced: number; details: string;
};
function fromRow(r: Row): HolderRow {
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(r.details) as Record<string, unknown>;
  } catch {
    // Only used to repair a copy.
  }
  return { leg: r.leg, kind: r.holder_kind, id: r.holder_id, name: r.holder_name, state: r.state, version: Number(r.version), claimId: r.claim_id, enforced: Number(r.enforced) === 1, details };
}

export async function readHolder(db: D1Like, reference: string, leg: Leg): Promise<HolderRow | null> {
  const row = await db.prepare("SELECT * FROM journey_holders WHERE booking_reference = ? AND leg = ?").bind(reference, leg).first<Row>();
  return row ? fromRow(row) : null;
}

/** What the Driver Portal's own tables say. */
async function portalHolder(db: D1Like, reference: string, leg: Leg, at: string): Promise<Holder> {
  const job = await db
    .prepare("SELECT j.id AS id, d.name AS name FROM driver_jobs j JOIN drivers d ON d.id = j.driver_id WHERE j.booking_reference = ? AND j.leg = ? AND j.status IN ('confirmed','on_the_way','arrived')")
    .bind(reference, leg)
    .first<{ id: string; name: string }>();
  if (job) return { kind: "portal", id: job.id, name: job.name.trim().split(/\s+/)[0] || "A portal driver", state: "accepted" };
  const offer = await db
    .prepare("SELECT id FROM job_offers WHERE booking_reference = ? AND leg = ? AND status = 'open' AND expires_at > ?")
    .bind(reference, leg, at)
    .first<{ id: string }>();
  return offer ? { kind: "portal_offer", id: offer.id, name: "", state: "offered" } : NOBODY;
}

export type ClaimInput = {
  reference: string;
  legs: Leg[];
  to: Holder;
  /** The assignment as it will be saved on the job. */
  details?: Record<string, unknown> | ((current: HolderRow) => Record<string, unknown>);
  actor: "owner" | "driver" | "system";
  route: string;
  /** Why this change isn't allowed from the current holder, "done" when it already happened, or null to go ahead. */
  decide: (current: HolderRow, is: IsHolder) => Refusal | "done" | null | Promise<Refusal | "done" | null>;
  /** Who today's job and booking records say has it. They decide until the journey is first claimed while enforced. */
  recorded: (leg: Leg) => Promise<Holder>;
  /** Portal changes that must succeed or fail with the claim. */
  linked?: D1PreparedLike[];
  /** The linked change must have left this behind, or the claim fails with it. One placeholder. */
  proof?: { sql: string; id: string };
  /** The trip, so its driver details can be cleared afterwards. */
  tripDate?: string;
  now?: Date;
};
export type ClaimResult =
  | { ok: true; mode: AuthorityMode; done?: boolean; versions: Partial<Record<Leg, number>> }
  | { ok: false; status: 409 | 503; error: string; unclear?: boolean };

/** Longer than any trip can be ahead: bookings and quotes stop at 18 months, plus the 30 days a trip's details are kept. */
export const FURTHEST_TRIP_DAYS = 600;
/** 30 days after the trip, or as long as any trip could take when its date isn't known. */
function keepUntil(tripDate: string | undefined, at: string): string {
  const trip = /^\d{4}-\d{2}-\d{2}$/.test(tripDate ?? "") ? Date.parse(`${tripDate}T00:00:00Z`) : NaN;
  return new Date(Number.isNaN(trip) ? Date.parse(at) + FURTHEST_TRIP_DAYS * 86_400_000 : trip + 30 * 86_400_000).toISOString().slice(0, 10);
}

/** The statements that move one leg. The last fails the whole batch unless the first one won. Portal changes cover one leg. */
function claimStatements(db: D1Like, input: ClaimInput, current: HolderRow, claimId: string, at: string, enforced: boolean, discrepancy: string): D1PreparedLike[] {
  const { to } = input;
  const next = current.version + 1;
  const details = typeof input.details === "function" ? input.details(current) : input.details ?? {};
  return [
    db
      .prepare(
        `UPDATE journey_holders SET holder_kind = ?, holder_id = ?, holder_name = ?, state = ?, version = ?, claim_id = ?, enforced = ?, details = ?, keep_until = ?, updated_at = ?
         WHERE booking_reference = ? AND leg = ? AND version = ?`,
      )
      .bind(to.kind, to.id, to.kind === "none" ? "" : to.name && firstName(to.name), to.state, next, claimId, enforced ? 1 : 0, JSON.stringify(details), keepUntil(input.tripDate, at), at, input.reference, current.leg, current.version),
    ...(input.linked ?? []),
    db
      .prepare(
        `INSERT INTO journey_claims (claim_id, booking_reference, leg, ok, from_kind, from_id, from_state, to_kind, to_id, to_state, version, actor, route, discrepancy, created_at)
         SELECT ?, ?, ?, EXISTS (SELECT 1 FROM journey_holders WHERE booking_reference = ? AND leg = ? AND claim_id = ?)${input.proof ? ` AND EXISTS (${input.proof.sql})` : ""}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`,
      )
      .bind(claimId, input.reference, current.leg, input.reference, current.leg, claimId, ...(input.proof ? [input.proof.id] : []), current.kind, current.id, current.state, to.kind, to.id, to.state, next, input.actor, input.route, discrepancy, at),
  ];
}

const twoDrivers = (a: Holder, portal: Holder): Refusal => ({
  code: "two_drivers",
  message: `This journey is recorded for two drivers: ${firstName(a.name)} by email, and ${portal.name || "an offer"} in the Driver Portal. Release it in the Driver Portal first.`,
});

/**
 * Who has a leg now. Once claimed while enforced, the row decides. Before that the row is only an observation, so
 * today's records are read afresh every time, and two that disagree are reported, never guessed between.
 */
async function look(env: AuthorityEnv, db: D1Like, input: ClaimInput, leg: Leg, at: string): Promise<{ current: HolderRow; conflict: Refusal | null }> {
  // The portal's own tables are in the same database, so they settle what the portal holds: an offer that ran out or a
  // released job holds nothing, and a live job counts even if it was given out while the lock was off.
  const portal = await portalHolder(db, input.reference, leg, at);
  let row = await readHolder(db, input.reference, leg);
  if (row?.enforced) {
    const outside = row.kind === "driver" || row.kind === "owner";
    if (outside) return { current: row, conflict: portal.kind === "none" ? null : twoDrivers(row, portal) };
    return { current: { ...row, ...portal }, conflict: null };
  }
  const recorded = await identify(env, db, await input.recorded(leg), input.reference);
  const fresh = portal.kind === "none" ? recorded : portal;
  if (!row) {
    await db
      .prepare(
        `INSERT INTO journey_holders (booking_reference, leg, holder_kind, holder_id, holder_name, state, version, claim_id, keep_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'first', ?, ?) ON CONFLICT (booking_reference, leg) DO NOTHING`,
      )
      .bind(input.reference, leg, fresh.kind, fresh.id, fresh.name && firstName(fresh.name), fresh.state, keepUntil(input.tripDate, at), at)
      .run();
    row = await readHolder(db, input.reference, leg);
    if (!row) throw new Error("journey row missing");
    if (row.enforced) return look(env, db, input, leg, at); // Someone claimed it in between.
  }
  return { current: { ...row, ...fresh }, conflict: portal.kind !== "none" && recorded.kind !== "none" ? twoDrivers(recorded, portal) : null };
}

/** Leaves the permanent mark before the first enforced claim, so a later switch back still knows. */
async function markEnforced(env: AuthorityEnv): Promise<void> {
  if (!permanent(env)) throw new Error("JOURNEY_AUTHORITY_PERMANENT must be set before enforcing");
  if (!env.TRACKING_STORE) throw new Error("no store for the enforced mark");
  if (!(await env.TRACKING_STORE.get(ENFORCED_MARK))) await env.TRACKING_STORE.put(ENFORCED_MARK, new Date().toISOString());
}

// The portal's own unique indexes (one open offer, one live job per journey) mean the same thing.
const isLostClaim = (error: unknown) => /journey_claim_lost|UNIQUE constraint failed: (job_offers|driver_jobs)/.test(error instanceof Error ? error.message : String(error));

export async function claimJourney(env: AuthorityEnv, given: ClaimInput): Promise<ClaimResult> {
  const mode = await authorityMode(env);
  if (mode === "off") return { ok: true, mode, versions: {} };
  const db = env.DRIVER_DB;
  const linked = given.linked ?? [];
  let unclear = false; // A change was sent and no answer came back.
  try {
    if (!db) throw new Error("no driver database");
    if (mode === "enforce") await markEnforced(env);
    const input = { ...given, to: await identify(env, db, given.to, given.reference) };
    for (let attempt = 0; attempt < 3; attempt++) {
      const at = (input.now ?? new Date()).toISOString();
      const claimId = `clm_${crypto.randomUUID()}`;
      const statements: D1PreparedLike[] = [];
      const versions: Partial<Record<Leg, number>> = {};
      let done = 0;
      for (const leg of input.legs) {
        const { current, conflict } = await look(env, db, input, leg, at);
        const binding = mode === "enforce" || current.enforced;
        if (conflict && binding) return { ok: false, status: 409, error: conflict.message };
        const verdict = await input.decide(current, async (h) => sameHolder(await identify(env, db, h, input.reference), current));
        if (verdict === "done") {
          done++;
          versions[leg] = current.version;
          continue;
        }
        if (verdict && binding) return { ok: false, status: 409, error: verdict.message };
        statements.push(...claimStatements(db, input, current, claimId, at, binding, conflict?.code ?? verdict?.code ?? ""));
        versions[leg] = current.version + 1;
      }
      if (done === input.legs.length) return { ok: true, mode, done: true, versions };
      try {
        await db.batch(statements);
        return { ok: true, mode, versions };
      } catch (error) {
        if (isLostClaim(error)) continue; // Someone else moved it: look again and decide again.
        // No clear answer. It may have gone through, so look before saying it didn't.
        unclear = true;
        const leg = input.legs.find((l) => versions[l] !== undefined) ?? input.legs[0];
        const mine = await db.prepare("SELECT 1 AS yes FROM journey_claims WHERE claim_id = ? AND leg = ?").bind(claimId, leg).first();
        if (mine) return { ok: true, mode, versions };
        unclear = false;
        throw error;
      }
    }
    return { ok: false, status: 409, error: "This journey is being changed by someone else. Refresh and try again." };
  } catch (error) {
    console.error("journey authority", given.route, error instanceof Error ? error.name : "failed");
    if (unclear && (mode !== "record" || linked.length)) return { ok: false, status: 503, error: AUTHORITY_UNCLEAR, unclear: true };
    if (mode !== "record") return { ok: false, status: 503, error: AUTHORITY_DOWN };
    // Observation only never stops a job. Portal changes still have to be written.
    if (linked.length && db) await db.batch(linked);
    return { ok: true, mode, versions: {} };
  }
}

/** Gives a journey back when, and only when, this offer or job still holds it. For use inside a portal batch. */
export async function releaseStatements(env: AuthorityEnv, db: D1Like, input: { reference: string; leg: Leg; kind: "portal_offer" | "portal"; id: string; actor: string; route: string; at: string }): Promise<D1PreparedLike[]> {
  if ((await authorityMode(env)) === "off") return [];
  const claimId = `clm_${crypto.randomUUID()}`;
  return [
    db
      .prepare(
        `INSERT INTO journey_claims (claim_id, booking_reference, leg, ok, from_kind, from_id, from_state, to_kind, to_id, to_state, version, actor, route, created_at)
         SELECT ?, booking_reference, leg, 1, holder_kind, holder_id, state, 'none', '', 'open', version + 1, ?, ?, ? FROM journey_holders
         WHERE booking_reference = ? AND leg = ? AND holder_kind = ? AND holder_id = ?`,
      )
      .bind(claimId, input.actor, input.route, input.at, input.reference, input.leg, input.kind, input.id),
    db
      .prepare(
        `UPDATE journey_holders SET holder_kind = 'none', holder_id = '', holder_name = '', state = 'open', version = version + 1, claim_id = ?, details = '{}', updated_at = ?
         WHERE booking_reference = ? AND leg = ? AND holder_kind = ? AND holder_id = ?`,
      )
      .bind(claimId, input.at, input.reference, input.leg, input.kind, input.id),
  ];
}

// ---------- the copy on the job ----------

const PAY_RECORD = ["driverPayStatus", "driverPayPaidAt", "driverPayMethod", "driverPayProviderReference", "driverPayStatusUpdatedAt", "driverPayDriverProfileKey", "driverPayDriverName"] as const;
const ASSIGNED = [
  "assignedDriverName", "assignmentStatus", "assignedAt", "acceptedAt", "declinedAt", "assignedDriverMobile", "assignedDriverEmail",
  "assignedDriverCarMake", "assignedDriverCarModel", "assignedDriverCarColour", "assignedDriverReg", "assignedDriverProfileKey",
  "driverPayAmount", "driverPayAmountPence",
] as const;
/** Everything on a job that says who has it and what they're paid. */
export const ASSIGNMENT_FIELDS = [...ASSIGNED, ...PAY_RECORD] as const;

/** What the lock keeps to repair a job's copy. Whether and how a driver was paid stays in the payment records only. */
export function assignmentDetails(job: TrackingJobRecord): Record<string, unknown> {
  const from = job as unknown as Record<string, unknown>;
  return Object.fromEntries(ASSIGNED.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
}

/** Puts an out-of-date job back in step with the lock. True when it was changed. */
export function repairJob(job: TrackingJobRecord, holder: HolderRow): boolean {
  const copy = holderOfTracking(job);
  if (holder.kind === "driver") {
    if (job.assignmentVersion === holder.version && copy.state === holder.state) return false;
    if (!Object.keys(holder.details).length) return false; // Cleared after the trip.
  } else if (copy.kind === "none") return false;
  const target = job as unknown as Record<string, unknown>;
  const was = [job.assignedDriverProfileKey, job.assignedDriverEmail, job.assignedDriverName].join("|");
  for (const key of ASSIGNED) delete target[key];
  if (holder.kind === "driver") Object.assign(target, holder.details);
  // A payment record belongs to the driver it was made for.
  if (was !== [job.assignedDriverProfileKey, job.assignedDriverEmail, job.assignedDriverName].join("|")) {
    for (const key of PAY_RECORD) delete target[key];
    // The new driver's own agreed pay starts as it does when he is given the job, so it still shows as owed to him.
    if (holder.kind === "driver" && job.driverPayAmount) {
      const nowIso = new Date().toISOString();
      const pay = applyDriverPayAssignment(job, { amountInput: job.driverPayAmount, driverName: job.assignedDriverName ?? "", profileKey: job.assignedDriverProfileKey, nowIso });
      if (pay.ok) mutateDriverPayFields(job, job.journeyStatus === "completed" ? oweDriverPayOnCompletion(pay.record, { nowIso, cancelled: false }).job : pay.record);
    }
  }
  job.assignmentVersion = holder.version;
  return true;
}

/**
 * The owner's or driver's screen came from a copy. If that copy is out of date, the change is refused and the copy
 * corrected, so nobody acts on a driver who has changed since.
 */
export async function staleCopy(seen: Holder, current: HolderRow, is: IsHolder): Promise<Refusal | null> {
  const nobody = current.kind !== "driver";
  if (nobody ? seen.kind === "none" : seen.state === current.state && (await is(seen))) return null;
  const code = "changed_since_seen";
  if (current.kind === "none") return { code, message: "This journey has just been taken back from its driver. Refresh and check it again." };
  return { code, message: `This journey has just changed: ${current.name} ${current.state === "accepted" ? "has accepted it" : "has been asked to take it"}. Refresh and check it again.` };
}

/** The owner's email and dashboard routes may move a journey between email drivers, never away from the portal. */
export function portalHolds(current: Holder): Refusal | null {
  if (current.kind === "portal") return { code: "portal_has_job", message: `${current.name} already has this journey in the Driver Portal. Release them there first.` };
  if (current.kind === "portal_offer") return { code: "portal_offer_open", message: "This journey is on offer in the Driver Portal. Withdraw the offer first." };
  return null;
}

// ---------- the customer notice ----------

export type Notice = {
  reference: string;
  leg: Leg;
  /** The lock's version the driver was accepted at. A notice for an earlier one is never sent. */
  version?: number;
  /** For a Driver Portal job, which has no version on the booking: whose job it must be. */
  portalEmail?: string;
  /** The owner gave himself the job, so there is nothing to accept. */
  ownerIsDriver?: boolean;
};

/** For the message itself: the acceptance it belongs to, and whether it corrects another driver's. */
export type NoticeLock = { reference: string; leg: Leg; version: number; corrects: boolean };

/**
 * Sends the customer's driver details once per journey and driver, and only while that driver still has it. If another
 * driver's details may have gone since, it is sent again, so the customer is never left with the wrong driver.
 * `stillHeld` is asked again straight before each message leaves. A provider that gives no clear answer leaves the
 * notice "unknown": it is not sent again by itself. Both that and a refusal are in the owner's report.
 */
export async function noticeOnce<T extends { sent: boolean; reason?: string; refused?: boolean }>(
  env: AuthorityEnv,
  notice: Notice,
  send: (stillHeld: () => Promise<boolean>, lock: NoticeLock | null) => Promise<T>,
  tellOwner: (state: "unknown" | "refused" | "changed") => Promise<void> = async () => undefined,
): Promise<T | { sent: false; reason: "already_sent" | "changed" | "send_failed"; error?: string }> {
  const mode = await authorityMode(env);
  if (mode === "off") return send(async () => true, null);
  const db = env.DRIVER_DB;
  const at = new Date().toISOString();
  const claim = `ntc_${crypto.randomUUID()}`;
  let holder: HolderRow | null = null;
  let binding = mode !== "record";
  let claimed = false;
  let corrects = false;
  const current = async (): Promise<HolderRow | null> => {
    const row = await readHolder(db!, notice.reference, notice.leg);
    if (!row || (row.state !== "accepted" && !notice.ownerIsDriver)) return null;
    if (row.kind === "portal")
      return notice.portalEmail && (await db!.prepare("SELECT 1 AS yes FROM driver_jobs j JOIN drivers d ON d.id = j.driver_id WHERE j.id = ? AND lower(d.email) = ?").bind(row.id, notice.portalEmail.trim().toLowerCase()).first()) ? row : null;
    return (row.kind === "driver" || row.kind === "owner") && notice.version === row.version ? row : null;
  };
  try {
    if (!db) throw new Error("no driver database");
    holder = await current();
    // Guarded: a journey never claimed while enforced is only observed.
    if (mode === "guarded") binding = (await readHolder(db, notice.reference, notice.leg))?.enforced ?? false;
    if (!holder && binding) return { sent: false, reason: "changed" };
    if (holder) {
      await db
        .prepare(
          `INSERT INTO journey_notices (booking_reference, leg, holder_id, kind, version, claim_id, state, created_at, updated_at)
           SELECT ?, ?, ?, 'driver_details', ?, ?, 'claimed', ?, ? WHERE EXISTS (SELECT 1 FROM journey_holders WHERE booking_reference = ? AND leg = ? AND holder_id = ? AND version = ?)
           ON CONFLICT (booking_reference, leg, holder_id, kind) DO UPDATE SET state = 'claimed', reason = '', version = excluded.version, claim_id = excluded.claim_id, updated_at = excluded.updated_at
           WHERE journey_notices.state IN ('not_sent','refused') OR EXISTS (SELECT 1 FROM journey_notices o WHERE o.booking_reference = journey_notices.booking_reference
             AND o.leg = journey_notices.leg AND o.kind = journey_notices.kind AND o.holder_id <> journey_notices.holder_id AND o.version > journey_notices.version AND o.state NOT IN ('not_sent','refused'))`,
        )
        .bind(notice.reference, notice.leg, holder.id, holder.version, claim, at, at, notice.reference, notice.leg, holder.id, holder.version)
        .run();
      claimed = Boolean(await db.prepare("SELECT 1 AS yes FROM journey_notices WHERE claim_id = ?").bind(claim).first());
      corrects = Boolean(await db.prepare("SELECT 1 AS yes FROM journey_notices WHERE booking_reference = ? AND leg = ? AND holder_id <> ? AND version < ? AND state NOT IN ('not_sent','refused')").bind(notice.reference, notice.leg, holder.id, holder.version).first());
    }
  } catch (error) {
    console.error("journey notice claim", error instanceof Error ? error.name : "failed");
    // Without a claim a second copy, or the wrong driver, could go out.
    if (mode !== "record") return { sent: false, reason: "send_failed", error: "The notice could not be checked, so it was not sent" };
  }
  if (!claimed && binding) return { sent: false, reason: "already_sent" };
  const version = holder?.version;
  const stillHeld = async () => !binding || (await current().catch(() => null))?.version === version;
  const finish = async (state: "sent" | "queued" | "not_sent" | "refused" | "unknown", reason: string) => {
    // A change in the last instant can't be stopped, so it is never called a success: the owner is asked to check.
    const moved = state !== "not_sent" && !(await stillHeld()) ? " (driver changed while sending)" : "";
    if (claimed) {
      await db!.prepare("UPDATE journey_notices SET state = ?, reason = ?, updated_at = ? WHERE claim_id = ? AND state = 'claimed'").bind(state, `${reason}${moved}`, new Date().toISOString(), claim).run()
        .catch(() => undefined); // Left as "claimed", which the report shows as unknown.
    }
    if (binding && (moved || state === "unknown" || state === "refused")) await tellOwner(moved ? "changed" : (state as "unknown" | "refused")).catch(() => undefined);
  };
  let result: T;
  try {
    result = await send(stillHeld, binding && holder ? { reference: notice.reference, leg: notice.leg, version: holder.version, corrects } : null);
  } catch (error) {
    await finish("unknown", "no answer");
    throw error;
  }
  const reason = result.reason ?? "";
  if (reason === "queued") await finish("queued", reason); // The Email Centre has it, follows it up and sends it once.
  else if (result.sent || reason === "already_sent") await finish("sent", reason);
  else if (reason === "send_failed") await finish(result.refused ? "refused" : "unknown", reason);
  else await finish("not_sent", reason);
  return result;
}

// ---------- report and retention ----------

/** For the owner: how the lock is doing. Journeys by reference only, no customer or driver details. */
export async function authorityReport(env: AuthorityEnv): Promise<Record<string, unknown>> {
  const mode = await authorityMode(env);
  if (mode === "off" || !env.DRIVER_DB) return { mode, conflicts: [], discrepancies: [], notices: [] };
  const all = async (sql: string, ...values: unknown[]) => (await env.DRIVER_DB!.prepare(sql).bind(...values).all()).results ?? [];
  return {
    mode,
    // Given to two drivers right now.
    conflicts: await all(
      `SELECT h.booking_reference AS reference, h.leg AS leg FROM journey_holders h WHERE h.holder_kind IN ('driver','owner') AND (
         EXISTS (SELECT 1 FROM driver_jobs j WHERE j.booking_reference = h.booking_reference AND j.leg = h.leg AND j.status IN ('confirmed','on_the_way','arrived'))
         OR EXISTS (SELECT 1 FROM job_offers o WHERE o.booking_reference = h.booking_reference AND o.leg = h.leg AND o.status = 'open' AND o.expires_at > ?)) LIMIT 50`,
      new Date().toISOString(),
    ),
    discrepancies: await all("SELECT booking_reference AS reference, leg, route, discrepancy, created_at AS at FROM journey_claims WHERE discrepancy <> '' ORDER BY created_at DESC LIMIT 50"),
    notices: await all("SELECT booking_reference AS reference, leg, CASE state WHEN 'claimed' THEN 'unknown' ELSE state END AS state, reason, updated_at AS at FROM journey_notices WHERE state IN ('unknown','claimed','refused') OR reason LIKE '%driver changed%' ORDER BY updated_at DESC LIMIT 50"),
  };
}

/** Before a held message leaves: is it still about the acceptance it was written for? Throws when that can't be read. */
export async function noticeStillCurrent(env: AuthorityEnv, lock: { reference: string; leg: Leg; version: number }): Promise<boolean> {
  const mode = await authorityMode(env);
  if (!env.DRIVER_DB) throw new Error("driver database not available");
  const row = await readHolder(env.DRIVER_DB, lock.reference, lock.leg);
  if (row?.version === lock.version) return true;
  if (mode !== "off")
    await env.DRIVER_DB.prepare("UPDATE journey_notices SET state = 'not_sent', reason = 'superseded', updated_at = ? WHERE booking_reference = ? AND leg = ? AND version = ? AND state = 'queued'")
      .bind(new Date().toISOString(), lock.reference, lock.leg, lock.version).run();
  return false;
}
