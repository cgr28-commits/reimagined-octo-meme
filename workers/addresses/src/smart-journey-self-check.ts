/**
 * Smart Journey daily self-check (owner request, 16 Dec 2026). Runs on Cloudflare, so the reservation
 * ledger is monitored 24/7 without the owner's laptop or Chrome. READ-ONLY: it never changes a booking,
 * a reservation, a payment or a setting, and never contacts a customer.
 *
 * Every hour (on the existing hourly trigger) it compares the upcoming paid bookings with the ledger:
 *   - settings      the approved mode; customer fares on or off as approved;
 *   - missing       an active booking leg with no confirmed entry;
 *   - duplicate     an active booking leg with more than one entry;
 *   - stale_time    an entry whose time no longer matches the booking (e.g. edited and not followed);
 *   - wrong_driver  an entry not on the driver who accepted that leg (or not on the owner when nobody has);
 *   - cancelled     a live entry for a cancelled or refunded booking;
 *   - unknown       a live booking entry whose payment matches no upcoming booking;
 *   - stale_hold    a hold / request still open well after it should have lapsed;
 *   - false_clash   an entry flagged as clashing although no live entry on that driver overlaps it;
 *   - real_clash    a flagged clash that is real (two live entries on one driver overlap);
 *   - estimated_duration  a booking with no stored road time, protected by a cautious estimate instead
 *                   (16 Dec 2026). Reported until the booking's real road time is recorded.
 * New discrepancies are emailed to the owner on the first hourly run that sees them: within about an
 * hour of the change (up to two if one run is missed). At 19:30 UK time the owner gets a daily summary;
 * if that run is missed or its email fails, it is retried every hour until delivered (once per day). If the check itself fails, or did not complete for more than 26 hours, the owner is
 * emailed; a GitHub watchdog also reads the public heartbeat (time and status only) in case the Worker's
 * timer itself stops.
 *
 * Reports name bookings by the last 8 characters of the payment reference and the pickup time only:
 * no names, emails, phone numbers or addresses.
 */
import { occupancyClaimsForBooking, ledgerKey, OCCUPANCY_DEFAULTS, OWNER_DRIVER, type OccupancyClaim } from "../shared/booking-occupancy";
import type { Reservation } from "../shared/booking-reservations";
import { resolveOperationalStatus } from "../shared/refund-ops";

export const SELF_CHECK_LAST_KEY = "smart-journey:self-check:last";
export const SELF_CHECK_HEARTBEAT_KEY = "smart-journey:self-check:heartbeat";
export const SELF_CHECK_ALERTED_KEY = "smart-journey:self-check:alerted";
export const SELF_CHECK_SUMMARY_KEY = "smart-journey:self-check:summary-sent";
export const SELF_CHECK_HEARTBEAT_PATHS = new Set(["/health/smart-journey-monitor", "/api/health/smart-journey-monitor"]);
export const SELF_CHECK_OWNER_PATHS = new Set(["/owner/smart-journey/self-check", "/api/owner/smart-journey/self-check"]);
/** London hour the daily summary is sent (19:30, on the hourly :30 trigger). */
export const DAILY_SUMMARY_HOUR = 19;
const STALE_HOLD_GRACE_MS = 60 * 60_000;
const MISSED_RUN_MS = 26 * 3_600_000;
const HISTORY_DAYS = 30;

export type IssueType =
  | "settings"
  | "missing"
  | "duplicate"
  | "stale_time"
  | "wrong_driver"
  | "cancelled"
  | "unknown"
  | "stale_hold"
  | "false_clash"
  | "real_clash"
  | "estimated_duration"
  | "check_failed";

export type SelfCheckIssue = {
  type: IssueType;
  key: string;
  ref: string;
  leg?: string;
  when?: string;
  detail: string;
  /** Journey-time issues: the driving minutes the reservation actually holds, the proposed minutes, and any shortfall. */
  actualMinutes?: number | null;
  proposedMinutes?: number;
  shortfallMinutes?: number;
};

