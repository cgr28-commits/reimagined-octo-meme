/**
 * Smart Journey Stage 1a: worked examples for the owner's review.
 *
 * An isolated, anonymised sample diary (areas only, no addresses, names or customer details,
 * nothing read from or written to live storage). It includes the 15 December Armagh job as an
 * area-level scenario. Prints a Markdown report.
 *
 *   SMART_JOURNEY_ROUTES=road  real road routes from the public OSRM services (isolated runner)
 *   otherwise                  straight-line estimates, clearly marked (offline)
 *
 * Run: npx tsx scripts/smart-journey-worked-examples.ts
 */
import { appendFileSync } from "node:fs";
import {
  airportPlace,
  createOsrmRouteProvider,
  DEFAULT_SMART_JOURNEY_SETTINGS,
  estimateOnlyRouteProvider,
  type SjPlace,
} from "../shared/smart-journey-core";
import { buildSmartJourneyDiary, type SjCommitment, type SjMovement } from "../shared/smart-journey-diary";
import { duration, matchSmartJourneyEnquiry, type SjEnquiry, type SjMatch } from "../shared/smart-journey-match";
import { OPERATING_BASE } from "../workers/addresses/src/operating-base";

const useRoads = process.env.SMART_JOURNEY_ROUTES === "road";
const routes = useRoads
  ? createOsrmRouteProvider({ headers: { "User-Agent": "MyAirportTaxiNI/1.0 (+https://www.myairporttaxini.co.uk/contact/)", Referer: "https://www.myairporttaxini.co.uk/" } })
  : estimateOnlyRouteProvider;
const settings = DEFAULT_SMART_JOURNEY_SETTINGS;

const P = (label: string, lat: number, lng: number): SjPlace => ({ label, point: { lat, lng } });
const BELFAST = P("Belfast city centre BT1", 54.5964, -5.9301);
const LISBURN = P("Lisburn BT28", 54.5162, -6.058);
const NEWRY = P("Newry BT35", 54.1751, -6.3402);
const WHITECROSS = P("Whitecross area, Co. Armagh BT60", 54.2117, -6.525);
const ARMAGH = P("Armagh city BT61", 54.3503, -6.6528);
const NEWTOWNABBEY = P("Newtownabbey BT36", 54.6597, -5.9064);
const DUNDALK = P("Dundalk, Co. Louth", 54.009, -6.4049);
const DROGHEDA = P("Drogheda, Co. Louth", 53.7179, -6.3561);
const DUB = airportPlace("DUB");
const BFS = airportPlace("BFS");
const BHD = airportPlace("BHD");

const diaryInput: SjCommitment[] = [
  { id: "J14", kind: "website_booking", status: "confirmed", date: "2026-12-14", time: "06:15", from: BELFAST, to: DUB, airport: { code: "DUB", role: "dropoff" }, label: "Website booking: Greater Belfast → Dublin Airport" },
  { id: "ARMAGH15", kind: "website_booking", status: "confirmed", date: "2026-12-15", time: "08:00", from: WHITECROSS, to: BHD, airport: { code: "BHD", role: "dropoff" }, label: "15 Dec Armagh job (area only): Whitecross area → Belfast City Airport" },
  { id: "SCHOOL15", kind: "school_run", status: "confirmed", date: "2026-12-15", time: "15:00", from: BELFAST, to: NEWTOWNABBEY, label: "Sample school run" },
  { id: "PHONE16", kind: "external_booking", status: "confirmed", date: "2026-12-16", time: "10:00", from: LISBURN, to: BFS, airport: { code: "BFS", role: "dropoff" }, label: "Sample phone booking: Lisburn → Belfast International" },
  { id: "DUB16", kind: "website_booking", status: "tentative", date: "2026-12-16", time: "17:30", from: DUB, to: BELFAST, airport: { code: "DUB", role: "collection" }, label: "Sample request awaiting payment: Dublin Airport collection → Belfast" },
];

