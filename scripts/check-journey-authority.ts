/**
 * One lock per journey (#1411, #1464). The real handlers on in-memory storage and the real driver database schema, with
 * competing routes interleaved at the worst moments. Fictional people only; every outside call is refused.
 * Run: npm run test:safe -- scripts/check-journey-authority.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { handleDriverAcceptConfirmRequest, handleBookingJobAssignDriverRequest } from "../workers/addresses/src/booking-job-handlers";
import { getBookingJob, saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { DRIVER_ACCOUNT_SESSION_HEADER, hashToken, type D1Like, type D1PreparedLike } from "../workers/addresses/src/driver-accounts";
import { handleDriverAssignmentResponseRequest, handleDriverAssignRequest, handleDriverDeassignRequest } from "../workers/addresses/src/driver-assignment-handlers";
import { buildDriverJobsDeps } from "../workers/addresses/src/driver-jobs-wiring";
import { handleDriverJobsRequest, runDriverJobsMaintenance } from "../workers/addresses/src/driver-jobs";
import { createDriverPortalLink, exchangeDriverPortalLink } from "../workers/addresses/src/driver-portal-session";
import { authorityReport, claimJourney, NOBODY, noticeOnce, readHolder } from "../workers/addresses/src/journey-authority";
import { jobsAsHeld } from "../workers/addresses/src/journey-authority-records";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, findTrackingJobsByPaymentReference, getTrackingJob, saveTrackingJob } from "../workers/addresses/src/tracking-store";

let passed = 0;
const ok = (name: string) => { passed++; console.log(`OK  ${name}`); };
let outside: string[] = [];
globalThis.fetch = (async (_: unknown, init?: RequestInit) => { outside.push(String(init?.body ?? "")); return Response.json({ id: "fictional-email", success: "true" }); }) as typeof fetch;
const quiet = console.error;
console.error = (...a: unknown[]) => { if (!/^journey /.test(String(a[0]))) quiet(...a); };
console.warn = () => undefined;

// ── stores ──────────────────────────────────────────────────────────────────────────────────────
const rows = new Map<string, string>();
let failPut: ((key: string) => boolean) | null = null;
const kv = {
  get: async (key: string, type?: string | { type?: string }) => {
    const value = rows.get(key) ?? null;
    return value !== null && (type === "json" || (type as { type?: string })?.type === "json") ? JSON.parse(value) : value;
  },
  put: async (key: string, value: string) => { if (failPut?.(key)) throw new Error("storage down"); rows.set(key, String(value)); },
  delete: async (key: string) => void rows.delete(key),
  list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ keys: [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
} as unknown as KVNamespace;

const sqlite = new DatabaseSync(":memory:");
const files = readdirSync("workers/addresses/migrations/driver-db").sort();
for (const file of files) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}`, "utf8"));
/** Runs once, just before the next batch: another route getting in first. */
let beforeBatch: (() => Promise<void>) | null = null;
let down = false;
let loseReply = false;
type Made = D1PreparedLike & { _run(): unknown };
const make = (sql: string, values: unknown[] = []): Made => {
  const up = <T>(f: () => T) => { if (down) throw new Error("D1 is down"); return f(); };
  return {
    bind: (...v: unknown[]) => make(sql, v),
    first: async <T>() => up(() => (sqlite.prepare(sql).get(...(values as never[])) as T) ?? null),
    all: async <T>() => up(() => ({ results: sqlite.prepare(sql).all(...(values as never[])) as T[] })),
    run: async () => up(() => sqlite.prepare(sql).run(...(values as never[]))),
    _run: () => sqlite.prepare(sql).run(...(values as never[])),
  } as Made;
};
const db: D1Like = {
  prepare: (sql) => make(sql),
  batch: async (statements) => {
    const first = beforeBatch;
    beforeBatch = null;
    if (first) await first();
    if (down) throw new Error("D1 is down");
    sqlite.exec("BEGIN");
    try {
      const out = statements.map((s) => (s as Made)._run());
      sqlite.exec("COMMIT");
      if (loseReply) { loseReply = false; throw new Error("network lost"); }
      return out;
    } catch (error) {
      if (!/network lost/.test(String(error))) sqlite.exec("ROLLBACK");
      throw error;
    }
  },
};
const env = { TRACKING_STORE: kv, DRIVER_DB: db, JOURNEY_AUTHORITY: "enforce", OWNER_ACCESS_KEY: "test-owner", DRIVER_ACCESS_KEY: "test-driver", RESEND_API_KEY: "re_test_invented" };
const off = { ...env, JOURNEY_AUTHORITY: undefined, DRIVER_DB: undefined };
const record = { ...env, JOURNEY_AUTHORITY: "record" };

