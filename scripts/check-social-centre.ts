/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Social Media Centre Stage 2 checks. Isolated: in-memory storage, every network call refused.
 * Run: npx tsx scripts/check-social-centre.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as R from "../shared/social-centre";
import { suggestIdeas, variantCount, writeDraft, seasonFor, type SeasonId } from "../shared/social-drafts";
import { photoThumb, SOCIAL_PHOTOS } from "../shared/social-photos";
import { fareFromQuote, handleSocialCentreRoute, readOnlyStore, recheckFare, socialCentreDeps, socialQuoteBody, type SocialCentreDeps } from "../workers/addresses/src/social-centre";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { memoryNamespace } from "./social-centre/memory-store";

const networkCalls: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  networkCalls.push(String(input instanceof Request ? input.url : input));
  throw new Error("network refused in tests");
}) as typeof fetch;

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n${e instanceof Error ? e.stack : e}`);
    process.exitCode = 1;
  }
}

const NOW = new Date("2026-12-15T22:30:00Z");
const SETTINGS = R.DEFAULT_SOCIAL_SETTINGS;
const graphic = { kicker: "Airport transfers", heading: "Door to door", rows: ["Fixed price"], footnote: "", photo: "titanic" };
const content = (o: Partial<R.SocialContent> = {}): R.SocialContent => ({
  topic: "airport", title: "Test", caption: "Our team takes you door to door.", hashtags: ["#Belfast"], link: { mode: "page-button" }, graphic, platforms: ["facebook"], plannedFor: "2026-12-29T18:00", fare: null, review: null, ...o,
});
const codes = (c: R.SocialContent, level?: "stop" | "check") => R.checkBrandRules(c).filter((i) => !level || i.level === level).map((i) => i.code);
const says = (caption: string, o: Partial<R.SocialContent> = {}) => codes(content({ caption, ...o }), "stop");
const request: R.SocialFareRequest = {
  from: { label: "Belfast city centre", address: "Belfast City Hall, Donegall Square, Belfast, UK" }, to: { label: "Dublin Airport", address: "Dublin Airport, Co. Dublin, Ireland" },
  airportCode: "DUB", fromAirport: false, date: "2027-01-19", time: "10:00", returnJourney: false, passengers: 4, suitcases: 2, vehicle: "saloon",
};
const fare = (o: Partial<R.SocialFare> = {}): R.SocialFare => ({ request, amountGbp: 187, checkedAt: NOW.toISOString(), state: "current", ...o });
const name = (...n: number[]) => String.fromCharCode(...n); // personal names are never written in this repository

async function main() {
/* ---------------------------------------------------------------- brand rules */

await test("personal names are stopped in captions, hashtags and graphics, however they are written", () => {
  const first = name(99, 111, 108, 105, 110);
  const last = name(114, 105, 99, 101);
  for (const t of [`Ask for ${first}`, `${first.toUpperCase()}’s cars`, `${first[0].toUpperCase()}${first.slice(1)}, our driver`, `Mr ${last}`, `${first.slice(0, 2)}​${first.slice(2)}`]) assert.ok(says(t).includes("personal-name"), t);
  assert.ok(codes(content({ hashtags: [`#${first}`] })).includes("personal-name"));
  assert.ok(codes(content({ graphic: { ...graphic, rows: [`With ${first}`] } })).includes("personal-name"));
  assert.ok(!says("Priced fairly. My Airport Taxi NI").includes("personal-name"));
});
await test("no personal name appears in any file this feature adds", () => {
  for (const f of ["shared/social-centre.ts", "shared/social-drafts.ts", "shared/social-photos.ts", "workers/addresses/src/social-centre.ts", "workers/addresses/src/social-centre-do.ts", "scripts/check-social-centre.ts"])
    assert.ok(!new RegExp(`\\b(${name(99, 111, 108, 105, 110)}|${name(98, 114, 105, 97, 110)})\\b`, "i").test(readFileSync(f, "utf8")), f);
});
await test("Guest Wi-Fi is stopped in every spelling", () => {
  for (const t of ["Free Wi-Fi", "free wifi", "WIFI on board", "wi fi", "Wi‑Fi", "Wi–Fi included", "guest network", "Free internet"]) assert.ok(says(t).includes("wifi"), t);
});
await test("posts speak as a team; a genuine review may say “I”", () => {
  for (const t of ["I’ll collect you", "I'm on the road", "I drive you home", "my car is ready", "a sole trader", "Family-run"]) assert.ok(says(t).includes("team-voice"), t);
  assert.ok(!says("We’ll collect you. My Airport Taxi NI").includes("team-voice"));
  const review = { author: "Sam", text: "I would use them again.", confirmedGenuine: true };
  assert.deepEqual(says("“I would use them again.”\nSam, on Google", { topic: "review", review }), []);
});
await test("private details are stopped: phone, email, postcode, booking reference", () => {
  for (const [t, c] of [["Call 028 9012 3456", "phone"], ["+44 7700 900123", "phone"], ["07700900123", "phone"], ["bookings@example.co.uk", "email"], ["Pickup at BT36 7XX", "postcode"], ["Ref MAT-0657", "booking-reference"], ["Your booking reference", "booking-reference"]]) assert.ok(says(t).includes(c), t);
  assert.ok(!says("Saturday 26 December 2026 at 10:00").includes("phone"));
});
await test("misleading or off-brand wording is stopped", () => {
  for (const [t, c] of [["High-spec cars", "high-spec"], ["Drivers 24/7", "24-7"], ["Cheapest in Belfast", "unproven-claim"], ["No surcharge", "pricing-wording"], ["VAT included", "pricing-wording"], ["Our 7-seater Mercedes", "seven-seater-make"], ["From £40", "from-price"]]) assert.ok(says(t).includes(c), t);
  assert.ok(!says("Book online 24/7").includes("24-7"));
});
await test("American spellings and unusual discounts are flagged to check", () => {
  assert.ok(codes(content({ caption: "Personalized transfers to the city center" })).includes("british-english"));
  assert.ok(codes(content({ caption: "Save 10% today" })).includes("discount"));
  assert.ok(!codes(content({ caption: "Save 5% on your return" })).includes("discount"));
});
await test("a price needs a website quotation and must match it exactly", () => {
  assert.ok(says("Dublin Airport for £187").includes("unchecked-price"));
  assert.deepEqual(says("£187 on 19 January", { topic: "fare", fare: fare() }), []);
  assert.ok(says("£186 on 19 January", { topic: "fare", fare: fare() }).includes("price-mismatch"));
  assert.ok(says("Was £200, now £187", { topic: "fare", fare: fare() }).includes("price-mismatch"));
  assert.ok(codes(content({ topic: "fare", fare: fare(), caption: "All good", graphic: { ...graphic, rows: ["£150"] } })).includes("price-mismatch"));
  assert.ok(says("See the show for £50", { topic: "events" }).includes("event-price"));
});
await test("the Meet & Greet price passes only when it matches the website’s own price", () => {
  const c = content({ caption: "Meet & Greet is £15 for your whole party" });
  const stops = (gbp: number[]) => R.checkBrandRules(c, { meetGreetGbp: gbp }).filter((i) => i.level === "stop").map((i) => i.code);
  assert.deepEqual(stops([15, 15, 15]), []);
  assert.deepEqual(stops([15, 15, 20]), ["unchecked-price"]);
  assert.deepEqual(stops([]), ["unchecked-price"]);
});
await test("web addresses typed in a caption can’t slip past the link allowance", () => {
  for (const t of ["myairporttaxini.co.uk", "https://www.myairporttaxini.co.uk/", "www.example.com", "bit.ly/abc"]) assert.ok(says(`See ${t}`).includes("hidden-link"), t);
  assert.ok(codes(content({ link: { mode: "external", url: "https://example.com/" } })).includes("link-site"));
  assert.ok(codes(content({ link: { mode: "external", url: "https://myairporttaxini.co.uk.example.com/" } })).includes("link-site"));
  assert.ok(codes(content({ link: { mode: "external", url: "http://www.myairporttaxini.co.uk/" } })).includes("link-site"));
});
await test("reviews must be confirmed genuine and kept word for word", () => {
  const review = { author: "Sam", text: "Great service, on time.", confirmedGenuine: true };
  assert.deepEqual(says("“Great service, on time.”", { topic: "review", review }), []);
  assert.ok(says("“Great service, on time.”", { topic: "review", review: { ...review, confirmedGenuine: false } }).includes("review-unconfirmed"));
  assert.ok(says("“Amazing service, on time.”", { topic: "review", review }).includes("review-altered"));
  assert.ok(says("Lovely", { topic: "review" }).includes("review-missing"));
});

