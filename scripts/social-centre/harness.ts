/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Social Media Centre Stage 2 — isolated screenshot harness.
 *
 * Serves a static build and the real /owner/social routes from IN-MEMORY storage with sample posts.
 * Fares come from a fixed stand-in, labelled in the report; nothing reaches the live site, Facebook,
 * Cloudflare or Google.
 *
 *   GITHUB_PAGES=true NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD=1 NEXT_PUBLIC_BOOKINGS_API_URL=http://localhost:8798/bookings npm run build
 *   npx tsx scripts/social-centre/harness.ts out      # then node scripts/social-centre/screens.mjs
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { addDays, londonLocal, type SocialContent } from "../../shared/social-centre";
import { FACEBOOK_APP_ID } from "../../shared/social-channels";
import { writeDraft, type DraftInput } from "../../shared/social-drafts";
import { handleSocialCentreRoute, type SocialCentreDeps } from "../../workers/addresses/src/social-centre";
import { runSocialConnectionWatch } from "../../workers/addresses/src/social-connection-watch";
import { memoryNamespace } from "./memory-store";

const KEY = "isolated-harness-owner-key";
const PORT = 8798;
const root = process.argv[2] || "out";
const mem = memoryNamespace();
const env = { SOCIAL_CENTRE_ENABLED: process.env.SOCIAL_OFF === "1" ? "0" : "1", SOCIAL_CENTRE: mem.namespace, OWNER_ACCESS_KEY: KEY, SOCIAL_INSTAGRAM_USERNAME: "myairporttaxini" } as never;
/** Set by the screenshot script to show what happens when the website's price moves. */
let extra = 0;

/**
 * Stage 3 Step 1 pictures: a STAND-IN for Meta, so the real read-only connection code can be shown without a
 * real key. Nothing here reaches Facebook; the ids and key are made up.
 *   /harness/meta?mode=off|connected|refused|all-pages|cancelled|posts-blocked|posts-empty   what the stand-in answers
 *   /harness/watch?hoursAgo=N                                        one run of the automatic check, as if N hours ago
 *   /harness/alerts                                                  the alerts that run would have sent (nothing is sent)
 */
type MetaMode = "off" | "connected" | "refused" | "all-pages" | "cancelled" | "posts-blocked" | "posts-empty";
const MODES: MetaMode[] = ["off", "connected", "refused", "all-pages", "cancelled", "posts-blocked", "posts-empty"];
const SAMPLE = { page: "100000000000001", secret: "sample-app-secret", key: "sample-read-only-key" };
function setMetaMode(mode: MetaMode) {
  Object.assign(env as Record<string, string>, {
    SOCIAL_FACEBOOK_READ: mode === "off" ? "0" : "1", SOCIAL_FACEBOOK_PAGE_ID: SAMPLE.page, SOCIAL_FACEBOOK_PAGE_TOKEN: SAMPLE.key, SOCIAL_FACEBOOK_APP_SECRET: SAMPLE.secret,
  });
  metaMode = mode;
}
let metaMode: MetaMode = "off";
/** What the automatic check would have sent. Recorded here only. */
const alerts: { channel: "phone notification" | "email"; title: string; body: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.origin !== "https://graph.facebook.com") return realFetch(input, init);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if ((init?.method ?? "GET") !== "GET") return json(405, { error: { code: 1, message: "The stand-in only answers reads." } });
  const path = url.pathname.replace(/^\/v[\d.]+/, "");
  const fields = url.searchParams.get("fields") ?? "";
  const read = ["pages_show_list", "pages_read_engagement"];
  if (path === "/debug_token") {
    // As Meta answers for a Page's own key made by logging in: the two Page permissions and public_profile, the one
    // Page the login behind it was given, and the id of that login (which the reader must ignore).
    const scopes = [...read, "public_profile"];
    // Meta gives a data-access deadline about 90 days after the login; here it is 80 days away.
    const dataAccess = Math.floor(Date.now() / 1000) + 80 * 86_400;
    const data = { app_id: FACEBOOK_APP_ID, type: "PAGE", application: "Sample app", user_id: "300000000000003", profile_id: SAMPLE.page, is_valid: true, expires_at: 0, data_access_expires_at: dataAccess, scopes, granular_scopes: read.map((scope) => ({ scope, target_ids: [SAMPLE.page] })) };
    if (metaMode === "refused") return json(200, { data: { ...data, scopes: [...scopes, "pages_manage_posts"] } });
    if (metaMode === "all-pages") return json(200, { data: { ...data, granular_scopes: read.map((scope) => ({ scope })) } });
    if (metaMode === "cancelled") return json(200, { data: { ...data, is_valid: false, error: { code: 190, subcode: 460, message: "stand-in" } } });
    return json(200, { data });
  }
  if (path === `/${SAMPLE.page}` && fields.startsWith("instagram")) return json(400, { error: { code: 10, message: "Needs the Instagram permission." } });
  if (path === `/${SAMPLE.page}`) return json(200, { id: SAMPLE.page, name: "My Airport Taxi NI" });
  if (path === `/${SAMPLE.page}/published_posts` && metaMode === "posts-blocked") return json(403, { error: { code: 10, message: "Stand-in: Meta says no." } });
  if (path === `/${SAMPLE.page}/published_posts` && metaMode === "posts-empty") return json(200, { data: [] });
  if (path === `/${SAMPLE.page}/published_posts`) {
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d+Z$/, "+0000");
    return json(200, { data: [
      { id: `${SAMPLE.page}_1`, message: "Sample post. Airport transfers across Northern Ireland, booked in advance at a fixed price.", created_time: at(2) },
      { id: `${SAMPLE.page}_2`, message: "Sample post. Travelling to Dublin Airport? Our team takes you door to door.", created_time: at(6) },
    ] });
  }
  if (path === `/${SAMPLE.page}/scheduled_posts`) return json(403, { error: { code: 200, message: "Requires a publishing permission." } });
  return json(404, { error: { code: 803, message: "Unknown" } });
}) as typeof fetch;
const deps: SocialCentreDeps = {
  price: async (r) => ({ ok: true, amount: (r.airportCode === "DUB" ? 187 : 62) * (r.returnJourney ? 2 : 1) + (r.vehicle === "business" ? 80 : 0) + extra, vehicleType: { saloon: "Standard Saloon (1–4 passengers)", estate: "Estate Car (1–4 passengers)", business: "Executive Saloon (1–4 passengers)", minibus: "Minibus (5–7 passengers)" }[r.vehicle], returnJourney: r.returnJourney, payload: {} }),
  listed: async () => ({ meetGreetGbp: [15, 15, 15] }),
  now: () => new Date(),
};

