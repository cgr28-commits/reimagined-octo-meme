/**
 * Smart Journey (Stage 1a): the owner's diary as one continuous chain of vehicle movements.
 *
 * Input: the owner's commitments (website bookings, external bookings, school runs, personal
 * commitments, repositioning drives and empty journeys the owner makes available), the base, and
 * any movement choices the owner has confirmed. Output: every stretch the owner's car drives, in
 * order, labelled occupied or empty, with planned times, road miles and windows, plus day totals.
 *
 * Read-only and pure apart from route lookups. Nothing here prices, quotes, books, pays, sends
 * or changes availability. Every time is planned; every distance is a road-route estimate
 * (source "road") or a rough straight-line estimate (source "straight_line_estimate"), never a
 * verified actual figure.
 */

import { parseLondonLocalDateTime } from "./uk-time";
import type { ServedAirportCode } from "./served-airports";
import {
  areaOfPlace,
  round1,
  straightLineMiles,
  wholelyWithinRoi,
  type LatLng,
  type SjPlace,
  type SjRoute,
  type SjRouteProvider,
  type SmartJourneySettings,
} from "./smart-journey-core";

/**
 * website_booking   a paid website booking leg (incl. golf and events): a passenger is aboard.
 * external_booking  OTS, telephone, cash or platform work entered by the owner: a passenger is aboard.
 * school_run        occupied; never makes the drives around it offerable.
 * personal          the owner using the car; never makes the drives around it offerable.
 * repositioning     an empty drive the owner plans (e.g. to Derry the night before).
 * planned_empty     an empty drive the owner explicitly makes available for Smart Journey.
 */
export type SjCommitmentKind =
  | "website_booking"
  | "external_booking"
  | "school_run"
  | "personal"
  | "repositioning"
  | "planned_empty";

/** Who drives it, from the actual driver assignment (never guessed from the vehicle type). */
export type SjAssignment =
  | { status: "owner" }
  /** Offered to another driver, not yet accepted: kept on the owner's chain as tentative. */
  | { status: "pending_other"; driverName?: string | null }
  /** Accepted by another driver: listed separately, not on the owner's chain. */
  | { status: "other"; driverName?: string | null };

export type SjCommitment = {
  id: string;
  kind: SjCommitmentKind;
  /** Owner-facing label. No customer details are needed. */
  label?: string;
  /** Pickup date and time (London). For an airport collection this is the landing time. */
  date: string;
  time: string;
  from: SjPlace;
  to: SjPlace;
  /** Driving minutes when the booking already holds them; otherwise the route is used. */
  drivingMinutes?: number | null;
  /**
   * How long the car is committed from the start time, when the owner gave an end time (e.g. a
   * personal appointment, or a job with waiting). Used when longer than the drive.
   */
  durationMinutes?: number | null;
  airport?: { code: ServedAirportCode; role: "collection" | "dropoff" } | null;
  /**
   * tentative = unpaid, awaiting approval, a pending request or otherwise unconfirmed. Empty drives
   * next to it are provisional: shown for planning, never discount-eligible until it is confirmed.
   */
  status: "confirmed" | "tentative";
  assignment?: SjAssignment;
  /** An existing operational buffer before this commitment, when longer than the safety margin. */
  bufferBeforeMinutes?: number | null;
};

/**
 * The owner's choice for the gap after a commitment (key: `${afterId}>${beforeId}`, using "start"
 * and "end" for the edges of the range). Without a choice the movement is inferred.
 */
export type SjMovementChoice =
  | { choice: "return_home" }
  /** Remain at the destination and drive on as late as possible (also: stay away overnight). */
  | { choice: "stay" }
  /** Continue directly and wait near the next pickup. */
  | { choice: "direct" }
  | { choice: "reposition"; place: SjPlace };

export type SjMovementKind =
  | "empty_outbound"
  | "empty_return"
  | "between_bookings"
  | "repositioning"
  | "planned_empty";

