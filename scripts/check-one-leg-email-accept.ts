/**
 * A return booking shared between two drivers by email: one driver's answer changes only their own journey.
 * The real handlers on in-memory storage. Fictional people only; every outside call is refused.
 * Run: npm run test:safe -- scripts/check-one-leg-email-accept.ts
 */
import assert from "node:assert/strict";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { handleDriverAcceptConfirmRequest } from "../workers/addresses/src/booking-job-handlers";
import { getBookingJob, saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { handleDriverAssignRequest } from "../workers/addresses/src/driver-assignment-handlers";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, findTrackingJobsByPaymentReference } from "../workers/addresses/src/tracking-store";

globalThis.fetch = (async () => Response.json({ id: "fictional-email" })) as typeof fetch;
const rows = new Map<string, string>();
const kv = {
  get: async (key: string, type?: string | { type?: string }) => {
    const value = rows.get(key) ?? null;
    return value !== null && (type === "json" || (type as { type?: string })?.type === "json") ? JSON.parse(value) : value;
  },
  put: async (key: string, value: string) => void rows.set(key, String(value)),
  delete: async (key: string) => void rows.delete(key),
  list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ keys: [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
} as unknown as KVNamespace;
const env = { TRACKING_STORE: kv, OWNER_ACCESS_KEY: "test-owner", DRIVER_ACCESS_KEY: "test-driver", RESEND_API_KEY: "re_test_invented" } as never;
const post = (body: object) => new Request("https://worker.example/x", { method: "POST", headers: { "X-Owner-Key": "test-owner" }, body: JSON.stringify(body) });
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function returnBooking(reference: string) {
  const c = fictionalCustomer(0);
  const record = {
    paymentReference: reference, checkoutId: `checkout-${reference}`, amount: 120, currency: "GBP", amountPaidLabel: "£120.00", customerName: c.name, customerEmail: c.email,
    mobileNumber: c.mobile, tripLabel: "Transfer", pickupLabel: c.address, dropoffLabel: "Belfast International Airport", returnJourney: true, tripDate: day(20), tripTime: "10:00",
    returnDate: day(25), returnTime: "18:00", passengers: 1, suitcases: 1, status: "paid", createdAt: new Date().toISOString(), calendarEventIds: [],
  };
  await savePaidBookingRecord(kv, record as never);
  await createTrackingJobFromBooking(kv, { ...record, customerMobile: c.mobile } as never, reference);
  const leg = async (l: "outbound" | "return") => (await findTrackingJobsByPaymentReference(kv, reference)).find((j) => (j.journeyLeg === "return" ? "return" : "outbound") === l)!;
  const ask = async (l: "outbound" | "return", person: number, pay: string) => {
    const d = fictionalCustomer(person);
    const r = await handleDriverAssignRequest(post({ token: (await leg(l)).token, driverFirstName: d.name, driverEmail: d.email, driverMobile: d.mobile, driverCarMake: "Skoda", driverCarModel: "Superb", driverCarColour: "Black", driverReg: `TST ${person}`, driverPayAmount: pay }), env, null);
    const job = (await r.json()) as { acceptUrl?: string };
    return { name: (await leg(l)).assignedDriverName, token: new URL(job.acceptUrl!).searchParams.get("token") };
  };
  return { leg, ask };
}
const view = (j: { assignedDriverName?: string; assignmentStatus?: string; driverPayAmount?: string }) => [j.assignedDriverName, j.assignmentStatus, j.driverPayAmount];

async function main() {
  for (const action of ["accept", "decline"] as const) {
    for (const mine of ["outbound", "return"] as const) {
      const other = mine === "outbound" ? "return" : "outbound";
      const b = await returnBooking(`ONELEG-${action}-${mine}`);
      const first = await b.ask(other, 2, "50");
      const second = await b.ask(mine, 3, "40");
      assert.equal((await handleDriverAcceptConfirmRequest(post({ token: second.token, action }), env, null)).status, 200);
      assert.deepEqual(view(await b.leg(mine)), [second.name, action === "accept" ? "accepted" : "declined", "£40.00"]);
      assert.deepEqual(view(await b.leg(other)), [first.name, "pending", "£50.00"], `${action} ${mine}: the other driver keeps the other journey and their pay`);
      console.log(`OK  ${action} the ${mine}: the ${other} is untouched`);
    }
  }
  // A whole-booking assignment (no leg recorded) still covers both journeys.
  const whole = await returnBooking("ONELEG-whole");
  const asked = await whole.ask("outbound", 3, "90");
  await saveBookingJob(kv, { ...(await getBookingJob(kv, "ONELEG-whole"))!, assignedLeg: undefined });
  await handleDriverAcceptConfirmRequest(post({ token: asked.token, action: "accept" }), env, null);
  assert.equal((await whole.leg("outbound")).assignmentStatus, "accepted");
  assert.equal((await whole.leg("return")).assignedDriverName, asked.name);
  console.log("OK  a whole-booking assignment still covers both journeys");
  console.log("\ncheck-one-leg-email-accept: all checks passed.");
}
main().catch((error) => { console.error(error); process.exit(1); });