async function api(path: string, body?: unknown) {
  const r = await handleSocialCentreRoute(new Request(`https://harness.invalid/owner/social${path}`, { method: body === undefined ? "GET" : "POST", headers: { "X-Owner-Key": KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env, null, deps);
  const j = (await r.json()) as Record<string, any>;
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}

async function seed() {
  const today = londonLocal(new Date()).slice(0, 10);
  const tags = ["#MyAirportTaxiNI", "#Belfast", "#NorthernIreland"];
  const draft = (o: Partial<DraftInput> & Pick<DraftInput, "topic">): SocialContent => {
    const d = writeDraft({ variant: 0, link: "page-button", hashtags: tags, ...o });
    if (!d.ok) throw new Error(d.error);
    return d.content;
  };
  const onFacebook = (content: SocialContent, days: number, time: string) => api("/import", { content, value: { state: days <= 0 ? "published" : "scheduled", at: `${addDays(today, days)}T${time}` } });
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
  await api("/posts", { content: { ...draft({ topic: "brand", variant: 1 }), plannedFor: `${addDays(today, 10)}T18:00` } });
  await api("/posts", { content: draft({ topic: "airport", variant: 1 }) });
}

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".woff2": "font/woff2", ".json": "application/json" };
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };

void seed().then(() =>
  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const send = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json", ...CORS }).end(JSON.stringify(body));
    if (req.method === "OPTIONS") return void res.writeHead(204, CORS).end();
    if (url.pathname === "/harness/extra") return void ((extra = Number(url.searchParams.get("gbp") ?? 0)), send(200, { extra }));
    if (url.pathname === "/harness/meta") {
      const mode = url.searchParams.get("mode") as MetaMode;
      setMetaMode(MODES.includes(mode) ? mode : "off");
      return send(200, { mode: metaMode });
    }
    if (url.pathname === "/harness/watch") {
      const at = new Date(Date.now() - Number(url.searchParams.get("hoursAgo") ?? 0) * 3_600_000);
      const result = await runSocialConnectionWatch(env, at, {
        notify: async (title, body) => (alerts.push({ channel: "phone notification", title, body }), { sent: 1 }),
        email: async (title, body) => (alerts.push({ channel: "email", title, body }), { sent: true }),
      });
      return send(200, { at: at.toISOString(), result });
    }
    if (url.pathname === "/harness/alerts") return send(200, { alerts });
    if (url.pathname.startsWith("/owner/social")) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = await handleSocialCentreRoute(new Request(url, { method: req.method, headers: { "X-Owner-Key": String(req.headers["x-owner-key"] ?? "") }, body: req.method === "GET" ? undefined : Buffer.concat(chunks) }), env, null, deps);
      return void res.writeHead(r.status, { "Content-Type": "application/json", ...CORS }).end(await r.text());
    }
    if (url.pathname === "/driver/status") return send(200, { ok: true, authorized: true, role: "owner", hasOwnerKey: true, hasDriverKey: true, availableDrivers: ["Sample driver"] });
    if (url.pathname === "/google-reviews/summary") return send(200, { rating: 5, count: 20 });
    if (url.pathname === "/events/public") return send(200, { ok: true, events: [{ id: "sample-concert", status: "published", title: "Sample summer concert", category: "concert", categoryLabel: "Concert", venueName: "Botanic Gardens", venueArea: "Belfast", date: "2027-06-12", startTime: "18:00", summary: "Sample" }] });
    const path = normalize(join(root, decodeURIComponent(url.pathname)));
    const file = [path, join(path, "index.html")].find((f) => f.startsWith(normalize(root)) && existsSync(f) && statSync(f).isFile());
    // Everything else the dashboard asks for is simply unavailable here.
    if (!file) return send(503, { ok: false, error: "Not part of this isolated harness" });
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  }).listen(PORT, () => console.log(`harness on http://localhost:${PORT}/owner/`)),
);
