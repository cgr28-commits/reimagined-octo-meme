// Read-only: live quotes Belfast <-> Dublin Airport from several Belfast addresses (Saloon, weekday daytime).
const W = "https://reimagined-octo-meme.cgr28.workers.dev";
const H = { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const DUB = "Dublin Airport (DUB), Collinstown, Co. Dublin, Ireland";
const addrs = ["Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", "Forestside Shopping Centre, Upper Galwally, Belfast BT8 6FX, UK", "Queen's University Belfast, University Rd, Belfast BT7 1NN, UK", "Titanic Belfast, 1 Olympic Way, Belfast BT3 9EP, UK", "Shankill Road, Belfast BT13, UK", "Belfast Grand Central Station, Grosvenor Rd, Belfast BT12 5AA, UK", "Glengormley, Newtownabbey BT36, UK"];
for (const a of addrs) for (const fromAirport of [false, true]) {
  const body = { pickupAddress: fromAirport ? DUB : a, dropoffAddress: fromAirport ? a : DUB, fromAirport, airportCode: "DUB", returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-13", outboundTime: "12:00", passengers: 2, suitcases: 1, vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4" };
  const j = await fetch(`${W}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  console.log("DUBFROM", JSON.stringify({ a: a.split(",")[0], dir: fromAirport ? "from DUB" : "to DUB", amount: j.amount, fare: j.journeyFareGbp, fixed: j.airportFixedCostsGbp, err: j.error }));
  await new Promise((r) => setTimeout(r, 300));
}