/* ---------------------------------------------------------------- drafts */

await test("every built-in draft passes the brand rules and fits the graphic", () => {
  const variants: Array<[R.SocialTopic, SeasonId | null]> = [["airport", null], ["business-class", null], ["golf", null], ["brand", null], ["fare", null], ["events", null], ["review", null], ["feature", null], ...(["christmas", "new-year", "spring", "summer", "half-term", "autumn"] as const).map((s) => ["seasonal", s] as [R.SocialTopic, SeasonId])];
  let n = 0;
  for (const [topic, season] of variants) for (let v = 0; v < variantCount(topic, season); v++) for (const link of ["page-button", "external"] as const) for (const f of topic === "fare" ? [fare(), fare({ amountGbp: 355.5, request: { ...request, fromAirport: true, from: request.to, to: request.from, returnJourney: true, returnDate: "2027-01-26", returnTime: "14:00", vehicle: "business", passengers: 3 } })] : [null]) {
    const d = writeDraft({ topic, season, variant: v, link, hashtags: SETTINGS.defaultHashtags, fare: f, review: { author: "Sam", text: "Great service, on time.", confirmedGenuine: true }, event: { title: "Garden concert", venue: "Botanic Gardens", date: "2027-06-12" }, feature: { name: "Saved quotes", benefit: "Keep your quote and come back to it later." } });
    assert.ok(d.ok, `${topic} ${v}`);
    assert.deepEqual(R.checkBrandRules(d.content).filter((i) => i.code !== "photo"), [], `${topic} ${season} ${v} ${link}`);
    const round = R.cleanContent(d.content, d.content.fare);
    assert.ok(round.ok && JSON.stringify(round.value) === JSON.stringify(d.content), `nothing cut off: ${topic} ${v}`);
    assert.ok(SOCIAL_PHOTOS.some((p) => p.id === d.content.graphic.photo), d.content.graphic.photo);
    n++;
  }
  assert.ok(n >= 40, String(n));
});
await test("variants differ enough not to count as duplicates of each other", () => {
  for (const topic of ["airport", "business-class", "golf", "brand"] as const) {
    const all = Array.from({ length: variantCount(topic) }, (_, variant) => writeDraft({ topic, variant, link: "page-button", hashtags: [] })).map((d) => (d.ok ? d.content.caption : ""));
    for (let i = 0; i < all.length; i++) for (let j = 0; j < i; j++) assert.ok(R.similarity(all[i], all[j]) < 0.35, `${topic} ${i}/${j} ${R.similarity(all[i], all[j])}`);
  }
});
await test("every library photo exists and every photograph carries a credit", () => {
  for (const p of SOCIAL_PHOTOS) {
    assert.ok(existsSync(`public${p.file}`), p.file);
    assert.ok(existsSync(`public${photoThumb(p)}`), photoThumb(p));
    assert.equal(Boolean(p.credit), p.kind === "photograph", p.id);
  }
});

