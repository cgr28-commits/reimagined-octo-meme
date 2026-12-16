/** Invented people, places and flights. Nothing here comes from a real booking. */
import { DEFAULT_SJ_PRICING_SETTINGS } from "../../../../shared/smart-journey-pricing";
import type { OwnerOpsPaidBooking } from "../../../../shared/owner-dashboard-ops";
import type { AlertKind } from "../core/contract";
import type { SourceAlert, SourceData, SourceJourney } from "../core/snapshot";

/** The demo day starts at 09:18 on Tuesday 15 December 2026 and then runs in real time. */
export const DEMO_START = Date.parse("2026-12-15T09:18:00Z");
const at = (day: string, time: string) => `${day}T${time}:00.000Z`;
const TODAY = "2026-12-15";
const TOMORROW = "2026-12-16";

const owner = { assignmentStatus: "accepted", assignedDriverProfileKey: "owner", assignedDriverName: "Owner" } as const;
const sam = { assignmentStatus: "accepted", assignedDriverProfileKey: "sam", assignedDriverName: "Sam" } as const;
const alex = { assignmentStatus: "accepted", assignedDriverProfileKey: "alex", assignedDriverName: "Alex" } as const;

const contact = { customerMobile: "07000 000000", customerEmail: "passenger@example.com" };

function journeys(): SourceJourney[] {
  return [
    {
      id: "j1", customerReference: "DEMO-101", paymentReference: "DEMO-PAY-101", customerName: "Harriet Example", ...contact, ...owner,
      collectAt: at(TODAY, "05:00"), pickupLabel: "14 Sample Park, Lisburn", pickupArea: "Lisburn", dropoffLabel: "Belfast International Airport",
      passengers: 2, suitcases: 2, bookedVehicle: "Saloon", notes: "", quotedPrice: "£48.00", paymentLabel: "Paid in full", journeyStatus: "completed",
    },
    {
      id: "j2", customerReference: "DEMO-102", paymentReference: "DEMO-PAY-102", customerName: "Marcus Testerton", ...contact, ...owner,
      collectAt: at(TODAY, "10:00"), pickupLabel: "Belfast International Airport", pickupArea: "Belfast International", dropoffLabel: "27 Example Avenue, Holywood",
      passengers: 3, suitcases: 4, bookedVehicle: "Estate", notes: "One child seat, age 4. Travelling with a folding pushchair.", quotedPrice: "£72.00", paymentLabel: "Paid in full", journeyStatus: "idle",
      collection: { airport: "Belfast International", flightNumber: "ZZ 418", bookedArrival: at(TODAY, "10:00"), meetAndGreet: true, instructions: "Meet inside arrivals with the name board, then walk the passenger to the car." },
    },
    {
      id: "j3", customerReference: "DEMO-103", paymentReference: "DEMO-PAY-103", customerName: "Priya Placeholder", ...contact, ...sam, driverPayAmount: "£130.00",
      collectAt: at(TODAY, "13:15"), pickupLabel: "Sample Quay Hotel, Belfast", pickupArea: "Belfast", dropoffLabel: "Dublin Airport, Terminal 2",
      passengers: 5, suitcases: 6, bookedVehicle: "7-seater", notes: "Two golf bags. Ring reception on arrival.", quotedPrice: "£225.00", paymentLabel: "Deposit paid, balance by card", journeyStatus: "idle",
    },
    {
      id: "j4", customerReference: "DEMO-104", paymentReference: "DEMO-PAY-104", customerName: "Oisin Specimen", ...contact, ...sam, driverPayAmount: "£70.00",
      collectAt: at(TODAY, "17:10"), pickupLabel: "Dublin Airport, Terminal 1", pickupArea: "Dublin Airport", dropoffLabel: "3 Mock Terrace, Newry",
      passengers: 1, suitcases: 1, bookedVehicle: "Saloon", notes: "", quotedPrice: "£118.00", paymentLabel: "Paid in full", journeyStatus: "idle",
      collection: { airport: "Dublin, Terminal 1", flightNumber: "ZZ 902", bookedArrival: at(TODAY, "17:10"), meetAndGreet: false, instructions: "Passenger walks to the pickup zone and messages when outside." },
    },
    {
      id: "j5", customerReference: "DEMO-105", paymentReference: "DEMO-PAY-105", customerName: "Wren Fictional", ...contact, assignmentStatus: "unassigned",
      collectAt: at(TODAY, "19:30"), pickupLabel: "Belfast City Airport", pickupArea: "Belfast City", dropoffLabel: "Apartment 8, Dummy Court, Bangor",
      passengers: 2, suitcases: 2, bookedVehicle: "Saloon", notes: "", quotedPrice: "£46.00", paymentLabel: "Paid in full", journeyStatus: "idle",
      collection: { airport: "Belfast City", flightNumber: "ZZ 77", bookedArrival: at(TODAY, "19:30"), meetAndGreet: false, instructions: "Passenger walks to the pick-up area." },
    },
    {
      id: "j6", customerReference: "DEMO-106", paymentReference: "DEMO-PAY-106", customerName: "Dana Invented", ...contact, ...alex, driverPayAmount: "£95.00",
      collectAt: at(TODAY, "21:00"), pickupLabel: "Example Concert Hall, Belfast", pickupArea: "Belfast", dropoffLabel: "52 Pretend Road, Derry",
      passengers: 4, suitcases: 0, bookedVehicle: "Estate", notes: "Meet at the side entrance.", quotedPrice: "£160.00", paymentLabel: "Paid in full", journeyStatus: "idle",
    },
    {
      id: "j7", customerReference: "DEMO-107", paymentReference: "DEMO-PAY-107", customerName: "Noel Samplesmith", ...contact, ...owner,
      collectAt: at(TOMORROW, "06:15"), pickupLabel: "9 Example Hill, Belfast", pickupArea: "Belfast", dropoffLabel: "Dublin Airport, Terminal 1",
      passengers: 2, suitcases: 3, bookedVehicle: "Saloon", notes: "", quotedPrice: "£189.00", paymentLabel: "Paid in full", journeyStatus: "idle",
    },
    {
      id: "j8", customerReference: "DEMO-108", paymentReference: "DEMO-PAY-108", customerName: "Greta Standin", ...contact, ...owner,
      collectAt: at(TOMORROW, "14:20"), pickupLabel: "Belfast International Airport", pickupArea: "Belfast International", dropoffLabel: "1 Trial Lane, Antrim",
      passengers: 1, suitcases: 1, bookedVehicle: "Saloon", notes: "", quotedPrice: "£45.00", paymentLabel: "Paid in full", journeyStatus: "idle",
      collection: { airport: "Belfast International", flightNumber: "ZZ 310", bookedArrival: at(TOMORROW, "14:20"), meetAndGreet: false, instructions: "Passenger walks to the pickup zone and messages when outside." },
    },
  ];
}

