/**
 * Event listing → tour page link (owner request, 9 Dec 2026) and the Harry Styles Croke Park dates.
 * Everything runs in memory: no emails, payments or enquiries are sent.
 * Run: npx tsx scripts/check-event-tour-link.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyBelfastEventAction, createBelfastEvent, toBelfastEventPublic, type BelfastEventRecord } from "../shared/belfast-events";
import { validateBespokeQuoteRequest } from "../shared/bespoke-quote";
import { eventJourneysOf } from "../shared/event-journeys";
import { handleBelfastEventsRoute } from "../workers/addresses/src/belfast-events-handlers";
import { nextDay } from "../src/components/EventRequestForm";
import { eventTourLinkPath, eventVenueDisplay } from "../src/components/BelfastEventsList";

const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const now = new Date("2026-12-09T22:00:00Z");
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now.getTime() + n * 86400000));

function listing(over: Record<string, unknown> = {}) {
  return { title: "Harry Styles", category: "concert", venueId: "croke-park", date: "2027-08-21", summary: "Harry Styles live at Croke Park.", ownWordsConfirmed: true, ...over };
}

async function main() {
  // ---- Model: link is separate from officialUrl, validated, and has its own action ----
  const created = createBelfastEvent(listing({ officialUrl: "https://example.com/official" }), now);
  assert.ok(created.ok, JSON.stringify(created));
  if (!created.ok) return;
  const rec: BelfastEventRecord = { ...created.record, status: "published" };
  const linked = applyBelfastEventAction(rec, { type: "tour-page", tourPageId: "harry-styles-dublin-2027" }, now);
  assert.ok(linked.ok);
  if (!linked.ok) return;
  assert.equal(linked.record.tourPageId, "harry-styles-dublin-2027");
  assert.equal(linked.record.officialUrl, "https://example.com/official", "official link is preserved separately");
  assert.equal(linked.record.status, "published");
  assert.equal(linked.record.summary, rec.summary);
  assert.equal(linked.record.version, rec.version + 1);
  // Needs no own-words confirmation even when the stored flag is false.
  const noConfirm = applyBelfastEventAction({ ...linked.record, ownWordsConfirmed: false }, { type: "tour-page", tourPageId: "another-tour-page" }, now);
  assert.ok(noConfirm.ok, "linking does not require own-words confirmation");
  // Bad ids rejected; empty clears.
  assert.equal(applyBelfastEventAction(rec, { type: "tour-page", tourPageId: "../x" }, now).ok, false);
  const cleared = applyBelfastEventAction(linked.record, { type: "tour-page", tourPageId: "" }, now);
  assert.ok(cleared.ok && cleared.record.tourPageId === undefined);
  // A normal save never changes the link.
  const saved = applyBelfastEventAction(linked.record, { type: "save", fields: { ...listing({ summary: "Edited summary text." }), tourPageId: "other-page-id" } }, now);
  assert.ok(saved.ok && saved.record.tourPageId === "harry-styles-dublin-2027");
  // Automation-managed listing is not handed over to the owner by linking.
  const auto = { ...rec, managedBy: "automation" as const, automation: { sourceKey: "k", officialUrls: [], lastVerifiedAt: now.toISOString(), lastRunId: "r" } };
  const autoLinked = applyBelfastEventAction(auto, { type: "tour-page", tourPageId: "harry-styles-dublin-2027" }, now);
  assert.ok(autoLinked.ok && !autoLinked.record.automation?.ownerEdited);

  // ---- Public projection: only for published tour pages ----
  const withLink = linked.record;
  assert.equal(toBelfastEventPublic(withLink, now)?.tourPageId, undefined, "no tour set supplied → no link");
  assert.equal(toBelfastEventPublic(withLink, now, new Set())?.tourPageId, undefined, "unpublished tour → no link");
  assert.equal(toBelfastEventPublic(withLink, now, new Set(["something-else"]))?.tourPageId, undefined);
  assert.equal(toBelfastEventPublic(withLink, now, new Set(["harry-styles-dublin-2027"]))?.tourPageId, "harry-styles-dublin-2027");
  assert.equal(toBelfastEventPublic(withLink, now, new Set(["harry-styles-dublin-2027"]))?.officialUrl, "https://example.com/official");

  // ---- Static page: needs the page in THIS build as well ----
  assert.equal(eventTourLinkPath({ tourPageId: "harry-styles-dublin-2027" }, {}), null);
  assert.equal(eventTourLinkPath({ tourPageId: "harry-styles-dublin-2027" }, undefined), null);
  assert.equal(eventTourLinkPath({ tourPageId: "toString" }, {}), null, "no prototype keys");
  assert.equal(eventTourLinkPath({}, { a: "/events/a/" }), null);
  assert.equal(eventTourLinkPath({ tourPageId: "harry-styles-dublin-2027" }, { "harry-styles-dublin-2027": "/events/harry-styles-dublin-2027/" }), "/events/harry-styles-dublin-2027/");
  const page = read("src/app/events/page.tsx");
  assert.ok(/filter\(\(t\) => t\.published\)/.test(page), "events page only maps published tour pages");
  const list = read("src/components/BelfastEventsList.tsx");
  assert.ok(list.includes("View concert transfer details"));
  assert.ok(!list.includes("Request a Quote\n"), "old long link wording is gone");
  assert.ok(page.includes('FORMS ? "Upcoming events"'), "events hub heading no longer says Belfast");
  assert.equal(eventVenueDisplay({ title: "Harry Styles", venueName: "Croke Park", venueArea: "Jones' Road, Dublin 3" }, true), "Croke Park, Dublin");
  assert.equal(eventVenueDisplay({ title: "Garth Brooks", venueName: "Croke Park", venueArea: "Jones' Road, Dublin 3" }, true), "Croke Park", "other cards unchanged");
  assert.equal(eventVenueDisplay({ title: "Harry Styles", venueName: "Croke Park", venueArea: "Jones' Road, Dublin 3" }, false), "Croke Park, Dublin");
  assert.ok(list.includes("Request a Personalised Quote") && list.includes("Official info"), "quote and official links kept");

  // ---- Worker: end to end with an in-memory KV ----
  const kv = new Map<string, string>();
  const store = {
    async get(key: string | string[], type?: string) {
      if (Array.isArray(key)) return new Map(key.map((k) => [k, kv.has(k) ? JSON.parse(kv.get(k)!) : null]));
      const v = kv.get(key) ?? null; return v !== null && type === "json" ? JSON.parse(v) : v; },
    async put(key: string, value: string) { kv.set(key, value); },
    async list(opts: { prefix?: string }) { return { keys: [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((name) => ({ name })), list_complete: true }; },
  } as unknown as KVNamespace;
  const env = { TRACKING_STORE: store, OWNER_ACCESS_KEY: "owner-key-123", DRIVER_ACCESS_KEY: "d", BESPOKE_QUOTES_ENABLED: "1" };
  const call = async (path: string, body?: unknown, owner = false) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (owner) headers["X-Owner-Key"] = "owner-key-123";
    const res = await handleBelfastEventsRoute(new Request(`https://worker.example${path}`, { method: body ? "POST" : "GET", headers, ...(body ? { body: JSON.stringify(body) } : {}) }), env as never, "https://www.myairporttaxini.co.uk");
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const future = day(40);
  const c = await call("/owner/belfast-events/action", { action: "create", fields: listing({ date: future }) }, true);
  assert.equal(c.status, 201);
  const id = c.json.record.id as string;
  let v = c.json.record.version as number;
  const pub = await call("/owner/belfast-events/action", { action: "publish", id, expectedVersion: v }, true);
  assert.equal(pub.status, 200);
  v = pub.json.record.version;
  // Linking to a tour page that does not exist is refused.
  assert.equal((await call("/owner/belfast-events/action", { action: "tour-page", id, expectedVersion: v, tourPageId: "harry-styles-dublin-2027" }, true)).status, 400);
  // Draft tour in KV: link can be saved but is NOT public.
  const tourBase = { schemaVersion: 1, id: "harry-styles-dublin-2027", artist: "Harry Styles", tourName: "Harry Styles Dublin 2027", seo: { title: "t", description: "d", h1: "h", intro: "i" }, venues: [], performances: [], faqs: [] };
  kv.set("etour:harry-styles-dublin-2027", JSON.stringify({ ...tourBase, status: "draft" }));
  const l = await call("/owner/belfast-events/action", { action: "tour-page", id, expectedVersion: v, tourPageId: "harry-styles-dublin-2027" }, true);
  assert.equal(l.status, 200, JSON.stringify(l.json));
  v = l.json.record.version;
  assert.equal(l.json.record.tourPageId, "harry-styles-dublin-2027");
  let publicList = (await call("/events/public")).json as { events: Array<{ id: string; tourPageId?: string }> };
  assert.equal(publicList.events.find((e) => e.id === id)?.tourPageId, undefined, "draft tour page → no public link");
  assert.ok(!JSON.stringify(publicList).includes("harry-styles-dublin-2027"), "draft tour id never leaks publicly");
  // Publish the tour → link appears; unpublish → disappears again.
  kv.set("etour:harry-styles-dublin-2027", JSON.stringify({ ...tourBase, status: "published" }));
  publicList = (await call("/events/public")).json;
  assert.equal(publicList.events.find((e) => e.id === id)?.tourPageId, "harry-styles-dublin-2027");
  kv.set("etour:harry-styles-dublin-2027", JSON.stringify({ ...tourBase, status: "draft", unpublishedAt: now.toISOString() }));
  publicList = (await call("/events/public")).json;
  assert.equal(publicList.events.find((e) => e.id === id)?.tourPageId, undefined);
  // Owner auth is still required for the action.
  assert.equal((await call("/owner/belfast-events/action", { action: "tour-page", id, expectedVersion: v, tourPageId: "" })).status, 401);

  // ---- Harry Styles: three Croke Park dates ----
  const snapshot = JSON.parse(read("src/data/belfast-events-snapshot.json")) as { events: Array<Record<string, unknown>> };
  const harry = snapshot.events.filter((e) => String(e.id).startsWith("harry-styles-2027-")).map((e) => ({ id: e.id, date: e.date, venue: e.venueName }));
  assert.deepEqual(harry.map((h) => h.date), ["2027-08-18", "2027-08-20", "2027-08-21"]);
  assert.ok(harry.every((h) => h.venue === "Croke Park"));
  const weekday = (d: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
  assert.deepEqual(harry.map((h) => weekday(String(h.date))), ["Wednesday", "Friday", "Saturday"]);

  // ---- Saturday 21 Aug 2027, return collected 00:45 Sunday 22 Aug: concert date stays Saturday ----
  assert.equal(nextDay("2027-08-21"), "2027-08-22");
  assert.equal(weekday(nextDay("2027-08-21")), "Sunday");
  const CROKE = "Croke Park, Jones' Rd, Drumcondra, Dublin 3, Ireland";
  const HOME = "Europa Hotel, Great Victoria St, Belfast BT2 7AP, UK";
  for (const eventDate of ["2027-08-18", "2027-08-20", "2027-08-21"]) {
    const r = validateBespokeQuoteRequest({
      category: "event", customerName: "Jane Doe", customerEmail: "jane.doe@example.com", customerPhone: "07700 900123",
      pickupAddress: HOME, pickupKind: "hotel", destinationAddress: CROKE, date: eventDate, time: "14:00",
      returnJourney: true, returnDate: nextDay(eventDate), returnTime: "00:45", returnPickupAddress: CROKE, returnDestinationAddress: HOME, returnDestinationKind: "hotel",
      serviceLegs: ["to_event", "from_event"], passengers: 2, eventTitle: "Harry Styles", eventDate, eventVenue: "Croke Park",
      termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-12",
    }, now);
    assert.ok(r.ok, `${eventDate}: ${JSON.stringify(r.ok ? {} : r.errors)}`);
    if (!r.ok) continue;
    assert.equal(r.value.event?.date, eventDate, "concert date is the chosen show date");
    const legs = eventJourneysOf(r.value as never);
    assert.equal(legs[1].date, nextDay(eventDate));
    assert.equal(legs[1].time, "00:45");
  }
  const sat = validateBespokeQuoteRequest({
    category: "event", customerName: "Jane Doe", customerEmail: "jane.doe@example.com", customerPhone: "07700 900123",
    pickupAddress: HOME, pickupKind: "hotel", destinationAddress: CROKE, date: "2027-08-21", time: "14:00",
    returnJourney: true, returnDate: "2027-08-22", returnTime: "00:45", returnPickupAddress: CROKE, returnDestinationAddress: HOME, returnDestinationKind: "hotel",
    serviceLegs: ["to_event", "from_event"], passengers: 2, eventTitle: "Harry Styles", eventDate: "2027-08-21", eventVenue: "Croke Park",
    termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-12",
  }, now);
  assert.ok(sat.ok);
  if (sat.ok) assert.equal(weekday(sat.value.event!.date), "Saturday");

  console.log("All event tour link checks passed.");
}

main().catch((e) => { console.error(e); process.exit(1); });
