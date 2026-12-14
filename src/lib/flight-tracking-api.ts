/** Owner Dashboard → More → Flight Tracking (Flighty calendar): browser client for the worker routes. */
import { request } from "@/lib/driver-accounts-api";

export type FlightTrackingStatus = "synced" | "pending" | "error" | "lookup_failed" | "waiting";

export type FlightTrackingRow = {
  identity: string;
  flightNumber: string;
  arrivalAirportCode: string;
  arrivalAirportName: string;
  departureIata: string | null;
  scheduledArrivalUtc: string | null;
  scheduledArrivalLocal: string | null;
  date: string;
  bookings: number;
  status: FlightTrackingStatus;
  statusLabel: string;
  lastSuccessAt: string | null;
  error: string | null;
  warning: string | null;
};

export type FlightTrackingView = {
  ok: true;
  message?: string;
  enabled: boolean;
  calendarName: string;
  calendarReady: boolean;
  calendarProblem: string | null;
  lastSuccessAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  counts: { synced: number; needsAttention: number; waiting: number };
  rows: FlightTrackingRow[];
};

const owner = (ownerKey: string) => ({ "X-Owner-Key": ownerKey.trim() });

export const ownerFlightTracking = {
  get: (key: string) => request<FlightTrackingView>("/owner/flight-tracking", { headers: owner(key) }),
  setEnabled: (key: string, enabled: boolean) =>
    request<FlightTrackingView>("/owner/flight-tracking/settings", { headers: owner(key), body: { enabled } }),
  retry: (key: string) => request<FlightTrackingView>("/owner/flight-tracking/retry", { headers: owner(key), body: {} }),
};