const pounds = (label: string) => Number(label.replace(/[^0-9.]/g, ""));

/** Booking records in the shape the dashboard's own money calculations read. */
export function bookingsFor(list: SourceJourney[]): OwnerOpsPaidBooking[] {
  const current = list.map((j): OwnerOpsPaidBooking => {
    const day = j.collectAt.slice(0, 10);
    const done = j.journeyStatus === "completed";
    return {
      paymentReference: j.paymentReference!, createdAt: "2026-12-08T12:00:00.000Z", status: j.cancelled ? "cancelled" : "paid", amount: pounds(j.quotedPrice), customerName: j.customerName,
      pickupLabel: j.pickupLabel, dropoffLabel: j.dropoffLabel, tripDate: day, tripTime: j.collectAt.slice(11, 16),
      ...(done ? { journeyStatus: "completed", journeyCompletedAt: `${day}T06:00:00.000Z` } : {}),
    };
  });
  const past = (ref: string, day: string, amount: number): OwnerOpsPaidBooking => ({
    paymentReference: ref, createdAt: `${day}T08:00:00.000Z`, status: "paid", amount, customerName: "Past Passenger", pickupLabel: "Sample Street, Belfast", dropoffLabel: "Belfast City Airport",
    tripDate: day, tripTime: "09:00", journeyStatus: "completed", journeyCompletedAt: `${day}T10:00:00.000Z`,
  });
  const unpaid = (ref: string, day: string, amount: number): OwnerOpsPaidBooking => ({
    paymentReference: ref, createdAt: "2026-12-14T15:00:00.000Z", status: "awaiting_payment", amount, customerName: "Awaiting Payment", pickupLabel: "Example Square, Ballymena", dropoffLabel: "Dublin Airport",
    tripDate: day, tripTime: "08:00",
  });
  return [
    ...current,
    past("DEMO-PAY-090", "2026-12-14", 95), past("DEMO-PAY-091", "2026-12-14", 64),
    past("DEMO-PAY-080", "2026-12-11", 210), past("DEMO-PAY-081", "2026-12-09", 58), past("DEMO-PAY-082", "2026-12-05", 189), past("DEMO-PAY-083", "2026-12-02", 72),
    unpaid("DEMO-PAY-120", "2026-12-18", 245), unpaid("DEMO-PAY-121", "2026-12-20", 62),
    // A test booking, to prove it never reaches the totals.
    { ...past("REFUND-TEST-1", TODAY, 999) },
  ];
}

