/**
 * Counts how often the drive-to-pickup charge could not be worked out (owner, 17 Dec 2026: keep the website as it
 * is, but monitor how often this happens). The website then leaves the charge out so a booking is never blocked.
 *
 * Privacy: one empty entry per miss, holding only the day, why, the kind of trip, and whether it was a quote or a
 * payment. No address, customer, reference, fare, distance or base. Entries remove themselves after 35 days.
 * Nothing is written when the charge works, and a failure here never affects a quote or a payment.
 */
import { todayLondonDate } from "../shared/uk-time";
import type { PositioningChargeResult } from "./positioning-charge";

const PREFIX = "drive-charge-miss:";
const KEEP_SECONDS = 35 * 24 * 60 * 60;
const READ_LIMIT = 1000;

export type DriveChargeMiss = { stage: "quote" | "payment"; trip: "airport" | "address"; reason: "missing_point" | "routing_failed" };
export type DriveChargeMissCounts = { quotes: number; payments: number };
export type DriveChargeMissSummary = { last7Days: DriveChargeMissCounts; last30Days: DriveChargeMissCounts; more: boolean };

export async function recordDriveChargeMiss(
  store: KVNamespace | undefined,
  reason: PositioningChargeResult["reason"],
  miss: Omit<DriveChargeMiss, "reason">,
  now = new Date(),
): Promise<void> {
  if (!store || (reason !== "missing_point" && reason !== "routing_failed")) return;
  try {
    await store.put(`${PREFIX}${todayLondonDate(now)}:${crypto.randomUUID()}`, "", {
      expirationTtl: KEEP_SECONDS, metadata: { stage: miss.stage, trip: miss.trip, reason } satisfies DriveChargeMiss,
    });
  } catch {
    console.warn("[drive-charge-monitor] could not record a miss");
  }
}

const daysBefore = (today: string, days: number): string => new Date(Date.parse(`${today}T12:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/** Null when it can't be read, so the dashboard never shows a false zero. */
export async function readDriveChargeMisses(store: KVNamespace, now = new Date()): Promise<DriveChargeMissSummary | null> {
  try {
    const page = await store.list<DriveChargeMiss>({ prefix: PREFIX, limit: READ_LIMIT });
    const today = todayLondonDate(now);
    const count = (days: number): DriveChargeMissCounts => {
      const from = daysBefore(today, days - 1);
      const hits = page.keys.filter((k) => k.name.slice(PREFIX.length, PREFIX.length + 10) >= from);
      return { quotes: hits.filter((k) => k.metadata?.stage === "quote").length, payments: hits.filter((k) => k.metadata?.stage === "payment").length };
    };
    return { last7Days: count(7), last30Days: count(30), more: !page.list_complete };
  } catch {
    return null;
  }
}