export type SjMovement = {
  id: string;
  kind: SjMovementKind;
  from: SjPlace;
  to: SjPlace;
  route: SjRoute;
  /** Planned departure and arrival (London instants, ms). */
  plannedDepartMs: number;
  plannedArriveMs: number;
  /** The car can leave no earlier than this and must arrive no later than this. */
  departEarliestMs: number;
  arriveLatestMs: number;
  /** Buffer the next commitment needs (the larger of the safety margin and its own buffer). */
  nextBufferMinutes: number;
  basis: "inferred" | "owner_confirmed";
  /** Commitment adjacent to this drive (before / after it). */
  prevId: string | null;
  nextId: string | null;
  /** The next commitment the car must make after this drive (its buffer applies), even via home. */
  followedById: string | null;
  offerable: boolean;
  notOfferableReason?: string;
  /**
   * Rests on a commitment that is not confirmed (unpaid, pending, awaiting approval, or offered to
   * another driver). Shown for the owner's planning only.
   */
  provisional: boolean;
  provisionalReasons: string[];
  /**
   * For future stages only (Stage 1 never prices): could this drive ever carry a customer discount?
   * Offerable and not provisional. An owner-confirmed planned empty drive qualifies on its own,
   * without a paid booking.
   */
  discountEligible: boolean;
  /** An owner-confirmed planned empty drive: it does not depend on any booking. */
  standsAlone: boolean;
  /** Owner-entered drives (planned empty, repositioning): the diary commitment id of the drive itself. */
  ownId?: string | null;
  /** On the opportunities list (at least the list minimum). Shorter ones still match. */
  listed: boolean;
  /** London date the movement starts on. */
  day: string;
  crossesMidnight: boolean;
  /**
   * The gap this drive belongs to (`${afterId}>${beforeId}`, as used for the owner's choices), or
   * null for a drive the owner entered himself (it is the plan, not an assumption).
   */
  gapKey?: string | null;
};

export type SjSegment =
  | {
      type: "commitment";
      commitment: SjCommitment;
      startMs: number;
      /** Latest the job can end: for an airport collection, landing + the full included wait + drive. */
      endMs: number;
      /** Planned end: for an airport collection, the realistic collection time + drive. */
      plannedEndMs: number;
      route: SjRoute;
      day: string;
      crossesMidnight: boolean;
      airportWaitMinutes: number;
      /** Airport collections only: landing, realistic collection and latest collection (ms). */
      collection?: { landingMs: number; plannedCollectionMs: number; latestCollectionMs: number };
    }
  | { type: "empty"; movement: SjMovement };

export type SjDayTotals = {
  day: string;
  /** Miles with a passenger aboard (website and external bookings, school runs). */
  bookedMiles: number;
  emptyMiles: number;
  /** Personal use: neither booked nor empty. */
  otherMiles: number;
  /** emptyMiles / (bookedMiles + emptyMiles), 0–100. Personal use is left out. */
  emptySharePercent: number;
  /** True when any figure that day rests on a straight-line estimate. */
  includesEstimates: boolean;
};

export type SjDiary = {
  base: SjPlace;
  segments: SjSegment[];
  movements: SjMovement[];
  /** Jobs accepted by other drivers: listed, never on the owner's chain. */
  otherDrivers: SjCommitment[];
  /** Commitments left out, with the reason (no time, no location). */
  skipped: { id: string; reason: string }[];
  days: SjDayTotals[];
};

const HOUR = 3_600_000;
const MIN = 60_000;
/** With nothing before it, the first drive of the range may start up to this long before the pickup. */
const OPEN_START_HOURS = 12;

const PASSENGER_KINDS = new Set<SjCommitmentKind>(["website_booking", "external_booking", "school_run"]);
const NEVER_OFFER_AROUND = new Set<SjCommitmentKind>(["school_run", "personal"]);

function londonDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(ms));
}

function samePlace(a: SjPlace, b: SjPlace): boolean {
  if (!a.point || !b.point) return false;
  return straightLineMiles(a.point, b.point) < 0.5;
}