const enquiries: (SjEnquiry & { why: string })[] = [
  { label: "1. Newry → Belfast, 14 Dec 09:30", from: NEWRY, to: BELFAST, date: "2026-12-14", time: "09:30", type: "standard", why: "Partial route on the empty drive home after the 06:15 Dublin drop-off." },
  { label: "2. Dublin Airport collection → Belfast, 14 Dec landing 08:30", from: DUB, to: BELFAST, date: "2026-12-14", time: "08:30", type: "airport_collection", why: "Full route on the empty drive home from Dublin; later-only collection." },
  { label: "3. Belfast → Newry, 15 Dec 06:30", from: BELFAST, to: NEWRY, date: "2026-12-15", time: "06:30", type: "standard", why: "Partial route on the 55-mile empty drive down to the Armagh pickup." },
  { label: "4. Lisburn → Newry, 15 Dec 07:30", from: LISBURN, to: NEWRY, date: "2026-12-15", time: "07:30", type: "standard", why: "Would it endanger the 08:00 Armagh pickup? Only an earlier time can be offered; the 77.8-mile detour option is left out of recommendations." },
  { label: "5. Belfast City Airport collection → Newtownabbey, 15 Dec landing 09:30", from: BHD, to: NEWTOWNABBEY, date: "2026-12-15", time: "09:30", type: "airport_collection", why: "Short drive home after the Armagh drop-off: under 10 miles, hidden from the list, still matched." },
  { label: "6. Newtownabbey → Belfast, 15 Dec 15:30", from: NEWTOWNABBEY, to: BELFAST, date: "2026-12-15", time: "15:30", type: "standard", why: "The drives to and from the school run are never offered, so nothing should fit nearby." },
  { label: "7. Newry → Dublin Airport, 16 Dec pickup 14:30", from: NEWRY, to: DUB, date: "2026-12-16", time: "14:30", type: "airport_dropoff", why: "Rides the drive down to a Dublin collection that is still awaiting payment: provisional, planning only." },
  { label: "8. Dundalk → Drogheda, 16 Dec 12:00", from: DUNDALK, to: DROGHEDA, date: "2026-12-16", time: "12:00", type: "standard", why: "Wholly within the Republic: never offered until licensing is confirmed." },
];

const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
const src = (s: string) => (s === "road" ? "road route" : "estimate");
const kindLabel: Record<SjMovement["kind"], string> = {
  empty_outbound: "Empty outbound",
  empty_return: "Empty return",
  between_bookings: "Between bookings",
  repositioning: "Repositioning",
  planned_empty: "Planned empty (available)",
};

