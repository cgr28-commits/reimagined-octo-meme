// Read-only: GET /promo/config only. No codes requested or validated.
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const H = { Accept: "application/json", Origin: "https://www.myairporttaxini.co.uk", "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const j = await fetch(`${WORKER}/promo/config`, { headers: H }).then((r) => r.json());
console.log("PROMO", JSON.stringify({ enabled: j?.config?.enabled ?? j?.enabled, popupEnabled: j?.config?.popupEnabled, discountRate: j?.config?.discountRate }));