export type SelfCheckReport = {
  ranAt: string;
  ok: boolean;
  mode: string;
  offers: { enabled: boolean; allowed: boolean; /** Customers can get one now: every switch on and no emergency stop. */ live?: boolean };
  counts: {
    activeBookings: number;
    legsChecked: number;
    ledgerEntries: number;
    liveEntries: number;
    flaggedClashes: number;
    realClashes: number;
    falseAlerts: number;
  };
  issues: SelfCheckIssue[];
};

/** The booking fields the check reads (a subset of PaidBookingRecord). */
export type SelfCheckBooking = Parameters<typeof occupancyClaimsForBooking>[0] & {
  paymentReference: string;
  status?: string;
  operationalStatus?: string;
  cancelled?: boolean;
  isRefundTest?: boolean;
  /** Set on a booking paid at a Smart Journey fare; `collectionTime` = the agreed meeting time of an airport collection. */
  smartJourney?: { collectionTime?: string; requestedTime?: string } | null;
};

export type SelfCheckLedgerEntry = Reservation & { live?: boolean };

export type SelfCheckInputs = {
  nowMs: number;
  mode: string;
  expectedMode: string;
  offers: { enabled: boolean; allowed: boolean; /** Customers can get one now: every switch on and no emergency stop. */ live?: boolean };
  /** The owner has approved customer fares (22 Dec 2026): fares on is normal, and a server that can't offer them is reported. */
  offersExpected?: boolean;
  bookings: SelfCheckBooking[];
  ledger: SelfCheckLedgerEntry[];
  /** Accepted driver per booking leg, keyed `${paymentReference}:${leg}`; absent = the owner. */
  acceptedDrivers: Map<string, string>;
  /** Owner-entered journeys (own jobs, external bookings) and the window each should hold. */
  manual?: Array<{ id: string; kind: string; startMs: number; fromMs: number; endMs: number; journeyMinutes: number; durationSource: string }>;
};

const short = (ref: string | null | undefined) => String(ref ?? "").slice(-8) || "?";
const fmt = (ms: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));

/**
 * Cancelled or unsuccessful: such a booking should hold no time. By the booking's own status rule
 * (resolveOperationalStatus): an explicit operational status wins; a booking refunded but still running is
 * "refunded_active" and stays active; the legacy combined "refunded" meant cancelled and fully refunded (review of
 * #1286, 20 Dec 2026).
 */
export function bookingInactive(b: SelfCheckBooking): boolean {
  return Boolean(b.cancelled) || resolveOperationalStatus(b as never) !== "confirmed";
}

const overlaps = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) => a.startMs < b.endMs && b.startMs < a.endMs;
/**
 * A paid Smart Journey booking holds its time as one entry of its own kind: the commitment its fare was offered on (from
 * where the car sets off, sometimes on to the next job), not the ordinary window of its journey. So its start and end are
 * not compared with that window. What matters is that it holds the customer's whole ride, from pickup to the end of the
 * journey, any airport waiting included. One that holds less is reported (owner decision, 23 Dec 2026).
 */
const isSmartJourney = (e: SelfCheckLedgerEntry) => e.kind === "smart_journey";
const MARGIN_MS = OCCUPANCY_DEFAULTS.safetyMarginMinutes * 60_000;
const rideOf = (c: OccupancyClaim) => ({ startMs: c.startMs + MARGIN_MS, endMs: c.endMs - MARGIN_MS });
const holdsRide = (e: SelfCheckLedgerEntry, c: OccupancyClaim) => e.startMs <= rideOf(c).startMs && e.endMs >= rideOf(c).endMs;
/**
 * An airport collection keeps the landing time as its booked time, but its fare can agree a later meeting time. The ride
 * then runs from the meeting, so the ordinary window is moved on by the difference. Only while the booking is still as it
 * was paid: once its time is changed, the agreed meeting no longer applies.
 */
