/**
 * Smart Journey (Stage 1b): the owner's manual journeys, movement choices and saved
 * opportunities — validation, recurring dates and reassessment. Pure (no storage, no network).
 *
 * Owner-only planning records. Nothing here creates a booking, takes a payment, sends a
 * message, changes a price or changes customer availability.
 */

import { getServedAirport, type ServedAirportCode } from "./served-airports";
import { type SjPlace } from "./smart-journey-core";
import type { SjCommitment, SjDiary, SjMovementChoice } from "./smart-journey-diary";
import type { SjEnquiry, SjEnquiryType, SjMatch, SjMatchResult } from "./smart-journey-match";

// ── Manual journeys ─────────────────────────────────────────────────────────────────────────

/**
 * external_booking  OTS, telephone, cash or other work outside the website: a passenger is aboard.
 * repositioning     an empty drive the owner plans.
 * personal          the owner using the car (never makes nearby drives offerable).
 * school_run        occupied; never makes nearby drives offerable.
 * planned_empty     an empty drive the owner explicitly makes available for Smart Journey.
 */
export type SjManualKind = "external_booking" | "repositioning" | "personal" | "school_run" | "planned_empty";
export const SJ_MANUAL_KINDS: readonly SjManualKind[] = ["external_booking", "repositioning", "personal", "school_run", "planned_empty"];
export type SjExternalSource = "ots" | "telephone" | "cash" | "other";

export type SjStoredPlace = { label: string; lat: number; lng: number; airportCode?: ServedAirportCode | null };

export type SjManualJourney = {
  id: string;
  kind: SjManualKind;
  label: string;
  note?: string;
  externalSource?: SjExternalSource;
  /** First (or only) date, London. */
  date: string;
  time: string;
  from: SjStoredPlace;
  to: SjStoredPlace;
  vehicle?: string | null;
  /** Set when one end is an airport. */
  airportRole?: "collection" | "dropoff" | null;
  /** false = not confirmed yet (e.g. an OTS job still being arranged): drives near it are provisional. */
  confirmed: boolean;
  /**
   * When the car is free again (HH:MM, London). Earlier than the start time means the next day.
   * Required for personal commitments; optional for the others (the drive time is used without it).
   */
  endTime?: string | null;
  /** Weekly on these days (0 = Sunday … 6 = Saturday) until `until`, skipping `skipDates`. */
  recurrence?: { weekdays: number[]; until: string; skipDates: string[] } | null;
  createdAt: string;
  updatedAt: string;
};

