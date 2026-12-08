/**
 * Artist / tour landing pages: model rules, Worker routes (mock KV), hero upload safety,
 * listing/SEO separation, and "a draft is never public".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GARTH_BROOKS_TEMPLATE,
  TOUR_REBUILD_OVERDUE_MS,
  applyEventTourAction,
  createEventTour,
  eventTourDisplayStatus,
  publishBlockers,
  setTourHero,
  tourConcertCount,
  tourPerformanceAsEvent,
  tourRebuildHealth,
  tourRebuildMessage,
  tourVenueGroups,
  toEventTourPublic,
  toTourView,
  withRebuildCheck,
  withRebuildRequest,
  type EventTourRecord,
} from "../shared/event-tours";
import { checkTourOnWebsite, handleEventToursRoute, isEventToursPath, sniffImageType, type EventToursEnv } from "../workers/addresses/src/event-tours-handlers";
import { formatDateRange } from "../src/components/EventTourPageView";

const ok = (m: string) => console.log("ok  :", m);

async function main() {
  // ── Model ───────────────────────────────────────────────────────────────
  const created = createEventTour(GARTH_BROOKS_TEMPLATE, new Date("2026-12-07T10:00:00Z"));
  assert.ok(created.ok);
  const rec = created.record;
  assert.equal(rec.id, "garth-brooks-ireland-2027");
  assert.equal(rec.status, "draft");
  assert.equal(tourConcertCount(rec), 11);
  assert.equal(rec.venues.length, 5);
  assert.deepEqual(rec.performances.map((p) => p.date), ["2027-05-21", "2027-05-22", "2027-05-23", "2027-05-29", "2027-05-30", "2027-06-04", "2027-06-05", "2027-06-11", "2027-06-12", "2027-06-18", "2027-06-19"]);
  assert.deepEqual(tourVenueGroups(rec).map((g) => `${g.venue.city}:${g.dates.length}`), ["Belfast:3", "Galway:2", "Kilkenny:2", "Limerick:2", "Cork:2"]);
  ok("template: 11 dates across 5 venues, draft");
  assert.equal(formatDateRange(["2027-05-21", "2027-05-22", "2027-05-23"]), "21, 22 & 23 May 2027");
  assert.equal(formatDateRange(["2027-06-04", "2027-06-05"]), "4 & 5 June 2027");
  ok("date ranges read naturally");

  // Draft is never public; publish needs own-words confirmation.
  assert.equal(toEventTourPublic(rec), null);
  assert.ok(publishBlockers(rec).ownWordsConfirmed);
  assert.equal(applyEventTourAction(rec, { type: "publish" }).ok, false);
  const confirmed = applyEventTourAction(rec, { type: "save", fields: { ...GARTH_BROOKS_TEMPLATE, ownWordsConfirmed: true } });
  assert.ok(confirmed.ok);
  assert.deepEqual(publishBlockers(confirmed.record), {}, JSON.stringify(publishBlockers(confirmed.record)));
  const published = applyEventTourAction(confirmed.record, { type: "publish" });
  assert.ok(published.ok && published.record.status === "published" && published.record.slugLocked);
  const pub = toEventTourPublic(published.record)!;
  assert.ok(pub);
  assert.ok(!("ownerNotes" in pub) && !JSON.stringify(pub).includes("ownerNotes"));
  const un = applyEventTourAction(published.record, { type: "unpublish" });
  assert.ok(un.ok && un.record.status === "draft" && toEventTourPublic(un.record) === null);
  ok("publish needs confirmation; unpublish hides; private notes never public");

  // Draft / Published / Unpublished are three different things for the owner.
  assert.equal(eventTourDisplayStatus(rec), "draft");
  assert.equal(eventTourDisplayStatus(confirmed.record), "draft", "saving a draft keeps it a draft");
  assert.equal(eventTourDisplayStatus(published.record), "published");
  assert.equal(eventTourDisplayStatus(un.record), "unpublished", "a page taken down is Unpublished, not Draft");
  assert.ok(un.record.unpublishedAt);
  const again = applyEventTourAction({ ...un.record, ownWordsConfirmed: true }, { type: "publish" });
  assert.ok(again.ok && eventTourDisplayStatus(again.record) === "published" && again.record.unpublishedAt === undefined);
  const neverPublic = applyEventTourAction(rec, { type: "unpublish" });
  assert.ok(neverPublic.ok && eventTourDisplayStatus(neverPublic.record) === "draft" && !neverPublic.record.rebuild, "unpublishing a draft changes nothing");
  ok("status: Draft, Published and Unpublished are distinct");

  // Rebuild tracking: every change that affects the website is recorded with what the site should show.
  const t0 = new Date("2027-01-10T10:00:00Z");
  const pubAt = applyEventTourAction(confirmed.record, { type: "publish" }, t0);
  assert.ok(pubAt.ok);
  assert.deepEqual(pubAt.record.rebuild, { wants: "live", changedAt: t0.toISOString(), attempts: 0, request: "none" });
  assert.equal(tourRebuildHealth(pubAt.record.rebuild!, t0), "needs_rebuild");
  const started = withRebuildRequest(pubAt.record, { request: "started" }, t0);
  assert.deepEqual([started.rebuild!.request, started.rebuild!.attempts, started.rebuild!.requestedAt], ["started", 1, t0.toISOString()]);
  assert.equal(tourRebuildHealth(started.rebuild!, new Date(t0.getTime() + 60_000)), "in_progress");
  assert.equal(tourRebuildHealth(started.rebuild!, new Date(t0.getTime() + TOUR_REBUILD_OVERDUE_MS + 1000)), "overdue", "a rebuild that never finishes is flagged");
  assert.match(tourRebuildMessage(started.rebuild!, new Date(t0.getTime() + TOUR_REBUILD_OVERDUE_MS + 1000)), /not finished after 20 minutes.*Retry website rebuild/);
  const live = withRebuildCheck(started, { site: "live" }, new Date(t0.getTime() + 5 * 60_000));
  assert.equal(tourRebuildHealth(live.rebuild!), "done");
  assert.equal(tourRebuildMessage(live.rebuild!), "Live on the website.");
  const failedStart = withRebuildRequest(pubAt.record, { request: "failed", error: "GitHub rejected the rebuild token (expired, revoked or mistyped)" }, t0);
  assert.equal(tourRebuildHealth(failedStart.rebuild!, t0), "failed");
  assert.match(tourRebuildMessage(failedStart.rebuild!, t0), /Not on the website yet: GitHub rejected the rebuild token.*Retry website rebuild/);
  const failedRun = withRebuildCheck(started, { site: "not_live", run: { status: "completed", conclusion: "failure", url: "https://github.com/x/y/actions/runs/1" } }, t0);
  assert.equal(tourRebuildHealth(failedRun.rebuild!, t0), "failed", "a failed website build is flagged");
  const retried = withRebuildRequest(failedRun, { request: "started" }, new Date(t0.getTime() + 600_000));
  assert.deepEqual([retried.rebuild!.attempts, retried.rebuild!.run, retried.rebuild!.request], [2, undefined, "started"], "a retry clears the old failure and counts the attempt");
  assert.equal(tourRebuildHealth(retried.rebuild!, new Date(t0.getTime() + 601_000)), "in_progress");
  const noToken = withRebuildRequest(pubAt.record, { request: "not_configured" }, t0);
  assert.equal(tourRebuildHealth(noToken.rebuild!, t0), "not_configured");
  assert.equal(noToken.rebuild!.attempts, 0, "no attempt is counted when rebuilds are not set up");
  assert.match(tourRebuildMessage(noToken.rebuild!, t0), /automatic website rebuilds are not set up/);
  // Unpublish wants the page REMOVED from the site.
  const unAt = applyEventTourAction(live, { type: "unpublish" }, t0);
  assert.ok(unAt.ok && unAt.record.rebuild!.wants === "removed");
  assert.equal(tourRebuildHealth(withRebuildCheck(withRebuildRequest(unAt.record, { request: "started" }, t0), { site: "live" }, t0).rebuild!, t0), "in_progress", "still on the site until the rebuild lands");
  assert.equal(tourRebuildMessage(withRebuildCheck(unAt.record, { site: "not_live" }, t0).rebuild!), "Removed from the website.");
  // Editing or re-imaging a PUBLISHED page: the website is behind until the owner updates it.
  const edited = applyEventTourAction(live, { type: "save", fields: { ...GARTH_BROOKS_TEMPLATE, ownWordsConfirmed: true, tourName: "Garth Brooks Irish Tour 2027 transfers" } }, new Date(t0.getTime() + 3600_000));
  assert.ok(edited.ok && edited.record.status === "published");
  assert.equal(tourRebuildHealth(edited.record.rebuild!), "needs_rebuild");
  assert.match(tourRebuildMessage(edited.record.rebuild!), /Press Update the website/);
  assert.equal(tourRebuildHealth(setTourHero(live, null, new Date(t0.getTime() + 7200_000)).rebuild!), "needs_rebuild");
  // Editing a draft never asks for a rebuild.
  assert.equal(confirmed.record.rebuild, undefined);
  // Rebuild state is owner-only.
  assert.ok(!JSON.stringify(toEventTourPublic(live)).includes("rebuild"));
  ok("rebuild tracking: started, in progress, overdue, failed, retried, done; private");

  // Slug rules
  assert.equal(createEventTour({ ...GARTH_BROOKS_TEMPLATE, slug: "transfer-request" }).ok, false);
  assert.equal(createEventTour({ ...GARTH_BROOKS_TEMPLATE, slug: "Bad Slug!" }).ok, false);
  assert.equal(createEventTour({ ...GARTH_BROOKS_TEMPLATE, performances: [] }).ok, false);
  assert.equal(createEventTour({ ...GARTH_BROOKS_TEMPLATE, performances: [{ venueKey: "nope", date: "2027-05-21" }] }).ok, false);
  assert.equal(createEventTour({ ...GARTH_BROOKS_TEMPLATE, performances: [{ venueKey: "cork-pairc-ui-chaoimh", date: "2027-02-31" }] }).ok, false);
  ok("reserved/invalid slugs, empty/invalid dates rejected");

  // Form event never carries a listed-event id that the Worker would treat as a listing.
  const g = tourVenueGroups(toTourView(rec))[4];
  const ev = tourPerformanceAsEvent({ id: rec.id, artist: rec.artist }, g.venue, g.dates[1]);
  assert.ok(ev.id.startsWith("tour-") && ev.venueName === "SuperValu Páirc Uí Chaoimh" && ev.date === "2027-06-19" && ev.title.includes("Cork"));
  ok("city + date selection maps to the correct venue and event");

  // ── Worker routes (mock KV) ─────────────────────────────────────────────
  const kv = new Map<string, string | Uint8Array>();
  const writes: string[] = [];
  const store = {
    async get(key: string, type?: string) {
      const v = kv.get(key);
      if (v === undefined) return null;
      if (type === "json") return JSON.parse(v as string);
      if (type === "arrayBuffer") return v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : new TextEncoder().encode(v as string).buffer;
      return v;
    },
    async put(key: string, value: string | Uint8Array) { writes.push(key); kv.set(key, value); },
    async delete(key: string) { writes.push(`del:${key}`); kv.delete(key); },
    async list(opts: { prefix?: string }) {
      return { keys: [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort().map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
  const env: EventToursEnv = { TRACKING_STORE: store, BESPOKE_QUOTES_ENABLED: "1", OWNER_ACCESS_KEY: "owner-key-123", DRIVER_ACCESS_KEY: "driver-key-456" };
  const call = (path: string, init: { method?: string; body?: unknown; owner?: boolean; env?: Partial<EventToursEnv> } = {}) =>
    handleEventToursRoute(
      new Request(`https://w.test${path}`, {
        method: init.method ?? (init.body ? "POST" : "GET"),
        headers: { "Content-Type": "application/json", ...(init.owner === false ? {} : { "X-Owner-Key": "owner-key-123" }) },
        body: init.body ? JSON.stringify(init.body) : undefined,
      }),
      { ...env, ...init.env },
      "https://www.myairporttaxini.co.uk",
    );

  assert.ok(isEventToursPath("/owner/event-tours/action") && isEventToursPath("/api/events/tours/public") && !isEventToursPath("/owner/event-tours/../x"));
  assert.equal((await call("/owner/event-tours", { owner: false })).status, 401);
  assert.equal((await call("/owner/event-tours?key=owner-key-123")).status, 400);
  assert.equal((await call("/events/tours/public", { owner: false, env: { BESPOKE_QUOTES_ENABLED: "", EVENTS_HUB_PUBLIC: "" } })).status, 404);
  ok("owner-only routes, key in header only, public off by default");

  const c1 = await call("/owner/event-tours/action", { body: { action: "create", fields: GARTH_BROOKS_TEMPLATE } });
  assert.equal(c1.status, 201);
  assert.equal((await call("/owner/event-tours/action", { body: { action: "create", fields: GARTH_BROOKS_TEMPLATE } })).status, 409);
  let record = (await c1.json() as { record: EventTourRecord }).record;
  let pubList = await (await call("/events/tours/public", { owner: false })).json() as { tours: unknown[] };
  assert.equal(pubList.tours.length, 0);
  ok("create draft; duplicate refused; draft not in public list");

  // Publish blocked until confirmed
  const blocked = await call("/owner/event-tours/action", { body: { action: "publish", id: record.id, expectedVersion: record.version } });
  assert.equal(blocked.status, 400);
  const saved = await call("/owner/event-tours/action", { body: { action: "save", id: record.id, expectedVersion: record.version, fields: { ...GARTH_BROOKS_TEMPLATE, ownWordsConfirmed: true } } });
  record = (await saved.json() as { record: EventTourRecord }).record;
  assert.equal((await call("/owner/event-tours/action", { body: { action: "save", id: record.id, expectedVersion: 1, fields: GARTH_BROOKS_TEMPLATE } })).status, 409);
  ok("publish blocked until confirmed; stale edits refused");

  // Hero upload safety
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
  const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
  assert.equal(sniffImageType(png), "image/png");
  assert.equal(sniffImageType(new TextEncoder().encode("<svg onload=alert(1)></svg>")), null);
  const hero = (over: Record<string, unknown>) => call("/owner/event-tours/hero", { body: { id: record.id, expectedVersion: record.version, alt: "Performer seen from behind facing a crowd", licenceConfirmed: true, data: b64(png), ...over } });
  assert.equal((await hero({ licenceConfirmed: false })).status, 400);
  assert.equal((await hero({ alt: "x" })).status, 400);
  assert.equal((await hero({ data: btoa("<svg onload=alert(1)>") + "AAAAAAAAAAAAAAAA" })).status, 400);
  assert.equal((await hero({ data: "%%%not-base64" })).status, 400);
  const big = new Uint8Array(1_600_000); big.set(png);
  assert.ok([400, 413].includes((await hero({ data: b64(big) })).status));
  const okHero = await hero({});
  assert.equal(okHero.status, 200);
  record = (await okHero.json() as { record: EventTourRecord }).record;
  assert.ok(record.hero && record.hero.contentType === "image/png" && record.hero.licenceConfirmed);
  ok("hero: licence, alt text, real image type and size enforced");

  // Hero only public once published; owner can preview a draft's hero
  assert.equal((await call(`/events/tours/hero/${record.id}`, { owner: false })).status, 404);
  assert.equal((await call(`/owner/event-tours/hero/${record.id}`)).status, 200);
  assert.equal((await call(`/owner/event-tours/hero/${record.id}`, { owner: false })).status, 401);

  const beforeBevt = writes.filter((w) => w.includes("bevt:")).length;
  const pubd = await call("/owner/event-tours/action", { body: { action: "publish", id: record.id, expectedVersion: record.version } });
  assert.equal(pubd.status, 200);
  record = (await pubd.json() as { record: EventTourRecord }).record;
  pubList = await (await call("/events/tours/public", { owner: false })).json() as { tours: Array<{ id: string; performances: unknown[] }> };
  assert.equal(pubList.tours.length, 1);
  assert.equal((pubList.tours[0] as { performances: unknown[] }).performances.length, 11);
  assert.ok(!JSON.stringify(pubList).includes("ownerNotes"));
  const heroRes = await call(`/events/tours/hero/${record.id}`, { owner: false });
  assert.equal(heroRes.status, 200);
  assert.equal(heroRes.headers.get("Content-Type"), "image/png");
  assert.equal(heroRes.headers.get("X-Content-Type-Options"), "nosniff");
  ok("published page and hero become public; private fields never");

  // Unpublish independent of listing; listing records untouched throughout
  const unp = await call("/owner/event-tours/action", { body: { action: "unpublish", id: record.id, expectedVersion: record.version } });
  record = (await unp.json() as { record: EventTourRecord }).record;
  assert.equal(((await (await call("/events/tours/public", { owner: false })).json()) as { tours: unknown[] }).tours.length, 0);
  assert.equal((await call(`/events/tours/hero/${record.id}`, { owner: false })).status, 404);
  assert.equal(writes.filter((w) => w.includes("bevt:")).length, beforeBevt);
  assert.ok(writes.every((w) => /^(del:)?(etour:|etourimg:)/.test(w)), "only etour:/etourimg: keys written");
  ok("unpublish hides page and hero; Belfast listing keys never written");

  // The stored page is Unpublished (not Draft) and remembers the site still needs the page removed.
  assert.equal(eventTourDisplayStatus(record), "unpublished");
  assert.deepEqual([record.rebuild?.wants, record.rebuild?.request, record.rebuild?.attempts], ["removed", "not_configured", 0], "no token: recorded as not set up, no attempt counted");

  // ── Website rebuilds: automatic on publish / unpublish, visible when they fail, retryable ──
  const github: Array<{ method: string; url: string; auth: string | null; body: string }> = [];
  let dispatchStatus = 204;
  let runs: Array<{ status: string; conclusion: string | null; html_url: string; created_at: string }> = [];
  let sitePage: { status: number; html: string } = { status: 404, html: "not found" };
  let siteFetches = 0;
  const mockFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("https://api.github.com/")) {
      github.push({ method: (init.method ?? "GET").toUpperCase(), url, auth: new Headers(init.headers).get("Authorization"), body: String(init.body ?? "") });
      if (url.endsWith("/dispatches")) return new Response(null, { status: dispatchStatus });
      return Response.json({ workflow_runs: runs });
    }
    if (url.startsWith("https://www.myairporttaxini.co.uk/events/")) {
      siteFetches += 1;
      return new Response(sitePage.html, { status: sitePage.status, headers: { "Content-Type": "text/html" } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const withToken: Partial<EventToursEnv> = { GITHUB_REBUILD_TOKEN: "github_pat_test_never_real" };
  const callAt = (path: string, body: unknown, at: Date, extra: Partial<EventToursEnv> = withToken) =>
    handleEventToursRoute(
      new Request(`https://w.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": "owner-key-123" }, body: JSON.stringify(body) }),
      { ...env, ...extra },
      "https://www.myairporttaxini.co.uk",
      at,
      mockFetch,
    );
  const publishedMarkup = (r: EventTourRecord, published = true) =>
    `<html><body><main><div data-event-tour-page="${r.id}" data-tour-published="${published ? "1" : "0"}" data-tour-updated="${r.updatedAt}">page</div></main></body></html>`;
  const at = (minutes: number) => new Date(Date.parse("2027-02-01T09:00:00Z") + minutes * 60_000);

  // Publish (explicit owner action) starts the website rebuild by itself.
  const pub2 = await callAt("/owner/event-tours/action", { action: "publish", id: record.id, expectedVersion: record.version }, at(0));
  assert.equal(pub2.status, 200);
  record = (await pub2.json() as { record: EventTourRecord }).record;
  assert.equal(record.status, "published");
  assert.equal(github.length, 1, "one rebuild request for one publish");
  assert.deepEqual([github[0].method, github[0].url], ["POST", "https://api.github.com/repos/cgr28-commits/reimagined-octo-meme/actions/workflows/deploy-pages.yml/dispatches"]);
  assert.equal(github[0].auth, "Bearer github_pat_test_never_real");
  assert.deepEqual(JSON.parse(github[0].body), { ref: "main" }, "always the main branch, nothing else");
  assert.deepEqual([record.rebuild?.wants, record.rebuild?.request, record.rebuild?.attempts], ["live", "started", 1]);
  assert.ok(!JSON.stringify(record).includes("github_pat_test_never_real"), "the token is never stored on the page");
  ok("publish starts the website rebuild automatically and records it");

  // Check: page not on the website yet, build running.
  runs = [{ status: "in_progress", conclusion: null, html_url: "https://github.com/cgr28-commits/reimagined-octo-meme/actions/runs/101", created_at: at(0).toISOString() }];
  let chk = await callAt("/owner/event-tours/check", { id: record.id }, at(3));
  record = (await chk.json() as { record: EventTourRecord }).record;
  assert.deepEqual([record.rebuild?.site, record.rebuild?.run?.status], ["not_live", "in_progress"]);
  assert.equal(tourRebuildHealth(record.rebuild!, at(3)), "in_progress");
  // The website build FAILS: flagged, with a link, and a Retry is offered.
  runs = [{ status: "completed", conclusion: "failure", html_url: "https://github.com/cgr28-commits/reimagined-octo-meme/actions/runs/101", created_at: at(0).toISOString() }];
  chk = await callAt("/owner/event-tours/check", { id: record.id }, at(8));
  record = (await chk.json() as { record: EventTourRecord }).record;
  assert.equal(tourRebuildHealth(record.rebuild!, at(8)), "failed");
  assert.equal(record.rebuild?.run?.url, "https://github.com/cgr28-commits/reimagined-octo-meme/actions/runs/101");
  assert.match(tourRebuildMessage(record.rebuild!, at(8)), /Not on the website yet: the website rebuild failed\. Press Retry website rebuild\./);
  ok("a failed website rebuild is identified with a link to it");

  // Retry: one more request, attempt counted, old failure cleared.
  const versionBefore = record.version;
  const retry = await callAt("/owner/event-tours/rebuild", { id: record.id }, at(10));
  const retryBody = await retry.json() as { ok: boolean; configured: boolean; record: EventTourRecord };
  record = retryBody.record;
  assert.deepEqual([retryBody.ok, retryBody.configured, record.rebuild?.attempts, record.rebuild?.request, record.rebuild?.run], [true, true, 2, "started", undefined]);
  assert.equal(github.filter((g) => g.url.endsWith("/dispatches")).length, 2);
  assert.equal(record.version, versionBefore, "a retry is a status change only: the page content and version are untouched");
  assert.equal(record.status, "published", "a retry never changes what is published");
  // The retried build succeeds and the page is on the site with the current content.
  runs = [{ status: "completed", conclusion: "success", html_url: "https://github.com/cgr28-commits/reimagined-octo-meme/actions/runs/102", created_at: at(10).toISOString() }, ...runs];
  sitePage = { status: 200, html: publishedMarkup(record) };
  chk = await callAt("/owner/event-tours/check", { id: record.id }, at(16));
  record = (await chk.json() as { record: EventTourRecord }).record;
  assert.deepEqual([record.rebuild?.site, tourRebuildHealth(record.rebuild!, at(16))], ["live", "done"]);
  assert.equal(tourRebuildMessage(record.rebuild!, at(16)), "Live on the website.");
  ok("retry requests the rebuild again; success is confirmed by looking at the website");

  // The rebuild cannot be started (bad token): reported, never silently ignored.
  dispatchStatus = 401;
  const badRetry = await (await callAt("/owner/event-tours/rebuild", { id: record.id }, at(20))).json() as { ok: boolean; error?: string; record: EventTourRecord };
  assert.equal(badRetry.ok, false);
  assert.match(badRetry.error ?? "", /GitHub rejected the rebuild token/);
  assert.equal(badRetry.record.rebuild?.request, "failed");
  dispatchStatus = 403;
  assert.match((await (await callAt("/owner/event-tours/rebuild", { id: record.id }, at(21))).json() as { error?: string }).error ?? "", /needs Actions: Read and write/);
  dispatchStatus = 204;
  record = (await (await callAt("/owner/event-tours/rebuild", { id: record.id }, at(22))).json() as { record: EventTourRecord }).record;
  ok("a rebuild that cannot be started says why (token rejected / missing permission)");

  // What the website check accepts as "live".
  const envSite = { ...env, ...withToken } as EventToursEnv;
  const fetchPage = (status: number, html: string) => (async () => new Response(html, { status })) as unknown as typeof fetch;
  assert.equal(await checkTourOnWebsite(envSite, record, fetchPage(200, publishedMarkup(record))), "live");
  assert.equal(await checkTourOnWebsite(envSite, record, fetchPage(200, publishedMarkup({ ...record, updatedAt: "2020-01-01T00:00:00.000Z" }))), "not_live", "an older build of the page is not the current page");
  assert.equal(await checkTourOnWebsite(envSite, record, fetchPage(200, publishedMarkup(record, false))), "not_live", "a draft render is never counted as published");
  assert.equal(await checkTourOnWebsite(envSite, record, fetchPage(200, "<html><body>Page not found</body></html>")), "not_live");
  assert.equal(await checkTourOnWebsite(envSite, record, fetchPage(404, "nf")), "not_live");
  assert.equal(await checkTourOnWebsite(envSite, record, fetchPage(401, "Private preview")), "unknown", "a site behind a private link cannot be judged");
  assert.equal(await checkTourOnWebsite(envSite, record, (async () => { throw new Error("offline"); }) as unknown as typeof fetch), "unknown");
  assert.equal(await checkTourOnWebsite({ ...envSite, SITE_ORIGIN: "http://insecure.example" }, record, fetchPage(200, publishedMarkup(record))), "unknown", "only https sites are read");
  ok("website check: current published page only; older builds, drafts and 404s are not live");

  // Editing a published page: saved, still published, website marked as behind; no automatic rebuild.
  const dispatchesBefore = github.filter((g) => g.url.endsWith("/dispatches")).length;
  const edit = await callAt("/owner/event-tours/action", { action: "save", id: record.id, expectedVersion: record.version, fields: { ...GARTH_BROOKS_TEMPLATE, ownWordsConfirmed: true, ownerNotes: "edited after publishing" } }, at(30));
  record = (await edit.json() as { record: EventTourRecord }).record;
  assert.equal(record.status, "published");
  assert.equal(tourRebuildHealth(record.rebuild!, at(30)), "needs_rebuild");
  assert.equal(github.filter((g) => g.url.endsWith("/dispatches")).length, dispatchesBefore, "saving does not rebuild the website by itself");
  dispatchStatus = 200; // GitHub answers 200 instead of 204 when it returns the run details: also "started"
  record = (await (await callAt("/owner/event-tours/rebuild", { id: record.id }, at(31))).json() as { record: EventTourRecord }).record;
  dispatchStatus = 204;
  assert.equal(record.rebuild?.request, "started");
  ok("editing a published page asks the owner to update the website; nothing rebuilds on its own");

  // Unpublish also rebuilds (to remove the page), and reports while the page is still on the site.
  sitePage = { status: 200, html: publishedMarkup(record) };
  const unp2 = await callAt("/owner/event-tours/action", { action: "unpublish", id: record.id, expectedVersion: record.version }, at(40));
  record = (await unp2.json() as { record: EventTourRecord }).record;
  assert.deepEqual([eventTourDisplayStatus(record), record.rebuild?.wants, record.rebuild?.request], ["unpublished", "removed", "started"]);
  record = (await (await callAt("/owner/event-tours/check", { id: record.id }, at(41))).json() as { record: EventTourRecord }).record;
  assert.equal(record.rebuild?.site, "live");
  assert.match(tourRebuildMessage(record.rebuild!, at(41)), /comes off the website in a few minutes/);
  sitePage = { status: 404, html: "nf" };
  record = (await (await callAt("/owner/event-tours/check", { id: record.id }, at(46))).json() as { record: EventTourRecord }).record;
  assert.equal(tourRebuildMessage(record.rebuild!, at(46)), "Removed from the website.");
  ok("unpublish rebuilds too and confirms the page has left the website");

  // No token: publish still works, says rebuilds are not set up, and never calls GitHub.
  const calls = github.length;
  const noTok = await callAt("/owner/event-tours/action", { action: "publish", id: record.id, expectedVersion: record.version }, at(50), {});
  record = (await noTok.json() as { record: EventTourRecord }).record;
  assert.deepEqual([record.status, record.rebuild?.request, record.rebuild?.attempts], ["published", "not_configured", 0]);
  const rb = await (await callAt("/owner/event-tours/rebuild", { id: record.id }, at(51), {})).json() as { ok: boolean; configured: boolean };
  assert.deepEqual([rb.ok, rb.configured], [false, false]);
  assert.equal(github.length, calls, "GitHub is never called without a token");
  // A page that was never published has nothing to rebuild.
  const draftOnly = await callAt("/owner/event-tours/action", { action: "create", fields: { ...GARTH_BROOKS_TEMPLATE, slug: "another-tour-page-2027" } }, at(52));
  const draftRecord = (await draftOnly.json() as { record: EventTourRecord }).record;
  assert.equal((await callAt("/owner/event-tours/rebuild", { id: draftRecord.id }, at(53))).status, 400);
  assert.equal(github.length, calls, "a draft can never trigger a website rebuild");
  // Owner only.
  assert.equal((await handleEventToursRoute(new Request("https://w.test/owner/event-tours/rebuild", { method: "POST", body: JSON.stringify({ id: record.id }) }), { ...env, ...withToken }, null, at(54), mockFetch)).status, 401);
  assert.ok(isEventToursPath("/owner/event-tours/check") && isEventToursPath("/owner/event-tours/rebuild"));
  assert.ok(writes.every((w) => /^(del:)?(etour:|etourimg:)/.test(w)), "still only etour:/etourimg: keys written");
  void siteFetches;
  ok("no token: clear state, no GitHub call; drafts never rebuild; owner only");

  // ── Source guards ───────────────────────────────────────────────────────
  const page = readFileSync("src/app/events/[slug]/page.tsx", "utf8");
  assert.match(page, /EVENTS_REQUEST_PAGES_ENABLED \? await find\(slug\) : null/);
  assert.ok(!/BESPOKE_PUBLIC_PAGES_ENABLED/.test(page), "tour pages follow the Events switch, not the Business Class one");
  assert.match(page, /published \? \{ index: true, follow: true \} : \{ index: false, follow: false \}/);
  assert.doesNotMatch(page + readFileSync("src/components/EventTourPageView.tsx", "utf8"), /QuoteCard|HeroSlideshow|"Event"/);
  const loader = readFileSync("src/lib/event-tours-public.ts", "utf8");
  assert.match(loader, /EVENT_TOUR_DRAFTS_ENABLED = EVENTS_REQUEST_PAGES_ENABLED && process\.env\.NEXT_PUBLIC_EVENT_TOUR_DRAFTS === "1"/);
  // The browser-safe module is bundled into the dashboard preview: no Node imports there. The
  // build-time loader (which reads the build's own list of published pages) is server only.
  assert.ok(!/node:/.test(loader), "the browser-safe tours module never imports Node modules");
  const buildLoader = readFileSync("src/lib/event-tours-build.ts", "utf8");
  assert.match(buildLoader, /export async function loadBuildTimeEventTours/);
  assert.match(buildLoader, /if \(!EVENTS_REQUEST_PAGES_ENABLED\) return \[\];/, "no tour pages at all while the Events switch is off");
  assert.match(buildLoader, /if \(EVENT_TOUR_DRAFTS_ENABLED\) \{/, "a draft renders only on preview builds");
  assert.match(page, /from "@\/lib\/event-tours-build"/);
  assert.ok(!/event-tours-build/.test(readFileSync("src/components/EventTourPageView.tsx", "utf8") + readFileSync("src/components/OwnerEventToursPanel.tsx", "utf8")), "client components never import the build loader");
  const sm = readFileSync("scripts/generate-sitemap.mjs", "utf8");
  assert.match(sm, /tours\/public/);
  assert.ok(!sm.includes("garth-brooks-ireland-2027"));
  // The Events hub follows the Events switch: off = the existing page with its instant quote tool
  // and existing meta description; on = personalised requests, no calculator, new meta description.
  const evPage = readFileSync("src/app/events/page.tsx", "utf8");
  assert.match(evPage, /const FORMS = EVENTS_REQUEST_PAGES_ENABLED;/);
  assert.match(evPage, /\{FORMS \? \([\s\S]+?data-events-request-hero[\s\S]+?\) : \([\s\S]+?<HeroSlideshow/, "request hero when on, the existing quote hero when off");
  assert.match(evPage, /EVENTS_HUB_SEO_DESCRIPTION = FORMS \? EVENTS_HUB_PERSONALISED_SEO_DESCRIPTION : EVENTS_HUB_INSTANT_SEO_DESCRIPTION/);
  assert.match(evPage, /const EVENTS_HUB_SEO_TITLE = EVENTS_HUB_INSTANT_SEO_TITLE;/, "SEO title unchanged either way");
  assert.match(evPage, /const EVENTS_HUB_H1 = EVENTS_HUB_INSTANT_H1;/, "H1 unchanged either way");
  assert.ok(!evPage.includes("garth-brooks-ireland-2027"), "no hard-coded link to a page that may not exist");
  assert.match(evPage, /tourLinks\.map\(/, "links only to tour pages that exist in this build");
  const desc = readFileSync("src/lib/belfast-events-content.ts", "utf8");
  assert.match(desc, /EVENTS_HUB_INSTANT_SEO_DESCRIPTION =\s+"Private transfers to and from big concerts, matches, marathons and festivals in Belfast and Dublin\. Fixed prices online, a pre-booked driver and a lift home afterwards\."/, "existing meta description kept for the existing page");
  assert.match(desc, /EVENTS_HUB_PERSONALISED_SEO_DESCRIPTION =\s+"[^"]*Request a personalised quote[^"]*"/);
  // Artwork: illustration, no likeness, non-affiliation notice kept; no claim of artist image rights.
  const view = readFileSync("src/components/EventTourPageView.tsx", "utf8");
  assert.match(view, /data-tour-disclaimer[\s\S]{0,200}not affiliated with, endorsed by or connected to \{tour\.artist\}/);
  assert.match(view, /The artwork is an illustration, not a photograph of the artist\./);
  assert.match(loader, /alt: "Illustration of a country performer/);
  const panel = readFileSync("src/components/OwnerEventToursPanel.tsx", "utf8");
  for (const src of [view, loader, panel]) assert.ok(!/image rights (have been |were )?(obtained|secured|cleared)|official (photo|photograph|partner)[^s]/i.test(src.replace(/implies? an official partnership/g, "")), "no claim of artist image rights or official status");
  // Publishing always needs the explicit second confirmation in the dashboard.
  assert.match(panel, /onClick=\{\(\) => setConfirming\("publish"\)\}/);
  assert.match(panel, /data-tour-confirm-yes/);
  assert.equal((panel.match(/act\("publish"\)|act\(confirming\)/g) ?? []).length, 1, "publish is only ever called from the confirmation step");
  const handlers = readFileSync("workers/addresses/src/event-tours-handlers.ts", "utf8");
  assert.equal((handlers.match(/type: "publish"|"publish" \|\| action === "unpublish"/g) ?? []).length, 1, "the Worker publishes only through the owner's action route");
  for (const f of ["src/app/page.tsx", "src/components/QuoteCard.tsx", "src/app/golf-transfers/page.tsx"]) {
    try { assert.ok(!readFileSync(f, "utf8").includes("EventTour")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  ok("source guards: draft gating, noindex, no calculator, no Event markup, homepage/Golf untouched");
  console.log("\nAll event tour checks passed.");
}

main().catch((e) => { console.error(e); process.exit(1); });