function smartJourneyClaim(b: SelfCheckBooking, c: OccupancyClaim): OccupancyClaim {
  const minutes = (v: unknown) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v ?? "").trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const [met, asked, booked] = [b.smartJourney?.collectionTime, b.smartJourney?.requestedTime, (b as { tripTime?: string | null }).tripTime].map(minutes);
  if (c.leg !== "outbound" || met === null || asked === null || asked !== booked) return c;
  const later = ((met - asked + 1440) % 1440) * 60_000; // a meeting after midnight counts too; never before landing
  return later > 0 && later <= 4 * 3_600_000 ? { ...c, startMs: c.startMs + later, endMs: c.endMs + later } : c;
}
const isOpen = (r: SelfCheckLedgerEntry) => r.stage !== "released" && r.stage !== "invalidated";

/** Pure comparison of bookings against the ledger. Never throws on odd data. */
export function compareBookingsWithLedger(input: SelfCheckInputs): SelfCheckReport {
  const issues: SelfCheckIssue[] = [];
  const add = (i: SelfCheckIssue) => {
    if (!issues.some((x) => x.key === i.key)) issues.push(i);
  };
  const { nowMs } = input;

  if (input.mode !== input.expectedMode)
    add({ type: "settings", key: `settings:mode:${input.mode}`, ref: "-", detail: `Reservations mode is "${input.mode}", expected "${input.expectedMode}".` });
  if (input.offersExpected) {
    // Switching the fares off from the dashboard is the owner's own choice, so it isn't an alert. The server being
    // unable to offer them (a setting changed, or reservations not enforced) is.
    if (!input.offers.allowed)
      add({
        type: "settings",
        key: "settings:offers:expected-on",
        ref: "-",
        detail: "Smart Journey fares are approved, but this server is not allowed to offer them, so no customer can get one.",
      });
  } else if (input.offers.enabled || input.offers.allowed)
    add({
      type: "settings",
      key: `settings:offers:${input.offers.enabled}:${input.offers.allowed}`,
      ref: "-",
      detail: `Smart Journey customer offers are ${input.offers.enabled ? "ON" : "off"} and ${input.offers.allowed ? "ALLOWED" : "not allowed"} on this server; both should be off.`,
    });

  const open = input.ledger.filter(isOpen);
  // Every entry that can belong to a paid booking: ordinary ones and Smart Journey ones.
  const bookingEntries = open.filter((r) => r.kind === "booking" || isSmartJourney(r));
  const byPayment = new Map<string, SelfCheckLedgerEntry[]>();
  for (const r of bookingEntries) {
    if (!r.paymentReference) continue;
    const list = byPayment.get(r.paymentReference) ?? [];
    list.push(r);
    byPayment.set(r.paymentReference, list);
  }

  const known = new Set<string>();
  const accounted = new Set<string>();
  let active = 0;
  let legs = 0;
  for (const b of input.bookings) {
    if (!b?.paymentReference || b.isRefundTest) continue;
    known.add(b.paymentReference);
    const entries = byPayment.get(b.paymentReference) ?? [];
    if (bookingInactive(b)) {
      for (const e of entries.filter((x) => x.stage === "confirmed" || x.stage === "processing")) {
        accounted.add(e.id);
        if (e.endMs <= nowMs) continue;
        add({ type: "cancelled", key: `cancelled:${e.id}`, ref: short(b.paymentReference), when: fmt(e.startMs), detail: "Booking is cancelled or refunded, but its time is still reserved." });
      }
      continue;
    }
    let claims: OccupancyClaim[] = [];
    let everyJourney: OccupancyClaim[] = [];
    try {
      everyJourney = occupancyClaimsForBooking(b, { reference: b.paymentReference });
      claims = everyJourney.filter((c) => c.endMs > nowMs);
    } catch {
      add({ type: "missing", key: `unreadable:${short(b.paymentReference)}`, ref: short(b.paymentReference), detail: "Booking times could not be read, so its reservations could not be checked." });
      continue;
    }
    // A Smart Journey reservation of this booking that matches none of its journeys, past ones included (one can run on
    // after its ride): old time left behind. When no right one exists, the journey itself reports it below.
    const leftover = () => {
      for (const e of entries)
        if (isSmartJourney(e) && e.stage === "confirmed" && e.endMs > nowMs && !accounted.has(e.id) && !everyJourney.some((c) => overlaps(e, smartJourneyClaim(b, c)) || overlaps(e, c))) {
          accounted.add(e.id);
          add({ type: "stale_time", key: `stale_time:left:${e.id}`, ref: short(b.paymentReference), when: fmt(e.startMs), detail: `A Smart Journey reservation for ${fmt(e.startMs)}–${fmt(e.endMs)} is still held, but none of this booking's journeys is then.` });
        }
    };
    if (!claims.length) {
      leftover();
      continue;
    }
    active++;
    for (const c of claims) {
      legs++;
      const sjClaim = smartJourneyClaim(b, c);
      // Estimated journey time: reported against what the reservation ACTUALLY holds (it may predate the estimate).
      const flagEstimate = (actualEntry: SelfCheckLedgerEntry | null) => {
        if (c.durationSource === "stored") return;
        const extras = Math.round((c.endMs - c.startMs) / 60_000) - c.journeyMinutes; // margins + airport waiting
        // A Smart Journey entry also holds other driving, which is not this ride: only what it holds of the ride counts.
        const held = actualEntry
          ? isSmartJourney(actualEntry)
            ? Math.max(0, Math.min(actualEntry.endMs, rideOf(sjClaim).endMs) - Math.max(actualEntry.startMs, rideOf(sjClaim).startMs)) + 2 * MARGIN_MS
            : actualEntry.endMs - actualEntry.startMs
          : null;
        const actual = held === null ? null : Math.round(held / 60_000) - extras;
        const kind = c.durationSource === "estimated" ? `estimated road time is ${c.journeyMinutes} min` : `route could not be placed; the safe allowance is ${c.journeyMinutes} min`;
        const cover = actual === null
          ? "no reservation holds it"
          : actual < c.journeyMinutes
            ? `the reservation actually covers ${actual} min of driving: SHORT BY ${c.journeyMinutes - actual} min`
            : `the reservation covers ${actual} min of driving`;
        add({
          type: "estimated_duration",
          key: `estimated_duration:${short(b.paymentReference)}:${c.leg}:${c.journeyMinutes}:${actual ?? "none"}`,
          ref: short(b.paymentReference),
          leg: c.leg,
          when: fmt(c.startMs + 30 * 60_000),
          detail: `No road time stored. The ${kind}; ${cover}.`,
          ...(actual !== null && actual < c.journeyMinutes ? { shortfallMinutes: c.journeyMinutes - actual } : {}),
          actualMinutes: actual,
          proposedMinutes: c.journeyMinutes,
        });
      };
      const mine = entries.filter((e) => overlaps(e, isSmartJourney(e) ? sjClaim : c) || (e.startMs === c.startMs && e.endMs === c.endMs));
      const legEntries = mine.length ? mine : [];
      for (const e of legEntries) accounted.add(e.id);
      const confirmed = legEntries.filter((e) => e.stage === "confirmed");
      const when = fmt(c.startMs + 30 * 60_000);
      if (!confirmed.length) {
        // An entry for this payment at a different time: the booking was changed and the ledger not followed.
        const elsewhere = entries.filter(
          (e) => e.stage === "confirmed" && !legEntries.includes(e) && !accounted.has(e.id) && !claims.some((other) => other !== c && overlaps(e, other)),
        );
        if (elsewhere.length) {
          for (const e of elsewhere) accounted.add(e.id);
          add({ type: "stale_time", key: `stale_time:${short(b.paymentReference)}:${c.leg}:${c.startMs}`, ref: short(b.paymentReference), leg: c.leg, when, detail: isSmartJourney(elsewhere[0]) ? `Smart Journey reservation is for ${fmt(elsewhere[0].startMs)}–${fmt(elsewhere[0].endMs)}, not the booked time.` : `Reserved for ${fmt(elsewhere[0].startMs + 30 * 60_000)} instead of the booked time.` });
        } else {
          add({ type: "missing", key: `missing:${short(b.paymentReference)}:${c.leg}:${c.startMs}`, ref: short(b.paymentReference), leg: c.leg, when, detail: "No reservation recorded for this journey." });
        }
        flagEstimate(null);
        continue;
      }
      if (confirmed.length > 1)
        add({ type: "duplicate", key: `duplicate:${short(b.paymentReference)}:${c.leg}:${c.startMs}`, ref: short(b.paymentReference), leg: c.leg, when, detail: `${confirmed.length} reservations for one journey.` });
      const e = confirmed[0];
      flagEstimate(e);
      if (isSmartJourney(e)) {
        const ride = rideOf(sjClaim);
        if (!holdsRide(e, sjClaim))
          add({ type: "stale_time", key: `stale_time:${e.id}:${sjClaim.startMs}:${sjClaim.endMs}`, ref: short(b.paymentReference), leg: c.leg, when, detail: `Smart Journey reservation holds ${fmt(e.startMs)}–${fmt(e.endMs)}, but the ride is ${fmt(ride.startMs)}–${fmt(ride.endMs)}: part of it is not protected.` });
      } else if (e.startMs !== c.startMs || e.endMs !== c.endMs)
        add({ type: "stale_time", key: `stale_time:${e.id}:${c.startMs}`, ref: short(b.paymentReference), leg: c.leg, when, detail: `Reserved ${fmt(e.startMs)}–${fmt(e.endMs)}, booking needs ${fmt(c.startMs)}–${fmt(c.endMs)}.` });
      const accepted = input.acceptedDrivers.get(`${b.paymentReference}:${c.leg}`);
      const expected = ledgerKey(accepted || OWNER_DRIVER, OWNER_DRIVER);
      if (e.driver !== expected)
        add({ type: "wrong_driver", key: `wrong_driver:${e.id}:${expected}`, ref: short(b.paymentReference), leg: c.leg, when, detail: `Reserved for driver "${e.driver}", but the journey is ${accepted ? `accepted by "${expected}"` : "the owner's (no driver has accepted it)"}.` });
    }
    leftover();
  }

  // Owner-entered journeys protected by an estimate: actual window held against the proposed one.
  for (const m of input.manual ?? []) {
    if (m.durationSource === "stored" || m.endMs <= nowMs) continue;
    const entry = open.find((r) => String(r.idempotencyKey ?? "").startsWith(`manual:${m.id}:`)) ?? null;
    const actual = entry ? Math.round((entry.endMs - entry.startMs) / 60_000) : null;
    const proposed = Math.round((m.endMs - m.fromMs) / 60_000);
    const cover = actual === null ? "no reservation holds it" : actual < proposed ? `it actually holds ${actual} min: SHORT BY ${proposed - actual} min` : `it holds ${actual} min`;
    add({
      type: "estimated_duration",
      key: `estimated_duration:manual:${m.id}:${proposed}:${actual ?? "none"}`,
      ref: `owner ${m.kind.replace(/_/g, " ")}`,
      when: fmt(m.startMs),
      detail: `Owner journey with no end time or driving time. ${m.durationSource === "estimated" ? "Estimated" : "Safe"} window ${proposed} min (journey ${m.journeyMinutes} min plus margins and any airport waiting); ${cover}.`,
      actualMinutes: actual,
      proposedMinutes: proposed,
      ...(actual !== null && actual < proposed ? { shortfallMinutes: proposed - actual } : {}),
    });
  }

  for (const e of bookingEntries) {
    if (accounted.has(e.id) || e.endMs <= nowMs) continue;
    // An owner-entered journey is protected under its own "manual:" key, not a payment. It is right only while it is exactly
    // the time that journey should hold (a planned empty drive holds none); otherwise it is reported like any other.
    if (String(e.idempotencyKey ?? "").startsWith("manual:") && (input.manual ?? []).some((m) => m.kind !== "planned_empty" && e.idempotencyKey!.startsWith(`manual:${m.id}:`) && m.fromMs === e.startMs && m.endMs === e.endMs)) continue;
    if ((e.stage === "confirmed" || e.stage === "processing") && e.paymentReference && !known.has(e.paymentReference))
      add({ type: "unknown", key: `unknown:${e.id}`, ref: short(e.paymentReference), when: fmt(e.startMs), detail: "Reserved time for a payment that is not among the upcoming bookings." });
  }

  for (const e of open) {
    if ((e.stage === "held" || e.stage === "requested") && e.expiresAtMs !== null && e.expiresAtMs + STALE_HOLD_GRACE_MS < nowMs)
      add({ type: "stale_hold", key: `stale_hold:${e.id}`, ref: short(e.paymentReference || e.requestReference || e.idempotencyKey), when: fmt(e.startMs), detail: `A ${e.stage} entry should have lapsed at ${fmt(e.expiresAtMs)} but is still open.` });
  }

  let flagged = 0;
  let real = 0;
  let falseAlerts = 0;
  const liveOpen = open.filter((r) => r.live !== false && r.endMs > nowMs);
  for (const e of liveOpen) {
    if (!e.conflict) continue;
    flagged++;
    const clash = liveOpen.some((o) => o.id !== e.id && o.driver === e.driver && overlaps(o, e));
    if (clash) {
      real++;
      add({ type: "real_clash", key: `real_clash:${e.id}`, ref: short(e.paymentReference), when: fmt(e.startMs), detail: `Real clash on driver "${e.driver}": ${e.conflict.reason}` });
    } else {
      falseAlerts++;
      add({ type: "false_clash", key: `false_clash:${e.id}`, ref: short(e.paymentReference), when: fmt(e.startMs), detail: `Flagged as a clash (${e.conflict.reason}), but nothing else is booked on driver "${e.driver}" at that time.` });
    }
  }

  return {
    ranAt: new Date(nowMs).toISOString(),
    ok: issues.length === 0,
    mode: input.mode,
    offers: input.offers,
    counts: {
      activeBookings: active,
      legsChecked: legs,
      ledgerEntries: input.ledger.length,
      liveEntries: liveOpen.length,
      flaggedClashes: flagged,
      realClashes: real,
      falseAlerts,
    },
    issues,
  };
}