// ── people, bookings and routes ─────────────────────────────────────────────────────────────────
const sam = fictionalCustomer(2);
const pat = fictionalCustomer(3);
type Person = typeof sam;
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + n * 86_400_000));
type Leg = "outbound" | "return";
let n = 0;
async function book(returnJourney = false) {
  const c = fictionalCustomer(0);
  const reference = `LOCKTEST${++n}`;
  const b = {
    paymentReference: reference, checkoutId: `checkout-${n}`, amount: 120, currency: "GBP", amountPaidLabel: "£120.00", customerName: c.name, customerEmail: c.email, mobileNumber: c.mobile,
    tripLabel: "Transfer", pickupLabel: c.address, dropoffLabel: "Belfast International Airport", returnJourney, tripDate: day(20), tripTime: "10:00",
    ...(returnJourney ? { returnDate: day(25), returnTime: "18:00" } : {}), passengers: 1, suitcases: 1, status: "paid", createdAt: new Date().toISOString(), calendarEventIds: [],
  };
  await savePaidBookingRecord(kv, b as never);
  await createTrackingJobFromBooking(kv, { ...b, customerMobile: c.mobile } as never, reference);
  await saveBookingJob(kv, { ...b, id: reference, kind: "booking-request", customerMobile: c.mobile, vehicle: "", isAirportTrip: true } as never);
  const job = async (leg: Leg = "outbound") => (await findTrackingJobsByPaymentReference(kv, reference)).find((j) => (j.journeyLeg === "return" ? "return" : "outbound") === leg)!;
  const who = async (leg: Leg = "outbound") => { const j = await job(leg); return [j.assignedDriverName ?? null, j.assignmentStatus ?? null]; };
  const held = async (leg: Leg = "outbound") => { const h = await readHolder(db, reference, leg); return h && [h.kind, h.name, h.state]; };
  return { reference, job, who, held };
}
type Booking = Awaited<ReturnType<typeof book>>;
type Reply = { status: number; body: { error?: string; acceptUrl?: string; offerId?: string; ok?: boolean; needsDriver?: Array<{ reference: string; leg: string }>; offers?: unknown[] } };
const reply = async (r: Response): Promise<Reply> => ({ status: r.status, body: (await r.json()) as Reply["body"] });
const post = (body: object, headers: Record<string, string> = { "X-Owner-Key": "test-owner" }, path = "/x") => new Request(`https://worker.example${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const details = (p: Person, pay: string) => ({ driverFirstName: p.name, driverEmail: p.email, driverMobile: p.mobile, driverCarMake: "Skoda", driverCarModel: "Superb", driverCarColour: "Black", driverReg: "TST 1000", driverPayAmount: pay });
const ask = async (b: Booking, p: Person, leg: Leg = "outbound", e: object = env, pay = "40") => reply(await handleDriverAssignRequest(post({ token: (await b.job(leg)).token, ...details(p, pay) }), e as never, null));
const askWhole = async (b: Booking, p: Person, e: object = env) => reply(await handleBookingJobAssignDriverRequest(post({ id: b.reference, ...details(p, "40") }), e as never, null));
const takeBack = async (b: Booking, leg: Leg = "outbound", e: object = env) => reply(await handleDriverDeassignRequest(post({ token: (await b.job(leg)).token }), e as never, null));
const linkOf = (r: Reply) => new URL(r.body.acceptUrl!).searchParams.get("token")!;
const byLink = async (token: string, action = "accept", e: object = env) => reply(await handleDriverAcceptConfirmRequest(post({ token, action }, {}), e as never, null));
const myJobs = async (b: Booking, p: Person, action = "accept", leg: Leg = "outbound", e: object = env) =>
  reply(await handleDriverAssignmentResponseRequest(post({ token: (await b.job(leg)).token, action }, { "X-Driver-Session": await sessionFor(p) }), e as never, null));
const sessions = new Map<string, string>();
async function sessionFor(p: Person): Promise<string> {
  if (!sessions.has(p.name)) {
    const token = await createDriverPortalLink(kv, { profileKey: p.name.toLowerCase().replace(/\s+/g, "-"), driverName: p.name });
    const made = (await exchangeDriverPortalLink(kv, token)) as unknown as Record<string, unknown>;
    sessions.set(p.name, Object.values(made).find((v): v is string => typeof v === "string" && v.startsWith("dps_"))!);
  }
  return sessions.get(p.name)!;
}

const portalDeps = (e: object) => buildDriverJobsDeps(e as never, { ownerAuthorized: (r) => r.headers.get("X-Owner-Key") === "test-owner", corsHeaders: () => ({}) });
const portal = async (path: string, body: object | null, headers: Record<string, string> = { "X-Owner-Key": "test-owner" }, e: object = env) =>
  reply((await handleDriverJobsRequest(body ? post(body, headers, path) : new Request(`https://worker.example${path}`, { headers }), e as never, portalDeps(e)))!);

const LEE = { [DRIVER_ACCOUNT_SESSION_HEADER]: "dacc_lee" };
async function addPortalDriver() {
  const at = new Date().toISOString();
  sqlite.prepare("INSERT INTO drivers (id, name, email, mobile, status, available, vehicle_reg, vehicle_summary, created_at, updated_at) VALUES ('drv_lee', 'Lee Sample', 'lee@example.com', '07700 900888', 'approved', 1, 'TST 2000', 'Black Skoda', ?, ?)").run(at, at);
  for (const kind of ["operator_licence", "phv_driver_licence", "dvla_licence", "vehicle_licence", "insurance"])
    sqlite.prepare("INSERT INTO driver_documents (id, driver_id, kind, expires_on, status, submitted_at) VALUES (?, 'drv_lee', ?, ?, 'accepted', ?)").run(`doc_${kind}`, kind, day(400), at);
  sqlite.prepare("INSERT INTO driver_sessions (token_hash, driver_id, created_at, expires_at) VALUES (?, 'drv_lee', ?, ?)").run(await hashToken("dacc_lee"), at, new Date(Date.now() + 86_400_000).toISOString());
}
const leeAnswers = (offerId: string, action = "accept", e: object = env) => portal("/driver-portal/jobs/offer-response", { offerId, action }, LEE, e);
const offerTo = (b: Booking, leg: Leg = "outbound", e: object = env, mode = "fixed") => portal("/owner/driver-jobs/offers", { reference: b.reference, leg, mode, feePence: 4500, driverIds: ["drv_lee"] }, undefined, e);
const liveJobs = (b: Booking, leg: Leg = "outbound") => (sqlite.prepare("SELECT id FROM driver_jobs WHERE booking_reference = ? AND leg = ? AND status IN ('confirmed','on_the_way','arrived')").all(b.reference, leg) as Array<{ id: string }>);


const claims = (b: Booking, leg: Leg = "outbound") => sqlite.prepare("SELECT route, version, discrepancy FROM journey_claims WHERE booking_reference = ? AND leg = ? ORDER BY version").all(b.reference, leg) as Array<{ route: string; version: number; discrepancy: string }>;
const notices = (b: Booking) => sqlite.prepare("SELECT leg, state, reason FROM journey_notices WHERE booking_reference = ? ORDER BY leg").all(b.reference) as Array<{ leg: string; state: string; reason: string }>;
const customer = fictionalCustomer(0).email;
const toCustomer = () => outside.filter((o) => o.includes(customer) && /driver/i.test(o)).length;

async function main() {
  await addPortalDriver();
  await ask(await book(), sam);

  // ── Off: nothing changes ─────────────────────────────────────────────────────────────────────
  {
    const before = sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get() as { n: number };
    const b = await book();
    const asked = await ask(b, sam, "outbound", off);
    assert.equal(asked.body.ok, true, JSON.stringify(asked.body));
    assert.equal((await byLink(linkOf(asked), "accept", off)).status, 200);
    assert.deepEqual(await b.who(), [sam.name, "accepted"]);
    assert.equal((await b.job()).assignmentVersion, undefined);
    assert.deepEqual(sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get(), before);
    ok("Switched off (the default), the routes work as today without the database");
  }

  // ── Each route on its own ────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    const asked = await ask(b, sam);
    assert.deepEqual(await b.held(), ["driver", sam.name, "offered"]);
    assert.equal((await byLink(linkOf(asked))).status, 200);
    assert.deepEqual([await b.held(), await b.who()], [["driver", sam.name, "accepted"], [sam.name, "accepted"]]);
    assert.equal((await takeBack(b)).status, 200);
    assert.deepEqual([await b.held(), await b.who()], [["none", "", "open"], [null, null]]);
    await ask(b, pat);
    assert.equal((await myJobs(b, pat, "decline")).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    await ask(b, pat);
    assert.equal((await myJobs(b, pat)).status, 200);
    assert.deepEqual([await b.held(), await b.who()], [["driver", pat.name, "accepted"], [pat.name, "accepted"]]);
    assert.deepEqual(claims(b).map((c) => c.route), ["driver.assign", "driver-accept.accept", "driver.deassign", "driver.assign", "driver.assignment.decline", "driver.assign", "driver.assignment.accept"]);
    const whole = await book();
    const w = await askWhole(whole, sam);
    assert.equal(w.body.ok, true, JSON.stringify(w.body));
    assert.equal((await byLink(linkOf(w))).status, 200);
    assert.deepEqual(await whole.held(), ["driver", sam.name, "accepted"]);
    ok("Ask, accept by email, take back, decline, accept in My Jobs and whole-booking: lock and job agree, with a full history");
  }
  {
    const b = await book();
    const o = await offerTo(b);
    assert.equal(o.status, 201, JSON.stringify(o.body));
    assert.deepEqual(await b.held(), ["portal_offer", "", "offered"]);
    assert.equal((await leeAnswers(o.body.offerId!)).status, 200);
    assert.deepEqual(await b.held(), ["portal", "Lee", "accepted"]);
    assert.equal(liveJobs(b).length, 1);
    assert.equal((await portal("/owner/driver-jobs/jobs/release", { jobId: liveJobs(b)[0].id, reason: "Change of plan" })).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    const again = await offerTo(b);
    assert.equal((await portal("/owner/driver-jobs/offers/withdraw", { offerId: again.body.offerId })).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    const third = await offerTo(b, "outbound", env, "direct");
    assert.equal((await leeAnswers(third.body.offerId!, "decline")).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    const fourth = await offerTo(b);
    sqlite.prepare("UPDATE job_offers SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), fourth.body.offerId!);
    assert.equal((await ask(b, sam)).body.ok, true, "an offer that ran out doesn't block, even before it is tidied");
    await runDriverJobsMaintenance(env as never, portalDeps(env));
    assert.deepEqual(await b.held(), ["driver", sam.name, "offered"], "tidying the old offer doesn't take it off Sam");
    ok("Portal offer, accept, release, withdraw, decline and expiry each move the lock with the portal's own records");
  }

  // ── The two systems refuse each other ────────────────────────────────────────────────────────
  for (const seeded of ["by the lock", "from before the lock"] as const) {
    const before = seeded === "by the lock" ? env : off;
    const emailed = await book();
    await ask(emailed, sam, "outbound", before);
    const o = await offerTo(emailed);
    assert.equal(o.status, 409);
    assert.match(o.body.error!, /asked to take this journey by email/);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM job_offers WHERE booking_reference = ?").get(emailed.reference)!.n, 0);

    const inPortal = await book();
    const given = await offerTo(inPortal, "outbound", seeded === "by the lock" ? env : { ...env, JOURNEY_AUTHORITY: undefined });
    assert.match((await ask(inPortal, sam)).body.error!, /on offer in the Driver Portal/);
    await leeAnswers(given.body.offerId!, "accept", seeded === "by the lock" ? env : { ...env, JOURNEY_AUTHORITY: undefined });
    outside = [];
    for (const r of [await ask(inPortal, sam), await askWhole(inPortal, sam), ]) { assert.equal(r.status, 409); assert.match(r.body.error!, /Lee already has this journey/); }
    assert.equal(outside.length, 0, "a refused request emails nobody");
    assert.deepEqual(await inPortal.who(), [null, null]);
    ok(`Email and Driver Portal refuse each other's journeys, given out ${seeded}`);
  }

  // ── Two at the same moment ───────────────────────────────────────────────────────────────────
  {
    const a = await book();
    control(async () => void assert.equal((await offerTo(a)).status, 201));
    const lost = await ask(a, sam);
    assert.equal(lost.status, 409, "the offer got in first");
    assert.deepEqual([await a.held(), await a.who()], [["portal_offer", "", "offered"], [null, null]]);

    const c = await book();
    control(async () => void assert.equal((await ask(c, sam)).body.ok, true));
    assert.equal((await offerTo(c)).status, 409, "Sam was asked first");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM job_offers WHERE booking_reference = ?").get(c.reference)!.n, 0, "no offer was left behind");

    const d = await book();
    const od = (await offerTo(d)).body.offerId!;
    control(async () => void (await portal("/owner/driver-jobs/offers/withdraw", { offerId: od })));
    assert.equal((await leeAnswers(od)).status, 409);
    assert.deepEqual([liveJobs(d).length, await d.held()], [0, ["none", "", "open"]]);

    const f = await book();
    const of = (await offerTo(f)).body.offerId!;
    control(async () => void assert.equal((await leeAnswers(of)).status, 200));
    assert.equal((await leeAnswers(of)).status, 409, "a double tap in the portal");
    assert.equal(liveJobs(f).length, 1);

    const g = await book();
    const link = linkOf(await ask(g, sam));
    control(async () => void assert.equal((await takeBack(g)).status, 200));
    assert.equal((await byLink(link)).status, 409, "taken back as he accepted");
    assert.deepEqual([await g.held(), await g.who()], [["none", "", "open"], [null, null]]);

    const h = await book();
    const link2 = linkOf(await ask(h, sam));
    control(async () => void assert.equal((await ask(h, pat)).body.ok, true));
    assert.equal((await byLink(link2)).status, 409, "given to Pat as Sam accepted");
    assert.deepEqual(await h.who(), [pat.name, "pending"]);

    const i = await book();
    await ask(i, sam);
    control(async () => void assert.equal((await myJobs(i, sam)).status, 200));
    const r = await ask(i, pat);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /has accepted it/, "the owner is told Sam accepted, not silently overruled");
    assert.deepEqual(await i.who(), [sam.name, "accepted"]);
    assert.equal((await ask(i, pat)).body.ok, true, "having seen that, he can still give it to Pat");
    ok("Seven pairs of competing changes at the worst moment: one wins, the other is told, nothing is half done");
  }

  // ── Double taps and lost replies ─────────────────────────────────────────────────────────────
  {
    const b = await book();
    const link = linkOf(await ask(b, sam));
    outside = [];
    const both = await Promise.all([byLink(link), byLink(link)]);
    assert.ok(both.some((r) => r.status === 200));
    assert.deepEqual(await b.held(), ["driver", sam.name, "accepted"]);
    assert.equal(toCustomer(), 1, "one customer notice");
    assert.deepEqual(notices(b).map((x) => x.state), ["sent"]);

    const c = await book();
    const link2 = linkOf(await ask(c, sam));
    loseReply = true;
    assert.equal((await byLink(link2)).status, 200, "the database answered late, but the claim is found");
    assert.equal(claims(c).filter((x) => x.route === "driver-accept.accept").length, 1);

    const d = await book();
    await ask(d, sam);
    const token = (await d.job()).token;
    failPut = (key) => key.endsWith(token);
    await assert.rejects(() => myJobs(d, sam));
    failPut = null;
    assert.deepEqual([await d.held(), await d.who()], [["driver", sam.name, "accepted"], [sam.name, "pending"]], "the lock has it, the job copy is behind");
    const [shown] = await jobsAsHeld(env as never, [await d.job()]);
    assert.equal(shown.assignmentStatus, "accepted", "the screen shows what the lock says");
    assert.equal((await myJobs(d, sam)).status, 200, "trying again finishes it");
    assert.deepEqual(await d.who(), [sam.name, "accepted"]);
    assert.equal(claims(d).filter((x) => x.route === "driver.assignment.accept").length, 1);
    ok("Double tap, lost reply and a failed save: one acceptance, one notice, and trying again completes it");
  }

  // ── Old links ────────────────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    const old = linkOf(await ask(b, sam));
    const stale = new Map([...rows].filter(([k]) => k.includes(old)));
    const oldBooking = (await getBookingJob(kv, b.reference))!;
    await takeBack(b);
    await ask(b, sam);
    // The old link and the old booking record come back, as they can from an out-of-date copy.
    for (const [k, v] of stale) rows.set(k, v);
    await saveBookingJob(kv, oldBooking);
    const r = await byLink(old);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /no longer current/);
    assert.deepEqual(await b.who(), [sam.name, "pending"]);
    ok("A link from an earlier request is refused, even for the same driver and an out-of-date copy");
  }

  // ── Return bookings ──────────────────────────────────────────────────────────────────────────
  {
    const b = await book(true);
    const samLink = linkOf(await ask(b, sam, "outbound"));
    assert.equal((await offerTo(b, "return")).status, 201);
    assert.equal((await byLink(samLink)).status, 200);
    assert.deepEqual([await b.held("outbound"), await b.held("return")], [["driver", sam.name, "accepted"], ["portal_offer", "", "offered"]]);
    assert.deepEqual(await b.who("return"), [null, null]);
    const board = await portal("/owner/driver-jobs", null);
    assert.ok(!board.body.needsDriver!.some((x) => x.reference === b.reference), "neither journey is listed as needing a driver");
    await takeBack(b, "outbound");
    assert.deepEqual((await portal("/owner/driver-jobs", null)).body.needsDriver!.filter((x) => x.reference === b.reference).map((x) => x.leg), ["outbound"]);

    // A whole-booking claim takes both journeys or neither.
    const reference = b.reference;
    const both = await claimJourney(env, { reference, legs: ["outbound", "return"], to: { kind: "driver", id: pat.email, name: pat.name, state: "offered" }, actor: "owner", route: "test", decide: (h) => (h.kind === "none" ? null : "taken"), recorded: async () => NOBODY });
    assert.equal(both.ok, false);
    assert.deepEqual(await b.held("outbound"), ["none", "", "open"]);
    ok("Return bookings: each journey has its own lock, the board agrees, and a whole booking is all or nothing");
  }

  // ── An out-of-date save ──────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    await ask(b, sam);
    const readEarlier = (await getTrackingJob(kv, (await b.job()).token))!;
    await takeBack(b);
    await ask(b, pat);
    await saveTrackingJob(kv, { ...readEarlier, driverLat: 54.6, driverLng: -5.9 } as never);
    const after = await b.job();
    assert.deepEqual([after.assignedDriverName, after.driverLat], [pat.name, 54.6], "the location is saved; the older driver isn't");
    const [fixed] = await jobsAsHeld(env as never, [{ ...readEarlier }]);
    assert.equal(fixed.assignedDriverName, pat.name);
    ok("A location or reminder save that read the job earlier can't bring back the old driver");
  }

  // ── Records that disagree ────────────────────────────────────────────────────────────────────
  {
    const today = { ...env, JOURNEY_AUTHORITY: undefined };
    const b = await book();
    const o = await offerTo(b, "outbound", today);
    await leeAnswers(o.body.offerId!, "accept", today);
    await ask(b, sam, "outbound", today);
    assert.equal((await b.who())[0], sam.name, "today both can have it");
    const r = await takeBack(b);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /recorded for two drivers/);
    assert.equal(await readHolder(db, b.reference, "outbound"), null, "nothing is guessed");
    ok("A journey already given to two drivers is shown as a conflict, never decided by guessing");
  }

  // ── The database is down ─────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    const link = linkOf(await ask(b, sam));
    const free = await book();
    down = true;
    outside = [];
    for (const r of [await ask(free, sam), await askWhole(free, sam), await takeBack(b), await myJobs(b, sam), await byLink(link)]) {
      assert.equal(r.status, 503);
      assert.match(r.body.error!, /Nothing has been changed/);
    }
    down = false;
    assert.ok(!outside.some((o) => o.includes(sam.email) || o.includes(customer)), "no driver or customer is emailed");
    assert.deepEqual([await free.who(), await b.who()], [[null, null], [sam.name, "pending"]]);
    assert.equal((await byLink(link)).status, 200, "the same link works once it is back");
    const c = await book();
    control(async () => { down = true; });
    assert.equal((await ask(c, sam)).status, 503);
    down = false;
    assert.deepEqual([await c.who(), (await c.held())?.[0]], [[null, null], "none"]);
    ok("Database down, before or during a change: nobody is assigned, nobody is emailed, and it works again afterwards");
  }

  // ── The customer notice ──────────────────────────────────────────────────────────────────────
  {
    let sends = 0;
    const key = { reference: "NOTICE1", leg: "outbound" as const, holderId: "sam" };
    const send = (result: { sent: boolean; reason?: string }) => noticeOnce(env, key, async () => { sends++; return result; });
    await send({ sent: false, reason: "no_customer_email" });
    await send({ sent: false, reason: "send_failed" });
    await send({ sent: true });
    assert.equal(sends, 2, "not sent can be tried again; no clear answer can't");
    await assert.rejects(() => noticeOnce(env, { ...key, holderId: "pat" }, async () => { throw new Error("timeout"); }));
    const report = (await authorityReport(env)) as { notices: Array<{ state: string }> };
    assert.equal(report.notices.filter((x) => x.state === "unknown").length, 2);
    assert.ok(!JSON.stringify(report).includes("@"), "the report has no contact details");
    down = true;
    assert.equal((await noticeOnce(env, { ...key, holderId: "lee" }, async () => { sends++; return { sent: true }; })).sent, false);
    down = false;
    assert.equal(sends, 2);
    ok("A notice goes once per driver; no clear answer is reported, never resent or called sent");
  }

  // ── Recording only, and switching back ───────────────────────────────────────────────────────
  {
    const b = await book();
    const o = await offerTo(b, "outbound", record);
    assert.equal(o.status, 201);
    assert.equal((await ask(b, sam, "outbound", record)).body.ok, true, "recording refuses nothing");
    const noted = (await authorityReport(record)) as { discrepancies: Array<{ reference: string; discrepancy: string }> };
    assert.match(noted.discrepancies.find((x) => x.reference === b.reference)!.discrepancy, /on offer in the Driver Portal/);
    down = true;
    const c = await book();
    assert.equal((await ask(c, sam, "outbound", record)).body.ok, true, "recording never stops a job");
    down = false;

    const locked = await book();
    const given = await offerTo(locked);
    await leeAnswers(given.body.offerId!);
    const r = await ask(locked, sam, "outbound", record);
    assert.equal(r.status, 409, "a journey claimed under the lock is honoured after switching back to recording");
    assert.deepEqual(await locked.held(), ["portal", "Lee", "accepted"]);
    ok("Recording notes differences and refuses nothing; switching back never gives away a locked journey");
  }

  // ── The schema ───────────────────────────────────────────────────────────────────────────────
  {
    const sql = readFileSync("workers/addresses/migrations/driver-db/0011_journey_authority.sql", "utf8");
    sqlite.exec(sql);
    assert.throws(() => sqlite.exec("DELETE FROM journey_claims"), /permanent/);
    assert.ok(!/^JOURNEY_AUTHORITY/m.test(readFileSync("workers/addresses/wrangler.toml", "utf8")), "not switched on anywhere");
    assert.ok(!/\b(ALTER|DROP)\b/.test(sql.replace(/--.*$/gm, "")), "additive only");
    ok("Migration 0011 only adds tables and can run twice; the history can't be edited; the lock is off");
  }
  console.log(`\ncheck-journey-authority: all ${passed} groups passed.`);
}
/** Lets another route in just before the next change is written. */
function control(f: () => Promise<void>) { beforeBatch = f; }
main().catch((error) => { console.error(error); process.exit(1); });
