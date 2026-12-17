/** Puts the invented enquiries on the owner's iPhone test site. Run by .github/workflows/quote-phone-test.yml. */
import { applyBelfastEventAction, createBelfastEvent } from "../../shared/belfast-events";
import { bookingJobKey } from "../../shared/booking-job";
import { BFS, bespoke, CH, data, DUB, job, realFetch, request, settings } from "../fare-recommendation-world";

const at = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
const entries: Record<string, string> = { "owner:pricing-settings": JSON.stringify(settings((s) => {
  s.specialDateFares = [...s.specialDateFares!, { name: "Sample Concert", enabled: true, start: "2027-08-21T00:00", end: "2027-08-22T03:00", annual: false, direction: "from", venue: "Croke Park Stadium", rate: 0.25 }];
})) };
const made = createBelfastEvent({ title: "Sample Concert", category: "concert", venueId: "croke-park", date: "2027-08-21", summary: "Sample listing.", ownWordsConfirmed: true });
if (!made.ok) throw new Error("event");
const live = applyBelfastEventAction(made.record, { type: "publish" });
if (!live.ok) throw new Error("publish");
entries[`bevt:${live.record.id}`] = JSON.stringify(live.record);

const CP = "Croke Park, Jones' Road, Dublin 3", SD = "Slieve Donard Hotel, Newcastle", RP = "Royal Portrush Golf Club, Portrush";
const who = (name: string) => ({ ...at, customer: { name, email: "sample@example.invalid", phone: "07700 900111" } });
request("MATNI-BQ-270101-AAAAAA", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30", luggage: "small bags only" }, who("Concert Sample") as never);
request("MATNI-BQ-270101-BBBBBB", "business_class", { pickupAddress: CH, destinationAddress: DUB, date: "2027-02-10", time: "09:00", passengers: 2, returnJourney: false }, who("Business Sample") as never);
const leg = (number: number, date: string, time: string, pickup: string, destination: string) => ({ number, kind: "transfer" as const, date, time, pickup, destination });
request("MATNI-BQ-270101-CCCCCC", "business_class", {}, {
  ...who("Golf Sample"), category: "golf", event: undefined, serviceType: undefined,
  golf: { requestType: "several_days", accommodations: [], rounds: [], party: { golfers: 3, otherPassengers: 0, golfBags: 3, suitcases: 3 }, vehiclePreference: "none", phoneRegion: "GB", referral: {}, isTest: true, journeys: [leg(1, "2027-05-10", "11:00", DUB, SD), leg(2, "2027-05-11", "08:00", SD, RP), leg(3, "2027-05-11", "16:00", RP, SD), leg(4, "2027-05-13", "10:00", SD, BFS)] },
} as never);
const jobs = ([
  ["MATNI-9001", { customerName: "Sample Airport Trip", tripDate: "2027-01-14" }],
  ["MATNI-9002", { customerName: "Sample Late Concert Pickup", pickupLabel: CP, dropoffLabel: CH, tripDate: "2027-08-22", tripTime: "01:00", isAirportTrip: false }],
  ["MATNI-9003", { customerName: "Sample No Route", pickupLabel: "Harbour Street, Ardglass", dropoffLabel: DUB, tripDate: "2027-01-15" }],
] as const).map(([id, patch]) => { job(id, { ...at, ...patch } as never); return JSON.parse(data.get(bookingJobKey(id))!); });
const booking = { customerName: "Sample Quote", customerEmail: "s@example.invalid", mobileNumber: "07700900111", tripLabel: "Airport transfer", pickupLabel: BFS, dropoffLabel: CH, returnJourney: true, tripDate: "2027-01-14", tripTime: "18:00", returnDate: "2027-01-18", returnTime: "08:00", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true };
const body = {
  entries, enquiries: [...bespoke.values()], jobs,
  quotes: [{ reference: "MATNI-AQ-9004", paymentToken: "sample-9004", status: "AWAITING_QUOTE", ...at, booking }],
  shortNotice: [{ reference: "MATNI-SN-9005", paymentToken: "sample-9005", status: "SHORT_NOTICE_AWAITING_APPROVAL", amount: 67, currency: "GBP", amountLabel: "£67.00", materialFingerprint: "x", ...at, booking: { ...booking, customerName: "Sample Short Notice", returnJourney: false, returnDate: "", returnTime: "", tripDate: "2027-01-14" } }],
};
void (async () => {
  for (let n = 0; n < 60; n += 1) {
    const r = await realFetch(`${process.env.PT_URL}/staging/phone/seed`, { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": process.env.PT_KEY! }, body: JSON.stringify(body) });
    if (r.ok) return console.log("seeded");
    if (r.status !== 401 && r.status !== 404) throw new Error(`${r.status} ${await r.text()}`);
    await new Promise((d) => setTimeout(d, 3000)); // the new key takes a moment to settle
  }
  throw new Error("the key never settled");
})();
