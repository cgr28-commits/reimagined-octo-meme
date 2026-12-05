// Read-only: live pages contain the approved luggage wording.
const pages = ["/belfast-grand-central-station-taxi/", "/transfers/belfast-to-cork/", "/transfers/belfast-to-derry/"];
for (const p of pages) {
  const html = await fetch(`https://www.myairporttaxini.co.uk${p}`).then((r) => r.text()).catch(() => "");
  console.log("LUGLIVE", JSON.stringify({ p, saloon: /2 standard 23kg suitcases/.test(html), estate: /4 large suitcases/.test(html), old: /up to two standard suitcases|two suitcases and two small bags/.test(html), len: html.length }));
}
const js = await fetch("https://www.myairporttaxini.co.uk/").then((r) => r.text());
const chunks = [...js.matchAll(/\/_next\/static\/chunks\/[^"]+\.js/g)].map((m) => m[0]);
let found = false;
for (const c of [...new Set(chunks)]) { const t = await fetch(`https://www.myairporttaxini.co.uk${c}`).then((r) => r.text()).catch(() => ""); if (/2 standard 23kg suitcases/.test(t)) { found = true; break; } }
console.log("LUGLIVE", JSON.stringify({ quoteCardsBundle: found }));
