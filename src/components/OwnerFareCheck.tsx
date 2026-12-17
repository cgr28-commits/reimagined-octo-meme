"use client";

import { useEffect, useState } from "react";
import { checkFareAgainstWebsite, fareCheckAvailable, type FareCheckResult, type FareCheckTrip } from "@/lib/fare-recommendation-api";
import { RECOMMENDATION_VEHICLE_LABELS } from "../../shared/fare-recommendation";

const DUB = "Dublin Airport (DUB)", BFS = "Belfast International Airport (BFS)", BHD = "George Best Belfast City Airport (BHD)";
const HALL = "Belfast City Hall", EUROPA = "Europa Hotel Belfast", TITANIC = "Titanic Belfast", DONARD = "Slieve Donard Hotel", PORTRUSH = "Royal Portrush Golf Club", ARMAGH = "Armagh City Hotel";

/** Public places only, about a month ahead, and the next Boxing Day. */
export function fareCheckTrips(now = new Date()): FareCheckTrip[] {
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  const soon = { date: day(30), time: "10:00" };
  const back = { returnDate: day(34), returnTime: "08:00" };
  const boxing = `${now.getUTCFullYear() + (now.getUTCMonth() === 11 && now.getUTCDate() > 24 ? 1 : 0)}-12-26`;
  return [
    { from: HALL, to: DUB, vehicle: "saloon", ...soon },
    { from: DUB, to: HALL, vehicle: "estate", ...soon },
    { from: HALL, to: DUB, vehicle: "saloon", ...soon, ...back },
    { from: HALL, to: DUB, vehicle: "saloon", date: boxing, time: "10:00" },
    { from: EUROPA, to: BFS, vehicle: "saloon", date: soon.date, time: "19:00" },
    { from: BHD, to: TITANIC, vehicle: "saloon", ...soon },
    { from: PORTRUSH, to: DUB, vehicle: "saloon", ...soon },
    { from: ARMAGH, to: BFS, vehicle: "estate", ...soon },
    { from: HALL, to: ARMAGH, vehicle: "saloon", ...soon },
    { from: DONARD, to: PORTRUSH, vehicle: "saloon", date: soon.date, time: "03:00" },
    { from: HALL, to: DUB, vehicle: "business", ...soon },
    { from: HALL, to: DUB, vehicle: "seven_seater", ...soon },
  ];
}

type Row = { trip: FareCheckTrip; result?: FareCheckResult; error?: string };
const short = (place: string) => place.replace(/ \([A-Z]{3}\)$/, "").replace("George Best ", "");
const when = (t: FareCheckTrip) => `${t.date.split("-").reverse().join("/")} ${t.time}${t.returnDate ? ", return" : ""}`;

/** Compares the private recommended fare with the live website price for a set of public places. Saves and sends nothing. */
export default function OwnerFareCheck({ ownerKey }: { ownerKey: string }) {
  const [available, setAvailable] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void fareCheckAvailable(ownerKey).then((on) => live && setAvailable(on));
    return () => { live = false; };
  }, [ownerKey]);
  if (!available) return null;

  const total = fareCheckTrips().length;
  const run = async () => {
    setBusy(true);
    const done: Row[] = [];
    setRows([]);
    for (const trip of fareCheckTrips()) {
      done.push(await checkFareAgainstWebsite(ownerKey, trip).then((result) => ({ trip, result }), (e: unknown) => ({ trip, error: e instanceof Error ? e.message : "Failed" })));
      setRows([...done]);
    }
    setBusy(false);
  };
  const matched = rows.filter((r) => r.result?.agrees).length;
  const priced = rows.filter((r) => r.result?.agrees !== null).length;
  return (
    <section className="mt-6 rounded-xl border border-white/10 bg-navy p-4" data-fare-check>
      <h3 className="text-lg font-bold text-white">Check recommended fares against the website</h3>
      <p className="mt-2 text-sm text-white/80">Prices {total} trips between public places both ways, each looking up its own addresses and mileage. Nothing is saved or sent to anyone.</p>
      <button type="button" disabled={busy} onClick={() => void run()} className="mt-4 min-h-12 w-full rounded-xl border border-white/25 px-4 py-3 text-sm font-semibold text-white disabled:opacity-60">
        {busy ? `Checking ${rows.length + 1} of ${total}…` : rows.length ? "Run the check again" : "Run the check"}
      </button>
      {rows.length && !busy ? (
        <p className="mt-4 text-sm font-semibold text-white" role="status">{matched} of {priced} match the website exactly.</p>
      ) : null}
      <ul className="mt-2 divide-y divide-white/10">
        {rows.map(({ trip, result, error }, i) => (
          <li key={i} className="py-3 text-sm text-white/80">
            <strong className="block text-white">{short(trip.from)} to {short(trip.to)}</strong>
            <span className="block">{RECOMMENDATION_VEHICLE_LABELS[trip.vehicle]} · {when(trip)}</span>
            {error ? <span className="block font-semibold text-white">Not checked: {error}</span> : null}
            {result ? (
              <span className="block">
                Recommended £{result.recommendedGbp} ({result.recommendedMiles} mi) ·{" "}
                {result.websiteGbp === null ? "no website price, quoted on request" : `website £${result.websiteGbp} (${result.websiteMiles} mi)`}
                {result.agrees === null ? null : <strong className="ml-1 text-white">{result.agrees ? "Match" : "Different"}</strong>}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
