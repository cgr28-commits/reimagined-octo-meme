/**
 * Staging only: fills the staging store with invented bookings, using the booking system's own save
 * functions so the records have their real shape. Does nothing in any other build.
 *
 * The records are built in memory and then written in one go, because Cloudflare KV can return an
 * old copy of a day list while several bookings are being added to it.
 */
import { addDaysYmd, londonYmd } from "../../../shared/upcoming-jobs";
import type { PaidBookingDetails } from "../../../shared/booking-notifications";
import type { PaidBookingRecord } from "../../../shared/paid-booking-record";
import type { JourneyStatus } from "../../../shared/tracking";
import { saveBookingJob } from "../../addresses/src/booking-job-store";
import { saveDriverVehicleProfile } from "../../addresses/src/driver-vehicle-store";
import { savePaidBookingRecord } from "../../addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, saveTrackingJob } from "../../addresses/src/tracking-store";
import { STAGING } from "./types";

const HOUR = 3_600_000;
/** Fresh times every hour, so the next collection is never long past. */
const SLOT = HOUR;
const MARK = "glasses-staging:seeded";
const KEEP_SECONDS = 2 * 24 * 3600;

type Seed = {
  ref: string; name: string; from: string; to: string; inMinutes: number; amount: number; pax: number; bags: number; vehicle: string;
  driver?: "owner" | "sam" | "alex"; pay?: string; flight?: string; airport?: "BFS" | "BHD" | "DUB"; meet?: boolean; notes?: string; done?: boolean; cash?: number;
};

const SEEDS: Seed[] = [
  { ref: "101", name: "Harriet Example", from: "14 Sample Park, Lisburn", to: "Belfast International Airport", inMinutes: -250, amount: 48, pax: 2, bags: 2, vehicle: "Saloon", driver: "owner", done: true },
  { ref: "102", name: "Marcus Testerton", from: "Belfast International Airport", to: "27 Example Avenue, Holywood", inMinutes: 45, amount: 72, pax: 3, bags: 4, vehicle: "Estate", driver: "owner", flight: "ZZ418", airport: "BFS", meet: true, notes: "One child seat. Travelling with a folding pushchair." },
  { ref: "103", name: "Priya Placeholder", from: "Sample Quay Hotel, Belfast", to: "Dublin Airport", inMinutes: 130, amount: 225, pax: 5, bags: 6, vehicle: "7-seater", driver: "sam", pay: "£130.00", notes: "Two golf bags. Ring reception on arrival.", cash: 175 },
  { ref: "104", name: "Oisin Specimen", from: "Dublin Airport", to: "3 Mock Terrace, Newry", inMinutes: 330, amount: 118, pax: 1, bags: 1, vehicle: "Saloon", driver: "sam", pay: "£70.00", flight: "ZZ902", airport: "DUB" },
  { ref: "105", name: "Wren Fictional", from: "Belfast City Airport", to: "Apartment 8, Dummy Court, Bangor", inMinutes: 400, amount: 46, pax: 2, bags: 2, vehicle: "Saloon", flight: "ZZ77", airport: "BHD" },
  { ref: "106", name: "Dana Invented", from: "Example Concert Hall, Belfast", to: "52 Pretend Road, Derry", inMinutes: 500, amount: 160, pax: 4, bags: 0, vehicle: "Estate", driver: "alex", pay: "£95.00", notes: "Meet at the side entrance." },
  { ref: "107", name: "Noel Samplesmith", from: "9 Example Hill, Belfast", to: "Dublin Airport", inMinutes: 1260, amount: 189, pax: 2, bags: 3, vehicle: "Saloon", driver: "owner" },
  { ref: "090", name: "Past Passenger", from: "Sample Street, Belfast", to: "Belfast City Airport", inMinutes: -1500, amount: 95, pax: 1, bags: 1, vehicle: "Saloon", driver: "owner", done: true },
  { ref: "091", name: "Past Passenger", from: "Sample Street, Belfast", to: "Belfast City Airport", inMinutes: -7200, amount: 64, pax: 1, bags: 1, vehicle: "Saloon", driver: "owner", done: true },
];

