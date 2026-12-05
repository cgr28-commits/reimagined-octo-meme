// Read-only: live POST /quote/calculate across Belfast addresses <-> Dublin Airport. No bookings.
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const H = { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const DUB = "Dublin Airport (DUB), Collinstown, Co. Dublin, Ireland";
const BELFAST = [
  "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", "Titanic Belfast, 1 Olympic Way, Belfast BT3 9EP, UK",
  "Queen's University Belfast, University Rd, Belfast BT7 1NN, UK", "Stranmillis Road, Belfast BT9 5AE, UK", "Malone Road, Belfast BT9 6RU, UK",
  "Finaghy Road South, Belfast BT10 0BX, UK", "Andersonstown Road, Belfast BT11 9AF, UK", "Forestside Shopping Centre, Upper Galwally, Belfast BT8 6FX, UK",
  "Knockbreda Road, Belfast BT6 0JB, UK", "Upper Newtownards Road, Belfast BT4 3EN, UK", "Shankill Road, Belfast BT13 1FD, UK",
  "Crumlin Road, Belfast BT14 7GA, UK", "Antrim Road, Belfast BT15 5AA, UK", "Dundonald, Belfast BT16 2EE, UK", "Kingsway, Dunmurry, Belfast BT17 9AE, UK",
];
const cfg = (await fetch(`${WORKER}/pricing/public`, { headers: H }).then((r) => r.json())).config;
console.log("CFG", JSON.stringify({ dublin: cfg.dublinAirportFareAdjustment, estate: cfg.estate, ret: cfg.returnDiscount }));
for (const addr of BELFAST) for (const fromAirport of [false, true]) {
  const body = { pickupAddress: fromAirport ? DUB : addr, dropoffAddress: fromAirport ? addr : DUB, fromAirport, airportCode: "DUB", returnJourney: false, journeyMode: "one-way", outboundDate: "2027-02-10", outboundTime: "12:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4" };
  const j = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  console.log("DQ", JSON.stringify({ addr: addr.split(",")[0], postcode: (addr.match(/BT\d+/) || [""])[0], fromAirport, amount: j.amount, fare: j.journeyFareGbp, fixed: j.airportFixedCostsGbp, tolls: j.dublinTollsGbp, err: j.error }));
  await new Promise((r) => setTimeout(r, 300));
}