const LABEL: Record<IssueType, string> = {
  settings: "Setting changed",
  missing: "Missing reservation",
  duplicate: "Duplicate reservation",
  stale_time: "Reservation at the wrong time",
  wrong_driver: "Reservation on the wrong driver",
  cancelled: "Cancelled booking still reserved",
  unknown: "Reservation for an unknown payment",
  stale_hold: "Old hold not cleared",
  false_clash: "False clash alert",
  real_clash: "Real clash",
  estimated_duration: "Journey time estimated",
  check_failed: "Self-check failed",
};

export function issueLine(i: SelfCheckIssue): string {
  return `- ${LABEL[i.type]}: ${i.ref}${i.leg ? ` (${i.leg})` : ""}${i.when ? `, ${i.when}` : ""}. ${i.detail}`;
}

export function summaryEmail(report: SelfCheckReport, missedNote?: string): { subject: string; body: string } {
  const c = report.counts;
  const subject = report.ok ? "Smart Journey daily check: all normal" : `Smart Journey daily check: ${report.issues.length} to look at`;
  const lines = [
    report.ok ? "All normal." : `${report.issues.length} thing${report.issues.length === 1 ? "" : "s"} to look at:`,
    ...report.issues.map(issueLine),
    "",
    `Mode: ${report.mode}${report.mode === "enforce" ? " (double bookings are refused)" : " (watch-only)"}. Smart Journey fares: ${(report.offers.live ?? (report.offers.enabled && report.offers.allowed)) ? "on" : "off"}.`,
    `Active bookings: ${c.activeBookings}. Journeys checked: ${c.legsChecked}. Live reservations: ${c.liveEntries}.`,
    `Clash flags: ${c.flaggedClashes} (real ${c.realClashes}, false alerts ${c.falseAlerts}).`,
    ...(missedNote ? ["", missedNote] : []),
    "",
    `Checked at ${fmt(Date.parse(report.ranAt))} UK time, automatically on Cloudflare. Read-only: nothing was changed.`,
    "Bookings are named by the last 8 characters of the payment reference.",
  ];
  return { subject, body: lines.join("\n") };
}

