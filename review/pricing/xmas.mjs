// Read-only: GET /pricing/public + POST /quote/calculate (website v4 protocol). No bookings or writes.
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const ORIGIN = "https://www.myairporttaxini.co.uk";
const H = { "Content-Type": "application/json", Origin: ORIGIN, "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const cfg = (await fetch(`${WORKER}/pricing/public`, { headers: H }).then((r) => r.json())).config;
console.log("CFG", JSON.stringify({ updatedAt: cfg.updatedAt, christmas: cfg.christmas, evening: cfg.evening, night: cfg.night, weekend: cfg.weekend, specialDateFares: cfg.specialDateFares, stacking: cfg.surchargeStacking, estate: cfg.estate, dublin: cfg.dublinAirportFareAdjustment, returnDiscount: cfg.returnDiscount ?? cfg.returnJourneyDiscountRate }));
const CITY = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK";
const BFS = "Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB, UK";
const DUB = "Dublin Airport (DUB), Collinstown, Co. Dublin, Ireland";
const rows = [
  ["2027-01-11", "10:00", BFS, "Saloon", "baseline Mon"],
  ["2026-12-14", "10:00", BFS, "Saloon", "Mon 14 Dec"],
  ["2026-12-18", "18:00", BFS, "Saloon", "Fri 18 Dec evening"],
  ["2026-12-19", "10:00", BFS, "Saloon", "Sat 19 Dec"],
  ["2026-12-22", "23:30", BFS, "Saloon", "Tue 22 Dec night"],
  ["2026-12-23", "00:00", BFS, "Saloon", "Wed 23 Dec 00:00"],
  ["2026-12-23", "10:00", BFS, "Saloon", "Wed 23 Dec day"],
  ["2026-12-24", "23:30", BFS, "Saloon", "Thu 24 Dec night"],
  ["2026-12-25", "10:00", BFS, "Saloon", "Fri 25 Dec"],
  ["2026-12-26", "10:00", BFS, "Saloon", "Sat 26 Dec"],
  ["2026-12-26", "23:59", BFS, "Saloon", "Sat 26 Dec 23:59"],
  ["2026-12-27", "00:30", BFS, "Saloon", "Sun 27 Dec 00:30"],
  ["2026-12-27", "10:00", BFS, "Saloon", "Sun 27 Dec"],
  ["2026-12-30", "10:00", BFS, "Saloon", "Wed 30 Dec"],
  ["2026-12-31", "10:00", BFS, "Saloon", "Thu 31 Dec"],
  ["2027-01-01", "02:00", BFS, "Saloon", "Fri 1 Jan 02:00"],
  ["2027-01-02", "10:00", BFS, "Saloon", "Sat 2 Jan"],
  ["2027-01-03", "10:00", BFS, "Saloon", "Sun 3 Jan"],
  ["2027-01-04", "10:00", BFS, "Saloon", "Mon 4 Jan"],
  ["2026-12-24", "10:00", BFS, "Estate", "Thu 24 Dec Estate"],
  ["2027-01-11", "10:00", BFS, "Estate", "baseline Estate"],
  ["2027-01-11", "23:30", BFS, "Estate", "night Estate"],
  ["2027-01-11", "10:00", DUB, "Saloon", "DUB baseline Saloon"],
  ["2027-01-11", "10:00", DUB, "Estate", "DUB baseline Estate"],
  ["2026-12-24", "10:00", DUB, "Saloon", "DUB 24 Dec Saloon"],
  ["2026-12-24", "10:00", DUB, "Estate", "DUB 24 Dec Estate"],
];
for (const [date, time, to, v, label] of rows) {
  const body = { pickupAddress: CITY, dropoffAddress: to, fromAirport: false, airportCode: to === DUB ? "DUB" : "BFS", returnJourney: false, journeyMode: "one-way", outboundDate: date, outboundTime: time, passengers: 2, suitcases: 1, vehicleChoice: v, quoteProtocol: "optional-terminal-access-v4" };
  const j = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  console.log("ROW", JSON.stringify({ label, date, time, v, amount: j.amount, fare: j.journeyFareGbp, sur: j.nightWeekendSurchargeGbp, fixed: j.airportFixedCostsGbp, ok: j.ok, msg: j.message }));
  await new Promise((r) => setTimeout(r, 300));
}