async function main() {
  const diary = await buildSmartJourneyDiary({ commitments: diaryInput, base: { ...OPERATING_BASE }, settings, routes });
  const out: string[] = [];
  out.push("# Smart Journey Stage 1a — worked examples", "");
  out.push(`Routes: **${useRoads ? "real road routes (public OSRM), planned estimates" : "straight-line ESTIMATES (offline run) — never rated Good"}**. Times are planned, not actual. Sample diary is anonymised (areas only).`, "");
  out.push("## Sample diary, 14–16 December", "");
  out.push("| Day | Booked miles | Empty miles | Empty share | Estimates used |", "| --- | --- | --- | --- | --- |");
  for (const d of diary.days) out.push(`| ${d.day} | ${d.bookedMiles} | ${d.emptyMiles} | ${d.emptySharePercent}% | ${d.includesEstimates ? "yes" : "no"} |`);
  out.push("", "## The car's movements (planned)", "");
  out.push("| Day | Leave → arrive | Stretch | From → to | Miles · min | Basis | Offerable | On list |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const s of diary.segments) {
    if (s.type === "commitment") {
      const col = s.collection ? ` (landing ${hhmm(s.collection.landingMs)}, realistic collection ${hhmm(s.collection.plannedCollectionMs)}, latest ${hhmm(s.collection.latestCollectionMs)})` : "";
      out.push(`| ${s.day} | ${hhmm(s.startMs)} → ${hhmm(s.plannedEndMs)} (latest ${hhmm(s.endMs)}) | **${s.commitment.label ?? s.commitment.kind}**${s.commitment.status === "tentative" ? " (unconfirmed)" : ""}${col} | ${s.commitment.from.label} → ${s.commitment.to.label} | ${s.route.miles} · ${s.route.minutes} (${src(s.route.source)}) | — | — | — |`);
    } else {
      const m = s.movement;
      out.push(`| ${m.day} | ${hhmm(m.plannedDepartMs)} → ${hhmm(m.plannedArriveMs)} | ${kindLabel[m.kind]} (window ${hhmm(m.departEarliestMs)}–${hhmm(m.arriveLatestMs)}) | ${m.from.label} → ${m.to.label} | ${m.route.miles} · ${m.route.minutes} (${src(m.route.source)}) | ${m.basis === "inferred" ? "inferred" : "owner-confirmed"} | ${m.offerable ? (m.provisional ? "provisional (planning only)" : m.standsAlone ? "yes (stands alone)" : "yes") : `no — ${m.notOfferableReason}`} | ${m.listed ? "yes" : "no (< 10 mi)"} |`);
    }
  }
  out.push("", "## Enquiries checked against the diary", "");
  for (const e of enquiries) {
    const r = await matchSmartJourneyEnquiry({ diary, enquiry: e, settings, routes });
    out.push(`### ${e.label}`, "", `_${e.why}_`, "");
    if (r.enquiryBlockedReason) {
      out.push(`**Not offerable:** ${r.enquiryBlockedReason}.`, "");
      continue;
    }
    const shown = r.matches.filter((m) => m.rating !== "no_fit").slice(0, 2);
    const closestNo = r.matches.find((m) => m.rating === "no_fit");
    const line = (m: SjMatch) => {
      const mv = diary.movements.find((x) => x.id === m.movementId)!;
      const figures =
        m.pickupMs !== null
          ? `${m.provisional ? " PROVISIONAL (planning only, not discount-eligible)." : ""} Pickup ${hhmm(m.pickupMs)}${m.shiftMinutes ? ` (${m.shiftMinutes > 0 ? "+" : ""}${m.shiftMinutes} min)` : " (as asked)"}; +${m.extraMiles} mi, +${m.extraDrivingMinutes} min driving, +${m.extraWaitingMinutes} min waiting; ${m.spareMinutes === null ? "no later commitment" : `${duration(m.spareMinutes)} spare`}; ${m.matchType.replace("_", " ")}; routes ${m.routesVerified ? "road" : "ESTIMATED"}.`
          : "";
      return `- **${m.rating.toUpperCase().replace("_", " ")}** on ${kindLabel[mv.kind].toLowerCase()} ${mv.from.label} → ${mv.to.label}.${figures} ${m.reasons.join("; ")}.`;
    };
    if (shown.length) shown.forEach((m) => out.push(line(m)));
    else out.push("- No fit on any empty drive.");
    if (!shown.length && closestNo) out.push(line(closestNo));
    if (r.excluded.length) out.push(`- Left out of recommendations: ${r.excluded.map((m) => `+${m.extraMiles} mi on ${m.movementId}`).join("; ")} (over ${settings.recommendMaxExtraMiles} extra miles).`);
    if (r.notConsidered.length) out.push(`- Not considered: ${r.notConsidered.map((n) => `${n.movementId} (${n.reason})`).join("; ")}.`);
    if (r.screenedOut.length) out.push(`- Ruled out by screening (no road could work): ${r.screenedOut.length} drive(s).`);
    out.push("");
  }
  out.push(`Movements: ${diary.movements.length}. Other drivers' jobs: ${diary.otherDrivers.length}. Skipped: ${diary.skipped.length}.`);
  const report = out.join("\n");
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
