// Read-only: GET /pricing/public + POST /quote/calculate (website v4 protocol). No bookings or writes.
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const ORIGIN = "https://www.myairporttaxini.co.uk";
const H = { "Content-Type": "application/json", Origin: ORIGIN, "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const cfg = (await fetch(`${WORKER}/pricing/public`, { headers: H }).then((r) => r.json())).config;
console.log("CFG", JSON.stringify({ updatedAt: cfg.updatedAt, bfsMin: cfg.bfsMinimumSaloonFareGbp, bhdMin: cfg.bhdMinimumSaloonFareGbp, estate: cfg.estate, dublin: cfg.dublinAirportFareAdjustment, returnDiscount: cfg.returnDiscount, keys: Object.keys(cfg).filter((k) => /min|return|discount/i.test(k)) }));
const CITY = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK";
const BFS = "Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB, UK";
const DUB = "Dublin Airport (DUB), Collinstown, Co. Dublin, Ireland";
const ANT = "Antrim Castle Gardens, Randalstown Rd, Antrim BT41 4LH, UK";
const rows = [
  ["normal", BFS, "2027-01-11", "10:00"], ["night", BFS, "2027-01-11", "23:30"], ["weekend", BFS, "2027-01-16", "10:00"],
  ["christmas", BFS, "2026-12-24", "10:00"], ["newyear", BFS, "2026-12-31", "10:00"],
  ["dublin", DUB, "2027-01-11", "10:00"], ["dublin-night", DUB, "2027-01-11", "23:30"], ["dublin-christmas", DUB, "2026-12-24", "10:00"],
];
for (const [label, to, date, time] of rows) for (const v of ["Saloon", "Estate"]) for (const ret of [false, true]) {
  const body = { pickupAddress: CITY, dropoffAddress: to, fromAirport: false, airportCode: to === DUB ? "DUB" : "BFS", returnJourney: ret, journeyMode: ret ? "return" : "one-way", outboundDate: date, outboundTime: time, returnDate: ret ? date : undefined, returnTime: ret ? (time === "23:30" ? "23:45" : "18:00") : undefined, passengers: 2, suitcases: 1, vehicleChoice: v, quoteProtocol: "optional-terminal-access-v4" };
  const j = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  console.log("ROW", JSON.stringify({ label, v, ret, amount: j.amount, fare: j.journeyFareGbp, ret_fare: j.returnJourneyFareGbp, sur: j.nightWeekendSurchargeGbp, fixed: j.airportFixedCostsGbp, disc: j.returnDiscountGbp, ok: j.ok, keys: ret && v === "Saloon" && label === "normal" ? Object.keys(j) : undefined }));
  await new Promise((r) => setTimeout(r, 250));
}
// 14-mile BFS minimum check: Antrim area to BFS (short) and City Hall
for (const [label, from] of [["antrim-bfs", ANT]]) {
  const body = { pickupAddress: from, dropoffAddress: BFS, fromAirport: false, airportCode: "BFS", returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-11", outboundTime: "10:00", passengers: 2, suitcases: 1, vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4" };
  const j = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json());
  console.log("MIN", JSON.stringify({ label, amount: j.amount, fare: j.journeyFareGbp, miles: j?.diagnostics?.routeMiles ?? j.routeMiles ?? j.distanceMiles }));
}
