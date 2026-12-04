// Read-only: POST /quote/calculate (website v4). No bookings or writes.
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const H = { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
for (const [label, pickup] of [["downings-bhd", "Downings, Co. Donegal, Ireland"], ["downings-bhd-2", "Downings Bay Hotel, Downings, Co. Donegal, F92 X0Y7, Ireland"]]) {
  const body = { pickupAddress: pickup, dropoffAddress: "George Best Belfast City Airport (BHD), Sydenham Bypass, Belfast BT3 9JH, UK", fromAirport: false, airportCode: "BHD", returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-11", outboundTime: "10:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4" };
  const j = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((r) => r.json());
  console.log("ROW", JSON.stringify({ label, ok: j.ok, amount: j.amount, fare: j.journeyFareGbp, fixed: j.airportFixedCostsGbp, miles: j.diagnostics?.routeMiles, msg: j.message || j.error }));
}
