// Read-only: fetch live pages and check the luggage wording.
const LIVE = "https://www.myairporttaxini.co.uk";
for (const path of ["/belfast-grand-central-station-taxi/", "/transfers/belfast-to-derry/", "/transfers/belfast-to-cork/"]) {
  const html = await fetch(LIVE + path, { headers: { "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" } }).then((r) => r.text()).catch(() => "");
  const t = html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  console.log("LUGLIVE", path, JSON.stringify({ saloon23: /2 standard 23kg suitcases \+ 2 small bags/.test(t), estate: /4 large suitcases \+ 2 small bags/.test(t), oldSaloon: /two suitcases and two small bags|up to two standard suitcases plus/.test(t), len: html.length }));
}