type Timed = { c: SjCommitment; startMs: number; endMs: number; plannedEndMs: number; route: SjRoute; waitMin: number; readyMin: number };

/**
 * Builds the owner's chain. Movements are inferred from the gap rule unless the owner confirmed
 * a choice. `rangeEndMs` closes the last day (default: 12 hours after the last commitment).
 */
export async function buildSmartJourneyDiary(input: {
  commitments: SjCommitment[];
  base: LatLng;
  settings: SmartJourneySettings;
  routes: SjRouteProvider;
  choices?: Record<string, SjMovementChoice>;
  /** Where the car is at the start of the range (default: base). */
  startPlace?: SjPlace;
}): Promise<SjDiary> {
  const { settings, routes } = input;
  const choices = input.choices ?? {};
  const base: SjPlace = { label: "Home", point: input.base, area: "NI" };
  const skipped: SjDiary["skipped"] = [];
  const otherDrivers: SjCommitment[] = [];
  const timed: Timed[] = [];

  for (const c of input.commitments) {
    const start = parseLondonLocalDateTime(c.date, c.time);
    if (!start) {
      skipped.push({ id: c.id, reason: "no valid date or time" });
      continue;
    }
    if (!c.from.point || !c.to.point) {
      skipped.push({ id: c.id, reason: "pickup or drop-off has no map position" });
      continue;
    }
    if (c.assignment?.status === "other") {
      otherDrivers.push(c);
      continue;
    }
    const route = await routes(c.from.point, c.to.point);
    const driving = c.drivingMinutes && c.drivingMinutes > 0 ? Math.round(c.drivingMinutes) : route.minutes;
    const waitMin = c.airport?.role === "collection" ? settings.airportCollectionWaitMinutes : 0;
    const readyMin = c.airport?.role === "collection" ? Math.min(settings.airportCollectionReadyMinutes, waitMin) : 0;
    const held = c.durationMinutes && c.durationMinutes > 0 ? Math.round(c.durationMinutes) : 0;
    timed.push({
      c,
      startMs: start.getTime(),
      // Airport collections count the full included wait: the landing time is uncertain.
      endMs: start.getTime() + Math.max(waitMin + driving, held) * MIN,
      plannedEndMs: start.getTime() + Math.max(readyMin + driving, held) * MIN,
      route: { ...route, minutes: driving },
      waitMin,
      readyMin,
    });
  }
  timed.sort((a, b) => a.startMs - b.startMs || a.c.id.localeCompare(b.c.id));

  const segments: SjSegment[] = [];
  const movements: SjMovement[] = [];
  let seq = 0;

  const bufferFor = (next: Timed | null) =>
    Math.max(settings.safetyMarginMinutes, next?.c.bufferBeforeMinutes ?? 0);

  const pushMovement = async (m: {
    kind: SjMovementKind;
    from: SjPlace;
    to: SjPlace;
    plannedDepartMs?: number;
    departEarliestMs: number;
    arriveLatestMs: number;
    basis: SjMovement["basis"];
    prev: Timed | null;
    next: Timed | null;
    /** The next commitment after this drive when it is not adjacent (e.g. the drive home before going out again). */
    followedBy?: Timed | null;
    /** "early" = leave as soon as possible; "late" = leave as late as possible. */
    timing: "early" | "late";
    /** The owner-choice key of the gap; null for a drive the owner entered. */
    gapKey?: string | null;
  }) => {
    if (!m.from.point || !m.to.point || samePlace(m.from, m.to)) return null;
    const route = await routes(m.from.point, m.to.point);
    // A drive left "as late as possible" still plans to arrive with the next job's safety margin
    // intact (latest safe arrival), never at the pickup time itself.
    const safeArriveMs = m.arriveLatestMs - ((m.next ?? m.followedBy) ? bufferFor(m.next ?? m.followedBy ?? null) : 0) * MIN;
    const plannedDepartMs =
      m.plannedDepartMs ??
      (m.timing === "early" ? m.departEarliestMs : Math.max(m.departEarliestMs, safeArriveMs - route.minutes * MIN));
    const plannedArriveMs = plannedDepartMs + route.minutes * MIN;
    const standsAlone = m.kind === "planned_empty";
    const provisionalReasons: string[] = [];
    // An owner-confirmed planned empty drive stands on its own: it does not rest on a booking.
    for (const t of standsAlone ? [] : [m.prev, m.next, m.followedBy ?? null]) {
      if (!t) continue;
      if (t.c.status === "tentative") provisionalReasons.push(`provisional: ${describe(t.c)} is not confirmed (unpaid, pending or awaiting approval)`);
      if (t.c.assignment?.status === "pending_other") provisionalReasons.push(`provisional: ${describe(t.c)} is offered to another driver`);
    }
    let offerable = true;
    let notOfferableReason: string | undefined;
    const neighbour = [m.prev, m.next].find((t) => t && NEVER_OFFER_AROUND.has(t.c.kind));
    if (m.kind !== "planned_empty" && m.kind !== "repositioning" && neighbour) {
      offerable = false;
      notOfferableReason = `next to a ${neighbour.c.kind === "school_run" ? "school run" : "personal commitment"}`;
    } else if (wholelyWithinRoi(m.from, m.to)) {
      offerable = false;
      notOfferableReason = "wholly within the Republic: not offerable until licensing is confirmed";
    }
    const movement: SjMovement = {
      id: `mv-${++seq}`,
      kind: m.kind,
      from: m.from,
      to: m.to,
      route,
      plannedDepartMs,
      plannedArriveMs,
      departEarliestMs: m.departEarliestMs,
      arriveLatestMs: m.arriveLatestMs,
      nextBufferMinutes: bufferFor(m.next ?? m.followedBy ?? null),
      basis: m.basis,
      prevId: m.prev?.c.id ?? null,
      nextId: m.next?.c.id ?? null,
      followedById: (m.next ?? m.followedBy)?.c.id ?? null,
      offerable,
      ...(notOfferableReason ? { notOfferableReason } : {}),
      provisional: provisionalReasons.length > 0,
      provisionalReasons: [...new Set(provisionalReasons)],
      discountEligible: offerable && provisionalReasons.length === 0,
      standsAlone,
      listed: route.miles >= settings.listMinEmptyMiles,
      day: londonDay(plannedDepartMs),
      crossesMidnight: londonDay(plannedDepartMs) !== londonDay(plannedArriveMs),
      gapKey: m.gapKey ?? null,
    };
    movements.push(movement);
    segments.push({ type: "empty", movement });
    return movement;
  };

  const pushCommitment = (t: Timed) => {
    if (t.c.kind === "repositioning" || t.c.kind === "planned_empty") return;
    segments.push({
      type: "commitment",
      commitment: t.c,
      startMs: t.startMs,
      endMs: t.endMs,
      route: t.route,
      day: londonDay(t.startMs),
      plannedEndMs: t.plannedEndMs,
      crossesMidnight: londonDay(t.startMs) !== londonDay(t.endMs),
      airportWaitMinutes: t.waitMin,
      ...(t.c.airport?.role === "collection"
        ? { collection: { landingMs: t.startMs, plannedCollectionMs: t.startMs + t.readyMin * MIN, latestCollectionMs: t.startMs + t.waitMin * MIN } }
        : {}),
    });
  };

  let here: SjPlace = input.startPlace ?? base;
  let freeFromMs: number | null = null; // when the car is next free (null: open start)
  let prev: Timed | null = null;

  for (let i = 0; i <= timed.length; i++) {
    const next = timed[i] ?? null;
    const key = `${prev?.c.id ?? "start"}>${next?.c.id ?? "end"}`;
    const choice = choices[key];
    const basis: SjMovement["basis"] = choice ? "owner_confirmed" : "inferred";

    if (!next) {
      // End of the range: home, unless the owner says the car stays away.
      if (choice?.choice !== "stay" && freeFromMs !== null) {
        await pushMovement({
          kind: "empty_return", from: here, to: base, departEarliestMs: freeFromMs,
          arriveLatestMs: freeFromMs + OPEN_START_HOURS * HOUR, basis, prev, next: null, timing: "early", gapKey: key,
        });
      }
      break;
    }

    const destination = next.c.from;
    const mustArriveMs = next.startMs;
    const openStart = freeFromMs === null;
    const departEarliestMs = freeFromMs ?? next.startMs - OPEN_START_HOURS * HOUR;

    // Owner-entered empty drives are the movement itself.
    if (next.c.kind === "repositioning" || next.c.kind === "planned_empty") {
      if (!samePlace(here, next.c.from) && !openStart) {
        const startsAtHome = samePlace(next.c.from, base);
        let goHome = false;
        if (!samePlace(here, base) && !startsAtHome) {
          if (choice) goHome = choice.choice === "return_home";
          else {
            const homeLeg = here.point ? await routes(here.point, base.point!) : null;
            const outLeg = next.c.from.point ? await routes(base.point!, next.c.from.point) : null;
            const gapMin = (next.startMs - departEarliestMs) / MIN;
            goHome = !!homeLeg && !!outLeg && gapMin >= homeLeg.minutes + outLeg.minutes + settings.homeBetweenExtraMinutes;
          }
        }
        if (goHome) {
          const outLeg = next.c.from.point ? await routes(base.point!, next.c.from.point) : null;
          const home = await pushMovement({
            kind: "empty_return", from: here, to: base, departEarliestMs,
            arriveLatestMs: next.startMs - (outLeg?.minutes ?? 0) * MIN, basis, prev, next: null, followedBy: next, timing: "early", gapKey: key,
          });
          await pushMovement({
            kind: "empty_outbound", from: base, to: next.c.from, departEarliestMs: home ? home.plannedArriveMs : departEarliestMs,
            arriveLatestMs: next.startMs, basis, prev: null, next, timing: "late", gapKey: key,
          });
        } else if (startsAtHome && choice?.choice !== "stay") {
          // The owner's drive starts from home: the car goes home once it is free.
          await pushMovement({
            kind: "empty_return", from: here, to: base, departEarliestMs, arriveLatestMs: next.startMs,
            basis, prev, next: null, followedBy: next, timing: "early", gapKey: key,
          });
        } else {
          await pushMovement({
            kind: "between_bookings", from: here, to: next.c.from, departEarliestMs, arriveLatestMs: next.startMs,
            basis, prev, next, timing: choice?.choice === "direct" ? "early" : "late", gapKey: key,
          });
        }
      }
      const planned = next.c.kind;
      const mv = await pushMovement({
        kind: planned, from: next.c.from, to: next.c.to, plannedDepartMs: next.startMs,
        departEarliestMs: next.startMs, arriveLatestMs: timed[i + 1]?.startMs ?? next.endMs + OPEN_START_HOURS * HOUR,
        basis: "owner_confirmed", prev, next: timed[i + 1] ?? null, timing: "early", gapKey: null,
      });
      if (mv) {
        mv.plannedArriveMs = next.startMs + next.route.minutes * MIN;
        mv.ownId = next.c.id;
      }
      here = next.c.to;
      freeFromMs = next.endMs;
      prev = next;
      continue;
    }

    let decided: SjMovementChoice["choice"];
    if (choice) decided = choice.choice;
    else if (openStart || samePlace(here, base)) decided = "direct";
    else {
      const homeLeg = here.point ? await routes(here.point, base.point!) : null;
      const outLeg = destination.point ? await routes(base.point!, destination.point) : null;
      const gapMin = (mustArriveMs - (freeFromMs as number)) / MIN;
      decided = homeLeg && outLeg && gapMin >= homeLeg.minutes + outLeg.minutes + settings.homeBetweenExtraMinutes ? "return_home" : "direct";
    }

    if (decided === "return_home" && !samePlace(here, base)) {
      const outLeg = destination.point ? await routes(base.point!, destination.point) : null;
      const home = await pushMovement({
        kind: "empty_return", from: here, to: base, departEarliestMs,
        // Home in time to drive back out for the next pickup.
        arriveLatestMs: mustArriveMs - (outLeg?.minutes ?? 0) * MIN, basis, prev, next: null, followedBy: next, timing: "early", gapKey: key,
      });
      const homeArrive = home ? home.plannedArriveMs : departEarliestMs;
      await pushMovement({
        kind: "empty_outbound", from: base, to: destination, departEarliestMs: homeArrive,
        arriveLatestMs: mustArriveMs, basis, prev: null, next, timing: "late", gapKey: key,
      });
    } else if (decided === "reposition" && choice?.choice === "reposition") {
      const leg1 = await pushMovement({
        kind: "repositioning", from: here, to: choice.place, departEarliestMs,
        arriveLatestMs: mustArriveMs, basis, prev, next, timing: "early", gapKey: key,
      });
      await pushMovement({
        kind: "repositioning", from: choice.place, to: destination,
        departEarliestMs: leg1 ? leg1.plannedArriveMs : departEarliestMs, arriveLatestMs: mustArriveMs,
        basis, prev, next, timing: "late", gapKey: key,
      });
    } else {
      // direct (leave now, wait near the pickup) or stay (wait here, leave as late as possible).
      const kind: SjMovementKind = samePlace(here, base) ? "empty_outbound" : "between_bookings";
      await pushMovement({
        kind, from: here, to: destination, departEarliestMs, arriveLatestMs: mustArriveMs,
        basis, prev: samePlace(here, base) ? null : prev, next, timing: decided === "direct" && kind === "between_bookings" ? "early" : "late", gapKey: key,
      });
    }

    pushCommitment(next);
    here = next.c.to;
    freeFromMs = next.endMs;
    prev = next;
  }

  segments.sort((a, b) => segStart(a) - segStart(b));
  return { base, segments, movements, otherDrivers, skipped, days: dayTotals(segments) };
}

