/**
 * Smart Journey onward fares (owner request, 22 Dec 2026): a discounted journey that starts near where one of the
 * owner's confirmed jobs ends, so one job leads to the next.
 *
 * The other Smart Journey fares fill a drive the owner would make empty anyway. An onward fare does not need one: the
 * owner stays available after every job until he says otherwise, so it never assumes he is going home. When a job ends in
 * the Republic, he is taken to be heading back towards Northern Ireland, so only journeys to Northern Ireland are offered.
 *
 * What keeps it safe:
 *   - it follows a confirmed job of the owner's own, with a passenger aboard (never a school run or personal time);
 *   - the pickup is the time the customer asked for, after the job's latest end, the drive over and the safety margin;
 *   - the next commitment is still reached with its full buffer and time to spare;
 *   - a plan the owner has set for that gap (go home, stay, reposition) always wins over an onward fare;
 *   - it is priced as if no return passenger is ever found: every mile is a cost, including the drive home or to the next job.
 *
 * Pure rules, no storage and no network apart from the route lookups passed in. Off until the owner switches it on.
 */

import { parseLondonLocalDateTime } from "./uk-time";
import { areaOfPlace, lowerBoundMinutes, round1, ukOnIreland, wholelyWithinRoi, type SjPlace, type SjRoute, type SjRouteProvider, type SmartJourneySettings } from "./smart-journey-core";
import type { SjDiary, SjMovementChoice } from "./smart-journey-diary";
import { duration, sameAirport, type SjBlockedPeriod, type SjEnquiry, type SjMatch } from "./smart-journey-match";

export type SjOnwardMatch = Omit<SjMatch, "movementKind"> & {
  movementKind: "onward";
  onward: {
    /** The confirmed job this journey follows, and the commitment after it (null: nothing booked after). */
    afterId: string;
    nextId: string | null;
    /** The job ended in the Republic: this is the way back towards Northern Ireland. */
    roiReturn: boolean;
    /** Either end is in the Republic, so tolls are counted as a cost. */
    crossBorder: boolean;
    /** Every mile this journey causes with no return passenger: to the pickup, the ride, and home or on to the next job. */
    fullCostMiles: number;
    /** Another job could still fit before the next commitment, so only the ride itself is reserved. */
    leavesRoomAfter: boolean;
    /** London date of the job it follows. */
    day: string;
    driveKey: string;
  };
};

export type SjOnwardResult = { match: SjOnwardMatch | null; reason: string };

const MIN = 60_000;

const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));

/**
 * The owner has set his own plan (go home, stay, reposition) for the gap after this job. Any plan for that job counts,
 * whatever came next when he set it: the dashboard's week shows a later next job than one day's quote does, and a new
 * booking can change what comes next (independent review, 22 Dec 2026). His latest choice for that job is the one that stands.
 */
export function ownerPlanAfter(choices: Record<string, { choice: SjMovementChoice["choice"]; setAt?: string }> | undefined, afterId: string): boolean {
  const set = Object.entries(choices ?? {}).filter(([key, c]) => key.startsWith(`${afterId}>`) && c?.choice !== undefined).map(([, c]) => c);
  if (!set.length) return false;
  const latest = set.reduce((t, c) => (String(c.setAt ?? "") > t ? String(c.setAt) : t), "");
  return set.some((c) => String(c.setAt ?? "") === latest && c.choice !== "direct");
}

