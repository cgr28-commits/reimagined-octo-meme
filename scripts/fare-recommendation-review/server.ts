/** The real Worker over HTTP with the made-up world, for the browser review. Listens on this machine only. */
import { createServer } from "node:http";
import { a2aQuoteRefKey } from "../../shared/a2a-personalised-quote";
import { applyBelfastEventAction, createBelfastEvent } from "../../shared/belfast-events";
import { bookingJobKey } from "../../shared/booking-job";
import worker from "../../workers/addresses/src/index";
import { saveA2aQuoteRequest } from "../../workers/addresses/src/a2a-quote-store";
import { writeBespokeIndexEntry } from "../../workers/addresses/src/bespoke-quote-store";
import { saveBookingJob } from "../../workers/addresses/src/booking-job-store";
import { saveShortNoticeBooking } from "../../workers/addresses/src/short-notice-store";
import { BespokeQuoteCoordinator } from "../../workers/addresses/src/bespoke-quote-coordinator";
import { BFS, bespoke, CH, ctx, data, DUB, env, job, kv, ns, request, saveSettings, settings, world } from "../fare-recommendation-world";

// "Quotation sent test" (19 Dec 2026) is stored for real, so the review can send its quotation end to end, as the
// owner did on the live dashboard. Every other request is read-only, as before. Nothing leaves this machine.
const SENT = "MATNI-BQ-261216-DDDDDD";
let sentObject: BespokeQuoteCoordinator | null = null;
function sentRecordObject() {
  if (sentObject) return sentObject;
  const storage = new Map<string, unknown>([["record", structuredClone(bespoke.get(SENT)!)]]);
  let chain: Promise<unknown> = Promise.resolve();
  sentObject = new BespokeQuoteCoordinator({
    storage: {
      async get(k: string) { return structuredClone(storage.get(k)); },
      async put(k: string, v: unknown) { storage.set(k, structuredClone(v)); },
      async delete(k: string) { storage.delete(k); },
      async setAlarm() {},
      async deleteAll() { storage.clear(); },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  } as unknown as DurableObjectState);
  return sentObject;
}
env.BESPOKE_QUOTE_COORDINATOR = {
  idFromName: (name: string) => name,
  get: (name: string) => (name === `quote:${SENT}` || name === SENT ? { fetch: (url: string, init?: RequestInit) => sentRecordObject().fetch(new Request(url, init)) } : ns.get(name)),
};
const reviewSettings = () => settings((s) => { s.version = 1; });

const seen: string[] = [];

async function seed() {
  saveSettings(reviewSettings());
  for (const [title, venueId, date] of [["Sample Concert", "croke-park", "2027-08-21"], ["Christmas Market", "belfast-city-hall", "2026-12-22"]] as const) {
    const made = createBelfastEvent({ title, category: "concert", venueId, date, summary: "Sample listing.", ownWordsConfirmed: true });
    if (!made.ok) throw new Error("event");
    const live = applyBelfastEventAction(made.record, { type: "publish" });
    if (!live.ok) throw new Error("publish");
    data.set(`bevt:${live.record.id}`, JSON.stringify(live.record));
  }
  request("MATNI-BQ-261216-AAAAAA", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30", luggage: "small bags only", pickupPlaceId: "x", destinationPlaceId: "y", groupVehicleRequested: true, specialRequirements: "One guest uses a folding wheelchair" });
  const leg = (number: number, date: string, time: string, pickup: string, destination: string) => ({ number, kind: "transfer" as const, date, time, pickup, destination });
  const SD = "Slieve Donard Hotel, Newcastle", RP = "Royal Portrush Golf Club, Portrush";
  request("MATNI-BQ-261216-BBBBBB", "business_class", {}, {
    category: "golf", event: undefined, serviceType: undefined,
    golf: { requestType: "several_days", accommodations: [], rounds: [], party: { golfers: 3, otherPassengers: 0, golfBags: 3, suitcases: 3 }, vehiclePreference: "none", phoneRegion: "GB", referral: {}, isTest: true, journeys: [leg(1, "2027-05-10", "11:00", DUB, SD), leg(2, "2027-05-11", "08:00", SD, RP), leg(3, "2027-05-11", "16:00", RP, SD), leg(4, "2027-05-13", "10:00", SD, BFS)] },
  } as never);
  // Smart Quote → quotation (18 Dec 2026): a Boxing Day trip, so the form has a fare and an explanation to use.
  request("MATNI-BQ-261216-CCCCCC", "event", { pickupAddress: CH, destinationAddress: "The Mall, Armagh", date: "2026-12-26", time: "11:00", passengers: 2, luggage: "2 suitcases" }, { event: { title: "Boxing Day Races", date: "2026-12-26", venue: "Down Royal" } });
  request(SENT, "event", { pickupAddress: CH, destinationAddress: "The Mall, Armagh", date: "2026-12-26", time: "11:00", passengers: 2, luggage: "2 suitcases" }, { event: { title: "Quotation sent test", date: "2026-12-26", venue: "Down Royal" } });
  for (const record of bespoke.values()) await writeBespokeIndexEntry(kv as never, record);
  for (const [id, patch] of [["MATNI-9001", { customerName: "Sample Boxing Day", dropoffLabel: BFS, tripDate: "2026-12-26" }], ["MATNI-9002", { customerName: "Sample City Hall", tripDate: "2026-12-22" }]] as const) {
    job(id, { pickupPlaceId: "a", dropoffPlaceId: "b", ...patch });
    await saveBookingJob(kv as never, JSON.parse(data.get(bookingJobKey(id))!));
  }
  const booking = { customerName: "Sample Quote", customerEmail: "s@example.com", mobileNumber: "07700900111", tripLabel: "Airport transfer", pickupLabel: BFS, dropoffLabel: CH, returnJourney: true, tripDate: "2027-01-14", tripTime: "18:00", returnDate: "2027-01-18", returnTime: "08:00", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true };
  await saveA2aQuoteRequest(kv as never, { reference: "MATNI-AQ-9004", paymentToken: "tok-9004", status: "AWAITING_QUOTE", createdAt: "2026-12-16T09:00:00Z", updatedAt: "2026-12-16T09:00:00Z", booking } as never);
  if (!data.has(a2aQuoteRefKey("MATNI-AQ-9004"))) throw new Error("quote");
  await saveShortNoticeBooking(kv as never, {
    reference: "MATNI-SN-9003", paymentToken: "tok-9003", status: "SHORT_NOTICE_AWAITING_APPROVAL", amount: 67, currency: "GBP", amountLabel: "£67.00", materialFingerprint: "x", createdAt: "2026-12-16T09:00:00Z", updatedAt: "2026-12-16T09:00:00Z",
    booking: { ...booking, customerName: "Sample Short Notice", returnJourney: false, returnDate: "", returnTime: "", tripDate: "2026-12-17" },
  } as never);
}

void seed().then(() =>
  createServer(async (q, s) => {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };
    const url = new URL(q.url ?? "/", "http://127.0.0.1");
    if (q.method === "OPTIONS") return void s.writeHead(204, cors).end();
    // Review controls: switch the feature off and on, change an enquiry, list what the page asked for.
    if (url.pathname === "/review/switch") env.OWNER_FARE_RECOMMENDATIONS = url.searchParams.get("on") === "1" ? "1" : "0";
    if (url.pathname === "/review/passengers") bespoke.get("MATNI-BQ-261216-AAAAAA")!.journey.passengers = Number(url.searchParams.get("n"));
    // The owner changes his prices after sending (holiday rates off), and back.
    if (url.pathname === "/review/prices-moved") {
      saveSettings(url.searchParams.get("on") === "1" ? settings((x) => { x.version = 2; x.christmas = { ...x.christmas, enabled: false }; x.specialDateFares = []; }) : reviewSettings());
    }
    if (url.pathname.startsWith("/review/")) return void s.writeHead(200, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify(seen));
    const chunks: Buffer[] = [];
    for await (const c of q) chunks.push(c as Buffer);
    // Owner actions are logged with their reference, so the review can prove only the sent test record changed.
    const ref = url.pathname.endsWith("/bespoke-quotes/action") ? (JSON.parse(Buffer.concat(chunks).toString() || "{}") as { reference?: string }).reference : undefined;
    seen.push(`${q.method} ${url.pathname}${ref ? ` ${ref}` : ""}`);
    const headers = Object.fromEntries(Object.entries(q.headers).filter(([k]) => k.startsWith("x-"))) as Record<string, string>;
    world.clock += 1;
    const r = await worker.fetch(
      new Request(`https://worker.test${q.url}`, { method: q.method, headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", ...headers }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }),
      env as never, ctx as never,
    );
    s.writeHead(r.status, { ...cors, "Content-Type": "application/json" }).end(await r.text());
  }).listen(8787, "127.0.0.1", () => console.log("review server ready")),
);
