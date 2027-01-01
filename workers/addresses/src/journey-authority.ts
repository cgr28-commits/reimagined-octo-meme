/**
 * Who has a journey (#1411). One row per booking and leg in the driver database decides it; the job and booking
 * records are copies. Every route that gives out or takes back a journey claims it here first.
 *
 * JOURNEY_AUTHORITY
 *   unset / "off"  nothing here runs and the tables aren't needed. Once it has been on, go back to "record",
 *                  not "off": email assignments made while it is off are not seen here.
 *   "record"       claims are written and differences noted, but nothing is refused. The exception is a journey
 *                  claimed while enforced: it is still honoured, so switching back can't give it away.
 *   "enforce"      a claim that loses is refused. If the database can't be read or written, nobody can be assigned or
 *                  accept (owner decision, 1 Jan 2027).
 */
import type { D1Like, D1PreparedLike } from "./driver-accounts";
import type { TrackingJobRecord } from "../shared/tracking";
import { jobAssignmentStatus } from "../shared/tracking";

export type Leg = "outbound" | "return";
export type HolderKind = "none" | "owner" | "driver" | "portal_offer" | "portal";
export type Holder = { kind: HolderKind; id: string; name: string; state: "open" | "offered" | "accepted" };
export type HolderRow = Holder & { leg: Leg; version: number; claimId: string; enforced: boolean; details: Record<string, unknown> };
export type AuthorityMode = "off" | "record" | "enforce";
export type AuthorityEnv = { DRIVER_DB?: D1Like; JOURNEY_AUTHORITY?: string };

export const NOBODY: Holder = { kind: "none", id: "", name: "", state: "open" };
export const AUTHORITY_DOWN = "Jobs can't be assigned or accepted just now. Nothing has been changed. Please try again in a few minutes.";

export function authorityMode(env: AuthorityEnv): AuthorityMode {
  const value = env.JOURNEY_AUTHORITY?.trim().toLowerCase();
  return value === "enforce" || value === "record" ? value : "off";
}

/** The booking reference a journey is known by on every route. */
export const journeyReference = (job: Pick<TrackingJobRecord, "paymentReference" | "token">): string =>
  job.paymentReference?.trim() || `track-${job.token}`;
export const journeyLeg = (job: Pick<TrackingJobRecord, "journeyLeg">): Leg => (job.journeyLeg === "return" ? "return" : "outbound");

/** One stable ID for a driver assigned outside the portal. */
export function driverHolderId(d: { profileKey?: string | null; email?: string | null; name?: string | null }): string {
  // Email first: a saved profile can be linked later, when the driver accepts, and it is still the same driver.
  return (d.email?.trim() || d.profileKey?.trim() || d.name?.trim() || "").toLowerCase();
}

/** Who the job record says has it. */
export function holderOfTracking(job: TrackingJobRecord): Holder {
  const status = jobAssignmentStatus(job);
  if (status !== "pending" && status !== "accepted") return NOBODY;
  const id = driverHolderId({ profileKey: job.assignedDriverProfileKey, email: job.assignedDriverEmail, name: job.assignedDriverName });
  return { kind: "driver", id, name: job.assignedDriverName?.trim() || "Another driver", state: status === "accepted" ? "accepted" : "offered" };
}

export function holderOfBookingJob(job: {
  driverAssignmentStatus?: string; driverAccountId?: string; driverProfileKey?: string; driverEmail?: string; driverFirstName?: string;
}): Holder {
  const status = job.driverAssignmentStatus;
  // A portal driver is known from the portal's own tables.
  if ((status !== "pending" && status !== "accepted") || job.driverAccountId?.trim()) return NOBODY;
  const id = driverHolderId({ profileKey: job.driverProfileKey, email: job.driverEmail, name: job.driverFirstName });
  return { kind: "driver", id, name: job.driverFirstName?.trim() || "Another driver", state: status === "accepted" ? "accepted" : "offered" };
}

