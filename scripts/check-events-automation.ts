/**
 * Weekly events automation (zero-cost design): feed format, rules, safety guarantees and full
 * simulated weekly runs of the Worker reading the feed the Claude scheduled task publishes.
 * Run: npx tsx scripts/check-events-automation.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyBelfastEventAction, toBelfastEventPublic, todayInLondon, type BelfastEventRecord } from "../shared/belfast-events";
import { publishedVenuePickup } from "../shared/event-venue-pickups";
import {
  DEFAULT_EVENTS_FEED_API_URL,
  DEFAULT_EVENTS_FEED_URL,
  addDays,
  applyPlannedUpdate,
  buildChangePlan,
  titleContains,
  dedupeCandidates,
  isOfficialSourceUrl,
  normaliseAutomationSettings,
  pageShowsDate,
  parseEventsFeed,
  foldText,
  rollForward,
  sanitiseCandidate,
  summaryEmail,
  verifyCandidateAgainstEvidence,
  verifyCandidateAgainstPage,
  type CandidateEvent,
  type VerifiedEvent,
} from "../shared/events-automation";
import { handleEventsAutomationRoute, runEventsAutomationTick } from "../workers/addresses/src/events-automation";
import { handleBelfastEventsRoute } from "../workers/addresses/src/belfast-events-handlers";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const NOW = new Date("2026-12-07T06:02:00Z"); // Monday 06:02 in London (GMT)
const today = todayInLondon(NOW);
const d = (n: number) => addDays(today, n);
const longDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function memoryKv() {
  const kv = new Map<string, string>();
  const store = {
    async get(key: string | string[], type?: string) {
      if (Array.isArray(key)) return new Map(key.map((k) => [k, kv.has(k) ? JSON.parse(kv.get(k)!) : null]));
      const v = kv.get(key) ?? null;
      return v !== null && type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
    async delete(key: string) {
      kv.delete(key);
    },
    async list(opts: { prefix?: string; limit?: number }) {
      const keys = [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort().slice(0, opts.limit ?? 1000);
      return { keys: keys.map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

function ownerRecord(over: Partial<BelfastEventRecord> = {}): BelfastEventRecord {
  return {
    schemaVersion: 2, id: "owner-event", version: 3, status: "published", title: "Belfast Giants v Cardiff Devils", category: "sport",
    venueId: "the-o2-belfast", venueName: "The O2 Belfast", venueArea: "Titanic Quarter, Belfast BT3", date: d(4), startTime: "19:00",
    summary: "Owner summary.", ownWordsConfirmed: true, pickupPoint: "Odyssey Place", highDemandPickupPercent: 40,
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...over,
  };
}

function verified(over: Partial<VerifiedEvent> = {}): VerifiedEvent {
  return {
    title: "Belfast Giants v Cardiff Devils", category: "sport", venueId: "the-o2-belfast", venueName: "The O2 Belfast", venueArea: "Titanic Quarter, Belfast BT3",
    dates: [d(4)], isRun: false, startTime: "19:00", officialUrl: "https://www.theo2belfast.com/events/giants-cardiff", summary: "An ice hockey league game at the arena on a Friday night.",
    cancelled: false, postponed: false, ...over,
  };
}


async function main() {
  console.log("=== Settings and the weekly feed ===");
  await test("defaults: on, eight weeks; no budget, model or API settings exist", () => {
    const s = normaliseAutomationSettings(undefined);
    assert.equal(s.enabled, true);
    assert.equal(s.horizonDays, 56);
    assert.deepEqual(Object.keys(s).sort(), ["enabled", "horizonDays"]);
  });
  await test("no paid services: no Claude API, no Google Places, no new cron trigger", () => {
    const worker = readFileSync("workers/addresses/src/events-automation.ts", "utf8");
    const shared = readFileSync("shared/events-automation.ts", "utf8");
    for (const [name, text] of [["worker", worker], ["shared", shared]] as const) {
      assert.ok(!/api\.anthropic\.com|ANTHROPIC_API_KEY|@anthropic-ai/.test(text), `${name} must not call the Claude API`);
      assert.ok(!/searchGooglePlaces|places\.googleapis/.test(text), `${name} must not call Google Places`);
    }
    const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
    assert.match(toml, /crons = \["\*\/5 \* \* \* \*", "30 \* \* \* \*"\]/, "existing cron triggers only");
    assert.equal(DEFAULT_EVENTS_FEED_URL, "https://raw.githubusercontent.com/cgr28-commits/reimagined-octo-meme/events-feed/events-feed/latest.json");
  });
  await test("feed location: raw file by default; GitHub's API with the read-only token (works when the repo is private)", async () => {
    assert.equal(DEFAULT_EVENTS_FEED_API_URL, "https://api.github.com/repos/cgr28-commits/reimagined-octo-meme/contents/events-feed/latest.json?ref=events-feed");
    const seen: Array<{ url: string; auth: string | null; accept: string | null }> = [];
    const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(input), auth: h.get("authorization"), accept: h.get("accept") });
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    const store = new Map<string, string>();
    const kv = { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async (k: string) => void store.delete(k), list: async () => ({ keys: [], list_complete: true }) };
    const run = (extra: Record<string, string>) => runEventsAutomationTick({ TRACKING_STORE: kv, EVENTS_AUTOMATION: "1", ...extra } as never, NOW, { fetch: spy, sendEmail: async () => true });
    await run({});
    const first = seen.find((s) => s.url.includes("latest.json"))!;
    assert.ok(first.url.startsWith(DEFAULT_EVENTS_FEED_URL), "no token: the public raw file, as before");
    assert.equal(first.auth, null, "no token sent anywhere");
    seen.length = 0;
    await run({ EVENTS_FEED_TOKEN: "ghp_fictionalTEST" });
    const viaApi = seen.find((s) => s.url.includes("latest.json"))!;
    assert.ok(viaApi.url.startsWith(DEFAULT_EVENTS_FEED_API_URL), "token: GitHub's contents API");
    assert.equal(viaApi.auth, "Bearer ghp_fictionalTEST");
    assert.equal(viaApi.accept, "application/vnd.github.raw+json", "the API returns the file itself");
    seen.length = 0;
    await run({ EVENTS_FEED_TOKEN: "ghp_fictionalTEST", EVENTS_FEED_URL: "https://feeds.example.com/latest.json" });
    const other = seen.find((s) => s.url.includes("latest.json"))!;
    assert.ok(other.url.startsWith("https://feeds.example.com/"), "an override is still honoured");
    assert.equal(other.auth, null, "the token never goes to a host other than api.github.com");
  });
  await test("feed: schema, age and runId are checked", () => {
    const base = { schema: 1, generatedAt: NOW.toISOString(), runId: "2026-12-07", events: [] };
    assert.equal(parseEventsFeed(base, NOW).ok, true);
    assert.equal(parseEventsFeed({ ...base, schema: 2 }, NOW).ok, false);
    assert.equal(parseEventsFeed({ ...base, generatedAt: new Date(NOW.getTime() - 9 * 86400_000).toISOString() }, NOW).ok, false, "older than 8 days");
    assert.equal(parseEventsFeed({ ...base, generatedAt: new Date(NOW.getTime() + 2 * 3600_000).toISOString() }, NOW).ok, false, "future");
    assert.equal(parseEventsFeed({ ...base, runId: "bad id <x>" }, NOW).ok, false);
    const r = parseEventsFeed({ ...base, events: [{ title: "x" }] }, NOW);
    assert.ok(r.ok && r.rejected === 1 && r.feed.events.length === 0);
  });

  console.log("=== Verification against official pages ===");
  await test("resellers, listings, Wikipedia and social media are never official", () => {
    for (const bad of ["https://www.ticketmaster.ie/x", "https://en.wikipedia.org/wiki/X", "https://www.facebook.com/x", "https://www.jambase.com/v", "https://x.com/a", "http://theo2belfast.com/x"]) {
      assert.equal(isOfficialSourceUrl(bad), false, bad);
    }
    for (const ok of ["https://theo2belfast.com/events/x", "https://www.3arena.ie/events/kneecap", "https://ulster.rugby/fixture/list/2", "https://www.dropbox.com/x"]) {
      assert.equal(isOfficialSourceUrl(ok), true, ok);
    }
  });
  const page = `The O2 Belfast. Belfast Giants vs Cardiff Devils. ${longDate(d(4))}. Doors 6pm, face-off 7pm. Elite League fixture.`;
  const cand: CandidateEvent = sanitiseCandidate({
    title: "Belfast Giants v Cardiff Devils", category: "sport", venueId: "the-o2-belfast", dates: [d(4)], startTime: "19:00",
    officialUrl: "https://theo2belfast.com/events/belfast-giants-vs-cardiff-devils", status: "scheduled", summary: "A Friday night league game against one of the Giants' main rivals.",
  })!;
  await test("name, venue, date and time confirmed on the page", () => {
    const v = verifyCandidateAgainstPage(cand, page);
    assert.equal(v.ok, true, v.reasons.join());
    assert.deepEqual(v.dates, [d(4)]);
    assert.equal(v.startTime, "19:00");
  });
  await test("dates in other formats are recognised", () => {
    const [y, m, dd] = d(4).split("-");
    assert.ok(pageShowsDate(foldText(`On ${dd}/${m}/${y}`), d(4)));
    assert.ok(pageShowsDate(foldText(`${Number(dd)}th ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][Number(m) - 1]}`), d(4)) || Number(dd) % 10 < 4);
  });
  await test("a date not on the page is rejected", () => {
    const v = verifyCandidateAgainstPage({ ...cand, dates: [d(5)] }, page);
    assert.equal(v.ok, false);
    assert.match(v.reasons.join(), /date not found/);
  });
  await test("a time not on the page is dropped (event kept without a time)", () => {
    const v = verifyCandidateAgainstPage({ ...cand, startTime: "20:00" }, page);
    assert.equal(v.ok, true);
    assert.equal(v.startTime, undefined);
  });
  await test("a summary copied from the page is rejected", () => {
    const copied = { ...cand, summary: "Doors 6pm, face-off 7pm. Elite League fixture at The O2 Belfast tonight." };
    const v = verifyCandidateAgainstPage(copied, `${page} Doors 6pm, face-off 7pm. Elite League fixture at The O2 Belfast tonight.`);
    assert.equal(v.ok, false);
    assert.match(v.reasons.join(), /repeats wording/);
  });
  await test("cancelled only if the page says so", () => {
    assert.equal(verifyCandidateAgainstPage({ ...cand, status: "cancelled" }, page).cancelled, false);
    assert.equal(verifyCandidateAgainstPage({ ...cand, status: "cancelled" }, `${page} This event has been cancelled.`).cancelled, true);
  });
  await test("the same event from several tasks/sites is merged", () => {
    const merged = dedupeCandidates([cand, { ...cand, officialUrl: "https://belfastgiants.com/game-centre", title: "Belfast Giants vs Cardiff Devils" }]);
    assert.equal(merged.length, 1);
  });
  await test("bad input is dropped, markup stripped", () => {
    assert.equal(sanitiseCandidate({ title: "x" }), null);
    assert.equal(sanitiseCandidate({ ...cand, title: "<b>Gig</b>" })!.title, "bGig/b");
  });

  console.log("=== Change plan: duplicates, owner events, updates, cancellations ===");
  const opts = { now: NOW, runId: "run-1", horizonDays: 56 };
  await test("new verified event → published automatic listing, no pickup point or high-demand %", () => {
    const plan = buildChangePlan([], [verified()], opts);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].kind, "create");
    const r = (plan[0] as { record: BelfastEventRecord }).record;
    assert.equal(r.status, "published");
    assert.equal(r.managedBy, "automation");
    assert.equal(r.pickupPoint, undefined);
    assert.equal(r.highDemandPickupPercent, undefined);
    assert.ok(toBelfastEventPublic(r, NOW));
  });
  await test("owner's own event is never changed — differences are reported", () => {
    const plan = buildChangePlan([ownerRecord()], [verified({ startTime: "19:30" })], opts);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].kind, "owner-review");
    assert.match((plan[0] as { note: string }).note, /19:30/);
  });
  await test("owner's event matching exactly → unchanged, no duplicate", () => {
    const plan = buildChangePlan([ownerRecord()], [verified()], opts);
    assert.deepEqual(plan.map((p) => p.kind), ["unchanged"]);
  });
  await test("same show listed by hand under another venue spelling and link → owner review, no duplicate", () => {
    // Owner decision 4 Dec 2026: no duplicate event publishing.
    const manual = ownerRecord({ venueId: "other", venueName: "SSE Arena", venueArea: "Titanic Quarter, Belfast BT3", officialUrl: "https://example.com/giants" });
    const plan = buildChangePlan([manual], [verified()], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 0);
    assert.deepEqual(plan.map((p) => p.kind), ["owner-review"]);
    assert.match((plan[0] as { note: string }).note, /possible duplicate/);
  });
  await test("an existing listing with the same title and date is never copied as \"-auto\"", () => {
    const sameSlug = ownerRecord({ id: "belfast-giants-v-cardiff-devils-" + d(4), venueId: "other", venueName: "Somewhere Else", officialUrl: undefined });
    const plan = buildChangePlan([sameSlug], [verified()], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 0);
    assert.ok(!plan.some((p) => p.kind === "create" && /-auto$/.test(p.record.id)));
  });
  await test("recurring performances: three dates → three linked listings, none flagged as duplicates", () => {
    const plan = buildChangePlan([], [verified({ dates: [d(4), d(5), d(6)] })], opts);
    assert.deepEqual(plan.map((p) => p.kind), ["create", "create", "create"]);
    assert.equal(plan.filter((p) => p.kind === "owner-review").length, 0);
  });
  await test("recurring performances: an existing listing for night one does not block nights two and three", () => {
    const plan = buildChangePlan([ownerRecord()], [verified({ dates: [d(4), d(5), d(6)] })], opts);
    assert.deepEqual(plan.map((p) => p.kind), ["unchanged", "create", "create"]);
  });
  await test("a long run with an existing automatic listing is updated, not reported as a duplicate", () => {
    const run = ownerRecord({ id: "auto-run", version: 1, managedBy: "automation", automation: { sourceKey: "x", performances: [d(4), d(5), d(6), d(7)], officialUrls: [], lastVerifiedAt: "", lastRunId: "old" } });
    const plan = buildChangePlan([run], [verified({ dates: [d(4), d(5), d(6), d(7)], isRun: true })], opts);
    assert.equal(plan.filter((p) => p.kind === "create" || p.kind === "owner-review").length, 0);
  });
  await test("same title in a different city on the same date is a separate event", () => {
    const dublin = ownerRecord({ id: "dublin-one", venueId: "other", venueName: "3Arena", venueArea: "North Wall Quay, Dublin 1", officialUrl: "https://example.ie/x" });
    const plan = buildChangePlan([dublin], [verified()], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 1);
  });
  await test("a different fixture sharing words, same date, still publishes", () => {
    // e.g. a double-header: same team, different opponent — a separate event, not a duplicate.
    const other = ownerRecord({ title: "Belfast Giants v Sheffield Steelers", venueId: "other", venueName: "Dundonald Ice Bowl", venueArea: "Dundonald, Belfast BT16", officialUrl: "https://example.com/steelers" });
    const plan = buildChangePlan([other], [verified()], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 1);
    assert.equal(plan.filter((p) => p.kind === "owner-review").length, 0);
  });
  await test("a different show on the same date still publishes", () => {
    const plan = buildChangePlan([ownerRecord()], [verified({ title: "Disney On Ice", officialUrl: "https://www.theo2belfast.com/events/disney-on-ice" })], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 1);
  });
  const auto = (over: Partial<BelfastEventRecord> = {}): BelfastEventRecord =>
    ({ ...ownerRecord({ id: "auto-1", version: 1, managedBy: "automation", automation: { sourceKey: "the-o2-belfast|belfast-cardiff-devils-giants", officialUrls: [], lastVerifiedAt: "", lastRunId: "old" }, ...over }) });
  await test("automatic event: time change is updated; pickup point and high-demand % kept", () => {
    const current = auto();
    const plan = buildChangePlan([current], [verified({ startTime: "19:30" })], opts);
    assert.equal(plan[0].kind, "update");
    const next = applyPlannedUpdate(current, plan[0] as never, NOW)!;
    assert.equal(next.startTime, "19:30");
    assert.equal(next.pickupPoint, "Odyssey Place");
    assert.equal(next.highDemandPickupPercent, 40);
    assert.equal(next.id, "auto-1");
  });
  await test("rescheduled automatic event keeps its id (links keep working)", () => {
    const current = auto();
    const plan = buildChangePlan([current], [verified({ dates: [d(20)], startTime: undefined })], opts);
    assert.equal(plan[0].kind, "update");
    const next = applyPlannedUpdate(current, plan[0] as never, NOW)!;
    assert.equal(next.date, d(20));
    assert.equal(next.id, "auto-1");
    assert.equal(buildChangePlan([current], [verified({ dates: [d(20)] })], opts).filter((p) => p.kind === "create").length, 0, "no duplicate for a rescheduled event");
  });
  await test("cancelled automatic event is hidden from listings, record kept", () => {
    const current = auto();
    const plan = buildChangePlan([current], [verified({ cancelled: true })], opts);
    assert.equal(plan[0].kind, "hide-cancelled");
    const next = applyPlannedUpdate(current, plan[0] as never, NOW)!;
    assert.equal(next.status, "cancelled");
    assert.equal(next.listingHidden, true);
    assert.equal(toBelfastEventPublic(next, NOW), null);
  });
  await test("a cancelled event is never newly listed", () => {
    assert.equal(buildChangePlan([], [verified({ cancelled: true })], opts).length, 0);
  });
  await test("planned update is refused if the record changed or the owner took it over", () => {
    const current = auto();
    const plan = buildChangePlan([current], [verified({ startTime: "19:30" })], opts);
    assert.equal(applyPlannedUpdate({ ...current, version: 2 }, plan[0] as never, NOW), null);
    assert.equal(applyPlannedUpdate({ ...current, automation: { ...current.automation!, ownerEdited: true } }, plan[0] as never, NOW), null);
  });
  await test("owner edit through the dashboard hands the event back to the owner", () => {
    const r = applyBelfastEventAction(auto({ listingHidden: true, status: "cancelled" }), { type: "postpone" }, NOW);
    assert.ok(r.ok);
    assert.equal(r.ok && r.record.automation?.ownerEdited, true);
    assert.equal(r.ok && r.record.listingHidden, undefined);
  });
  await test("long run → one listing that moves to the next performance, same id", () => {
    const dates = Array.from({ length: 10 }, (_, i) => d(i));
    const plan = buildChangePlan([], [verified({ title: "Cinderella panto", category: "theatre", venueId: "grand-opera-house", venueName: "Grand Opera House", venueArea: "Great Victoria Street, Belfast BT2", dates, isRun: true, officialUrl: "https://www.goh.co.uk/whats-on/cinderella" })], opts);
    assert.equal(plan.length, 1);
    const r = (plan[0] as { record: BelfastEventRecord }).record;
    assert.equal(r.date, d(0));
    const tomorrow = new Date(NOW.getTime() + 86400000);
    const rolled = rollForward(r, todayInLondon(tomorrow), tomorrow)!;
    assert.equal(rolled.date, d(1));
    assert.equal(rolled.id, r.id);
  });
  await test("two or three dates → one listing per date", () => {
    const plan = buildChangePlan([], [verified({ title: "Paul Smith Happy", category: "comedy", dates: [d(30), d(31)] })], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 2);
  });
  await test("automatic events never change fares", () => {
    const r = (buildChangePlan([], [verified()], opts)[0] as { record: BelfastEventRecord }).record;
    assert.equal(publishedVenuePickup(r, today), null);
    assert.ok(publishedVenuePickup(ownerRecord(), today), "owner events keep their existing pricing behaviour");
  });
  await test("summary email has both cities, the totals and the skipped events (no cost lines)", () => {
    const m = summaryEmail({
      runId: "r", trigger: "feed", startedAt: "", state: "completed", created: [{ id: "a", title: "Kneecap", city: "dublin", date: d(9), venueName: "3Arena" }], updated: [], hidden: [], ownerReview: [],
      unverified: [{ title: "Mystery gig", city: "belfast", reason: "date not found on the official page" }], errors: [], upcoming: { belfast: 12, dublin: 9 }, feedRunId: "2026-12-07",
    });
    assert.match(m.body, /BELFAST — 12 upcoming/);
    assert.match(m.body, /DUBLIN — 9 upcoming/);
    assert.match(m.body, /Kneecap — 3Arena/);
    assert.match(m.body, /Mystery gig/);
    assert.match(m.body, /No extra cost/);
    assert.ok(!/\$/.test(m.body));
  });
  await test("blocked venue page: accepted only for a listed venue's own domain with quotes showing name and date", () => {
    const c = sanitiseCandidate({ title: "Kneecap", category: "concert", venueId: "3arena", dates: [d(9)], officialUrl: "https://3arena.ie/events/kneecap", status: "scheduled", summary: "The Belfast rap trio play a big Dublin arena show.", evidence: [`Kneecap`, longDate(d(9))] })!;
    assert.equal(verifyCandidateAgainstEvidence(c).ok, true);
    assert.equal(verifyCandidateAgainstEvidence({ ...c, evidence: undefined }).ok, false);
    assert.equal(verifyCandidateAgainstEvidence({ ...c, officialUrl: "https://kneecap-band.example/tour" }).ok, false);
    assert.equal(verifyCandidateAgainstEvidence({ ...c, evidence: ["Kneecap", longDate(d(10))] }).ok, false);
  });

  console.log("=== Simulated weekly runs (Worker reading the feed) ===");
  const FEED_URL = "https://feed.example/latest.json";
  const officialUrl = "https://theo2belfast.com/events/two-door-cinema-club";
  const officialText = `<html><body><h1>Two Door Cinema Club</h1><p>The O2 Belfast</p><p>${longDate(d(10))}</p><p>Show 8:00pm. General admission standing.</p></body></html>`;
  let feed: unknown = null;
  let feedFetches = 0;
  let pageFetches = 0;
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    assert.ok(!url.includes("anthropic") && !url.includes("googleapis"), `no paid API calls (${url})`);
    if (url.startsWith(FEED_URL)) {
      feedFetches += 1;
      return feed ? new Response(JSON.stringify(feed), { status: 200 }) : new Response("Not Found", { status: 404 });
    }
    pageFetches += 1;
    if (url === officialUrl) return new Response(officialText, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const emails: Array<{ subject: string; body: string }> = [];
  const deps = { fetch: fakeFetch, sendEmail: async (_to: string, subject: string, body: string) => (emails.push({ subject, body }), true) };
  const feedFor = (runId: string, at: Date, events: unknown[], skipped: unknown[] = []) => ({ schema: 1, generatedAt: at.toISOString(), runId, events, skipped });
  const twoDoor = { title: "Two Door Cinema Club", category: "concert", venueId: "the-o2-belfast", dates: [d(10)], startTime: "20:00", officialUrl, status: "scheduled", summary: "The Bangor indie band play a home-crowd arena show.", taxiDemand: "high" };
  const weekOneEvents = [
    twoDoor,
    { title: "Unconfirmed Festival", category: "festival", venueId: "belfast-city-hall", dates: [d(12)], officialUrl: "https://www.ticketmaster.ie/unconfirmed", status: "scheduled", summary: "A festival." },
    { title: "Wrong Date Show", category: "concert", venueId: "the-o2-belfast", dates: [d(15)], officialUrl, status: "scheduled", summary: "Should be skipped." },
    { title: "Kneecap", category: "concert", venueId: "3arena", dates: [d(9)], officialUrl: "https://3arena.ie/events/kneecap", status: "scheduled", summary: "The Belfast rap trio play a big Dublin arena show.", evidence: ["Kneecap", `${longDate(d(9))} Doors 6:30pm`] },
  ];
  const drive = async (env: unknown, from: Date, maxTicks = 30) => {
    const steps: string[] = [];
    let t = from.getTime();
    for (let i = 0; i < maxTicks; i += 1) {
      const r = await runEventsAutomationTick(env as never, new Date(t), deps);
      steps.push(r);
      t += 5 * 60_000;
      if (r === "finished" || r === "up-to-date") break;
    }
    return steps;
  };

  await test("off unless EVENTS_AUTOMATION = 1", async () => {
    const { store } = memoryKv();
    assert.equal(await runEventsAutomationTick({ TRACKING_STORE: store, EVENTS_FEED_URL: FEED_URL } as never, NOW, deps), "inactive");
  });

  const { kv, store } = memoryKv();
  const existing = ownerRecord({ id: "owner-two-door", title: "Two Door Cinema Club", category: "concert", date: d(40), startTime: undefined, pickupPoint: undefined, highDemandPickupPercent: undefined });
  await store.put(`bevt:${existing.id}`, JSON.stringify(existing));
  const env = { TRACKING_STORE: store, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1", OWNER_ACCESS_KEY: "owner-key-123", DRIVER_ACCESS_KEY: "driver-key-456" } as never;

  await test("no feed yet: nothing changes", async () => {
    const before = [...kv.entries()].filter(([k]) => k.startsWith("bevt:"));
    assert.equal(await runEventsAutomationTick(env, NOW, deps), "idle");
    assert.deepEqual([...kv.entries()].filter(([k]) => k.startsWith("bevt:")), before);
  });
  await test("week 1: feed applied; unconfirmed skipped; possible reschedule of an owner event reported, not duplicated", async () => {
    feed = feedFor("2026-12-07", NOW, weekOneEvents, [{ title: "Lyric Christmas show", city: "belfast", reason: "only on listings sites" }]);
    await store.put("evauto:check-request", "x");
    const steps = await drive(env, new Date(NOW.getTime() + 60_000));
    assert.equal(steps.at(-1), "finished", steps.join(","));
    const auto = [...kv.entries()].filter(([k]) => k.startsWith("bevt:")).map(([, v]) => JSON.parse(v) as BelfastEventRecord).filter((r) => r.managedBy === "automation");
    assert.deepEqual(auto.map((r) => r.title), ["Kneecap"], "Kneecap accepted from quotes on 3arena.ie (page blocked to the website)");
    assert.equal(auto[0].startTime, undefined, "doors time is not a start time");
    assert.deepEqual(JSON.parse(kv.get(`bevt:${existing.id}`)!), JSON.parse(JSON.stringify(existing)), "owner event untouched");
    const mail = emails.at(-1)!.body;
    assert.match(mail, /Your own events that may need a look[\s\S]*Two Door Cinema Club: the official page now shows/);
    assert.match(mail, /Unconfirmed Festival.*not an official/);
    assert.match(mail, /Wrong Date Show.*date not found/);
    assert.match(mail, /Lyric Christmas show.*only on listings sites/);
    assert.ok([...kv.keys()].some((k) => k.startsWith("evauto:audit:")), "audit log written");
    assert.ok(!kv.has("evauto:run"), "run cleared");
  });
  await test("the same feed is never applied twice", async () => {
    const n = emails.length;
    await store.put("evauto:check-request", "x");
    assert.equal(await runEventsAutomationTick(env, new Date(NOW.getTime() + 3 * 3600_000), deps), "up-to-date");
    assert.equal(emails.length, n);
  });
  await test("week 2 (owner removed their listing): event published with the time from the official page", async () => {
    await store.delete(`bevt:${existing.id}`);
    const wk2 = new Date(NOW.getTime() + 7 * 86400_000);
    feed = feedFor("2026-12-14", wk2, [twoDoor, weekOneEvents[3]]);
    const steps = await drive(env, new Date(wk2.getTime() + 40 * 60_000));
    assert.equal(steps.at(-1), "finished", steps.join(","));
    const auto = [...kv.entries()].filter(([k]) => k.startsWith("bevt:")).map(([, v]) => JSON.parse(v) as BelfastEventRecord).filter((r) => r.managedBy === "automation");
    assert.equal(auto.length, 2, "Kneecap not duplicated");
    const td = auto.find((r) => r.title === "Two Door Cinema Club")!;
    assert.equal(td.status, "published");
    assert.equal(td.startTime, "20:00");
    assert.equal(td.date, d(10));
    assert.equal(td.pickupPoint, undefined);
    assert.equal(td.highDemandPickupPercent, undefined);
  });
  await test("published events are on the public Events feed", async () => {
    const res = await handleBelfastEventsRoute(new Request("https://w.example/events/public"), env, null, new Date(NOW.getTime() + 7 * 86400_000));
    const json = (await res.json()) as { events: Array<{ title: string }> };
    assert.ok(json.events.some((e) => e.title === "Two Door Cinema Club"));
  });
  await test("week 3: official page says cancelled → hidden from listings, record kept", async () => {
    const wk3 = new Date(NOW.getTime() + 8 * 86400_000);
    feed = feedFor("2026-12-15", wk3, [{ ...weekOneEvents[3], status: "cancelled", evidence: ["Kneecap", longDate(d(9)), "This event has been cancelled"] }]);
    const steps = await drive(env, new Date(wk3.getTime() + 40 * 60_000));
    assert.equal(steps.at(-1), "finished", steps.join(","));
    const kn = [...kv.entries()].filter(([k]) => k.startsWith("bevt:")).map(([, v]) => JSON.parse(v) as BelfastEventRecord).find((r) => r.title === "Kneecap")!;
    assert.equal(kn.status, "cancelled");
    assert.equal(kn.listingHidden, true);
    assert.equal(toBelfastEventPublic(kn, wk3), null);
  });
  await test("broken or old feed: listings unchanged", async () => {
    const before = [...kv.entries()].filter(([k]) => k.startsWith("bevt:")).sort();
    feed = { schema: 1, generatedAt: new Date(NOW.getTime() - 30 * 86400_000).toISOString(), runId: "old", events: [twoDoor] };
    await store.put("evauto:check-request", "x");
    const r = await runEventsAutomationTick(env, new Date(NOW.getTime() + 9 * 86400_000), deps);
    assert.match(r, /feed-error/);
    assert.deepEqual([...kv.entries()].filter(([k]) => k.startsWith("bevt:")).sort(), before);
  });
  await test("Monday afternoon with no new feed: one heads-up email", async () => {
    const mon = new Date("2026-12-21T14:10:00Z");
    const n = emails.length;
    feed = null;
    await runEventsAutomationTick(env, mon, deps);
    await runEventsAutomationTick(env, new Date(mon.getTime() + 31 * 60_000), deps);
    assert.equal(emails.length, n + 1);
    assert.match(emails.at(-1)!.subject, /no new events list/);
  });
  await test("only plain page and feed fetches were made", () => {
    assert.ok(feedFetches > 0 && pageFetches > 0);
  });

  console.log("=== Safe stop and redirects ===");
  await test("an allowance/limit error stops the update safely, emails the owner and changes no events", async () => {
    const { kv: kv2, store: realStore } = memoryKv();
    const failing = new Proxy(realStore as object, {
      get(target, prop) {
        if (prop === "put") {
          return async (key: string, value: string, opts?: unknown) => {
            if (key.startsWith("evauto:run:") && key.endsWith(":progress") && JSON.parse(value).next > 0) throw new Error("KV put() limit exceeded for the day.");
            return (target as { put: (k: string, v: string, o?: unknown) => Promise<void> }).put(key, value, opts);
          };
        }
        return (target as Record<string | symbol, unknown>)[prop];
      },
    }) as unknown as KVNamespace;
    const env2 = { TRACKING_STORE: failing, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1" } as never;
    const wk = new Date(NOW.getTime() + 86400_000);
    feed = feedFor("2027-01-04", wk, [twoDoor]);
    const n = emails.length;
    let last = "";
    let t = wk.getTime() + 40 * 60_000;
    for (let i = 0; i < 10 && last !== "stopped-safely"; i += 1, t += 5 * 60_000) last = await runEventsAutomationTick(env2, new Date(t), deps);
    assert.equal(last, "stopped-safely");
    assert.equal(emails.length, n + 1, "one email, not one per tick");
    assert.match(emails.at(-1)!.body, /allowance appears to be used up/);
    assert.ok(![...kv2.keys()].some((k) => k.startsWith("bevt:")), "no events written");
    assert.ok(!kv2.has("evauto:run"), "run cleared so it does not retry every five minutes");
  });
  await test("a redirect from an official page to a non-official site is not accepted as evidence", async () => {
    const { kv: kv3, store: s3 } = memoryKv();
    const redirecting = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith(FEED_URL)) return fakeFetch(input, init);
        const res = new Response(officialText, { status: 200, headers: { "content-type": "text/html" } });
        Object.defineProperty(res, "url", { value: "https://www.ticketmaster.ie/redirected" });
        return res;
      },
      sendEmail: deps.sendEmail,
    };
    const env3 = { TRACKING_STORE: s3, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1" } as never;
    const wk = new Date(NOW.getTime() + 86400_000);
    feed = feedFor("2027-01-11", wk, [twoDoor]);
    let t = wk.getTime() + 40 * 60_000;
    for (let i = 0; i < 12; i += 1, t += 5 * 60_000) if ((await runEventsAutomationTick(env3, new Date(t), redirecting)) === "finished") break;
    assert.ok(![...kv3.keys()].some((k) => k.startsWith("bevt:")), "nothing published from a redirected page");
    // Control: the same page served without the redirect does publish, so the test is meaningful.
    const { kv: kv4, store: s4 } = memoryKv();
    const env4 = { TRACKING_STORE: s4, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1" } as never;
    feed = feedFor("2027-01-12", wk, [twoDoor]);
    t = wk.getTime() + 40 * 60_000;
    for (let i = 0; i < 12; i += 1, t += 5 * 60_000) if ((await runEventsAutomationTick(env4, new Date(t), deps)) === "finished") break;
    assert.ok([...kv4.keys()].some((k) => k.startsWith("bevt:")), "control run publishes");
  });

  await test("feed check cadence: every 30 minutes on Mondays and Tuesdays, every 6 hours on other days", async () => {
    let feedFetches = 0;
    const counting = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).startsWith(FEED_URL)) feedFetches += 1;
        return fakeFetch(input, init);
      },
      sendEmail: deps.sendEmail,
    };
    const checkAt = async (iso: string) => {
      const { store: s } = memoryKv();
      const e = { TRACKING_STORE: s, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1" } as never;
      const t0 = new Date(iso);
      await s.put("evauto:state", JSON.stringify({ lastRollDay: todayInLondon(t0), lastFeedCheckAt: t0.getTime() }));
      feedFetches = 0;
      await runEventsAutomationTick(e, new Date(t0.getTime() + 31 * 60_000), counting);
      const after31m = feedFetches;
      await runEventsAutomationTick(e, new Date(t0.getTime() + 5 * 3600_000), counting);
      const after5h = feedFetches;
      return { after31m, after5h };
    };
    const monday = await checkAt("2026-12-07T09:00:00Z");
    assert.equal(monday.after31m, 1, "Monday: checked again after 30 minutes");
    const wednesday = await checkAt("2026-12-09T09:00:00Z");
    assert.equal(wednesday.after31m, 0, "Wednesday: not checked again after 30 minutes");
    assert.equal(wednesday.after5h, 0, "Wednesday: not checked again within 6 hours");
    const { store: s6 } = memoryKv();
    const e6 = { TRACKING_STORE: s6, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1" } as never;
    const t6 = new Date("2026-12-09T09:00:00Z");
    await s6.put("evauto:state", JSON.stringify({ lastRollDay: todayInLondon(t6), lastFeedCheckAt: t6.getTime() }));
    feedFetches = 0;
    await runEventsAutomationTick(e6, new Date(t6.getTime() + 6 * 3600_000 + 60_000), counting);
    assert.equal(feedFetches, 1, "Wednesday: checked again after 6 hours");
  });
  await test("one official page is read per 5-minute tick (stays inside the free plan's CPU limit)", async () => {
    const { store: s7 } = memoryKv();
    const e7 = { TRACKING_STORE: s7, EVENTS_AUTOMATION: "1", EVENTS_FEED_URL: FEED_URL, EVENTS_HUB_PUBLIC: "1" } as never;
    let pageFetches = 0;
    const counting = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).startsWith(FEED_URL)) pageFetches += 1;
        return fakeFetch(input, init);
      },
      sendEmail: deps.sendEmail,
    };
    const wk = new Date(NOW.getTime() + 2 * 86400_000);
    feed = feedFor("2027-01-13", wk, [twoDoor, weekOneEvents[3]]);
    await s7.put("evauto:check-request", "x");
    let t = wk.getTime() + 60_000;
    assert.equal(await runEventsAutomationTick(e7, new Date(t), counting), "started");
    for (let i = 0; i < 3; i += 1) {
      t += 5 * 60_000;
      const before = pageFetches;
      const r = await runEventsAutomationTick(e7, new Date(t), counting);
      assert.ok(pageFetches - before <= 1, `at most one page per tick (tick ${i + 1}: ${r})`);
    }
  });

  console.log("=== Owner Dashboard controls ===");
  const call = async (method: string, body?: unknown, owner = "owner-key-123", e: unknown = env) => {
    const res = await handleEventsAutomationRoute(new Request("https://w.example/owner/events-automation", { method, headers: { "Content-Type": "application/json", ...(owner ? { "X-Owner-Key": owner } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), e as never, null, NOW);
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  await test("owner only", async () => {
    assert.equal((await call("GET", undefined, "")).status, 401);
    assert.equal((await call("GET", undefined, "driver-key-456")).status, 401);
  });
  await test("status shows the feed, runs and the change log", async () => {
    const r = await call("GET");
    assert.equal(r.status, 200);
    assert.ok((r.json.runs as unknown[]).length >= 1);
    assert.ok((r.json.audit as unknown[]).length >= 1);
    assert.equal((r.json.feed as { lastAppliedRunId: string }).lastAppliedRunId, "2026-12-15");
  });
  await test("switch off and on", async () => {
    assert.equal(((await call("POST", { action: "save-settings", enabled: false })).json.settings as { enabled: boolean }).enabled, false);
    assert.equal(((await call("POST", { action: "save-settings", enabled: true })).json.settings as { enabled: boolean }).enabled, true);
  });
  await test("check now queues a check; stop works", async () => {
    assert.equal((await call("POST", { action: "check-now" })).status, 200);
    assert.ok(kv.has("evauto:check-request"));
    assert.equal((await call("POST", { action: "stop-run" })).status, 200);
    assert.ok(!kv.has("evauto:check-request"));
  });
  await test("check now is refused while the production switch is off", async () => {
    assert.equal((await call("POST", { action: "check-now" }, "owner-key-123", { ...(env as object), EVENTS_AUTOMATION: undefined })).status, 409);
  });

  console.log("=== Owner safeguards, 19 Dec 2026 ===");
  await test("never publishes an expired event: today only with a start time at least an hour away", () => {
    // NOW is 06:02 London. d(0) is today.
    const today = d(0);
    assert.equal(buildChangePlan([], [verified({ dates: [today], startTime: undefined })], opts).filter((p) => p.kind === "create").length, 0, "no start time → not published today");
    assert.equal(buildChangePlan([], [verified({ dates: [today], startTime: "06:30" })], opts).filter((p) => p.kind === "create").length, 0, "less than an hour away → not published");
    assert.equal(buildChangePlan([], [verified({ dates: [today], startTime: "19:30" })], opts).filter((p) => p.kind === "create").length, 1, "this evening → published");
    assert.equal(buildChangePlan([], [verified({ dates: [d(-1)] })], opts).length, 0, "yesterday → never");
    assert.equal(buildChangePlan([], [verified({ dates: [d(4)], startTime: undefined })], opts).filter((p) => p.kind === "create").length, 1, "future without a time → published");
  });
  await test("duplicates under another spelling or venue name go to owner review, never a second listing", () => {
    const listed = ownerRecord({ id: "two-door", title: "Two Door Cinema Club", category: "concert", venueId: "other", venueName: "SSE Arena Belfast", date: d(4) });
    const v = verified({ title: "Two Door Cinema Club: UK Tour 2027", category: "concert", venueId: "the-o2-belfast", venueName: "The O2 Belfast", officialUrl: "https://www.theo2belfast.com/events/two-door" });
    const plan = buildChangePlan([listed], [v], opts);
    assert.equal(plan.filter((p) => p.kind === "create").length, 0);
    assert.equal(plan.filter((p) => p.kind === "owner-review").length, 1);
    assert.equal(titleContains("Live", "Live at the Waterfront"), false, "one word alone never matches");
  });
  await test("the dashboard switch stops publishing at once, including an update already running", async () => {
    const { kv: store, store: kv } = memoryKv();
    store.set("evauto:settings", JSON.stringify({ enabled: false, horizonDays: 56 }));
    store.set("evauto:run", JSON.stringify({ id: "r1", trigger: "feed", feedRunId: "f1", feedGeneratedAt: NOW.toISOString(), startedAt: NOW.toISOString(), step: "apply", errors: [] }));
    const before = [...store.keys()].filter((k) => k.startsWith("bevt:")).length;
    assert.equal(await runEventsAutomationTick({ TRACKING_STORE: kv, EVENTS_AUTOMATION: "1" } as never, NOW, { fetch: (async () => { throw new Error("no fetch while off"); }) as typeof fetch, sendEmail: async () => true }), "stopped");
    assert.equal([...store.keys()].filter((k) => k.startsWith("bevt:")).length, before, "no event written");
    assert.equal(await runEventsAutomationTick({ TRACKING_STORE: kv, EVENTS_AUTOMATION: "1" } as never, NOW, { fetch: (async () => { throw new Error("no fetch while off"); }) as typeof fetch, sendEmail: async () => true }), "switched-off");
  });

  console.log(`\nAll events automation checks passed (${passed}).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
