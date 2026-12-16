/**
 * Serves the REAL Worker (workers/addresses/src/index.ts) on localhost with in-memory storage and
 * invented bookings, so the dashboard and driver portal can be used and screenshotted safely.
 *   npx tsx scripts/unsuccessful-pickup-harness.ts     (port 8788; owner key "isolated-owner-key")
 * Point the site at it with NEXT_PUBLIC_BOOKINGS_API_URL=http://localhost:8788/bookings
 */
import { createServer } from "node:http";
import { hashToken } from "../workers/addresses/src/driver-accounts";
import { saveBookingJob } from "../workers/addresses/src/booking-job-store";
import worker from "../workers/addresses/src/index";
import { KV, booking, calendarEvents, env, sqlite, stripe } from "./unsuccessful-pickup-fakes";

const PORT = Number(process.env.UP_PORT || 8788);
const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);
const hm = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60000);

async function seed() {
  const base = { createdAt: ago(2 * 24 * 60).toISOString(), termsAcceptedAt: ago(2 * 24 * 60 + 2).toISOString(), vehicle: "Saloon", suitcases: 2, flightNumber: "EZY418" };
  const at = (minutesAgo: number) => ({ tripDate: ymd(ago(minutesAgo)), tripTime: hm(ago(minutesAgo)) });
  const job = (pickup: number) => ({ tripDate: at(pickup).tripDate, tripTime: at(pickup).tripTime, pickupAt: `${at(pickup).tripDate}T${at(pickup).tripTime}`, trackingStartedAt: ago(pickup + 40).toISOString(), arrivedPickupAt: ago(pickup + 8).toISOString() });
  // 1. Owner's own job, modelled on "customer denies making booking".
  stripe.get((await booking({ ...base, ...at(25), customerName: "Casey Example", amount: 68 }, job(25))).pi)!.timed = "pending";
  // 2. A job on the driver portal.
  const two = await booking({ ...base, ...at(35), customerName: "Robin Sample", pickupLabel: "22 Sample Avenue, Lisburn", amount: 92, customerEmail: "robin@example.invalid" }, job(35));
  // 3. An ordinary upcoming job, to show the list is otherwise unchanged.
  await booking({ ...base, ...at(-150), customerName: "Alex Ordinary", amount: 54, customerEmail: "alex@example.invalid" }, { ...job(-150), journeyStatus: "idle", trackingStartedAt: undefined, arrivedPickupAt: undefined });
  // 4. A payment whose refund fails after Stripe accepts it (matni-test-4).
  stripe.get((await booking({ ...base, ...at(60), customerName: "Morgan Invented", amount: 40, customerEmail: "morgan@example.invalid" }, job(60))).pi)!.timed = "fail";
  sqlite.prepare("INSERT INTO drivers (id, name, email, mobile, status, available, created_at, updated_at, vehicle_reg, vehicle_summary) VALUES ('d1', 'Dana Driver', 'dana@example.invalid', '07700 900456', 'approved', 1, ?, ?, 'AB12 CDE', 'Saloon')").run(base.createdAt, base.createdAt);
  sqlite.prepare("INSERT INTO driver_sessions (token_hash, driver_id, created_at, expires_at) VALUES (?, 'd1', ?, '2099-01-01T00:00:00Z')").run(await hashToken("dacc_isolated"), base.createdAt);
  sqlite.prepare("INSERT INTO job_offers (id, booking_reference, leg, mode, trip_date, status, expires_at, created_at) VALUES ('o1', ?, 'outbound', 'direct', ?, 'assigned', 'x', 'x')").run(two.ref, at(35).tripDate);
  sqlite.prepare("INSERT INTO driver_jobs (id, offer_id, booking_reference, leg, driver_id, fee_pence, trip_date, trip_time, pickup, dropoff, status, on_the_way_at, arrived_at, arrived_lat, arrived_lng, arrived_accuracy_m, created_at) VALUES ('j1', 'o1', ?, 'outbound', 'd1', 4500, ?, ?, '22 Sample Avenue, Lisburn', 'Belfast International Airport', 'arrived', ?, ?, 54.5974, -5.9302, 12, ?)").run(two.ref, at(35).tripDate, at(35).tripTime, ago(75).toISOString(), ago(43).toISOString(), base.createdAt);
  await saveBookingJob(KV, { id: two.ref, paymentReference: two.ref, status: "paid", kind: "booking", customerName: "Robin Sample", customerMobile: "07700 900789", pickupLabel: "22 Sample Avenue, Lisburn", dropoffLabel: "Belfast International Airport", ...at(35), passengers: 2, suitcases: 2, vehicle: "Saloon", createdAt: base.createdAt, updatedAt: base.createdAt } as never);
}

void seed().then(() => {
  createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url === "/__calendar") { res.end(JSON.stringify([...calendarEvents.values()])); return; }
    const waits: Promise<unknown>[] = [];
    try {
      const r = await worker.fetch(
        new Request(`http://localhost:${PORT}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined }),
        { ...env, EMAIL_CENTRE_TYPES: "unsuccessful_pickup_notice" } as never,
        { waitUntil: (p: Promise<unknown>) => void waits.push(p.catch(() => undefined)), passThroughOnException() {} } as never,
      );
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => { headers[k] = v; });
      headers["access-control-allow-origin"] = req.headers.origin ?? "*";
      res.writeHead(r.status, headers);
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (error) {
      console.error(req.url, error);
      res.writeHead(500, { "access-control-allow-origin": "*" });
      res.end("{}");
    }
  }).listen(PORT, () => console.log(`isolated Worker on http://localhost:${PORT}`));
});