export const sameHolder = (a: Holder, b: Holder) => a.kind === b.kind && a.id === b.id;
const sameView = (a: Holder, b: Holder) => sameHolder(a, b) && a.state === b.state;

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
  decide: (current: HolderRow) => string | null;
  /** Who today's job and booking records say has it. Used once, the first time a journey is seen. */
  recorded: (leg: Leg) => Promise<Holder>;
  /** Portal changes that must succeed or fail with the claim. */
  linked?: D1PreparedLike[];
  /** The linked change must have left this behind, or the claim fails with it. One placeholder. */
  proof?: { sql: string; id: string };
  now?: Date;
};
export type ClaimResult =
  | { ok: true; mode: AuthorityMode; done?: boolean; versions: Partial<Record<Leg, number>> }
  | { ok: false; status: 409 | 503; error: string; current?: HolderRow };

/** The statements that move one leg. The last fails the whole batch unless the first one won. Portal changes cover one leg. */
function claimStatements(db: D1Like, input: ClaimInput, current: HolderRow, claimId: string, at: string, enforced: boolean, discrepancy: string): D1PreparedLike[] {
  const { to } = input;
  const next = current.version + 1;
  const details = typeof input.details === "function" ? input.details(current) : input.details ?? {};
  return [
    db
      .prepare(
        `UPDATE journey_holders SET holder_kind = ?, holder_id = ?, holder_name = ?, state = ?, version = ?, claim_id = ?, enforced = ?, details = ?, updated_at = ?
         WHERE booking_reference = ? AND leg = ? AND version = ?`,
      )
      .bind(to.kind, to.id, to.name, to.state, next, claimId, enforced ? 1 : 0, JSON.stringify(details), at, input.reference, current.leg, current.version),
    ...(input.linked ?? []),
    db
      .prepare(
        `INSERT INTO journey_claims (claim_id, booking_reference, leg, ok, from_kind, from_id, from_state, to_kind, to_id, to_state, version, actor, route, discrepancy, created_at)
         SELECT ?, ?, ?, EXISTS (SELECT 1 FROM journey_holders WHERE booking_reference = ? AND leg = ? AND claim_id = ?)${input.proof ? ` AND EXISTS (${input.proof.sql})` : ""}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`,
      )
      .bind(claimId, input.reference, current.leg, input.reference, current.leg, claimId, ...(input.proof ? [input.proof.id] : []), current.kind, current.id, current.state, to.kind, to.id, to.state, next, input.actor, input.route, discrepancy, at),
  ];
}

/** The first time a journey is seen, its row is made from today's records. Two that disagree are never guessed between. */
async function firstRow(db: D1Like, input: ClaimInput, leg: Leg, at: string, enforcing: boolean): Promise<HolderRow | string> {
  const [portal, recorded] = [await portalHolder(db, input.reference, leg, at), await input.recorded(leg)];
  const conflict = portal.kind !== "none" && recorded.kind !== "none";
  if (conflict && enforcing)
    return `This journey is recorded for two drivers: ${recorded.name} by email, and ${portal.name || "an offer"} in the Driver Portal. Release it in the Driver Portal first.`;
  const first = portal.kind !== "none" ? portal : recorded;
  await db
    .prepare(
      `INSERT INTO journey_holders (booking_reference, leg, holder_kind, holder_id, holder_name, state, version, claim_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'first', ?) ON CONFLICT (booking_reference, leg) DO NOTHING`,
    )
    .bind(input.reference, leg, first.kind, first.id, first.name, first.state, at)
    .run();
  const row = await readHolder(db, input.reference, leg);
  if (!row) throw new Error("journey row missing");
  return row;
}

// The portal's own unique indexes (one open offer, one live job per journey) mean the same thing.
const isLostClaim = (error: unknown) => /journey_claim_lost|UNIQUE constraint failed: (job_offers|driver_jobs)/.test(error instanceof Error ? error.message : String(error));