/* ---------------------------------------------------------------- calendar, links, duplicates */

const post = (id: string, o: Partial<R.SocialPost> = {}): R.SocialPost => ({ ...R.newPost(id, content({ title: id }), "owner", NOW.toISOString()), ...o });
const onFb = (state: "scheduled" | "published", at: string) => ({ facebook: { state, at, recordedBy: "owner" as const } });

await test("month and week views start on Monday and cover every day", () => {
  assert.deepEqual([R.monthGrid("2026-12-15")[0][0], R.monthGrid("2026-12-15").length, R.monthGrid("2026-12-15").at(-1)!.at(-1)], ["2026-11-30", 5, "2027-01-03"]);
  assert.equal(R.monthGrid("2027-02-01").length, 4);
  assert.deepEqual([R.weekDays("2026-12-20")[0], R.weekDays("2026-12-20")[6]], ["2026-12-14", "2026-12-20"]);
  assert.equal(R.addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(R.londonLocal(new Date("2026-07-01T23:30:00Z")), "2026-07-02T00:30");
});
await test("a planned post is never labelled as scheduled on Facebook", () => {
  assert.equal(R.displayState(post("a"), NOW), "planned");
  assert.equal(R.displayState(post("a", { plannedFor: null }), NOW), "draft");
  assert.equal(R.displayState(post("a", { status: "approved" }), NOW), "approved");
  assert.equal(R.displayState(post("a", { status: "approved", plannedFor: "2026-12-01T10:00" }), NOW), "approved", "a missed plan isn’t shown as published");
  assert.equal(R.displayState(post("a", { status: "approved", onPlatform: onFb("scheduled", "2026-12-18T18:00") }), NOW), "facebook-scheduled");
  assert.equal(R.displayState(post("a", { status: "approved", onPlatform: onFb("scheduled", "2026-12-15T18:00") }), NOW), "published");
  for (const s of ["planned", "awaiting", "approved", "draft"] as const) assert.ok(!/^scheduled/i.test(R.SOCIAL_DISPLAY[s].label) && /not on facebook|only in this|nothing sends/i.test(R.SOCIAL_DISPLAY[s].detail), s);
});
await test("the link allowance counts published, scheduled and planned posts by month", () => {
  const link = { mode: "external" as const, url: "https://www.myairporttaxini.co.uk/" };
  const posts = [
    post("a", { link, onPlatform: onFb("published", "2026-12-10T10:00") }), post("b", { link, plannedFor: "2026-12-29T18:00" }), post("c", { link, plannedFor: "2027-01-05T18:00" }),
    post("d", { link, status: "archived" }), post("e"),
  ];
  const u = R.linkUsage(posts, "2026-12", SETTINGS, NOW);
  assert.deepEqual([u.published, u.planned, u.used, u.left], [1, 1, 2, 0]);
  assert.equal(R.linkUsage(posts, "2026-12", { ...SETTINGS, monthlyLinkLimit: 5 }, NOW).left, 3);
  assert.equal(R.linkUsage(posts, "2027-01", SETTINGS, NOW).left, 1);
  const c = content({ link, plannedFor: "2026-12-30T18:00" });
  assert.ok(R.reviewPost(c, posts, SETTINGS, NOW).some((i) => i.code === "link-limit"));
  assert.ok(!R.reviewPost({ ...c, id: "b" }, posts, SETTINGS, NOW).some((i) => i.code === "link-limit"), "a post doesn’t count against itself");
});
await test("link suggestions save the last link for fares and Business Class", () => {
  const u = (left: number) => ({ month: "2026-12", limit: 2, published: 0, scheduled: 0, planned: 0, used: 2 - left, left });
  assert.deepEqual([R.suggestLinkMode("fare", u(1)).mode, R.suggestLinkMode("golf", u(1)).mode, R.suggestLinkMode("golf", u(2)).mode, R.suggestLinkMode("brand", u(2)).mode, R.suggestLinkMode("fare", u(0)).mode], ["external", "page-button", "external", "page-button", "page-button"]);
});
await test("repeated wording is stopped, similar wording is flagged, old posts are ignored", () => {
  const caption = "Flight running late? Our team monitors your flight and waits for you at arrivals, at no extra cost.";
  const was = [post("Old", { caption, plannedFor: "2026-12-20T18:00" })];
  const level = (c: string, at = "2026-12-29T18:00") => R.checkDuplicates({ caption: c, plannedFor: at, fare: null }, was, SETTINGS, NOW).map((i) => i.code);
  assert.deepEqual(level(caption), ["duplicate"]);
  assert.deepEqual(level(caption.toUpperCase().replace("?", "!")), ["duplicate"]);
  assert.deepEqual(level("Book a golf weekend with transfers planned around your tee times."), []);
  assert.deepEqual(level(caption, "2027-06-01T18:00"), []);
});
await test("ideas: three topics, on free days, within the link allowance", () => {
  const busy = [post("x", { plannedFor: "2026-12-16T18:00" })];
  const ideas = suggestIdeas(busy, SETTINGS, NOW);
  assert.equal(ideas.length, 3);
  assert.equal(new Set(ideas.map((i) => i.topic)).size, 3);
  assert.ok(ideas.every((i) => !i.suggestedFor.startsWith("2026-12-16") && i.suggestedFor.endsWith("T18:00")));
  assert.ok(ideas.filter((i) => i.link === "external").length <= 2);
  assert.equal(suggestIdeas([], { ...SETTINGS, monthlyLinkLimit: 0 }, NOW).filter((i) => i.link === "external").length, 0);
  assert.deepEqual([seasonFor("2026-12-20"), seasonFor("2026-12-28"), seasonFor("2027-01-10"), seasonFor("2027-07-01")], ["christmas", "new-year", "new-year", "summer"]);
});

/* ---------------------------------------------------------------- server: switch, access, workflow */

const OWNER = "isolated-owner-key-for-social-centre-tests";
function server(price: SocialCentreDeps["price"] = async () => ({ ok: true, amount: 187, vehicleType: "Standard Saloon (1–4 passengers)", returnJourney: false, payload: {} })) {
  const mem = memoryNamespace();
  let now = new Date();
  const env = { SOCIAL_CENTRE_ENABLED: "1", SOCIAL_CENTRE: mem.namespace, OWNER_ACCESS_KEY: OWNER, DRIVER_ACCESS_KEY: "driver-key-for-tests" };
  const deps: SocialCentreDeps = { price: (r) => price(r), listed: async () => ({ meetGreetGbp: [15, 15, 15] }), now: () => now };
  const call = async (method: string, path: string, body?: unknown, o: { key?: string | null; env?: object } = {}) => {
    const key = o.key === undefined ? OWNER : o.key;
    const res = await handleSocialCentreRoute(new Request(`https://worker.invalid/owner/social${path}`, { method, headers: key ? { "X-Owner-Key": key } : {}, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), { ...env, ...o.env } as never, null, deps);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { ...mem, env, deps, call, setPrice: (p: SocialCentreDeps["price"]) => { price = p; }, setNow: (d: Date) => { now = d; } };
}
const future = (days: number) => R.addDays(R.londonLocal(new Date()), days);
const good = () => content({ plannedFor: `${future(5)}T18:00` });

await test("switched off: every route answers 404, even for the owner", async () => {
  const s = server();
  for (const v of [undefined, "0", "", "true"]) for (const [m, p] of [["GET", ""], ["POST", "/posts"], ["POST", "/fare"], ["POST", "/settings"]]) assert.equal((await s.call(m, p, m === "POST" ? {} : undefined, { env: { SOCIAL_CENTRE_ENABLED: v } })).status, 404);
  assert.equal(s.data.size, 0);
  // Production: exactly "0" or "1", and the Worker switch and the dashboard build switch move together.
  const on = /^SOCIAL_CENTRE_ENABLED = "1"$/m.test(readFileSync("workers/addresses/wrangler.toml", "utf8"));
  assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^SOCIAL_CENTRE_ENABLED = "[01]"$/m);
  assert.equal(/export NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD="1"/.test(readFileSync(".github/workflows/deploy-pages.yml", "utf8")), on);
});
await test("only the owner gets in: no key, a wrong key and a driver key are refused", async () => {
  const s = server();
  for (const key of [null, "wrong", "driver-key-for-tests"]) for (const [m, p] of [["GET", ""], ["POST", "/posts"], ["POST", "/photos"]]) assert.equal((await s.call(m, p, m === "POST" ? {} : undefined, { key })).status, 401);
  assert.equal(s.data.size, 0);
});
await test("draft → awaiting approval → approved; an edit cancels the approval", async () => {
  const s = server();
  const { post: p } = (await s.call("POST", "/posts", { content: good() })).body;
  assert.equal(p.status, "draft");
  assert.equal((await s.call("POST", `/posts/${p.id}/approve`, { expectedVersion: 1 })).status, 409, "can’t skip the approval queue");
  assert.equal((await s.call("POST", `/posts/${p.id}/submit`, { expectedVersion: 1 })).body.post.status, "awaiting_approval");
  const ok = (await s.call("POST", `/posts/${p.id}/approve`, { expectedVersion: 1 })).body.post;
  assert.deepEqual([ok.status, ok.approval.version, ok.approval.fingerprint.length], ["approved", 1, 64]);
  const same = (await s.call("POST", `/posts/${p.id}/edit`, { expectedVersion: 1, content: { ...good(), title: "New name" } })).body.post;
  assert.deepEqual([same.status, same.title], ["approved", "New name"], "renaming it for yourself changes nothing public");
  for (const change of [{ caption: "Different words from our team." }, { plannedFor: `${future(6)}T18:00` }, { graphic: { ...graphic, photo: "causeway" } }]) {
    const e = (await s.call("POST", `/posts/${p.id}/edit`, { expectedVersion: (await s.call("GET", "")).body.posts[0].version, content: { ...good(), ...change } })).body.post;
    assert.deepEqual([e.status, e.approval], ["draft", null]);
    await s.call("POST", `/posts/${p.id}/submit`, { expectedVersion: e.version });
    assert.equal((await s.call("POST", `/posts/${p.id}/approve`, { expectedVersion: e.version })).body.post.status, "approved");
  }
});
await test("an out-of-date screen can’t approve or overwrite a newer version", async () => {
  const s = server();
  const { post: p } = (await s.call("POST", "/posts", { content: good() })).body;
  await s.call("POST", `/posts/${p.id}/edit`, { expectedVersion: 1, content: { ...good(), caption: "Newer words from our team." } });
  for (const a of ["edit", "submit", "approve", "remove"]) assert.equal((await s.call("POST", `/posts/${p.id}/${a}`, { expectedVersion: 1, content: good() })).status, 409, a);
});
await test("a post that breaks a rule can be saved as a draft but not sent for approval", async () => {
  const s = server();
  const r = await s.call("POST", "/posts", { content: { ...good(), caption: "Free Wi-Fi in every car" } });
  assert.equal(r.status, 200);
  assert.ok(r.body.issues.some((i: any) => i.code === "wifi"));
  assert.match((await s.call("POST", `/posts/${r.body.post.id}/submit`, { expectedVersion: 1 })).body.error, /Wi-Fi/);
});
await test("two taps at once create one approval, not two", async () => {
  const s = server();
  const { post: p } = (await s.call("POST", "/posts", { content: good() })).body;
  const r = await Promise.all([1, 2].map(() => s.call("POST", `/posts/${p.id}/submit`, { expectedVersion: 1 })));
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
});
await test("publishing always refuses, even for an approved post, and nothing touches the network", async () => {
  const s = server();
  const { post: p } = (await s.call("POST", "/posts", { content: good() })).body;
  await s.call("POST", `/posts/${p.id}/submit`, { expectedVersion: 1 });
  await s.call("POST", `/posts/${p.id}/approve`, { expectedVersion: 1 });
  const r = await s.call("POST", `/posts/${p.id}/publish`, { expectedVersion: 1 });
  assert.equal(r.status, 403);
  assert.deepEqual(r.body.blockers, ["Publishing is switched off."]);
  assert.equal(R.SOCIAL_PUBLISHING_AVAILABLE, false);
  assert.deepEqual((await s.call("GET", "")).body.publishing, { available: false, facebookConnected: false, instagramConnected: false });
  for (const f of ["workers/addresses/src/social-centre.ts", "workers/addresses/src/social-centre-do.ts", "shared/social-centre.ts", "shared/social-drafts.ts"]) {
    const code = readFileSync(f, "utf8");
    assert.ok(!/graph\.facebook|graph\.instagram|access_token|setAlarm|WHATSAPP|D360|resend/i.test(code), f);
  }
  assert.ok(!/[^.\w]fetch\(/.test(readFileSync("workers/addresses/src/social-centre-do.ts", "utf8").replace("async fetch(", "")));
});
await test("marking a post as on Facebook needs approval; clearing and removing are safe", async () => {
  const s = server();
  const { post: p } = (await s.call("POST", "/posts", { content: good() })).body;
  const value = { state: "scheduled", at: `${future(5)}T18:00` };
  assert.equal((await s.call("POST", `/posts/${p.id}/record`, { value })).status, 409);
  await s.call("POST", `/posts/${p.id}/submit`, { expectedVersion: 1 });
  await s.call("POST", `/posts/${p.id}/approve`, { expectedVersion: 1 });
  assert.equal((await s.call("POST", `/posts/${p.id}/record`, { value: { state: "published", at: value.at } })).status, 409, "can’t be published in the future");
  assert.equal((await s.call("POST", `/posts/${p.id}/record`, { value: { ...value, url: "https://example.com/x" } })).status, 409);
  const on = (await s.call("POST", `/posts/${p.id}/record`, { value })).body.post;
  assert.equal(R.displayState(on, new Date()), "facebook-scheduled");
  assert.match((await s.call("POST", `/posts/${p.id}/remove`, { expectedVersion: 1 })).body.error, /would not take it off Facebook/);
  assert.equal((await s.call("POST", `/posts/${p.id}/edit`, { expectedVersion: 1, content: good() })).status, 409);
  assert.equal((await s.call("POST", `/posts/${p.id}/record`, { value: null })).body.post.status, "draft");
  assert.equal((await s.call("POST", `/posts/${p.id}/remove`, { expectedVersion: 1 })).body.post.status, "archived");
  assert.equal((await s.call("POST", `/posts/${p.id}/restore`, { expectedVersion: 1 })).body.post.status, "draft");
});
await test("existing Facebook posts can be added, and then count for duplicates", async () => {
  const s = server();
  const r = await s.call("POST", "/import", { content: content({ caption: "Heading to the races on Boxing Day? Our team can take you.", plannedFor: null }), value: { state: "scheduled", at: `${future(3)}T12:30` } });
  assert.equal(r.body.post.origin, "record");
  assert.equal(R.displayState(r.body.post, new Date()), "facebook-scheduled");
  const again = await s.call("POST", "/posts", { content: { ...good(), caption: "Heading to the races on Boxing Day? Our team can take you." } });
  assert.ok(again.body.issues.some((i: any) => i.code === "duplicate"));
});
await test("duplicate makes a fresh draft: no approval, no date, no link, price to be rechecked", async () => {
  const s = server();
  const f = (await s.call("POST", "/fare", { ...request, date: future(30) })).body;
  const d = writeDraft({ topic: "fare", variant: 0, fare: f.fare, link: "external", hashtags: [] });
  assert.ok(d.ok);
  const { post: p } = (await s.call("POST", "/posts", { fareId: f.fareId, content: { ...d.content, plannedFor: `${future(5)}T18:00` } })).body;
  const c = (await s.call("POST", `/posts/${p.id}/duplicate`, {})).body.post;
  assert.deepEqual([c.status, c.approval, c.plannedFor, c.link.mode, c.fare.checkedAt], ["draft", null, null, "page-button", "1970-01-01T00:00:00.000Z"]);
});
await test("settings are checked and the link limit is configurable", async () => {
  const s = server();
  assert.equal((await s.call("POST", "/settings", { settings: { monthlyLinkLimit: 10 } })).body.settings.monthlyLinkLimit, 10);
  for (const bad of [{ monthlyLinkLimit: -1 }, { monthlyLinkLimit: 1.5 }, { monthlyLinkLimit: "9" }, { duplicateWindowDays: 1 }, { defaultTime: "25:00" }, { fareRecheckMinutes: 5000 }]) assert.equal((await s.call("POST", "/settings", { settings: bad })).status, 422, JSON.stringify(bad));
  const g = (await s.call("GET", "")).body.settings;
  assert.deepEqual([g.monthlyLinkLimit, g.duplicateWindowDays], [10, 60]);
});
await test("photos: JPEG only, size-limited, and not removable while in use", async () => {
  const s = server();
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(70_000, 7)]).toString("base64");
  const { photo } = (await s.call("POST", "/photos", { label: "Car <b>", base64: jpeg })).body;
  assert.equal(photo.label, "Car b");
  assert.equal((await s.call("POST", `/photos/${photo.id}/get`, {})).body.base64, jpeg);
  for (const base64 of ["", "@@@", Buffer.from("<svg onload=1>").toString("base64")]) assert.equal((await s.call("POST", "/photos", { label: "x", base64 })).status, 422);
  assert.equal((await s.call("POST", "/photos", { label: "x", base64: "A".repeat(2_200_000) })).status, 413);
  await s.call("POST", "/posts", { content: { ...good(), graphic: { ...graphic, photo: `upload:${photo.id}` } } });
  assert.equal((await s.call("POST", `/photos/${photo.id}/remove`, {})).status, 409);
});
await test("odd requests are refused tidily", async () => {
  const s = server();
  assert.equal((await s.call("POST", "/posts", "not json")).status, 400);
  assert.equal((await s.call("POST", "/posts", "null")).status, 400);
  assert.equal((await s.call("POST", "/posts", {})).status, 422);
  assert.equal((await s.call("POST", "/posts", { content: { ...good(), plannedFor: "2027-02-30T10:00" } })).status, 422);
  assert.equal((await s.call("POST", "/posts/aaaaaaaaaaaa/approve", { expectedVersion: 1 })).status, 404);
  assert.equal((await s.call("POST", "/posts/../../refunds/x", {})).status, 404);
  assert.equal((await s.call("DELETE", "/posts")).status, 405);
  const r = await s.call("POST", "/posts", { content: { ...good(), status: "approved", approval: { version: 1 }, onPlatform: onFb("published", "2026-01-01T00:00"), fare: fare({ amountGbp: 1 }) } });
  assert.deepEqual([r.body.post.status, r.body.post.approval, r.body.post.onPlatform, r.body.post.fare], ["draft", null, {}, null], "the browser can’t set approval, Facebook state or a price");
});

/* ---------------------------------------------------------------- fares */

await test("a fare post stores the server’s quotation, never a price sent by the browser", async () => {
  const s = server();
  const f = (await s.call("POST", "/fare", { ...request, date: future(30) })).body;
  assert.equal(f.fare.amountGbp, 187);
  const p = (await s.call("POST", "/posts", { fareId: f.fareId, content: { ...good(), topic: "fare", fare: { ...f.fare, amountGbp: 5 } } })).body.post;
  assert.equal(p.fare.amountGbp, 187);
  assert.equal((await s.call("POST", "/posts", { fareId: "aaaaaaaaaaaa", content: good() })).status, 409);
});
await test("approval rechecks the fare: unchanged passes, changed or unavailable is held", async () => {
  const make = async () => {
    const s = server();
    const f = (await s.call("POST", "/fare", { ...request, date: future(30) })).body;
    const d = writeDraft({ topic: "fare", variant: 0, fare: f.fare, link: "page-button", hashtags: [] });
    assert.ok(d.ok);
    const p = (await s.call("POST", "/posts", { fareId: f.fareId, content: { ...d.content, plannedFor: `${future(5)}T18:00` } })).body.post;
    assert.equal((await s.call("POST", `/posts/${p.id}/submit`, { expectedVersion: 1 })).status, 200);
    return { s, p };
  };
  const a = await make();
  assert.equal((await a.s.call("POST", `/posts/${a.p.id}/approve`, { expectedVersion: 1 })).body.post.status, "approved");
  // Later the website's price moves: rechecking cancels the approval and keeps the old wording for the owner to update.
  a.s.setPrice(async () => ({ ok: true, amount: 199, vehicleType: "Standard Saloon (1–4 passengers)", returnJourney: false, payload: {} }));
  const r = (await a.s.call("POST", `/posts/${a.p.id}/recheck`, { expectedVersion: 1 })).body.post;
  assert.deepEqual([r.status, r.approval, r.fare.state, r.fare.amountGbp, r.fare.latestGbp], ["draft", null, "changed", 187, 199]);
  assert.equal((await a.s.call("POST", `/posts/${a.p.id}/submit`, { expectedVersion: 1 })).status, 409);
  const b = await make();
  b.s.setPrice(async () => ({ ok: false, status: 503, message: "We could not calculate a price right now." }));
  const held = await b.s.call("POST", `/posts/${b.p.id}/approve`, { expectedVersion: 1 });
  assert.deepEqual([held.status, held.body.post.status], [409, "draft"]);
});
await test("unsuitable quotations are refused: one-off prices, blocked dates, a different vehicle", () => {
  const q = (payload: object, vehicleType = "Standard Saloon (1–4 passengers)") => fareFromQuote(request, { ok: true, amount: 90, vehicleType, returnJourney: false, payload: payload as never }, "x").ok;
  assert.deepEqual([q({}), q({ emptyRunSavingGbp: 40, emptyRunNormalAmountGbp: 130 }), q({ ownerAvailability: { blocked: true } }), q({}, "Estate Car (1–4 passengers)")], [true, false, false, false]);
});
await test("a past journey date is never priced", async () => {
  let asked = 0;
  const deps = { price: async () => { asked++; return { ok: false as const, status: 1, message: "" }; }, listed: async () => ({ meetGreetGbp: [] }), now: () => new Date("2027-02-01T00:00:00Z") };
  assert.equal((await recheckFare(fare(), deps)).state, "unavailable");
  assert.equal(asked, 0);
});
await test("the publish gate needs a fare checked within the set time", () => {
  const p = post("f", { topic: "fare", fare: fare({ checkedAt: new Date(NOW.getTime() - 16 * 60_000).toISOString() }) });
  assert.ok(R.publishBlockers(p, "", [], SETTINGS, NOW).includes("The fare needs checking again."));
});

/** The real website handler, with a recording store. Routes come from its own fallback because the network is refused. */
await test("fares are the website’s own quotation, and checking one writes nothing", async () => {
  const writes: string[] = [];
  const kv = { get: async () => null, getWithMetadata: async () => ({ value: null, metadata: null }), list: async () => ({ keys: [], list_complete: true }), put: async (k: string) => void writes.push(`put ${k}`), delete: async (k: string) => void writes.push(`delete ${k}`) } as unknown as KVNamespace;
  const ro = readOnlyStore(kv)!;
  await ro.put("a", "b");
  await ro.delete("a");
  assert.deepEqual(writes, []);
  const google = (km: number, minutes: number) => (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    networkCalls.push(url);
    if (/places:searchText/.test(url)) return Response.json({ places: [{ location: { latitude: 54.5965, longitude: -5.9301 } }] });
    if (/\/route\/v1\/driving/.test(url)) return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: minutes * 60 }] });
    if (/computeRoutes|routes\.googleapis/.test(url)) return Response.json({ routes: [{ distanceMeters: km * 1000, duration: `${minutes * 60}s`, staticDuration: `${minutes * 60}s` }] });
    if (/distancematrix/.test(url)) return Response.json({ status: "OK", rows: [{ elements: [{ status: "OK", distance: { value: km * 1000 }, duration: { value: minutes * 60 } }] }] });
    if (/geocode/.test(url)) return Response.json({ status: "OK", results: [{ formatted_address: "Belfast", geometry: { location: { lat: 54.5965, lng: -5.9301 } }, address_components: [], place_id: "x", types: [] }] });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const was = globalThis.fetch;
  globalThis.fetch = google(165, 115);
  try {
    const env = { TRACKING_STORE: kv, GOOGLE_PLACES_API_KEY: "test" };
    const seen: string[] = [];
    for (const r of [request, { ...request, vehicle: "estate" as const, date: "2027-01-23", time: "04:30" }, { ...request, from: request.to, to: request.from, fromAirport: true, returnJourney: true, returnDate: "2027-01-26", returnTime: "14:00" }]) {
      const ours = await socialCentreDeps(env as never).price(r);
      const site = (await (await handleQuoteCalculateRequest(new Request("https://x.invalid/quote/calculate", { method: "POST", body: JSON.stringify(socialQuoteBody(r)) }), null, { ...env, TRACKING_STORE: ro })).json()) as any;
      assert.ok(ours.ok, ours.ok ? "" : ours.message);
      assert.equal(ours.amount, site.amount);
      assert.ok(fareFromQuote(r, ours, "x").ok);
      seen.push(`${r.vehicle} ${r.date} ${r.returnJourney ? "return" : "one way"} £${site.amount}`);
    }
    console.log(`     same as the website handler: ${seen.join("; ")} (test distances, default settings)`);
    assert.deepEqual(writes, [], "no quote, booking or diagnostic record written");
  } finally {
    globalThis.fetch = was;
  }
});

