/**
 * Counts how often a website price was worked out without the drive-to-pickup charge because the drive could not
 * be measured (owner, 17 Dec 2026: keep the website as it is, but monitor how often this happens).
 *
 * Off unless DRIVE_CHARGE_MONITOR_ENABLED = "1". It counts price checks, not customers, bookings or lost money.
 * Payment is not counted: a signed quote keeps the fare the customer was shown, and a re-priced fare that differs
 * from it is refused, so a missed charge always appears at the price check first.
 *
 * The customer never waits for it. Writing happens after the answer (waitUntil) and any failure is ignored.
 * Privacy: one empty entry holding only the day, why, and airport or address trip. Removed after 35 days.
 *
 * Cost: nothing is read or written while the charge works. During a failure, at most WRITES_PER_HOUR writes an hour
 * per running copy of the Worker; after that the total is marked as a minimum. The dashboard reads at most READ_PAGES
 * lists of 1,000, newest first, so a busy day can only hide older days, and that is shown as "at least" too.
 */
import { todayLondonDate } from "../shared/uk-time";
import type { PositioningChargeResult } from "./positioning-charge";

const PREFIX = "drive-charge-miss:";
const KEEP_SECONDS = 35 * 86_400;
const READ_PAGES = 5;
export const WRITES_PER_HOUR = 120;

export type DriveChargeMonitorEnv = { DRIVE_CHARGE_MONITOR_ENABLED?: string; TRACKING_STORE?: KVNamespace };
export type DriveChargeMiss = { trip: "airport" | "address"; reason: "missing_point" | "routing_failed"; capped?: true };
export type DriveChargeMissCount = { priceChecks: number; atLeast: boolean };
export type DriveChargeMisses =
  | { status: "off" }
  | { status: "unavailable" }
  | { status: "on"; last7Days: DriveChargeMissCount; last30Days: DriveChargeMissCount };

const monitorOn = (env: DriveChargeMonitorEnv | undefined) => env?.DRIVE_CHARGE_MONITOR_ENABLED === "1";
/** Days count down, so the newest entries are listed first. */
const dayKey = (day: string) => `${PREFIX}${99_999_999 - Number(day.replaceAll("-", ""))}:`;
const daysBefore = (today: string, days: number) => new Date(Date.parse(`${today}T12:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

let hour = -1;
let writes = 0;
let more = false;

/** Returns at once. `leftOut` says whether the charge would have changed this fare (some fares never include it). */
export function noteDriveChargeMiss(
  env: DriveChargeMonitorEnv | undefined,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  reason: PositioningChargeResult["reason"],
  trip: DriveChargeMiss["trip"],
  leftOut: () => boolean,
  now = new Date(),
): void {
  if (!monitorOn(env) || !ctx || !env?.TRACKING_STORE || (reason !== "missing_point" && reason !== "routing_failed")) return;
  try {
    if (!leftOut()) return;
    const thisHour = Math.floor(now.getTime() / 3_600_000);
    if (thisHour !== hour) { hour = thisHour; writes = 0; more = false; }
    if (more) return;
    writes += 1;
    more = writes >= WRITES_PER_HOUR;
    const metadata: DriveChargeMiss = { trip, reason, ...(more ? { capped: true } : {}) };
    ctx.waitUntil(
      env.TRACKING_STORE.put(`${dayKey(todayLondonDate(now))}${crypto.randomUUID()}`, "", { expirationTtl: KEEP_SECONDS, metadata })
        .catch(() => console.warn("[drive-charge-monitor] could not record a miss")),
    );
  } catch {
    console.warn("[drive-charge-monitor] could not record a miss");
  }
}

/** Off and unreadable are said plainly, never shown as zero. */
export async function readDriveChargeMisses(env: DriveChargeMonitorEnv, now = new Date()): Promise<DriveChargeMisses> {
  if (!monitorOn(env)) return { status: "off" };
  if (!env.TRACKING_STORE) return { status: "unavailable" };
  try {
    const today = todayLondonDate(now);
    const keys: KVNamespaceListKey<DriveChargeMiss>[] = [];
    let cursor: string | undefined;
    let complete = false;
    for (let page = 0; page < READ_PAGES && !complete; page += 1) {
      const result = await env.TRACKING_STORE.list<DriveChargeMiss>({ prefix: PREFIX, ...(cursor ? { cursor } : {}) });
      keys.push(...result.keys);
      complete = result.list_complete;
      if (!result.list_complete) cursor = result.cursor;
    }
    const count = (days: number): DriveChargeMissCount => {
      const oldest = dayKey(daysBefore(today, days - 1));
      const inside = (name: string) => name.slice(0, oldest.length) <= oldest;
      const hits = keys.filter((k) => inside(k.name));
      return { priceChecks: hits.length, atLeast: (!complete && hits.length === keys.length) || hits.some((k) => k.metadata?.capped) };
    };
    return { status: "on", last7Days: count(7), last30Days: count(30) };
  } catch {
    return { status: "unavailable" };
  }
}
