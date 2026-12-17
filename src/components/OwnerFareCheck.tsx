"use client";

import { useEffect, useState } from "react";
import { checkFareAgainstWebsite, fareCheckAvailable, summariseFareCheck, type FareCheckResult, type FareCheckTrip } from "@/lib/fare-recommendation-api";
import { RECOMMENDATION_VEHICLE_LABELS } from "../../shared/fare-recommendation";

const DUB = "Dublin Airport (DUB)", BFS = "Belfast International Airport (BFS)", BHD = "George Best Belfast City Airport (BHD)";
const HALL = "Belfast City Hall", EUROPA = "Europa Hotel Belfast", TITANIC = "Titanic Belfast", DONARD = "Slieve Donard Hotel", PORTRUSH = "Royal Portrush Golf Club", ARMAGH = "Armagh City Hotel", CROKE = "Croke Park", DERRY = "Guildhall Derry", ANTRIM = "Antrim Castle Gardens";

/** Public places only: about a month ahead, the next Boxing Day, and the last concert night with its own late rule. */
const CONCERT = { date: "2027-08-22", time: "01:00" };
export function fareCheckTrips(now = new Date()): FareCheckTrip[] {
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  const soon = { date: day(30), time: "10:00" };
  const back = { returnDate: day(34), returnTime: "08:00" };
  const boxing = `${now.getUTCFullYear() + (now.getUTCMonth() === 11 && now.getUTCDate() > 24 ? 1 : 0)}-12-26`;
  return [
    { from: HALL, to: DUB, vehicle: "saloon", ...soon },
    { from: DUB, to: HALL, vehicle: "estate", ...soon },
    { from: HALL, to: DUB, vehicle: "saloon", ...soon, ...back, tests: "return" },
    { from: HALL, to: DUB, vehicle: "saloon", date: boxing, time: "10:00" },
    { from: EUROPA, to: BFS, vehicle: "saloon", date: soon.date, time: "19:00" },
    { from: BHD, to: TITANIC, vehicle: "saloon", ...soon },
    { from: PORTRUSH, to: DUB, vehicle: "saloon", ...soon },
    { from: ARMAGH, to: BFS, vehicle: "estate", ...soon },
    { from: HALL, to: ARMAGH, vehicle: "saloon", ...soon },
    { from: DONARD, to: PORTRUSH, vehicle: "saloon", date: soon.date, time: "03:00" },
    { from: ANTRIM, to: BFS, vehicle: "saloon", ...soon, tests: "minimum" },
    { from: DERRY, to: BFS, vehicle: "saloon", ...soon, tests: "fixed" },
    ...(day(0) < CONCERT.date ? [{ from: CROKE, to: HALL, vehicle: "saloon" as const, ...CONCERT, tests: "event" as const }] : []),
    { from: HALL, to: DUB, vehicle: "business", ...soon },
    { from: HALL, to: DUB, vehicle: "seven_seater", ...soon },
  ];
}

const TESTS = { event: "concert rate until 03:00", return: "return discount", fixed: "fixed Derry fare", minimum: "airport minimum fare" };
const RESULT = { pass: "Match", fail: "Failed", not_comparable: "Not compared" };
const pounds = (n: number) => `£${n % 1 ? n.toFixed(2) : n}`;
const short = (place: string) => place.replace(/ \([A-Z]{3}\)$/, "").replace("George Best ", "");
const when = (t: FareCheckTrip) => `${t.date.split("-").reverse().join("/")} ${t.time}${t.returnDate ? ", return" : ""}`;

/** Compares the private recommended fare with the live website price for a set of public places. Saves and sends nothing. */
export default function OwnerFareCheck({ ownerKey }: { ownerKey: string }) {
  const [available, setAvailable] = useState(false);
  const [trips, setTrips] = useState<FareCheckTrip[]>(fareCheckTrips);
  const [results, setResults] = useState<FareCheckResult[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void fareCheckAvailable(ownerKey).then((on) => live && setAvailable(on));
    return () => { live = false; };
  }, [ownerKey]);
  if (!available) return null;

  const run = async () => {
    const list = fareCheckTrips();
    setTrips(list);
    setResults([]);
    setBusy(true);
    const done: FareCheckResult[] = [];
    for (const trip of list) {
      done.push(await checkFareAgainstWebsite(ownerKey, trip));
      setResults([...done]);
    }
    setBusy(false);
  };
  const sum = summariseFareCheck(trips, results);
  return (
    <section className="mt-6 rounded-xl border border-white/10 bg-navy p-4" data-fare-check>
      <h3 className="text-lg font-bold text-white">Check recommended fares against the website</h3>
      <p className="mt-2 text-sm text-white/80">Prices {trips.length} trips between public places both ways. Each side looks up its own addresses and route. No booking, quote record or message is made.</p>
      <button type="button" disabled={busy} onClick={() => void run()} className="mt-4 min-h-12 w-full rounded-xl border border-white/25 px-4 py-3 text-sm font-semibold text-white disabled:opacity-60">
        {busy ? `Checking ${results.length + 1} of ${trips.length}…` : results.length ? "Run the check again" : "Run the check"}
      </button>
      {results.length && !busy ? (
        <div className="mt-4 text-sm text-white" role="status" data-fare-check-result={sum.ok ? "passed" : "failed"}>
          <p className="text-base font-bold">{sum.ok ? "Check passed" : "Check failed"}</p>
          <p className="mt-1">{sum.passed} matched · {sum.failed} failed · {sum.notComparable} not compared</p>
          <p className="mt-1 text-white/80">{sum.expected} saloon and estate trips must all match.{sum.notComparable ? " Vehicles you quote by hand have no website price, so those fares are not verified here." : ""}</p>
        </div>
      ) : null}
      <ul className="mt-2 divide-y divide-white/10">
        {results.map((r, i) => {
          const trip = trips[i]!;
          return (
            <li key={i} className="py-3 text-sm text-white/80" data-outcome={r.outcome}>
              <strong className="block text-white">{short(trip.from)} to {short(trip.to)}</strong>
              <span className="block">{RECOMMENDATION_VEHICLE_LABELS[trip.vehicle]} · {when(trip)}{trip.tests ? ` · ${TESTS[trip.tests]}` : ""}</span>
              <span className="block">
                {r.recommended ? `Recommended ${pounds(r.recommended.gbp)} (${r.recommended.miles ?? "no"} mi)` : "No recommended fare"} ·{" "}
                {r.website ? `website ${pounds(r.website.gbp)} (${r.website.miles ?? "no"} mi)` : r.outcome === "not_comparable" ? "quoted by hand on the website" : "no website price"}
              </span>
              <strong className="block text-white">{RESULT[r.outcome]}{r.reasons.length ? `: ${r.reasons.join(" ")}` : ""}</strong>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
