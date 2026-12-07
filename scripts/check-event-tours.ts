/**
 * Artist / tour landing pages: model rules, Worker routes (mock KV), hero upload safety,
 * listing/SEO separation, and "a draft is never public".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GARTH_BROOKS_TEMPLATE,
  applyEventTourAction,
  createEventTour,
  publishBlockers,
  tourConcertCount,
  tourPerformanceAsEvent,
  tourVenueGroups,
  toEventTourPublic,
  toTourView,
  type EventTourRecord,
} from "../shared/event-tours";
import { handleEventToursRoute, isEventToursPath, sniffImageType, type EventToursEnv } from "../workers/addresses/src/event-tours-handlers";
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

  const rb = await (await call("/owner/event-tours/rebuild", { body: {} })).json() as { configured: boolean };
  assert.equal(rb.configured, false);
  ok("rebuild: clear message when no token configured");

  // ── Source guards ───────────────────────────────────────────────────────
  const page = readFileSync("src/app/events/[slug]/page.tsx", "utf8");
  assert.match(page, /BESPOKE_PUBLIC_PAGES_ENABLED \? await find\(slug\) : null/);
  assert.match(page, /published \? \{ index: true, follow: true \} : \{ index: false, follow: false \}/);
  assert.doesNotMatch(page + readFileSync("src/components/EventTourPageView.tsx", "utf8"), /QuoteCard|HeroSlideshow|"Event"/);
  const loader = readFileSync("src/lib/event-tours-public.ts", "utf8");
  assert.match(loader, /EVENT_TOUR_DRAFTS_ENABLED = BESPOKE_PUBLIC_PAGES_ENABLED && process\.env\.NEXT_PUBLIC_EVENT_TOUR_DRAFTS === "1"/);
  const sm = readFileSync("scripts/generate-sitemap.mjs", "utf8");
  assert.match(sm, /tours\/public/);
  assert.ok(!sm.includes("garth-brooks-ireland-2027"));
  const evPage = readFileSync("src/app/events/page.tsx", "utf8");
  assert.doesNotMatch(evPage, /HeroSlideshow|PopularEventPicker/);
  const desc = readFileSync("src/lib/belfast-events-content.ts", "utf8");
  assert.doesNotMatch(desc, /Fixed prices online/);
  for (const f of ["src/app/page.tsx", "src/components/QuoteCard.tsx", "src/app/golf-transfers/page.tsx"]) {
    try { assert.ok(!readFileSync(f, "utf8").includes("EventTour")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  ok("source guards: draft gating, noindex, no calculator, no Event markup, homepage/Golf untouched");
  console.log("\nAll event tour checks passed.");
}

main().catch((e) => { console.error(e); process.exit(1); });
