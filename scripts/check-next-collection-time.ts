/**
 * "That time isn't available" (owner, 23 Dec 2026): when only the time is taken, the customer is told the next free
 * collection time and never sent to another date. Fictional jobs, no network.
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
const ask = (booking: ReturnType<typeof landing>, occupied = [job("14:45")]) => decideCustomerSmartAvailabilityGate({ enforce: true, booking, occupied, config, offerAlternatives: true, findNextTime: true, now: NOW });

{
  // The job ends 15:45 at that airport: with the 15-minute same-airport gap, landings from 16:00 are free.
  const gate = ask(landing("15:40"));
  assert.equal(gate.blocked, true);
  assert.deepEqual(gate.alternativeTimes, [], "still no tap-to-apply times on an airport collection");
  const next = toPublicCustomerSmartAvailability(gate).nextAvailableTime;
  assert.ok(next && next.tripDate === DAY && next.tripTime === "16:00", JSON.stringify(next));
  assert.equal(ask(landing(next.tripTime)).blocked, false, "the time named is free");
  const [h, m] = next.tripTime.split(":").map(Number);
  const before = `${String(Math.floor((h * 60 + m - 5) / 60)).padStart(2, "0")}:${String((h * 60 + m - 5) % 60).padStart(2, "0")}`;
  assert.equal(ask(landing(before)).blocked, true, "and is the first one: 5 minutes earlier is not");
  assert.equal(ask(landing("15:48")).nextAvailableTime?.tripTime, next.tripTime, "to the nearest 5 minutes");
  ok(`airport collection at 15:40 after a job there: next available ${next.tripTime}, checked free, and the first that is`);

  const both = ask(landing("15:40"), [job("14:45"), job("17:30", 180)]);
  const later = both.nextAvailableTime;
  if (later) assert.equal(ask(landing(later.tripTime), [job("14:45"), job("17:30", 180)]).blocked, false);
  assert.ok(!later || later.tripTime > next.tripTime, "never a time that runs into the next job");
  ok("another job later the same day is respected");

  const busy = Array.from({ length: 12 }, (_, i) => job(`${String(6 + i).padStart(2, "0")}:00`, 55));
  // "Quick on a busy day" is measured in the work done, not in milliseconds. A millisecond limit depends on the
  // machine: on 25 Dec 2026 the same calculation took 0.7 s of processor time on one machine and 1.7 s on a busy
  // GitHub runner. The 1,500 ms limit this check had failed that day on main, and failed again when it was
  // applied to processor time instead of the clock, with nothing wrong in the code. So the answer for a very
  // busy day is compared with the cost, on this machine at this moment, of answering ONE time on the same diary
  // (no nearby times, no search). Both are measured in processor time, side by side, so a slow or busy machine
  // slows both alike and the comparison holds.
  //   Today the whole answer costs about 110 single answers (measured 92 to 132 on an idle machine, with two
  //   processor-heavy programs alongside and with three memory-heavy ones): about 60 for the nearby times and 50
  //   for the next free time, which tries 49 times of day. The limit is half as much again. Trying every 5
  //   minutes in place of every 15 would cost about 200 and fail.
  //   Up to three attempts, the lowest counts: a real slowdown shows on every attempt, a hiccup on one.
  //   What this cannot see is every answer, single ones included, getting slower alike: the comparison stays the
  //   same. For that there is a backstop in processor time: 4,000 ms, more than twice the slowest runner seen
  //   (about 1,700 ms), so a slow runner does not trip it and a several-fold slowdown in the code does.
  const BUSY_DAY_LIMIT_IN_SINGLE_ANSWERS = 165;
  const BACKSTOP_MS = 4_000;
  const BATCH = 25;
  const processorMs = (work: () => void) => {
    const from = process.cpuUsage();
    work();
    const used = process.cpuUsage(from);
    return (used.user + used.system) / 1000;
  };
  const oneAnswerMs = () =>
    processorMs(() => {
      for (let i = 0; i < BATCH; i += 1) decideCustomerSmartAvailabilityGate({ enforce: true, booking: landing("06:30"), occupied: busy, config, offerAlternatives: false, findNextTime: false, now: NOW });
    }) / BATCH;
  oneAnswerMs(); // once unmeasured, so the first measured batch is not paying for start-up
  let late = ask(landing("06:30"), busy);
  const attempts: { answerMs: number; clockMs: number; singleMs: number; cost: number }[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = oneAnswerMs();
    const t0 = performance.now();
    const answerMs = processorMs(() => {
      late = ask(landing("06:30"), busy);
    });
    const clockMs = performance.now() - t0;
    const singleMs = (before + oneAnswerMs()) / 2;
    attempts.push({ answerMs, clockMs, singleMs, cost: answerMs / singleMs });
    if (answerMs / singleMs <= BUSY_DAY_LIMIT_IN_SINGLE_ANSWERS && answerMs < BACKSTOP_MS) break;
  }
  const best = attempts.reduce((a, b) => (b.cost < a.cost ? b : a));
  const measured = attempts.map((a) => `${Math.round(a.cost)} single answers (${Math.round(a.answerMs)} ms of processor time, ${Math.round(a.clockMs)} ms on the clock, one answer ${a.singleMs.toFixed(1)} ms)`).join("; ");
  assert.ok(late.blocked, "a very busy day: the time asked for is refused");
  assert.ok(best.cost <= BUSY_DAY_LIMIT_IN_SINGLE_ANSWERS, `a very busy day costs more than ${BUSY_DAY_LIMIT_IN_SINGLE_ANSWERS} single answers on every attempt: ${measured}`);
  assert.ok(best.answerMs < BACKSTOP_MS, `a very busy day took over ${BACKSTOP_MS} ms of processor time: ${measured}`);
  ok(`a very busy day is answered for the cost of ${Math.round(best.cost)} single answers, limit ${BUSY_DAY_LIMIT_IN_SINGLE_ANSWERS}: ${Math.round(best.answerMs)} ms of processor time, ${Math.round(best.clockMs)} ms on the clock (${late.nextAvailableTime?.tripTime ?? "nothing left"})`);
}
{
  const free = toPublicCustomerSmartAvailability(ask(landing("20:00")));
  assert.equal(free.blocked, false);
  assert.equal("nextAvailableTime" in free, false, "nothing added when the time is free");
  const address = ask(landing("15:40", { pickupLabel: "Ballyrobin Road, Antrim BT41 4TF, UK", airportCode: null, isFromAirport: false }));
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
  assert.match(airport, /Choose another collection time/);
  assert.doesNotMatch(airport, /another date/i, "never another date while the day has free times");
  const plain = show({ message: CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE });
  assert.match(plain, /Choose another collection time/);
  assert.doesNotMatch(plain, /Next available|another date/i);
  const full = show({ message: CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE, nextAvailableTime: next });
  assert.doesNotMatch(full, /Choose another collection time|Next available/, "a full day asks for another date only");
  assert.match(full, /Choose another date/);
  const sevenSeater = show({ message: "The 7-Seater isn’t available then.", dayFull: true });
  assert.match(sevenSeater, /Choose another date/, "a full day is known whatever the wording");
  const lands = show({ message: CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE, nextAvailableTime: next, nextTimeIsLanding: true, blockedLeg: "return", requestedTripTime: "16:00" });
  assert.match(lands, /This is your return journey/);
  assert.match(lands, /flight landing at 16:55 or later/, "landing and collection are told apart");
  assert.doesNotMatch(airport, /return journey|flight landing/);
  const nearby = show({ message: "Unfortunately, we’re not available at 16:00.", alternativeTimes: [{ tripDate: DAY, tripTime: "17:00" }], nextAvailableTime: next });
  assert.match(nearby, /17:00/);
  assert.match(nearby, /Choose another collection time/);
  assert.doesNotMatch(nearby, /Choose another date|Next available/);
  ok("the message: the next free time and another collection time, no other date; a full day offers the date only");
}
