/** Staging only, never merged: is Google answering staging's own key? Prints the status and the limit reached, never the key. */
const key = String(process.env.KEY ?? "").trim();
if (!key) { console.log("no staging key set"); process.exit(1); }
const show = (o) => Object.entries(o).map(([k, v]) => `${k}=${String(v).slice(0, 90)}`).join(" ");
const limits = (j) => (j?.error?.details ?? []).flatMap((d) => [d.reason && `reason=${d.reason}`, d.metadata?.quota_metric && `metric=${d.metadata.quota_metric}`, d.metadata?.quota_limit && `limit=${d.metadata.quota_limit}`, d.metadata?.quota_limit_value && `value=${d.metadata.quota_limit_value}`]).filter(Boolean).join(" ");
let refused = 0;
const ask = async (name, url, init) => {
  try {
    const r = await fetch(url, init);
    const j = await r.json().catch(() => ({}));
    if (r.status !== 200) refused++;
    console.log(`GOOGLE ${name}: ${show({ http: r.status, status: j.status ?? j.error?.status ?? "OK", results: j.results?.length ?? j.suggestions?.length ?? j.places?.length ?? (j.location ? 1 : 0) })} ${limits(j)}${/quota|limit/i.test(j.error_message ?? "") ? " error=mentions quota" : ""}`);
    return j;
  } catch { console.log(`GOOGLE ${name}: no answer`); refused++; }
};
console.log(new Date().toISOString());
await ask("geocode", `https://maps.googleapis.com/maps/api/geocode/json?${new URLSearchParams({ address: "Belfast City Hall", region: "gb", key })}`);
const post = (path, body, mask) => [`https://places.googleapis.com/v1/${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, ...(mask ? { "X-Goog-FieldMask": mask } : {}) }, body: JSON.stringify(body) }];
const a = await ask("autocomplete", ...post("places:autocomplete", { input: "Belfast City Hall", includedRegionCodes: ["gb"] }));
const id = a?.suggestions?.[0]?.placePrediction?.placeId;
if (id) await ask("place details", `https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`, { headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "id,location" } });
else console.log("GOOGLE place details: not asked (no suggestion)");
await ask("text search", ...post("places:searchText", { textQuery: "Belfast City Hall", pageSize: 1 }, "places.id,places.location"));
if (refused || !id) {
  console.log("::error::Staging's Google allowance is used up or Google is refusing: the rehearsal is not started.");
  process.exit(1);
}
