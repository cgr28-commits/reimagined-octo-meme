/**
 * "That time isn't available" (owner, 23 Dec 2026): when only the time is taken, the customer is asked for another
 * collection time first, not another date; an airport collection is told the next free time. Fictional jobs, no network.
 *   npx tsx scripts/check-next-collection-time.ts
 */
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CustomerSmartAvailabilityBlocked } from "../src/components/CustomerSmartAvailabilityBlocked";
import {
  CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE,
  CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE,
  decideCustomerSmartAvailabilityGate,
  toPublicCustomerSmartAvailability,
} from "../shared/customer-smart-availability";
import { DEFAULT_SMART_OPS_CONFIG } from "../shared/smart-ops-config";
import type { SmartOccupiedJob } from "../shared/smart-conflict";

(globalThis as unknown as { React: typeof React }).React = React;
const ok = (name: string) => console.log(`OK  ${name}`);
const DAY = "2027-03-10";
const NOW = new Date("2027-03-08T09:00:00Z");
// The owner's setting: a time he is booked for is refused, not taken as a request.
const config = { ...structuredClone(DEFAULT_SMART_OPS_CONFIG), bookingClash: { maxAtSameTime: 1, whenFull: "block" as const } };
const job = (tripTime: string, minutes = 60): SmartOccupiedJob => ({
  id: `FICTIONAL-${tripTime}`, tripDate: DAY, tripTime, durationMinutes: minutes, airportCode: "BFS",
  pickupLabel: "Main Street, Newcastle BT33 0AD", dropoffLabel: "Belfast International Airport",
  pickup: { lat: 54.21, lng: -5.89 }, dropoff: { lat: 54.6575, lng: -6.2158 },
});
const landing = (tripTime: string, over = {}) => ({ pickupLabel: "Belfast International Airport, Airport Road, Belfast, UK", dropoffLabel: "O'Connell Street, Dublin, Ireland", tripDate: DAY, tripTime, returnJourney: false, vehicle: "Standard Saloon (1–4 passengers)", airportCode: "BFS", isFromAirport: true, routeDurationMinutes: 120, pickupLat: 54.6575, pickupLng: -6.2158, dropoffLat: 53.3517, dropoffLng: -6.2606, ...over });
const ask = (booking: ReturnType<typeof landing>, occupied = [job("14:45")]) => decideCustomerSmartAvailabilityGate({ enforce: true, booking, occupied, config, offerAlternatives: true, now: NOW });

{
  const gate = ask(landing("16:00"));
  assert.equal(gate.blocked, true);
  assert.deepEqual(gate.alternativeTimes, [], "still no tap-to-apply times on an airport collection");
  const next = toPublicCustomerSmartAvailability(gate).nextAvailableTime;
  assert.ok(next && next.tripDate === DAY && next.tripTime > "16:00", JSON.stringify(next));
  assert.equal(ask(landing(next.tripTime)).blocked, false, "the time named is free");
  const [h, m] = next.tripTime.split(":").map(Number);
  const before = `${String(Math.floor((h * 60 + m - 5) / 60)).padStart(2, "0")}:${String((h * 60 + m - 5) % 60).padStart(2, "0")}`;
  assert.equal(ask(landing(before)).blocked, true, "and is the first one: 5 minutes earlier is not");
  assert.equal(ask(landing("16:03")).nextAvailableTime?.tripTime, next.tripTime, "to the nearest 5 minutes");
  ok(`airport collection at 16:00 after a job there: next available ${next.tripTime}, checked free, and the first that is`);

  const both = ask(landing("16:00"), [job("14:45"), job("17:30", 180)]);
  const later = both.nextAvailableTime;
  if (later) assert.equal(ask(landing(later.tripTime), [job("14:45"), job("17:30", 180)]).blocked, false);
  assert.ok(!later || later.tripTime > next.tripTime, "never a time that runs into the next job");
  ok("another job later the same day is respected");
}
{
  const free = toPublicCustomerSmartAvailability(ask(landing("20:00")));
  assert.equal(free.blocked, false);
  assert.equal("nextAvailableTime" in free, false, "nothing added when the time is free");
  const address = ask(landing("16:00", { pickupLabel: "Ballyrobin Road, Antrim BT41 4TF, UK", airportCode: null, isFromAirport: false }));
  if (address.blocked) {
    assert.equal(address.nextAvailableTime, undefined, "an address pickup keeps its tap-to-apply times instead");
    assert.ok(address.alternativeTimes.length > 0);
  }
  ok("a free time and an address pickup are as before");
}
{
  const show = (props: Record<string, unknown>) =>
    renderToStaticMarkup(React.createElement(CustomerSmartAvailabilityBlocked, { requestedTripTime: "16:00", onChooseAnotherTime: () => undefined, onChooseAnotherDate: () => undefined, onSelectAlternative: () => undefined, ...props } as never));
  const next = { tripDate: DAY, tripTime: "16:55" };
  const airport = show({ message: CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE, nextAvailableTime: next });
  assert.match(airport, /Next available collection time: 16:55/);
  assert.ok(airport.indexOf("Choose another collection time") > 0 && airport.indexOf("Choose another collection time") < airport.indexOf("Choose another date"), "time first, date second");
  const plain = show({ message: CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE });
  assert.match(plain, /Choose another collection time/);
  assert.doesNotMatch(plain, /Next available/);
  const full = show({ message: CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE, nextAvailableTime: next });
  assert.doesNotMatch(full, /Choose another collection time|Next available/, "a full day asks for another date only");
  assert.match(full, /Choose another date/);
  const nearby = show({ message: "Unfortunately, we’re not available at 16:00.", alternativeTimes: [{ tripDate: DAY, tripTime: "17:00" }], nextAvailableTime: next });
  assert.match(nearby, /17:00/);
  assert.match(nearby, /Choose another collection time/);
  assert.doesNotMatch(nearby, /Choose another date|Next available/);
  ok("the message: another collection time first, then the date; a full day offers the date only");
}