const route = (miles: number, minutes: number) => ({ miles, minutes, source: "road" as const });

export function demoData(): SourceData {
  const list = journeys();
  return {
    journeys: list,
    bookings: bookingsFor(list),
    alerts: [
      { id: "a1", kind: "customer", title: "Passenger running late", detail: "Priya Placeholder asks to move collection by 15 minutes. Reply from your phone.", at: at(TODAY, "09:11"), urgent: true, journeyId: "j3" },
      { id: "a2", kind: "golf", title: "Golf group of 8", detail: "Three courses, 12 to 14 May. Awaiting your price.", at: at(TODAY, "08:26"), urgent: false, journeyId: null },
    ],
    smartJourney: {
      ownerEnabled: true,
      pricing: DEFAULT_SJ_PRICING_SETTINGS,
      matches: [
        {
          id: "m1", collectFrom: "Dublin Airport", destination: "Lisburn", fare: { normalFareGbp: 178, airportChargesGbp: 4, vehicle: "standard" },
          match: { rating: "good", matchType: "full_route", extraMiles: 6.4, extraDrivingMinutes: 14, pickupMs: Date.parse(at(TOMORROW, "09:15")), provisional: false, discountEligible: true, routesVerified: true, routes: { toPickup: route(0.4, 3), passenger: route(95.8, 101), onward: route(12.6, 20), withoutPassenger: route(102.4, 110) } },
        },
        {
          id: "m2", collectFrom: "Newry", destination: "Belfast City", fare: { normalFareGbp: 96, airportChargesGbp: 0, vehicle: "standard" },
          match: { rating: "possible", matchType: "partial_route", extraMiles: 18.2, extraDrivingMinutes: 34, pickupMs: Date.parse(at(TOMORROW, "10:05")), provisional: false, discountEligible: true, routesVerified: true, routes: { toPickup: route(66.1, 70), passenger: route(41.3, 50), onward: route(13.2, 24), withoutPassenger: route(102.4, 110) } },
        },
        {
          id: "m3", collectFrom: "Bangor", destination: "Belfast International", fare: { normalFareGbp: 74, airportChargesGbp: 3, vehicle: "standard" },
          match: { rating: "good", matchType: "full_route", extraMiles: 5.1, extraDrivingMinutes: 11, pickupMs: Date.parse(at(TOMORROW, "12:40")), provisional: true, discountEligible: false, routesVerified: true, routes: { toPickup: route(3.2, 9), passenger: route(30.4, 45), onward: route(1.1, 4), withoutPassenger: route(29.6, 44) } },
        },
      ],
    },
    wifi: {
      enabled: true, ssid: "Demo Wi-Fi", password: "not-a-real-password",
      invite: { enabled: true, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: "owner", label: "Owner" }] },
      shortcut: { enabled: false, name: "Demo" },
    },
  };
}

type DemoAlert = Omit<SourceAlert, "id" | "at">;
export const DEMO_ALERTS: Record<Exclude<AlertKind, "unassigned">, DemoAlert> = {
  booking: { kind: "booking", title: "Belfast City to Lisburn", detail: "Tomorrow 16:45. 2 passengers, paid in full.", urgent: false, journeyId: null },
  short_notice: { kind: "short_notice", title: "Tonight 20:15, Antrim", detail: "To Belfast City Airport. Approve or decline from your phone within 30 minutes.", urgent: true, journeyId: null },
  cancellation: { kind: "cancellation", title: "Oisin Specimen cancelled", detail: "Dublin Airport to Newry, today 17:10. Sam has been assigned to this job.", urgent: true, journeyId: null },
  failed_booking: { kind: "failed_booking", title: "Checkout not finished", detail: "Holywood to Dublin Airport, Friday 04:30. The customer left at the payment step.", urgent: false, journeyId: null },
  failed_payment: { kind: "failed_payment", title: "Card balance declined", detail: "Booking DEMO-103, balance £175.00. Contact the customer before collection.", urgent: true, journeyId: "j3" },
  olivia: { kind: "olivia", title: "Olivia could not quote", detail: "Caller wants Enniskillen to Dublin Airport on 22 December. Call back today.", urgent: true, journeyId: null },
  golf: { kind: "golf", title: "Golf group of 4", detail: "Two rounds on the north coast, 6 June.", urgent: false, journeyId: null },
  business_class: { kind: "business_class", title: "Belfast to Dublin, Business Class", detail: "Thursday 08:00, 2 passengers. Awaiting your price.", urgent: false, journeyId: null },
  customer: { kind: "customer", title: "Passenger cannot find you", detail: "Marcus Testerton is outside arrivals. Call from your phone.", urgent: true, journeyId: "j2" },
};