export async function claimJourney(env: AuthorityEnv, input: ClaimInput): Promise<ClaimResult> {
  const mode = authorityMode(env);
  if (mode === "off") return { ok: true, mode, versions: {} };
  const db = env.DRIVER_DB;
  const linked = input.linked ?? [];
  try {
    if (!db) throw new Error("no driver database");
    for (let attempt = 0; attempt < 3; attempt++) {
      const at = (input.now ?? new Date()).toISOString();
      const claimId = `clm_${crypto.randomUUID()}`;
      const statements: D1PreparedLike[] = [];
      const versions: Partial<Record<Leg, number>> = {};
      let done = 0;
      for (const leg of input.legs) {
        const current = (await readHolder(db, input.reference, leg)) ?? (await firstRow(db, input, leg, at, mode === "enforce"));
        if (typeof current === "string") return { ok: false, status: 409, error: current };
        // The portal's own tables are in the same database, so they settle what the portal holds: an offer that ran out or
        // a released job holds nothing, and a live job counts even if it was given out while the lock was off.
        const portal = await portalHolder(db, input.reference, leg, at);
        const inPortal = current.kind === "portal" || current.kind === "portal_offer";
        const seen: HolderRow = portal.kind !== "none" ? { ...current, ...portal } : inPortal ? { ...current, ...NOBODY } : current;
        const verdict = input.decide(seen);
        if (verdict === "done") {
          done++;
          versions[leg] = current.version;
          continue;
        }
        // A journey claimed while enforced is honoured in "record" mode too.
        if (verdict && (mode === "enforce" || current.enforced)) return { ok: false, status: 409, error: verdict, current };
        statements.push(...claimStatements(db, input, current, claimId, at, mode === "enforce" || current.enforced, verdict ?? ""));
        versions[leg] = current.version + 1;
      }
      if (done === input.legs.length) return { ok: true, mode, done: true, versions };
      try {
        await db.batch(statements);
        return { ok: true, mode, versions };
      } catch (error) {
        if (isLostClaim(error)) continue; // Someone else moved it: look again and decide again.
        // No clear answer. It may have gone through, so look before saying it didn't.
        const after = await readHolder(db, input.reference, input.legs[0]);
        if (after?.claimId === claimId) return { ok: true, mode, versions };
        throw error;
      }
    }
    return { ok: false, status: 409, error: "This journey is being changed by someone else. Refresh and try again." };
  } catch (error) {
    console.error("journey authority", input.route, error instanceof Error ? error.message : "failed");
    // "record" never stops a job. Portal changes still have to be written.
    if (mode === "record") {
      if (linked.length && db) await db.batch(linked);
      return { ok: true, mode, versions: {} };
    }
    return { ok: false, status: 503, error: AUTHORITY_DOWN };
  }
}

