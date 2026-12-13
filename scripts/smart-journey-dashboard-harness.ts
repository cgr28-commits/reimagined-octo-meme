/**
 * Smart Journey Stage 1c — isolated dashboard harness.
 *
 * Serves the owner-only Smart Journey routes from IN-MEMORY storage with anonymised sample data, so
 * the dashboard can be reviewed and screenshotted without touching live bookings, availability,
 * payments or customers. Nothing here reads or writes Cloudflare storage.
 *
 *   npx tsx scripts/smart-journey-dashboard-harness.ts            # stand-in roads (no network)
 *   SJ_REAL_ROADS=1 npx tsx scripts/smart-journey-dashboard-harness.ts   # real public road routes
 *
 * Listens on SJ_HARNESS_PORT (default 8799). Owner key: SJ_HARNESS_OWNER_KEY (default below).
 */
import { createServer } from "node:http";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { reindexTrackingJobDate, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { saveBookingSettings, getBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { handleOwnerSmartJourney, isOwnerSmartJourneyPath } from "../workers/addresses/src/smart-journey-handlers";

export const HARNESS_OWNER_KEY = process.env.SJ_HARNESS_OWNER_KEY || "isolated-harness-owner-key";
const PORT = Number(process.env.SJ_HARNESS_PORT || 8799);
const REAL_ROADS = process.env.SJ_REAL_ROADS === "1";

/* In-memory store: the only storage this harness ever touches. */
const data = new Map<string, string>();
const kv = {
  async get(key: string, type?: string) {
    const v = data.get(key);
    return v == null ? null : type === "json" ? JSON.parse(v) : v;
  },
  async put(key: string, value: string) {
    data.set(key, value);
  },
  async delete(key: string) {
    data.delete(key);
  },
  async list(opts?: { prefix?: string }) {
    const keys = [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

const standInRoads: SjRouteProvider = async (a, b) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
};
const noNetwork = (async () => {
  throw new Error("No network in the stand-in harness");
}) as typeof fetch;

const env = { OWNER_ACCESS_KEY: HARNESS_OWNER_KEY, TRACKING_STORE: kv } as never;
const deps = REAL_ROADS ? {} : { routes: standInRoads, fetchImpl: noNetwork };

/* ---------------------------------------------------------------- sample data (anonymised, areas only) */

const P = (label: string, lat: number, lng: number) => ({ label, lat, lng });
const WHITECROSS = P("Whitecross area, Co. Armagh BT60", 54.2117, -6.525);
const LISBURN = P("Lisburn BT28", 54.5162, -6.058);
const BELFAST = P("Belfast city centre BT1", 54.5973, -5.9301);
const COLERAINE = P("Coleraine BT52", 55.1325, -6.6646);
const GLENGORMLEY = P("Glengormley BT36", 54.6767, -5.9578);
const BANGOR = P("Bangor BT20", 54.6536, -5.6681);

function booking(ref: string, o: Partial<PaidBookingRecord>): PaidBookingRecord {
  return {
    paymentReference: ref,
    customerReference: `MAT-${ref}`,
    checkoutId: `harness-${ref}`,
    amount: 0,
    currency: "GBP",
    amountPaidLabel: "",
    originalAmount: 0,
    amountRefunded: 0,
    customerName: "Sample passenger",
    customerEmail: "sample@example.invalid",
    mobileNumber: "07700900000",
    tripLabel: "Sample",
    returnJourney: false,
    passengers: 1,
    suitcases: 1,
    vehicle: "Standard Saloon (1–4 passengers)",
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: "2026-12-01T10:00:00.000Z",
    ...o,
  } as unknown as PaidBookingRecord;
}

async function owner(method: string, path: string, body?: unknown) {
  const r = await handleOwnerSmartJourney(
    new Request(`https://harness.invalid${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Owner-Key": HARNESS_OWNER_KEY },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    deps,
  );
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as Record<string, any>;
}

export async function seed() {
  // 15 Dec: the Armagh job (area only) — Whitecross area to Belfast City Airport, confirmed and paid.
  await savePaidBookingRecord(kv, booking("SJH-ARMAGH", {
    tripDate: "2026-12-15", tripTime: "08:00", pickupLabel: WHITECROSS.label, dropoffLabel: "George Best Belfast City Airport",
    pickupLat: WHITECROSS.lat, pickupLng: WHITECROSS.lng, dropoffLat: 54.6181, dropoffLng: -5.8725,
    isAirportTrip: true, airportCode: "BHD", isFromAirport: false, tripLabel: "Airport drop-off",
  } as never));
  // 18 Dec: Dublin Airport collection, offered to another driver and not accepted yet (provisional).
  await savePaidBookingRecord(kv, booking("SJH-DUB", {
    tripDate: "2026-12-18", tripTime: "17:30", pickupLabel: "Dublin Airport", dropoffLabel: BELFAST.label,
    pickupLat: 53.4264, pickupLng: -6.2499, dropoffLat: BELFAST.lat, dropoffLng: BELFAST.lng,
    isAirportTrip: true, airportCode: "DUB", isFromAirport: true, tripLabel: "Airport pickup",
  } as never));
  await saveTrackingJob(kv, { token: "sjh-dub", paymentReference: "SJH-DUB", journeyLeg: "outbound", tripDate: "2026-12-18", tripTime: "17:30", pickupLabel: "Dublin Airport", dropoffLabel: BELFAST.label, assignmentStatus: "pending", assignedDriverName: "Driver B", pickupAt: "2026-12-18T17:30", createdAt: "2026-12-01T10:00:00.000Z" } as never);
  await reindexTrackingJobDate(kv, "sjh-dub", "1900-01-01", "2026-12-18");
  // 19 Dec: a job another driver has accepted (listed separately, not on your car).
  await savePaidBookingRecord(kv, booking("SJH-OTHER", {
    tripDate: "2026-12-19", tripTime: "11:00", pickupLabel: BANGOR.label, dropoffLabel: "Belfast International Airport",
    pickupLat: BANGOR.lat, pickupLng: BANGOR.lng, dropoffLat: 54.6575, dropoffLng: -6.2158,
    isAirportTrip: true, airportCode: "BFS", isFromAirport: false, tripLabel: "Airport drop-off",
  } as never));
  await saveTrackingJob(kv, { token: "sjh-other", paymentReference: "SJH-OTHER", journeyLeg: "outbound", tripDate: "2026-12-19", tripTime: "11:00", pickupLabel: BANGOR.label, dropoffLabel: "Belfast International", assignmentStatus: "accepted", assignedDriverName: "Driver B", pickupAt: "2026-12-19T11:00", createdAt: "2026-12-01T10:00:00.000Z" } as never);
  await reindexTrackingJobDate(kv, "sjh-other", "1900-01-01", "2026-12-19");

  // Availability block on 16 Dec (read-only for Smart Journey).
  const settings = await getBookingSettings(kv);
  await saveBookingSettings(kv, {
    ...settings,
    unavailablePeriods: [{ id: "harness-block", startLocal: "2026-12-16T12:00", endLocal: "2026-12-16T15:00", mode: "no_availability", note: "Sample block", createdAt: "2026-12-01T10:00:00.000Z" } as never],
  });

  // Manual journeys through the owner routes, exactly as the dashboard adds them.
  const ots = await owner("POST", "/owner/smart-journey/journeys", { journey: { kind: "external_booking", externalSource: "ots", confirmed: false, label: "OTS job (still being arranged)", date: "2026-12-15", time: "15:30", from: LISBURN, to: { airportCode: "BFS" } } });
  await owner("POST", "/owner/smart-journey/journeys", { journey: { kind: "personal", label: "Personal", date: "2026-12-15", time: "19:00", endTime: "21:00", from: GLENGORMLEY, to: GLENGORMLEY } });
  await owner("POST", "/owner/smart-journey/journeys", { journey: { kind: "school_run", label: "School run", date: "2026-12-14", time: "07:45", from: BELFAST, to: COLERAINE, recurrence: { weekdays: [1, 3, 5], until: "2027-01-29", skipDates: ["2026-12-24"] } } });
  await owner("POST", "/owner/smart-journey/journeys", { journey: { kind: "planned_empty", label: "Driving to Derry anyway", date: "2026-12-17", time: "10:00", from: { label: "Home", lat: 54.66598, lng: -5.97026 }, to: { airportCode: "LDY" } } });
  // The owner says the car waits in Belfast between the Armagh drop-off and the OTS job.
  await owner("POST", "/owner/smart-journey/choices", { afterId: "SJH-ARMAGH", beforeId: `manual:${ots.journey.id}`, choice: "stay" });

  // Saved opportunities: one that still fits, one whose source booking is then rescheduled.
  await owner("POST", "/owner/smart-journey/opportunities", { from: BELFAST, to: P("Newry BT35", 54.1751, -6.3402), date: "2026-12-15", time: "06:30", type: "standard", label: "Phone enquiry – Newry" });
  await owner("POST", "/owner/smart-journey/opportunities", { from: LISBURN, to: P("Banbridge BT32", 54.3487, -6.2703), date: "2026-12-18", time: "13:00", type: "standard", label: "Email enquiry – Banbridge" });
  await savePaidBookingRecord(kv, booking("SJH-DUB", {
    tripDate: "2026-12-18", tripTime: "19:45", pickupLabel: "Dublin Airport", dropoffLabel: BELFAST.label,
    pickupLat: 53.4264, pickupLng: -6.2499, dropoffLat: BELFAST.lat, dropoffLng: BELFAST.lng,
    isAirportTrip: true, airportCode: "DUB", isFromAirport: true, tripLabel: "Airport pickup",
  } as never));
}

/* ---------------------------------------------------------------- stand-in address lookup */

const ADDRESS_BOOK = [
  { id: "sj-armagh", mainText: "Armagh", secondaryText: "Co. Armagh BT61", lat: 54.3503, lng: -6.6528 },
  { id: "sj-newry", mainText: "Newry", secondaryText: "Co. Down BT35", lat: 54.1751, lng: -6.3402 },
  { id: "sj-lisburn", mainText: "Lisburn", secondaryText: "Co. Antrim BT28", lat: 54.5162, lng: -6.058 },
  { id: "sj-banbridge", mainText: "Banbridge", secondaryText: "Co. Down BT32", lat: 54.3487, lng: -6.2703 },
  { id: "sj-belfast", mainText: "Belfast city centre", secondaryText: "Belfast BT1", lat: 54.5973, lng: -5.9301 },
  { id: "sj-portadown", mainText: "Portadown", secondaryText: "Co. Armagh BT62", lat: 54.4231, lng: -6.4445 },
];

function addresses(url: URL) {
  const id = url.searchParams.get("id");
  if (id) {
    const a = ADDRESS_BOOK.find((x) => x.id === id);
    return a ? { address: `${a.mainText}, ${a.secondaryText}`, displayAddress: `${a.mainText}, ${a.secondaryText}`, placeId: a.id, lat: a.lat, lng: a.lng, countryCode: "GB" } : { error: "Not found" };
  }
  const q = (url.searchParams.get("q") ?? "").toLowerCase();
  return {
    suggestions: ADDRESS_BOOK.filter((a) => `${a.mainText} ${a.secondaryText}`.toLowerCase().includes(q)).map((a) => ({
      id: a.id, label: `${a.mainText}, ${a.secondaryText}`, address: `${a.mainText}, ${a.secondaryText}`, mainText: a.mainText, secondaryText: a.secondaryText,
    })),
  };
}

/* ---------------------------------------------------------------- server */

export async function startHarness() {
  await seed();
  const server = createServer(async (req, res) => {
    const cors = {
      "Access-Control-Allow-Origin": req.headers.origin || "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Owner-Key, Accept",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Content-Type": "application/json",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors).end();
      return;
    }
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      if (url.pathname === "/__reset" && req.method === "POST") {
        data.clear();
        await seed();
        res.writeHead(200, cors).end(JSON.stringify({ reset: true }));
        return;
      }
      if (url.pathname === "/addresses") {
        res.writeHead(200, cors).end(JSON.stringify(addresses(url)));
        return;
      }
      if (isOwnerSmartJourneyPath(url.pathname)) {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const r = await handleOwnerSmartJourney(new Request(url.toString(), { method: req.method, headers, body: req.method === "GET" || req.method === "DELETE" ? undefined : body }), env, deps);
        res.writeHead(r.status, cors).end(JSON.stringify(r.body));
        return;
      }
      res.writeHead(404, cors).end(JSON.stringify({ error: "Not found" }));
    } catch (e) {
      res.writeHead(500, cors).end(JSON.stringify({ error: String(e) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  console.log(`Smart Journey harness on http://localhost:${PORT} (${REAL_ROADS ? "real road routes" : "stand-in roads"}; in-memory storage only)`);
  return server;
}

if (process.argv[1]?.endsWith("smart-journey-dashboard-harness.ts")) {
  void startHarness();
}