function segStart(s: SjSegment): number {
  return s.type === "empty" ? s.movement.plannedDepartMs : s.startMs;
}

function describe(c: SjCommitment): string {
  return c.label?.trim() || `${c.kind.replace(/_/g, " ")} ${c.date} ${c.time}`;
}

function dayTotals(segments: SjSegment[]): SjDayTotals[] {
  const byDay = new Map<string, SjDayTotals>();
  const get = (day: string) => {
    let d = byDay.get(day);
    if (!d) {
      d = { day, bookedMiles: 0, emptyMiles: 0, otherMiles: 0, emptySharePercent: 0, includesEstimates: false };
      byDay.set(day, d);
    }
    return d;
  };
  for (const s of segments) {
    if (s.type === "empty") {
      const d = get(s.movement.day);
      d.emptyMiles += s.movement.route.miles;
      if (s.movement.route.source !== "road") d.includesEstimates = true;
    } else {
      const d = get(s.day);
      if (PASSENGER_KINDS.has(s.commitment.kind)) d.bookedMiles += s.route.miles;
      else d.otherMiles += s.route.miles;
      if (s.route.source !== "road") d.includesEstimates = true;
    }
  }
  return [...byDay.values()]
    .map((d) => {
      const driven = d.bookedMiles + d.emptyMiles;
      return {
        ...d,
        bookedMiles: round1(d.bookedMiles),
        emptyMiles: round1(d.emptyMiles),
        otherMiles: round1(d.otherMiles),
        emptySharePercent: driven > 0 ? Math.round((d.emptyMiles / driven) * 100) : 0,
      };
    })
    .sort((a, b) => a.day.localeCompare(b.day));
}

/** For callers: which area each end of a movement is in (for the owner's filters). */
export function movementAreas(m: SjMovement): { from: string; to: string } {
  return { from: areaOfPlace(m.from), to: areaOfPlace(m.to) };
}