/** Gives a journey back when, and only when, this offer or job still holds it. For use inside a portal batch. */
export function releaseStatements(env: AuthorityEnv, db: D1Like, input: { reference: string; leg: Leg; kind: "portal_offer" | "portal"; id: string; actor: string; route: string; at: string }): D1PreparedLike[] {
  if (authorityMode(env) === "off") return [];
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

/** Everything on a job that says who has it and what they're paid. */
export const ASSIGNMENT_FIELDS = [
  "assignedDriverName", "assignmentStatus", "assignedAt", "acceptedAt", "declinedAt", "assignedDriverMobile", "assignedDriverEmail",
  "assignedDriverCarMake", "assignedDriverCarModel", "assignedDriverCarColour", "assignedDriverReg", "assignedDriverProfileKey",
  "driverPayAmount", "driverPayAmountPence", "driverPayStatus", "driverPayPaidAt", "driverPayMethod", "driverPayProviderReference",
  "driverPayStatusUpdatedAt", "driverPayDriverProfileKey", "driverPayDriverName",
] as const;

export function assignmentDetails(job: TrackingJobRecord): Record<string, unknown> {
  const from = job as unknown as Record<string, unknown>;
  return Object.fromEntries(ASSIGNMENT_FIELDS.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
}

/** Puts an out-of-date job back in step with the authority. True when it was changed. */
export function repairJob(job: TrackingJobRecord, holder: HolderRow): boolean {
  if (sameView(holderOfTracking(job), holder.kind === "driver" ? holder : NOBODY)) return false;
  const target = job as unknown as Record<string, unknown>;
  for (const key of ASSIGNMENT_FIELDS) delete target[key];
  if (holder.kind === "driver") Object.assign(target, holder.details);
  job.assignmentVersion = holder.version;
  return true;
}

/**
 * The owner's or driver's screen came from a copy. If that copy is out of date, the change is refused and the copy
 * corrected, so nobody acts on a driver who has changed since.
 */
export function staleCopy(seen: Holder, current: HolderRow): string | null {
  const known = current.kind === "driver" || current.kind === "none" ? current : NOBODY;
  if (current.claimId === "first" || sameView(seen, known)) return null;
  if (current.kind === "none") return "This journey has just been taken back from its driver. Refresh and check it again.";
  return `This journey has just changed: ${current.name} ${current.state === "accepted" ? "has accepted it" : "has been asked to take it"}. Refresh and check it again.`;
}

/** The owner's email and dashboard routes may move a journey between email drivers, never away from the portal. */
export function portalHolds(current: Holder): string | null {
  if (current.kind === "portal") return `${current.name} already has this journey in the Driver Portal. Release them there first.`;
  if (current.kind === "portal_offer") return "This journey is on offer in the Driver Portal. Withdraw the offer first.";
  return null;
}

// ---------- the customer notice ----------

/**
 * Sends the customer's driver details at most once per journey and driver. Without a clear answer the notice is
 * "unknown": it is not sent again by itself, and shows in the owner's report.
 */
export async function noticeOnce<T extends { sent: boolean; reason?: string }>(
  env: AuthorityEnv,
  notice: { reference: string; leg: Leg; holderId: string },
  send: () => Promise<T>,
): Promise<T | { sent: false; reason: "already_sent" | "send_failed"; error?: string }> {
  const mode = authorityMode(env);
  const db = env.DRIVER_DB;
  if (mode === "off" || !db) return send();
  const key = [notice.reference, notice.leg, notice.holderId, "driver_details"];
  const where = "WHERE booking_reference = ? AND leg = ? AND holder_id = ? AND kind = ?";
  const claim = crypto.randomUUID();
  const at = new Date().toISOString();
  let claimed = false;
  try {
    await db
      .prepare(`INSERT INTO journey_notices (booking_reference, leg, holder_id, kind, state, reason, created_at, updated_at) VALUES (?, ?, ?, ?, 'claimed', ?, ?, ?)
                ON CONFLICT (booking_reference, leg, holder_id, kind) DO UPDATE SET state = 'claimed', reason = excluded.reason, updated_at = excluded.updated_at WHERE journey_notices.state = 'not_sent'`)
      .bind(...key, claim, at, at)
      .run();
    claimed = (await db.prepare(`SELECT reason FROM journey_notices ${where} AND state = 'claimed'`).bind(...key).first<{ reason: string }>())?.reason === claim;
  } catch (error) {
    console.error("journey notice claim", error instanceof Error ? error.message : "failed");
    // Without a claim a second copy could go out, so "enforce" doesn't send.
    if (mode === "enforce") return { sent: false, reason: "send_failed", error: "The notice could not be recorded, so it was not sent" };
    return send();
  }
  if (!claimed && mode === "enforce") return { sent: false, reason: "already_sent" };
  const finish = (state: string, reason: string) =>
    db.prepare(`UPDATE journey_notices SET state = ?, reason = ?, updated_at = ? ${where}`).bind(state, reason, new Date().toISOString(), ...key).run()
      .catch(() => undefined); // Left as "claimed", which is treated as unknown.
  try {
    const result = await send();
    const reason = result.reason ?? "";
    if (result.sent || reason === "queued" || reason === "already_sent") await finish("sent", reason);
    else await finish(reason === "send_failed" ? "unknown" : "not_sent", reason);
    return result;
  } catch (error) {
    await finish("unknown", "no answer");
    throw error;
  }
}

/** For the owner: how the lock is doing. Journeys by reference only, no customer or driver details. */
export async function authorityReport(env: AuthorityEnv): Promise<Record<string, unknown>> {
  const mode = authorityMode(env);
  if (mode === "off" || !env.DRIVER_DB) return { mode, discrepancies: [], notices: [] };
  const db = env.DRIVER_DB;
  const discrepancies = await db.prepare("SELECT booking_reference AS reference, leg, route, discrepancy, created_at AS at FROM journey_claims WHERE discrepancy <> '' ORDER BY created_at DESC LIMIT 50").all();
  const notices = await db.prepare("SELECT booking_reference AS reference, leg, state, reason, updated_at AS at FROM journey_notices WHERE state IN ('unknown','claimed') ORDER BY updated_at DESC LIMIT 50").all();
  return { mode, discrepancies: discrepancies.results ?? [], notices: (notices.results ?? []).map((n) => (n.state === "claimed" ? { ...n, reason: "" } : n)) };
}
