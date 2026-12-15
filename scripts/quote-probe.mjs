// Read-only: the same instant quote on the new (live) version and on the previous version's preview address.
const HOSTS = { live_84fdc318: "https://reimagined-octo-meme.cgr28.workers.dev", previous_a7a17c12: "https://a7a17c12-reimagined-octo-meme.cgr28.workers.dev" };
const owner = { "x-owner-key": process.env.OWNER_ACCESS_KEY ?? "" };
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const mk = (d, t) => ({ pickupAddress: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS", dropoffAddress: "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB", airportCode: "BFS", fromAirport: false, outboundDate: d, outboundTime: t, passengers: 2, suitcases: 2, returnJourney: false });
const cases = [[day(9), "10:00"], [day(30), "10:00"], [day(31), "14:00"], [day(44), "11:00"]];
for (const round of [1, 2]) {
  for (const [d, t] of cases) {
    const row = [];
    for (const [name, host] of Object.entries(HOSTS)) {
      try {
        const r = await fetch(`${host}/quote/calculate`, { method: "POST", headers: { "content-type": "application/json", Origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(mk(d, t)) });
        const j = await r.json().catch(() => ({}));
        row.push(`${name}: HTTP ${r.status} £${j.amount} (surcharge £${j.nightWeekendSurchargeGbp} "${j.nightWeekendSurchargeLabel ?? ""}", ${j.diagnostics?.routeMiles} mi, ${j.diagnostics?.routeDurationMinutes} min, src ${j.diagnostics?.routeMetricsSource})`);
      } catch (e) { row.push(`${name}: ${e.message}`); }
    }
    console.log(`round ${round} ${d} ${t} | ${row.join(" | ")}`);
  }
}
for (const [name, host] of Object.entries(HOSTS)) {
  try {
    const r = await fetch(`${host}/pricing/public`, { headers: { Origin: "https://www.myairporttaxini.co.uk" } });
    const txt = await r.text();
    const { createHash } = await import("node:crypto");
    console.log(`${name} public pricing config: HTTP ${r.status}, ${txt.length} bytes, sha ${createHash("sha256").update(txt).digest("hex").slice(0, 12)}`);
  } catch (e) { console.log(`${name} pricing: ${e.message}`); }
}