/* ---------------------------------------------------------------- nothing else changed */

await test("hidden unless the build flag is on, in every place it appears", () => {
  for (const f of ["src/components/OwnerDashboardToolSwitcher.tsx", "src/components/owner-mobile/OwnerMobileApp.tsx", "src/app/driver/DriverPageClient.tsx"]) assert.ok(readFileSync(f, "utf8").includes('process.env.NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD === "1"'), f);
  assert.match(readFileSync("next.config.ts", "utf8"), /NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD: process\.env\.NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD === "1" \? "1" : ""/);
  // Deploys may set only the dashboard build flag (owner go-live); never a publishing switch or a Meta secret.
  assert.ok(!/SOCIAL_CENTRE/.test(readFileSync(".github/workflows/deploy-worker.yml", "utf8")), "deploy-worker");
  const pages = readFileSync(".github/workflows/deploy-pages.yml", "utf8");
  assert.deepEqual(pages.match(/SOCIAL_CENTRE[A-Z_]*/g) ?? [], pages.includes("NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD") ? ["SOCIAL_CENTRE_DASHBOARD"] : [], "deploy-pages");
  assert.ok(!/FACEBOOK|META_|INSTAGRAM|PAGE_TOKEN/i.test(pages), "deploy-pages has no Meta setting");
});
await test("nothing was sent anywhere: only stand-in distance lookups were asked for", () => {
  assert.ok(networkCalls.every((u) => /googleapis\.com|\/route\/v1\/driving/.test(u)), networkCalls.join());
  assert.ok(!networkCalls.some((u) => /facebook|instagram|fbcdn/.test(u)));
});

console.log(process.exitCode ? "\nFAILED" : `\nAll ${passed} Social Media Centre checks passed`);
}

void main();