export async function matchOnwardJourney(input: {
  diary: SjDiary;
  enquiry: SjEnquiry;
  settings: SmartJourneySettings;
  routes: SjRouteProvider;
  blocked?: SjBlockedPeriod[];
  choices?: Record<string, SjMovementChoice & { setAt?: string }>;
  /** Longest wait between the job ending and the onward pickup. */
  maxWaitMinutes: number;
  /** The owner's same-airport gap. Left out: the usual margins everywhere. */
  sameAirportGapMinutes?: number | null;
}): Promise<SjOnwardResult> {
  const { diary, enquiry, settings: s, routes } = input;
  const none = (reason: string): SjOnwardResult => ({ match: null, reason });
  const requested = parseLondonLocalDateTime(enquiry.date, enquiry.time);
  if (!requested || !enquiry.from.point || !enquiry.to.point) return none("the enquiry needs a date, a time and both places on the map");
  if (wholelyWithinRoi(enquiry.from, enquiry.to)) return none("wholly within the Republic: not offerable until licensing is confirmed");
  const pickupMs = requested.getTime();
  const pickup = enquiry.from.point;
  const dropoff = enquiry.to.point;

  // Everything the owner has planned, in order: jobs, school runs, personal time and drives he entered himself.
  type Planned = { id: string; startMs: number; endMs: number; from: SjPlace; to: SjPlace; bufferMin: number; job: boolean; day: string; tentative: boolean };
  const planned: Planned[] = [];
  for (const seg of diary.segments) {
    if (seg.type === "commitment") {
      const c = seg.commitment;
      planned.push({
        id: c.id, startMs: seg.startMs, endMs: seg.endMs, from: c.from, to: c.to, day: seg.day,
        bufferMin: Math.max(s.safetyMarginMinutes, c.bufferBeforeMinutes ?? 0),
        job: c.kind === "website_booking" || c.kind === "external_booking",
        tentative: c.status !== "confirmed" || c.assignment?.status === "pending_other",
      });
    } else if (seg.movement.ownId) {
      const m = seg.movement;
      planned.push({ id: m.ownId!, startMs: m.plannedDepartMs, endMs: m.plannedArriveMs, from: m.from, to: m.to, day: m.day, bufferMin: s.safetyMarginMinutes, job: false, tentative: false });
    }
  }
  planned.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  const before = planned.filter((p) => p.startMs <= pickupMs);
  const after = before[before.length - 1];
  const next = planned.find((p) => p.startMs > pickupMs) ?? null;
  if (!after) return none("no confirmed job before this pickup");
  if (!after.job) return none("the commitment before it is not a passenger job");
  if (after.tentative) return none("the job before it is not confirmed yet");
  if (before.some((p) => p.endMs > after.endMs)) return none("another commitment is still running");
  if (ownerPlanAfter(input.choices, after.id)) return none("you have set your own plan for after that job");

  const endsIn = areaOfPlace({ ...after.to, ...(after.to.area && after.to.area !== "unknown" ? {} : ukOnIreland(after.to.label, after.to.point!)) });
  if (endsIn === "unknown") return none("the area where the job before it ends is not confirmed from its address");
  const roiReturn = endsIn === "ROI";
  if (roiReturn && areaOfPlace(enquiry.to) !== "NI") return none("after a job in the Republic, only journeys to Northern Ireland are offered");
  if (areaOfPlace(enquiry.from) === "unknown" || areaOfPlace(enquiry.to) === "unknown") return none("area not confirmed from the address");
  if (pickupMs - after.endMs > input.maxWaitMinutes * MIN) return none(`more than ${duration(input.maxWaitMinutes)} after the job before it ends`);

  // Straight lines first: no road lookups for a pickup nowhere near the drop-off.
  const start = after.to.point!;
  const home = diary.base.point!;
  if (lowerBoundMinutes(start, pickup, s) > s.goodMaxExtraMinutes) return none("too far from where the job before it ends");
  const waitMin = enquiry.type === "airport_collection" ? s.airportCollectionWaitMinutes : 0;
  const [toPickup, passenger, toHome, toNext] = await Promise.all([
    routes(start, pickup),
    routes(pickup, dropoff),
    routes(dropoff, home),
    next?.from.point ? routes(dropoff, next.from.point) : Promise.resolve(null as SjRoute | null),
  ]);
  if ([toPickup, passenger, toHome, ...(toNext ? [toNext] : [])].some((r) => r.source !== "road")) return none("route not verified by road");
  if (toPickup.miles > s.goodMaxExtraMiles || toPickup.minutes > s.goodMaxExtraMinutes) return none("too far from where the job before it ends");
  const gap = typeof input.sameAirportGapMinutes === "number" ? input.sameAirportGapMinutes : null;
  // Already at that airport: the owner's single gap from the drop-off to the landing (23 Dec 2026).
  const collectedThere = gap !== null && sameAirport(after.to, enquiry.from);
  const readyMs = after.endMs + (collectedThere ? gap! : toPickup.minutes + s.safetyMarginMinutes) * MIN;
  if (pickupMs < readyMs) return none(`the car can't be sure to be there before ${hhmm(readyMs)}`);

  const rideEndMs = pickupMs + (waitMin + passenger.minutes) * MIN;
  let spareMinutes: number | null = null;
  let bufferBefore = 0;
  if (next) {
    if (!toNext) return none("the next commitment has no map position");
    // Dropped off at the airport the next job starts from: the same single gap, unless he set a longer one on that job.
    const handsOver = gap !== null && next.job && sameAirport(enquiry.to, next.from) && next.bufferMin <= s.safetyMarginMinutes;
    bufferBefore = handsOver ? gap! : next.bufferMin;
    spareMinutes = Math.floor((next.startMs - rideEndMs) / MIN) - (handsOver ? 0 : toNext.minutes) - bufferBefore;
    if (spareMinutes < (handsOver ? 0 : s.goodMinSpareMinutes)) return none("not enough time to reach the next commitment safely");
  }
  // The drive afterwards: on to the next commitment, or home when nothing is booked. Never through time he has closed.
  const onwardRoute = toNext ?? toHome;
  const busyFrom = pickupMs - toPickup.minutes * MIN;
  const busyTo = rideEndMs + onwardRoute.minutes * MIN;
  if ((input.blocked ?? []).some((b) => b.startMs < busyTo && b.endMs > busyFrom)) return none("overlaps time you have blocked");

  const lastMiles = Math.max(toHome.miles, toNext?.miles ?? 0);
  const reasons = [
    `follows your job ending by ${hhmm(after.endMs)}, ${toPickup.miles} miles away${roiReturn ? ", on the way back to Northern Ireland" : ""}`,
    spareMinutes === null ? "nothing booked after it" : `${duration(spareMinutes)} to spare before the next commitment, after the ${bufferBefore}-min buffer`,
  ];
  return {
    reason: "fits",
    match: {
      movementId: `onward:${after.id}`,
      movementKind: "onward",
      rating: "good",
      reasons,
      matchType: "partial_route",
      requestedPickupMs: pickupMs,
      pickupMs,
      shiftMinutes: 0,
      extraMiles: round1(toPickup.miles + passenger.miles + lastMiles),
      extraDrivingMinutes: toPickup.minutes + passenger.minutes + onwardRoute.minutes,
      extraWaitingMinutes: waitMin,
      spareMinutes,
      routesVerified: true,
      provisional: false,
      discountEligible: true,
      collection: waitMin
        ? { landingMs: pickupMs, plannedCollectionMs: pickupMs + Math.min(s.airportCollectionReadyMinutes, waitMin) * MIN, latestCollectionMs: pickupMs + waitMin * MIN }
        : null,
      routes: { toPickup, passenger, onward: onwardRoute, withoutPassenger: { miles: 0, minutes: 0, source: "road" } },
      onward: {
        afterId: after.id,
        nextId: next?.id ?? null,
        roiReturn,
        crossBorder: roiReturn || areaOfPlace(enquiry.from) === "ROI" || areaOfPlace(enquiry.to) === "ROI",
        fullCostMiles: round1(toPickup.miles + passenger.miles + lastMiles),
        leavesRoomAfter: spareMinutes === null || spareMinutes >= s.homeBetweenExtraMinutes,
        day: after.day,
        driveKey: `onward>${after.id}`,
      },
    },
  };
}
