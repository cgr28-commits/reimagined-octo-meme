// Read-only pricing audit: GET live owner config + POST /quote/calculate (same as scripts/check-approved-profitability-routes.ts).
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const ORIGIN = "https://www.myairporttaxini.co.uk";
const H = { "Content-Type": "application/json", Origin: ORIGIN, "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const out = {};
const cfg = await fetch(`${WORKER}/pricing/public`, { headers: H }).then((r) => r.json());
out.config = cfg;
const CITY = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK";
const BFS = "Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB, UK";
const BHD = "George Best Belfast City Airport (BHD), Sydenham Bypass, Belfast BT3 9JH, UK";
const DUB = "Dublin Airport (DUB), Collinstown, Co. Dublin, Ireland";
const NEWRY = "12 Hill Street, Newry BT34 1AR, UK";
const BOUCHER = "10 Boucher Road, Belfast BT12 6HR, UK";
const MON = "2027-01-11";
const cases = [
  { id: "a2a-bfs-bhd-saloon", pickupAddress: BFS, dropoffAddress: BHD, fromAirport: true, airportCode: "BFS", t: "10:00", v: "Saloon" },
  { id: "a2a-bhd-bfs-saloon", pickupAddress: BHD, dropoffAddress: BFS, fromAirport: true, airportCode: "BHD", t: "10:00", v: "Saloon" },
  ...["05:55", "06:00", "06:15", "06:30", "10:00", "22:00"].map((t) => ({ id: `night-city-bfs-${t}`, pickupAddress: CITY, dropoffAddress: BFS, fromAirport: false, airportCode: "BFS", t, v: "Saloon" })),
  { id: "estate-city-bfs-saloon", pickupAddress: CITY, dropoffAddress: BFS, fromAirport: false, airportCode: "BFS", t: "10:00", v: "Saloon" },
  { id: "estate-city-bfs-estate", pickupAddress: CITY, dropoffAddress: BFS, fromAirport: false, airportCode: "BFS", t: "10:00", v: "Estate" },
  { id: "estate-city-dub-saloon", pickupAddress: CITY, dropoffAddress: DUB, fromAirport: false, airportCode: "DUB", t: "10:00", v: "Saloon" },
  { id: "estate-city-dub-estate", pickupAddress: CITY, dropoffAddress: DUB, fromAirport: false, airportCode: "DUB", t: "10:00", v: "Estate" },
  { id: "area-newry-dub", pickupAddress: NEWRY, dropoffAddress: DUB, fromAirport: false, airportCode: "DUB", t: "10:00", v: "Saloon" },
  { id: "area-dub-newry", pickupAddress: DUB, dropoffAddress: NEWRY, fromAirport: true, airportCode: "DUB", t: "10:00", v: "Saloon" },
  { id: "area-boucher-city", pickupAddress: BOUCHER, dropoffAddress: CITY, fromAirport: false, airportCode: null, t: "10:00", v: "Saloon" },
  { id: "area-city-boucher", pickupAddress: CITY, dropoffAddress: BOUCHER, fromAirport: false, airportCode: null, t: "10:00", v: "Saloon" },
];
out.quotes = [];
for (const c of cases) {
  const body = { pickupAddress: c.pickupAddress, dropoffAddress: c.dropoffAddress, fromAirport: c.fromAirport, airportCode: c.airportCode, returnJourney: false, journeyMode: "one-way", outboundDate: MON, outboundTime: c.t, passengers: 2, suitcases: 1, vehicleChoice: c.v, quoteProtocol: "optional-terminal-access-v4" };
  try {
    const r = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) });
    const j = await r.json();
    const keep = {}; for (const k of ["ok", "amount", "journeyFareGbp", "airportFixedCostsGbp", "nightWeekendSurchargeGbp", "premiumApplied", "vehicleType", "reason", "message", "needsManualQuote", "requiresManualQuote", "manualQuote"]) if (k in j) keep[k] = j[k];
    keep.miles = j?.diagnostics?.routeMiles; keep.keys = Object.keys(j);
    out.quotes.push({ id: c.id, status: r.status, ...keep });
  } catch (e) { out.quotes.push({ id: c.id, error: String(e) }); }
  await new Promise((r) => setTimeout(r, 400));
}
const fs = await import("node:fs");
fs.mkdirSync("review/pricing/out", { recursive: true });
fs.writeFileSync("review/pricing/out/audit.json", JSON.stringify(out, null, 2));
console.log("CONFIG", JSON.stringify(cfg).slice(0, 6000));
for (const q of out.quotes) console.log("QUOTE", JSON.stringify(q));
