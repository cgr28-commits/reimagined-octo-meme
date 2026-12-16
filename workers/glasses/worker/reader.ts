/**
 * Reads bookings for the glasses. This Worker has no public address: only the glasses Worker can
 * call it, through a private Cloudflare binding. It reuses the booking system's own read functions
 * through a store that refuses to write, and removes contact details before anything leaves.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { parseTapWifiOwnerSettings, DEFAULT_TAP_WIFI_OWNER } from "../../../shared/tap-wifi";
import { addDaysYmd, londonYmd } from "../../../shared/upcoming-jobs";
import { listBookingJobsForDate } from "../../addresses/src/booking-job-store";
import { listOwnerVehicleProfileOptions } from "../../addresses/src/driver-vehicle-store";
import { getPaidBookingRecord } from "../../addresses/src/paid-booking-store";
import { listTrackingJobsForDateRange } from "../../addresses/src/tracking-store";
import type { PaidBookingRecord } from "../../../shared/paid-booking-record";
import type { TrackingJobRecord } from "../../../shared/tracking";
import { toJourney, toMoneyBookings, type JourneysRead, type MoneyRead } from "./adapt";
import { seedIfNeeded } from "./staging-seed";
import { STAGING } from "./types";

type ReaderEnv = { BOOKINGS: KVNamespace };
const OUTSTANDING_DAYS_AHEAD = 60;

/** Counts reads, and has no way to write. */
export function readOnlyStore(store: KVNamespace): { store: KVNamespace; reads: () => number } {
  let reads = 0;
  const refuse = () => {
    throw new Error("The glasses may not write to the booking store.");
  };
  const facade = {
    get: (...args: unknown[]) => {
      reads++;
      return (store.get as (...a: unknown[]) => unknown)(...args);
    },
    list: (...args: unknown[]) => {
      reads++;
      return (store.list as (...a: unknown[]) => unknown)(...args);
    },
    getWithMetadata: refuse,
    put: refuse,
    delete: refuse,
  };
  return { store: facade as unknown as KVNamespace, reads: () => reads };
}

async function paidFor(store: KVNamespace, jobs: TrackingJobRecord[]): Promise<Map<string, PaidBookingRecord>> {
  const refs = [...new Set(jobs.map((j) => j.paymentReference?.trim()).filter((r): r is string => Boolean(r)))];
  const found = await Promise.all(refs.map((r) => getPaidBookingRecord(store, r)));
  return new Map(found.filter((r): r is PaidBookingRecord => Boolean(r)).map((r) => [r.paymentReference, r]));
}

export default class GlassesReader extends WorkerEntrypoint<ReaderEnv> {
  async fetch(): Promise<Response> {
    return new Response("Not found", { status: 404 });
  }

  /** Today and tomorrow only: two day lists and the jobs on them, never the whole booking list. */
  async journeys(): Promise<JourneysRead> {
    if (STAGING) await seedIfNeeded(this.env.BOOKINGS, Date.now());
    const { store, reads } = readOnlyStore(this.env.BOOKINGS);
    const today = londonYmd(new Date());
    const [jobs, wifiRaw] = await Promise.all([listTrackingJobsForDateRange(store, today, addDaysYmd(today, 1)), store.get("tap:guest-wifi-settings", "json")]);
    const paid = await paidFor(store, jobs);
    const wifi = parseTapWifiOwnerSettings(wifiRaw) ?? DEFAULT_TAP_WIFI_OWNER;
    return {
      journeys: jobs.map((j) => toJourney(j, j.paymentReference ? paid.get(j.paymentReference.trim()) : undefined)).filter((j) => j !== null),
      // The password and network name stay behind.
      wifi: { ...wifi, ssid: "", password: "" },
      reads: reads(),
    };
  }

  /** This month so far and tomorrow, plus requests awaiting payment. Asked for rarely. */
  async money(): Promise<MoneyRead> {
    if (STAGING) await seedIfNeeded(this.env.BOOKINGS, Date.now());
    const { store, reads } = readOnlyStore(this.env.BOOKINGS);
    const today = londonYmd(new Date());
    const weekAgo = addDaysYmd(today, -6);
    const monthStart = `${today.slice(0, 8)}01`;
    // A few days before the month, for journeys finished after midnight on the 1st.
    const from = addDaysYmd(monthStart < weekAgo ? monthStart : weekAgo, -2);
    const jobs = await listTrackingJobsForDateRange(store, from, addDaysYmd(today, 1));
    const paid = await paidFor(store, jobs);
    const days = Array.from({ length: OUTSTANDING_DAYS_AHEAD + 1 }, (_, i) => addDaysYmd(today, i));
    const waiting = (await Promise.all(days.map((d) => listBookingJobsForDate(store, d)))).flat().filter((j) => j.status === "awaiting_payment");
    return {
      bookings: toMoneyBookings(jobs, paid),
      bookingJobs: waiting.map((j) => ({ id: j.id, status: j.status, tripDate: j.tripDate, quotedPrice: j.quotedPrice })),
      reads: reads(),
    };
  }

  async drivers(): Promise<{ key: string; name: string }[]> {
    if (STAGING) await seedIfNeeded(this.env.BOOKINGS, Date.now());
    const { store } = readOnlyStore(this.env.BOOKINGS);
    return (await listOwnerVehicleProfileOptions(store, [])).filter((p) => p.profileKey !== "owner").map((p) => ({ key: p.profileKey, name: p.displayName }));
  }
}
