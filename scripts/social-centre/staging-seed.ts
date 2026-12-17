/**
 * Social Media Centre Stage 2 — sample posts for the ISOLATED staging test (never the live Worker).
 * Same samples as the local harness, sent through the real /owner/social routes over HTTP.
 *   SOCIAL_WORKER=https://… SOCIAL_OWNER_KEY=… npx tsx scripts/social-centre/staging-seed.ts
 */
import { addDays, londonLocal, type SocialContent } from "../../shared/social-centre";
import { writeDraft, type DraftInput } from "../../shared/social-drafts";

const WORKER = (process.env.SOCIAL_WORKER || "").replace(/\/+$/, "");
const KEY = process.env.SOCIAL_OWNER_KEY || "";
if (!/^https:\/\/reimagined-octo-meme-social-preview\.[a-z0-9-]+\.workers\.dev$/.test(WORKER)) throw new Error("not the isolated social preview Worker");
if (KEY.length < 24) throw new Error("owner key missing");

async function api(path: string, body?: unknown, attempt = 1): Promise<Record<string, any>> {
  const r = await fetch(`${WORKER}/owner/social${path}`, { method: body === undefined ? "GET" : "POST", headers: { "X-Owner-Key": KEY, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  // A brand-new workers.dev address can briefly answer with Cloudflare's own HTML 404 page from some edges.
  // That reply means the Worker never ran, so asking again cannot create anything twice.
  if (r.status === 404 && text.trimStart().startsWith("<") && attempt < 12) {
    await new Promise((ok) => setTimeout(ok, 10_000));
    return api(path, body, attempt + 1);
  }
  let j: Record<string, any> = {};
  try {
    j = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${text.slice(0, 300)}`);
  return j;
}

const today = londonLocal(new Date()).slice(0, 10);
const tags = ["#MyAirportTaxiNI", "#Belfast", "#NorthernIreland"];
const draft = (o: Partial<DraftInput> & Pick<DraftInput, "topic">): SocialContent => {
  const d = writeDraft({ variant: 0, link: "page-button", hashtags: tags, ...o });
  if (!d.ok) throw new Error(d.error);
  return d.content;
};
const onFacebook = (content: SocialContent, days: number, time: string) => api("/import", { content, value: { state: days <= 0 ? "published" : "scheduled", at: `${addDays(today, days)}T${time}` } });

async function main() {
await onFacebook(draft({ topic: "review", review: { author: "Sample customer", text: "Great service, on time and friendly.", confirmedGenuine: true } }), 0, "00:05");
await onFacebook(draft({ topic: "brand", link: "external" }), 3, "18:00");
await onFacebook(draft({ topic: "events", event: { title: "Boxing Day racing", venue: "Down Royal", date: addDays(today, 11) } }), 4, "12:30");
await onFacebook(draft({ topic: "business-class" }), 6, "18:00");
await onFacebook(draft({ topic: "seasonal", season: "christmas" }), 8, "12:30");
const f = await api("/fare", { from: { label: "Belfast city centre", address: "Belfast City Hall, Donegall Square, Belfast, UK" }, to: { label: "Dublin Airport", address: "Dublin Airport, Co. Dublin, Ireland" }, airportCode: "DUB", fromAirport: false, date: addDays(today, 35), time: "10:00", returnJourney: false, passengers: 4, suitcases: 2, vehicle: "saloon" });
const fare = await api("/posts", { fareId: f.fareId, content: { ...draft({ topic: "fare", fare: f.fare, link: "external" }), plannedFor: `${addDays(today, 13)}T18:00` } });
await api(`/posts/${fare.post.id}/submit`, { expectedVersion: 1 });
const golf = await api("/posts", { content: { ...draft({ topic: "golf" }), plannedFor: `${addDays(today, 17)}T18:00` } });
await api(`/posts/${golf.post.id}/submit`, { expectedVersion: 1 });
const air = await api("/posts", { content: { ...draft({ topic: "airport" }), plannedFor: `${addDays(today, 12)}T18:00` } });
await api(`/posts/${air.post.id}/submit`, { expectedVersion: 1 });
await api(`/posts/${air.post.id}/approve`, { expectedVersion: 1 });
// A third post awaiting approval: the browser test approves one per device (iPhone, Android, desktop).
const bc = await api("/posts", { content: { ...draft({ topic: "business-class", variant: 1 }), plannedFor: `${addDays(today, 15)}T18:00` } });
await api(`/posts/${bc.post.id}/submit`, { expectedVersion: 1 });
await api("/posts", { content: { ...draft({ topic: "brand", variant: 1 }), plannedFor: `${addDays(today, 10)}T18:00` } });
await api("/posts", { content: draft({ topic: "airport", variant: 1 }) });
console.log(`seeded; live staging fare for the sample journey: ${JSON.stringify(f.fare?.amountGbp ?? f.fare?.gbp ?? f.fare ?? null).slice(0, 120)}`);
}
main().catch((e) => {
  console.error(String(e));
  process.exit(1);
});
