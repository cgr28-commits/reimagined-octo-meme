/**
 * "Is this WhatsApp message still right to send?" (owner review, 20 Dec 2026). Used by the picture
 * card queue and by manual resends. Every person, booking and number is made up.
 *
 * Run: npx tsx scripts/check-whatsapp-message-check.ts
 */
import assert from "node:assert/strict";
import { checkMessageStillValid, type MessageContext } from "../workers/addresses/src/whatsapp-message-check";

const TO = "447700900101"; // Alex Example
const REF = "MAT-0101-TEST";
const TOKEN = "tok-0101-example";
const NOW = new Date("2027-02-09T12:00:00Z");

function memoryKv() {
  const data = new Map<string, string>();
  const kv = {
    data,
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
    async list({ prefix }: { prefix: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  };
  return kv as typeof kv & KVNamespace;
}

const BOOKING = {
  paymentReference: REF,
  status: "confirmed",
  mobileNumber: "07700 900101",
  pickupLabel: "14 Sample Road, Lisburn",
  dropoffLabel: "Belfast International Airport",
  tripDate: "2027-02-10",
  tripTime: "04:15",
  returnJourney: true,
  returnDate: "2027-02-17",
  returnTime: "21:10",
  flightNumber: "ZZ1234",
  returnFlightNumber: null as string | null,
  manageBookingToken: "manage-0101",
};
const JOB = {
  token: TOKEN,
  paymentReference: REF,
  customerMobile: "07700 900101",
  pickupLabel: BOOKING.pickupLabel,
  dropoffLabel: BOOKING.dropoffLabel,
  tripDate: BOOKING.tripDate,
  tripTime: BOOKING.tripTime,
  journeyLeg: "outbound",
  assignedDriverName: "Sam Sample",
  assignedDriverReg: "AB12 CDE",
};

async function setUp(booking: Record<string, unknown> | null = BOOKING, job: Record<string, unknown> | null = JOB) {
  const store = memoryKv();
  if (booking) await store.put(`booking:ref:${REF}`, JSON.stringify(booking));
  if (job) await store.put(`track:job:${TOKEN}`, JSON.stringify(job));
  return { TRACKING_STORE: store };
}
const confirmed: MessageContext = {
  kind: "booking_confirmed",
  paymentReference: REF,
  facts: { date: BOOKING.tripDate, time: BOOKING.tripTime, pickup: BOOKING.pickupLabel, dropoff: BOOKING.dropoffLabel },
};
const reminder: MessageContext = { kind: "journey_reminder", trackingToken: TOKEN, facts: { date: JOB.tripDate, time: JOB.tripTime, pickup: JOB.pickupLabel, dropoff: JOB.dropoffLabel } };

async function check(env: { TRACKING_STORE: KVNamespace }, context: MessageContext, purpose: "send" | "resend" = "send", extra: { to?: string; button?: string; sentAt?: string; now?: Date } = {}) {
  return checkMessageStillValid(env, { context, to: extra.to ?? TO, button: extra.button, sentAt: extra.sentAt, purpose }, extra.now ?? NOW);
}

let passed = 0;
async function test(name: string, run: () => Promise<void>) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  await test("unchanged booking: the message may go", async () => {
    assert.equal((await check(await setUp(), confirmed)).ok, true);
    assert.equal((await check(await setUp(), reminder)).ok, true);
  });

  await test("cancelled or refunded booking, or removed journey: not sent at all (no banner substitute)", async () => {
    for (const status of ["cancelled", "refunded", "refunded_active"]) {
      const r = await check(await setUp({ ...BOOKING, status }), confirmed);
      assert.equal(r.ok, false, status);
      assert.match((r as { reason: string }).reason, /cancelled or refunded/);
    }
    const gone = await check(await setUp(BOOKING, null), reminder);
    assert.match((gone as { reason: string }).reason, /cancelled or removed/);
    const missing = await check(await setUp(null, null), confirmed);
    assert.equal(missing.ok, false, "booking can't be read: fails closed");
  });

  await test("material change after the trigger (date, time, pickup, destination): not sent", async () => {
    for (const change of [{ tripDate: "2027-02-11" }, { tripTime: "05:00" }, { pickupLabel: "1 Other Street, Lisburn" }, { dropoffLabel: "Dublin Airport" }]) {
      const r = await check(await setUp({ ...BOOKING, ...change }), confirmed);
      assert.equal(r.ok, false, JSON.stringify(change));
      assert.match((r as { reason: string }).reason, /has changed/);
    }
    const r = await check(await setUp(BOOKING, { ...JOB, tripTime: "06:00" }), reminder);
    assert.equal(r.ok, false);
    // Only what the message quotes is compared: on-the-way (name only) still goes after a time change.
    const otw = await check(await setUp(BOOKING, { ...JOB, tripTime: "06:00" }), { kind: "driver_on_the_way", trackingToken: TOKEN });
    assert.equal(otw.ok, true);
  });

  await test("flight number request suppressed once a flight number has been given, on whichever leg is the airport collection", async () => {
    const outbound: MessageContext = { kind: "add_flight_number", paymentReference: REF, facts: { date: BOOKING.tripDate, time: BOOKING.tripTime } };
    assert.match(((await check(await setUp(), outbound)) as { reason: string }).reason, /already been given/);
    assert.equal((await check(await setUp({ ...BOOKING, flightNumber: null }), outbound)).ok, true);
    // The way back is the collection: its own flight decides, found from the date and time quoted.
    const back: MessageContext = { kind: "add_flight_number", paymentReference: REF, facts: { date: BOOKING.returnDate, time: BOOKING.returnTime } };
    assert.equal((await check(await setUp(), back)).ok, true, "return flight still missing");
    assert.equal((await check(await setUp({ ...BOOKING, returnFlightNumber: "ZZ9876" }), back)).ok, false);
  });

  await test("customer's number changed since: not sent", async () => {
    const r = await check(await setUp({ ...BOOKING, mobileNumber: "07700 900202" }, { ...JOB, customerMobile: "07700 900202" }), confirmed);
    assert.match((r as { reason: string }).reason, /mobile number has changed/);
  });

  await test("resend: opt-outs, passed journey times and stale driver updates are refused", async () => {
    const env = await setUp();
    await env.TRACKING_STORE.put(`whatsapp:optout:${TO}`, "2027-02-01T00:00:00Z");
    assert.match(((await check(env, confirmed, "resend")) as { reason: string }).reason, /opted out/);
    const later = new Date("2027-02-10T05:00:00Z");
    assert.match(((await check(await setUp(), confirmed, "resend", { now: later })) as { reason: string }).reason, /passed/);
    assert.equal((await check(await setUp(), confirmed, "resend", { button: "manage-0101" })).ok, true);
    const otw: MessageContext = { kind: "driver_on_the_way", trackingToken: TOKEN };
    assert.equal((await check(await setUp(), otw, "resend", { sentAt: new Date(NOW.getTime() - 10 * 60_000).toISOString() })).ok, true);
    assert.match(((await check(await setUp(), otw, "resend", { sentAt: new Date(NOW.getTime() - 45 * 60_000).toISOString() })) as { reason: string }).reason, /30 minutes/);
  });

  await test("resend: driver details only while the same driver and car have the journey", async () => {
    const ctx: MessageContext = { kind: "driver_details", trackingToken: TOKEN, facts: { date: JOB.tripDate, time: JOB.tripTime }, driver: { name: "Sam", registration: "AB12 CDE" } };
    assert.equal((await check(await setUp(), ctx, "resend")).ok, true);
    assert.match(((await check(await setUp(BOOKING, { ...JOB, assignedDriverName: "Jo Demo" }), ctx, "resend")) as { reason: string }).reason, /different driver/);
    assert.match(((await check(await setUp(BOOKING, { ...JOB, assignedDriverReg: "XY99 ZZZ" }), ctx, "resend")) as { reason: string }).reason, /car has changed/);
    assert.equal((await check(await setUp(BOOKING, { ...JOB, assignedDriverName: undefined }), ctx, "resend")).ok, false);
  });

  await test("resend: Manage booking link must still be the booking's link; quote links must still be open", async () => {
    assert.match(((await check(await setUp({ ...BOOKING, manageBookingToken: "manage-new" }), confirmed, "resend", { button: "manage-0101" })) as { reason: string }).reason, /link has changed/);
    const env = await setUp();
    const token = "a".repeat(40);
    await env.TRACKING_STORE.put(`saved-quote:token:${token}`, JSON.stringify({ token, reference: "Q-0000", status: "booked", expiresAt: "2027-03-01T00:00:00Z" }));
    const q = await check(env, { kind: "web_quote_link", savedQuoteToken: token }, "resend");
    assert.equal(q.ok, false);
  });

  await test("resend never for reviews, tips, call follow-ups or phone quote links", async () => {
    for (const kind of ["review_request", "tip_request", "call_followup", "quote_link"] as const) {
      assert.equal((await check(await setUp(), { kind }, "resend")).ok, false, kind);
    }
  });

  await test("storage error: fails closed (nothing sent)", async () => {
    const broken = { TRACKING_STORE: { get: async () => { throw new Error("KV unavailable"); } } as unknown as KVNamespace };
    const r = await check(broken, confirmed);
    assert.equal(r.ok, false);
  });

  console.log(`\n${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