export const SJ_MAX_MANUAL_JOURNEYS = 500;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function ymdDiffDays(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

export function addDays(ymd: string, days: number): string {
  const d = new Date(Date.parse(`${ymd}T12:00:00Z`) + days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/** A place from the owner's form: label + map position, or just a served airport code. */
export function normalizeStoredPlace(raw: unknown): SjStoredPlace | null {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const code = str(r.airportCode, 3).toUpperCase() as ServedAirportCode;
  const airport = code ? getServedAirport(code) : null;
  if (airport) return { label: str(r.label, 160) || airport.label, lat: airport.lat, lng: airport.lng, airportCode: airport.code as ServedAirportCode };
  const lat = Number(r.lat);
  const lng = Number(r.lng);
  const label = str(r.label, 160);
  // Ireland and Great Britain only.
  if (!label || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < 49.5 || lat > 61 || lng < -11 || lng > 2) return null;
  return { label, lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

export function placeOf(p: SjStoredPlace): SjPlace {
  return { label: p.label, point: { lat: p.lat, lng: p.lng }, airportCode: p.airportCode ?? null };
}

/**
 * Validates an owner's manual journey. `existing` keeps id and createdAt on an edit.
 * Returns plain-English errors for the owner's form.
 */
export function normalizeManualJourney(
  raw: unknown,
  ctx: { now: Date; id: string; existing?: SjManualJourney | null },
): { ok: true; journey: SjManualJourney } | { ok: false; errors: string[] } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];
  const kind = r.kind as SjManualKind;
  if (!SJ_MANUAL_KINDS.includes(kind)) errors.push("Choose the type of journey.");
  const date = str(r.date, 10);
  const time = str(r.time, 5);
  if (!YMD.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) errors.push("Enter a valid date.");
  if (!HM.test(time)) errors.push("Enter a valid time (HH:MM).");
  const from = normalizeStoredPlace(r.from);
  const to = normalizeStoredPlace(r.to);
  if (!from) errors.push("Choose the start from the address search.");
  if (!to) errors.push("Choose the destination from the address search.");
  const label = str(r.label, 120) || (kind === "school_run" ? "School run" : kind === "personal" ? "Personal" : "");
  if (!label) errors.push("Add a short label.");
  const note = str(r.note, 500);
  const externalSource = (["ots", "telephone", "cash", "other"] as const).includes(r.externalSource as SjExternalSource)
    ? (r.externalSource as SjExternalSource)
    : undefined;
  if (kind === "external_booking" && !externalSource) errors.push("Say where the booking came from (OTS, telephone, cash or other).");
  let airportRole: SjManualJourney["airportRole"] = null;
  if (from?.airportCode && !to?.airportCode) airportRole = "collection";
  else if (to?.airportCode && !from?.airportCode) airportRole = "dropoff";
  let recurrence: SjManualJourney["recurrence"] = null;
  if (r.recurrence && typeof r.recurrence === "object") {
    const rr = r.recurrence as Record<string, unknown>;
    const weekdays = [...new Set((Array.isArray(rr.weekdays) ? rr.weekdays : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    const until = str(rr.until, 10);
    const skipDates = [...new Set((Array.isArray(rr.skipDates) ? rr.skipDates : []).map((d) => str(d, 10)).filter((d) => YMD.test(d)))].sort().slice(0, 200);
    if (!weekdays.length) errors.push("Choose the days it repeats on.");
    if (!YMD.test(until) || (YMD.test(date) && ymdDiffDays(date, until) < 0)) errors.push("The repeat end date must be on or after the first date.");
    else if (YMD.test(date) && ymdDiffDays(date, until) > 366) errors.push("Repeats can run for up to a year; add a new one after that.");
    recurrence = { weekdays, until, skipDates };
  }
  const endTime = str(r.endTime, 5);
  if (endTime && !HM.test(endTime)) errors.push("Enter a valid end time (HH:MM).");
  else if (endTime && endTime === time) errors.push("The end time must be different from the start time.");
  if (kind === "personal" && !endTime) errors.push("Add the time you'll be free again.");
  // Only bookings can be unconfirmed; the owner's own drives are what he says they are.
  const confirmed = kind === "external_booking" ? r.confirmed !== false : true;
  if (errors.length) return { ok: false, errors };
  const nowIso = ctx.now.toISOString();
  return {
    ok: true,
    journey: {
      id: ctx.existing?.id ?? ctx.id,
      kind,
      label,
      ...(note ? { note } : {}),
      ...(externalSource && kind === "external_booking" ? { externalSource } : {}),
      date,
      time,
      from: from!,
      to: to!,
      vehicle: str(r.vehicle, 80) || null,
      airportRole,
      confirmed,
      endTime: endTime || null,
      recurrence,
      createdAt: ctx.existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    },
  };
}

/** Commitment id for one occurrence: stable across edits, so choices and opportunities keep pointing at it. */
export function manualOccurrenceId(journey: SjManualJourney, date: string): string {
  return journey.recurrence ? `manual:${journey.id}@${date}` : `manual:${journey.id}`;
}

/** Every occurrence of the owner's manual journeys between two dates, as diary commitments. */
/** Minutes from start to end; an end earlier than the start is the next day. */
export function heldMinutes(start: string, end: string): number {
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const d = toMin(end) - toMin(start);
  return d > 0 ? d : d + 24 * 60;
}

export function expandManualJourneys(journeys: SjManualJourney[], fromYmd: string, toYmd: string): SjCommitment[] {
  const out: SjCommitment[] = [];
  for (const j of journeys) {
    const dates: string[] = [];
    if (!j.recurrence) {
      if (j.date >= fromYmd && j.date <= toYmd) dates.push(j.date);
    } else {
      const start = j.date > fromYmd ? j.date : fromYmd;
      const end = j.recurrence.until < toYmd ? j.recurrence.until : toYmd;
      for (let d = start; d <= end; d = addDays(d, 1)) {
        const weekday = new Date(`${d}T12:00:00Z`).getUTCDay();
        if (j.recurrence.weekdays.includes(weekday) && !j.recurrence.skipDates.includes(d)) dates.push(d);
      }
    }
    for (const date of dates) {
      const airportCode = (j.airportRole === "collection" ? j.from.airportCode : j.airportRole === "dropoff" ? j.to.airportCode : null) ?? null;
      out.push({
        id: manualOccurrenceId(j, date),
        kind: j.kind,
        label: j.label,
        date,
        time: j.time,
        from: placeOf(j.from),
        to: placeOf(j.to),
        airport: airportCode && j.airportRole ? { code: airportCode, role: j.airportRole } : null,
        status: j.confirmed ? "confirmed" : "tentative",
        assignment: { status: "owner" },
        ...(j.endTime ? { durationMinutes: heldMinutes(j.time, j.endTime) } : {}),
      });
    }
  }
  return out;
}

// ── Movement choices ────────────────────────────────────────────────────────────────────────

export type SjStoredChoice = SjMovementChoice & { setAt: string };

/** Validates an owner's movement choice for the gap `${afterId}>${beforeId}`. */
export function normalizeMovementChoice(raw: unknown, now: Date): { ok: true; key: string; choice: SjStoredChoice } | { ok: false; errors: string[] } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const afterId = str(r.afterId, 200) || "start";
  const beforeId = str(r.beforeId, 200) || "end";
  if (afterId === "start" && beforeId === "end") return { ok: false, errors: ["Say which gap this is for."] };
  if (/[>\s]/.test(afterId) || /[>\s]/.test(beforeId)) return { ok: false, errors: ["Unknown journey."] };
  const choice = r.choice;
  const setAt = now.toISOString();
  if (choice === "return_home" || choice === "stay" || choice === "direct") {
    return { ok: true, key: `${afterId}>${beforeId}`, choice: { choice, setAt } };
  }
  if (choice === "reposition") {
    const place = normalizeStoredPlace(r.place);
    if (!place) return { ok: false, errors: ["Choose where the car repositions to."] };
    return { ok: true, key: `${afterId}>${beforeId}`, choice: { choice: "reposition", place: placeOf(place), setAt } };
  }
  return { ok: false, errors: ["Choose return home, remain at the destination, continue directly or reposition."] };
}

// ── Saved opportunities ─────────────────────────────────────────────────────────────────────

/** What a commitment looked like when an opportunity was saved: a change means it must be re-checked. */
export function commitmentFingerprint(c: SjCommitment): string {
  const p = (x: SjPlace) => (x.point ? `${x.point.lat.toFixed(4)},${x.point.lng.toFixed(4)}` : x.label);
  return [c.date, c.time, p(c.from), p(c.to), c.status, c.assignment?.status ?? "owner", c.airport?.role ?? "", c.kind, ...(c.durationMinutes ? [`held${c.durationMinutes}`] : [])].join("|");
}

export type SjOpportunityAssessment = {
  rating: SjMatch["rating"];
  pickupMs: number | null;
  extraMiles: number | null;
  extraDrivingMinutes: number | null;
  spareMinutes: number | null;
  provisional: boolean;
  routesVerified: boolean;
  reasons: string[];
  /** The commitments the empty drive depends on (before it, after it, and the next one via home). */
  sources: { id: string; fingerprint: string }[];
  assessedAt: string;
};

export type SjSavedOpportunity = {
  id: string;
  label?: string;
  note?: string;
  enquiry: { from: SjStoredPlace; to: SjStoredPlace; date: string; time: string; type: SjEnquiryType };
  status: "saved" | "archived";
  archivedReason?: "date_passed" | "owner";
  archivedAt?: string;
  savedAt: string;
  /** As assessed when saved. */
  assessment: SjOpportunityAssessment | null;
};

export const SJ_MAX_OPPORTUNITIES = 1000;

export function normalizeEnquiry(raw: unknown): { ok: true; enquiry: SjSavedOpportunity["enquiry"]; label?: string; note?: string } | { ok: false; errors: string[] } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];
  const from = normalizeStoredPlace(r.from);
  const to = normalizeStoredPlace(r.to);
  const date = str(r.date, 10);
  const time = str(r.time, 5);
  const type = (["standard", "airport_collection", "airport_dropoff"] as const).includes(r.type as SjEnquiryType) ? (r.type as SjEnquiryType) : null;
  if (!from || !to) errors.push("Choose the pickup and drop-off from the address search.");
  if (!YMD.test(date)) errors.push("Enter a valid date.");
  if (!HM.test(time)) errors.push("Enter a valid time (HH:MM).");
  if (!type) errors.push("Choose standard, airport collection or airport drop-off.");
  if (type === "airport_collection" && !from?.airportCode) errors.push("An airport collection starts at an airport.");
  if (type === "airport_dropoff" && !to?.airportCode) errors.push("An airport drop-off ends at an airport.");
  if (errors.length) return { ok: false, errors };
  const label = str(r.label, 120);
  const note = str(r.note, 500);
  return { ok: true, enquiry: { from: from!, to: to!, date, time, type: type! }, ...(label ? { label } : {}), ...(note ? { note } : {}) };
}

export function enquiryOf(e: SjSavedOpportunity["enquiry"], label?: string): SjEnquiry {
  return { label, from: placeOf(e.from), to: placeOf(e.to), date: e.date, time: e.time, type: e.type };
}

/** The commitments a match's empty drive depends on, with their current fingerprints. */
export function sourcesOf(match: SjMatch, diary: SjDiary): SjOpportunityAssessment["sources"] {
  const m = diary.movements.find((x) => x.id === match.movementId);
  if (!m) return [];
  const ids = [...new Set([m.prevId, m.nextId, m.followedById].filter((x): x is string => Boolean(x)))];
  const byId = new Map<string, SjCommitment>();
  for (const s of diary.segments) if (s.type === "commitment") byId.set(s.commitment.id, s.commitment);
  return ids.flatMap((id) => (byId.get(id) ? [{ id, fingerprint: commitmentFingerprint(byId.get(id)!) }] : []));
}

/** The best recommended match, or null. */
export function bestMatch(result: SjMatchResult): SjMatch | null {
  return result.matches.find((m) => m.rating !== "no_fit") ?? null;
}

export function assessmentOf(result: SjMatchResult, diary: SjDiary, now: Date): SjOpportunityAssessment | null {
  const best = bestMatch(result);
  if (!best) return null;
  return {
    rating: best.rating,
    pickupMs: best.pickupMs,
    extraMiles: best.extraMiles,
    extraDrivingMinutes: best.extraDrivingMinutes,
    spareMinutes: best.spareMinutes,
    provisional: best.provisional,
    routesVerified: best.routesVerified,
    reasons: best.reasons,
    sources: sourcesOf(best, diary),
    assessedAt: now.toISOString(),
  };
}

/**
 * valid           nothing it depends on has changed, and it still fits.
 * changed         something it depends on was cancelled, rescheduled or reassigned, or the fit
 *                 changed; it was re-checked and still fits — the new figures replace the old ones.
 * no_longer_valid it no longer fits. It must not be shown as a match.
 * archived        archived (date passed or by the owner).
 */
export type SjOpportunityState = "valid" | "changed" | "no_longer_valid" | "archived";

export type SjReassessment = {
  state: SjOpportunityState;
  /** Why it changed, in plain English. */
  changes: string[];
  /** The current assessment (null when nothing fits now). */
  current: SjOpportunityAssessment | null;
};

/**
 * Re-checks a saved opportunity against the diary as it is now. A source booking that has been
 * cancelled, rescheduled or reassigned is reported, and the opportunity is only shown as a match
 * again if it still fits after that change.
 */
export function reassessOpportunity(input: {
  opportunity: SjSavedOpportunity;
  diary: SjDiary;
  result: SjMatchResult;
  now: Date;
}): SjReassessment {
  const { opportunity: o, diary, result, now } = input;
  if (o.status === "archived") return { state: "archived", changes: [], current: null };
  const changes: string[] = [];
  const onChain = new Map<string, SjCommitment>();
  for (const s of diary.segments) if (s.type === "commitment") onChain.set(s.commitment.id, s.commitment);
  const elsewhere = new Set(diary.otherDrivers.map((c) => c.id));
  for (const src of o.assessment?.sources ?? []) {
    const cur = onChain.get(src.id);
    if (!cur) {
      const moved = diary.otherDrivers.find((c) => c.id === src.id);
      changes.push(elsewhere.has(src.id) ? `${moved?.label?.trim() || src.id} has been reassigned to another driver` : `${src.id} has been cancelled or removed`);
      continue;
    }
    if (commitmentFingerprint(cur) !== src.fingerprint) {
      const [d0, t0] = src.fingerprint.split("|");
      if (d0 !== cur.date || t0 !== cur.time) changes.push(`${cur.label?.trim() || src.id} has been rescheduled (now ${cur.date} ${cur.time})`);
      else changes.push(`${src.id} has changed (route, confirmation or driver)`);
    }
  }
  const current = assessmentOf(result, diary, now);
  if (!current) {
    if (result.enquiryBlockedReason) changes.push(result.enquiryBlockedReason);
    if (!changes.length) changes.push("it no longer fits the diary");
    return { state: "no_longer_valid", changes, current: null };
  }
  const sameSources =
    (o.assessment?.sources ?? []).map((s) => s.id).sort().join(",") === current.sources.map((s) => s.id).sort().join(",");
  if (!changes.length && sameSources && o.assessment && o.assessment.rating === current.rating) {
    return { state: "valid", changes, current };
  }
  if (!sameSources) changes.push("it now fits a different empty drive");
  if (o.assessment && o.assessment.rating !== current.rating) changes.push(`rating changed from ${o.assessment.rating} to ${current.rating}`);
  return { state: "changed", changes, current };
}

/** Archive saved opportunities whose date has passed (never deletes). Returns how many changed. */
export function archivePastOpportunities(list: SjSavedOpportunity[], todayYmd: string, now: Date): number {
  let n = 0;
  for (const o of list) {
    if (o.status === "saved" && o.enquiry.date < todayYmd) {
      o.status = "archived";
      o.archivedReason = "date_passed";
      o.archivedAt = now.toISOString();
      n++;
    }
  }
  return n;
}
