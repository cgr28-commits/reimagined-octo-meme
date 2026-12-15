// Read-only: repeat the release-check instant quote and show where its route came from.
const W = "https://reimagined-octo-meme.cgr28.workers.dev";
const d = new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10);
const body = { pickupAddress: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS", dropoffAddress: "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB", airportCode: "BFS", fromAirport: false, outboundDate: d, outboundTime: "10:00", passengers: 2, suitcases: 2, returnJourney: false };
for (let i = 1; i <= 4; i++) {
  const r = await fetch(`${W}/quote/calculate`, { method: "POST", headers: { "content-type": "application/json", Origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  const dg = j.diagnostics ?? {};
  console.log(`#${i} HTTP ${r.status} amount ${j.amount ?? j.quote?.amount} | source ${dg.routeMetricsSource} reused ${dg.routeReused} miles ${dg.routeMiles} km ${dg.distanceKm} mins ${dg.routeDurationMinutes} | keys ${Object.keys(j).join(",")}`);
  if (i === 1) console.log(JSON.stringify(j).slice(0, 1500));
  await new Promise((s) => setTimeout(s, 4000));
}