// ---------------------------------------------------------------------------------------------------
// Runner (I/O). Everything is injected so it can be tested without Cloudflare.

export type SelfCheckDeps = {
  store: KVNamespace;
  now: () => Date;
  /** Reads the inputs; throws if the ledger or bookings can't be read. */
  load: (nowMs: number) => Promise<Omit<SelfCheckInputs, "nowMs">>;
  emailOwner: (subject: string, body: string) => Promise<{ ok: boolean } | unknown>;
};

/** The London calendar day before `ymd`. */
export function dayBefore(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Which day's summary is due now. From 19:00 London time it is today's; before that, yesterday's.
 * A summary is due until it has been DELIVERED, so a missed timer or a failed email is retried on the
 * next hourly run (same evening, or the next morning, marked late), and never sent twice for a day.
 */
export function summaryDue(sentDay: string | null, ymd: string, hour: number): string | null {
  const due = hour >= DAILY_SUMMARY_HOUR ? ymd : dayBefore(ymd);
  if (sentDay === null) return null;
  return sentDay < due ? due : null;
}

const londonParts = (d: Date) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
};

type Heartbeat = { lastAttemptAt: string; lastSuccessAt: string | null; status: "ok" | "issues" | "error" };

/** One scheduled run. Never throws. Returns the report (or null if the check could not run). */
export async function runSmartJourneySelfCheck(deps: SelfCheckDeps): Promise<SelfCheckReport | null> {
  const now = deps.now();
  const nowMs = now.getTime();
  const { ymd, hour } = londonParts(now);
  const prev = (await deps.store.get(SELF_CHECK_HEARTBEAT_KEY, "json").catch(() => null)) as Heartbeat | null;
  const send = async (subject: string, body: string) => {
    try {
      await deps.emailOwner(subject, body);
      return true;
    } catch {
      return false;
    }
  };

  // The previous successful run was too long ago (e.g. the Worker failed for a day): say so once.
  const missed =
    prev?.lastSuccessAt && nowMs - Date.parse(prev.lastSuccessAt) > MISSED_RUN_MS
      ? `Note: before this run, the last completed check was ${fmt(Date.parse(prev.lastSuccessAt))}. Checks were missed in between.`
      : undefined;

  let report: SelfCheckReport;
  try {
    const inputs = await deps.load(nowMs);
    report = compareBookingsWithLedger({ ...inputs, nowMs });
  } catch (error) {
    const heartbeat: Heartbeat = { lastAttemptAt: now.toISOString(), lastSuccessAt: prev?.lastSuccessAt ?? null, status: "error" };
    await deps.store.put(SELF_CHECK_HEARTBEAT_KEY, JSON.stringify(heartbeat)).catch(() => undefined);
    // One failure email per UK day, so a long outage does not send one every hour.
    const failKey = `smart-journey:self-check:failed-alert:${ymd}`;
    if (!(await deps.store.get(failKey).catch(() => null))) {
      const sent = await send(
        "Smart Journey self-check could not run",
        [
          "The automatic Smart Journey check could not read the bookings or the reservation record just now, so this hour was not checked.",
          `Reason: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}.`,
          "Bookings and payments are not affected by this check. It will try again every hour; you will be told again tomorrow if it is still failing.",
        ].join("\n\n"),
      );
      if (sent) await deps.store.put(failKey, "1", { expirationTtl: 2 * 86400 }).catch(() => undefined);
    }
    console.error(JSON.stringify({ event: "smart_journey_self_check_failed", message: error instanceof Error ? error.message : String(error) }));
    return null;
  }

  // Immediate alert: each discrepancy once (until it clears and comes back).
  const alerted = new Set(((await deps.store.get(SELF_CHECK_ALERTED_KEY, "json").catch(() => null)) as string[] | null) ?? []);
  const fresh = report.issues.filter((i) => !alerted.has(i.key));
  let alertsDelivered = true;
  if (fresh.length) {
    alertsDelivered = await send(
      `Smart Journey alert: ${fresh.length} new ${fresh.length === 1 ? "discrepancy" : "discrepancies"}`,
      [
        "The automatic Smart Journey check found:",
        ...fresh.map(issueLine),
        "",
        "This check changed nothing and contacted no customer.",
        `Checked at ${fmt(nowMs)} UK time.`,
      ].join("\n"),
    );
  }
  // Remember what has been reported; forget what has cleared. If the email failed, try again next hour.
  const stillThere = report.issues.map((i) => i.key).filter((k) => alerted.has(k) || alertsDelivered);
  await deps.store.put(SELF_CHECK_ALERTED_KEY, JSON.stringify(stillThere)).catch(() => undefined);

  await deps.store.put(SELF_CHECK_LAST_KEY, JSON.stringify(report)).catch(() => undefined);
  await deps.store.put(`smart-journey:self-check:day:${ymd}:${String(hour).padStart(2, "0")}`, JSON.stringify(report), { expirationTtl: HISTORY_DAYS * 86400 }).catch(() => undefined);

  // Daily summary. On the very first run there is no record yet: start counting from yesterday, so the
  // first summary is today's at 19:30 rather than an immediate one.
  const sentDay = (await deps.store.get(SELF_CHECK_SUMMARY_KEY).catch(() => null)) as string | null;
  if (sentDay === null) await deps.store.put(SELF_CHECK_SUMMARY_KEY, dayBefore(ymd)).catch(() => undefined);
  const due = summaryDue(sentDay, ymd, hour);
  if (due) {
    const late = !(due === ymd && hour === DAILY_SUMMARY_HOUR);
    const { subject, body } = summaryEmail(report, missed);
    const lateNote = late ? `This is the ${due === ymd ? "" : `${due} `}summary, sent late (normally 19:30) because the 19:30 run was missed or its email failed. The figures are as checked now.` : "";
    if (await send(late ? `${subject} (sent late)` : subject, lateNote ? `${lateNote}\n\n${body}` : body))
      await deps.store.put(SELF_CHECK_SUMMARY_KEY, due).catch(() => undefined);
  }

  const heartbeat: Heartbeat = { lastAttemptAt: now.toISOString(), lastSuccessAt: now.toISOString(), status: report.ok ? "ok" : "issues" };
  await deps.store.put(SELF_CHECK_HEARTBEAT_KEY, JSON.stringify(heartbeat)).catch(() => undefined);
  return report;
}

/** Public heartbeat for the GitHub watchdog: times and status only, nothing about any booking. */
export async function selfCheckHeartbeat(store: KVNamespace | undefined): Promise<{ status: number; body: unknown }> {
  if (!store) return { status: 503, body: { error: "unavailable" } };
  const hb = (await store.get(SELF_CHECK_HEARTBEAT_KEY, "json").catch(() => null)) as Heartbeat | null;
  return { status: 200, body: hb ? { lastAttemptAt: hb.lastAttemptAt, lastSuccessAt: hb.lastSuccessAt, status: hb.status } : { lastAttemptAt: null, lastSuccessAt: null, status: "never_run" } };
}

/** Owner-only: the last full report (for the laptop comparison and the dashboard). */
export async function lastSelfCheckReport(store: KVNamespace | undefined): Promise<SelfCheckReport | null> {
  if (!store) return null;
  return ((await store.get(SELF_CHECK_LAST_KEY, "json").catch(() => null)) as SelfCheckReport | null) ?? null;
}