/** Just enough of a KV store for the save functions to write into. */
export function memoryKv() {
  const data = new Map<string, string>();
  const kv = {
    get: async (key: string, type?: unknown) => {
      const value = data.get(key) ?? null;
      const json = type === "json" || (typeof type === "object" && (type as { type?: string } | null)?.type === "json");
      return value !== null && json ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => void data.set(key, value),
    delete: async (key: string) => void data.delete(key),
    list: async ({ prefix = "" } = {}) => ({ keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
  return { data, kv: kv as unknown as KVNamespace };
}

const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export async function buildSeedRecords(now: number): Promise<Map<string, string>> {
  const { data, kv } = memoryKv();
  for (const key of ["sam", "alex"] as const) {
    const name = key === "sam" ? "Sam Sample" : "Alex Example";
    await saveDriverVehicleProfile(kv, { profileKey: key, displayName: name, email: `${key}@example.com`, mobile: "07700900555", make: "Demo", model: "Car", colour: "Grey", registration: "TEST 1", updatedAt: new Date(now).toISOString() });
  }
  for (const s of SEEDS) {
    const at = new Date(Math.round((now + s.inMinutes * 60_000) / 300_000) * 300_000);
    const ref = `GLASSES-DEMO-${s.ref}`;
    const fromAirport = Boolean(s.flight);
    const details = {
      customerName: s.name, customerEmail: "passenger@example.com", mobileNumber: "07700900555", tripLabel: `${s.from} to ${s.to}`, pickupLabel: s.from, dropoffLabel: s.to,
      returnJourney: false, tripDate: londonYmd(at), tripTime: time.format(at), returnDate: "", returnTime: "", flightNumber: s.flight ?? "", passengers: s.pax, suitcases: s.bags, vehicle: s.vehicle,
      isAirportTrip: fromAirport || /Airport/.test(s.to), isFromAirport: fromAirport, airportCode: s.airport ?? (s.to.startsWith("Dublin") ? "DUB" : "BFS"),
    } as PaidBookingDetails;
    const job = await createTrackingJobFromBooking(kv, details, ref);
    if (!job) continue;
    const status: JourneyStatus = s.done ? "completed" : "idle";
    await saveTrackingJob(kv, {
      ...job,
      journeyStatus: status,
      ...(s.done ? { journeyCompletedAt: new Date(at.getTime() + 50 * 60_000).toISOString() } : {}),
      ...(s.driver ? { assignmentStatus: "accepted" as const, assignedDriverProfileKey: s.driver, assignedDriverName: s.driver === "owner" ? "Owner" : s.driver === "sam" ? "Sam Sample" : "Alex Example" } : {}),
      ...(s.pay ? { driverPayAmount: s.pay } : {}),
    });
    await savePaidBookingRecord(kv, {
      ...details, paymentReference: ref, customerReference: `MAT-0${s.ref}`, checkoutId: "", amount: s.amount, currency: "GBP", amountPaidLabel: `£${s.amount.toFixed(2)}`, status: "paid" as never,
      createdAt: new Date(now - 72 * HOUR).toISOString(), calendarEventIds: [], trackingToken: job.token, notes: s.notes, dublinArrivalTerminal: s.airport === "DUB" ? "T1" : null,
      airportAccessOption: s.meet ? "meet-greet" : s.flight ? "free" : null, ...(s.cash ? { paymentMethod: "DEPOSIT_CASH" as const, cashBalanceDue: s.cash } : {}),
    } as unknown as PaidBookingRecord);
  }
  for (const [id, days, price] of [["GLASSES-DEMO-W1", 3, "£245.00"], ["GLASSES-DEMO-W2", 5, "£62.00"]] as const) {
    await saveBookingJob(kv, {
      id, createdAt: new Date(now - 24 * HOUR).toISOString(), status: "awaiting_payment", kind: "booking-request", customerName: "Awaiting Payment", customerEmail: "passenger@example.com", customerMobile: "07700900555",
      tripLabel: "Invented request", pickupLabel: "Example Square, Ballymena", dropoffLabel: "Dublin Airport", returnJourney: false, tripDate: addDaysYmd(londonYmd(new Date(now)), days), tripTime: "08:00",
      passengers: 2, suitcases: 2, vehicle: "Saloon", quotedPrice: price, isAirportTrip: true,
    } as Parameters<typeof saveBookingJob>[1]);
  }
  data.set("tap:guest-wifi-settings", JSON.stringify({ enabled: true, ssid: "Demo network", password: "demo-password-1", invite: { enabled: true, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: "owner", label: "Owner" }] }, shortcut: { enabled: false, name: "Taxi WiFi" } }));
  return data;
}

let inFlight: Promise<void> | null = null;
export function seedIfNeeded(store: KVNamespace, now: number): Promise<void> {
  if (!STAGING) return Promise.resolve();
  return (inFlight ??= seed(store, now).finally(() => (inFlight = null)));
}
let seededSlot = -1;
async function seed(store: KVNamespace, now: number) {
  const slot = Math.floor(now / SLOT);
  if (seededSlot === slot || (await store.get(MARK)) === String(slot)) return void (seededSlot = slot);
  const records = await buildSeedRecords(now);
  await Promise.all([...records].map(([key, value]) => store.put(key, value, { expirationTtl: KEEP_SECONDS })));
  await store.put(MARK, String(slot), { expirationTtl: KEEP_SECONDS });
  seededSlot = slot;
}
