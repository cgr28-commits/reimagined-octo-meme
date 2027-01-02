/**
 * Belfast events hub + public request pages: model, Worker routes and page guards.
 * Run: npx tsx scripts/check-belfast-events.ts
 */
import { knownToTheServer } from "./lib/known-address";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BELFAST_EVENT_CATEGORIES,
  BELFAST_VENUES,
  applyBelfastEventAction,
  belfastEventSlug,
  createBelfastEvent,
  toBelfastEventPublic,
  validateBelfastEventInput,
  type BelfastEventRecord,
} from "../shared/belfast-events";
import { handleBelfastEventsRoute, isBelfastEventsPath } from "../workers/addresses/src/belfast-events-handlers";
import { handlePublicGetPricingConfig } from "../workers/addresses/src/owner-pricing-handlers";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + n * 86400000));

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Belfast Giants home game",
    category: "sport",
    venueId: "the-o2-belfast",
    date: day(10),
    startTime: "19:00",
    summary: "Ice hockey in the Titanic Quarter.",
    ownWordsConfirmed: true,
    sourceNote: "club newsletter",
    ownerNotes: "busy night",
    ...overrides,
  };
}

function created(overrides: Record<string, unknown> = {}): BelfastEventRecord {
  const r = createBelfastEvent(valid(overrides));
  assert.ok(r.ok, JSON.stringify(r));
  return r.record;
}

async function main(): Promise<void> {
  console.log("=== Model ===");
  assert.deepEqual([...BELFAST_EVENT_CATEGORIES], ["concert", "sport", "theatre", "comedy", "festival", "exhibition"]);
  // Belfast or Dublin venues (owner, 15 Nov 2026).
  for (const v of BELFAST_VENUES) {
    assert.match(v.area, /Belfast BT(?:[1-9]|1[0-7])\b|Dublin (?:[1-9]|1\d|2[0-4])\b/, `${v.name} is a Belfast or Dublin venue`);
  }
  const draft = created();
  assert.equal(draft.status, "draft", "new events are drafts");
  assert.equal(toBelfastEventPublic(draft), null, "drafts are never public");
  assert.equal(draft.id, belfastEventSlug("Belfast Giants home game", day(10)));
  assert.match(draft.id, /^[a-z0-9][a-z0-9-]{0,119}$/);
  // Belfast only.
  assert.ok(!validateBelfastEventInput(valid({ venueId: "nowhere" })).ok);
  const lisburn = validateBelfastEventInput(valid({ venueId: "other", venueName: "Lagan Valley LeisurePlex", venueArea: "Lisburn BT28 1LP" }));
  assert.ok(!lisburn.ok && /Belfast/.test(lisburn.errors.venueArea), "non-Belfast postcode refused");
  assert.ok(validateBelfastEventInput(valid({ venueId: "other", venueName: "Down Royal Racecourse", venueArea: "Down Royal Racecourse, Maze, Lisburn BT27 5RW" })).ok, "BT27 (Down Royal) accepted");
  assert.ok(!validateBelfastEventInput(valid({ venueId: "other", venueName: "Somewhere", venueArea: "Lisburn BT270 1AA" })).ok, "BT270 is not BT27");
  assert.ok(validateBelfastEventInput(valid({ venueId: "other", venueName: "Custom House Square", venueArea: "Belfast BT1 3ET" })).ok);
  assert.ok(validateBelfastEventInput(valid({ venueId: "other", venueName: "Fairview Park", venueArea: "Fairview, Dublin 3" })).ok, "Dublin postal district accepted");
  assert.ok(validateBelfastEventInput(valid({ venueId: "other", venueName: "RDS Arena", venueArea: "Ballsbridge, D04 AK83" })).ok, "Dublin Eircode accepted");
  assert.ok(!validateBelfastEventInput(valid({ venueId: "other", venueName: "Pearse Stadium", venueArea: "Salthill, Galway H91" })).ok, "other cities refused");
  assert.ok(validateBelfastEventInput(valid({ venueId: "aviva-stadium" })).ok, "listed Dublin venue accepted");
  const high = created({ highDemandPickupPercent: "30" });
  assert.equal(high.highDemandPickupPercent, 30);
  assert.equal(toBelfastEventPublic({ ...high, status: "published" })?.highDemandPickupPercent, 30);
  assert.equal(toBelfastEventPublic({ ...high, status: "cancelled" })?.highDemandPickupPercent, undefined);
  for (const value of [0, 101, -5, "lots", true, 30.5]) assert.ok(!validateBelfastEventInput(valid({ highDemandPickupPercent: value })).ok);
  const kept = applyBelfastEventAction(high, { type: "save", fields: valid() });
  assert.ok(kept.ok && kept.record.highDemandPickupPercent === 30, "older forms preserve the rate");
  const cleared = applyBelfastEventAction(high, { type: "save", fields: valid({ highDemandPickupPercent: "" }) });
  assert.ok(cleared.ok && cleared.record.highDemandPickupPercent === undefined, "owner can restore the standard rate");
  // Plain text only; https links only.
  assert.ok(!validateBelfastEventInput(valid({ summary: "<img src=x onerror=alert(1)>" })).ok);
  assert.ok(!validateBelfastEventInput(valid({ officialUrl: "http://example.com" })).ok);
  assert.ok(!validateBelfastEventInput(valid({ officialUrl: "javascript:alert(1)" })).ok);
  assert.ok(!validateBelfastEventInput(valid({ summary: "x".repeat(401) })).ok);
  // No image field exists anywhere in the model.
  const typeBlock = read("shared/belfast-events.ts").match(/export type BelfastEventRecord = \{([\s\S]*?)\n\};/)?.[1] ?? "";
  assert.ok(typeBlock.includes("summary"), "record type found");
  assert.ok(!/image|photo|picture|logo/i.test(typeBlock), "no image fields in the record");
  assert.ok(!Object.keys(created({ image: "https://x/y.jpg", imageUrl: "https://x/y.jpg" })).some((k) => /image/i.test(k)), "image input ignored");

  console.log("=== Approval gate ===");
  const notConfirmed = created({ ownWordsConfirmed: false });
  const refused = applyBelfastEventAction(notConfirmed, { type: "publish" });
  assert.ok(!refused.ok && /own words/.test(refused.error), "cannot publish without own-words confirmation");
  const pub = applyBelfastEventAction(draft, { type: "publish" });
  assert.ok(pub.ok);
  const published = pub.record;
  assert.equal(published.status, "published");
  assert.equal(published.version, draft.version + 1);
  const view = toBelfastEventPublic(published)!;
  assert.ok(view);
  for (const key of ["sourceNote", "ownerNotes", "version", "ownWordsConfirmed", "createdAt"]) {
    assert.ok(!(key in view), `public view hides ${key}`);
  }
  // Editing a published event needs a fresh confirmation; the id never changes.
  const edit = applyBelfastEventAction(published, { type: "save", fields: valid({ title: "Renamed", ownWordsConfirmed: false }) });
  assert.ok(!edit.ok);
  const edit2 = applyBelfastEventAction(published, { type: "save", fields: valid({ title: "Renamed" }) });
  assert.ok(edit2.ok && edit2.record.id === published.id && edit2.record.title === "Renamed");
  // Past events cannot be published and are not public.
  const past = { ...draft, date: day(-1) };
  assert.ok(!applyBelfastEventAction(past, { type: "publish" }).ok);
  assert.equal(toBelfastEventPublic({ ...published, date: day(-1) }), null);
  // Postponed / cancelled stay visible but are flagged.
  const pp = applyBelfastEventAction(published, { type: "postpone" });
  assert.ok(pp.ok && toBelfastEventPublic(pp.record)?.status === "postponed");
  const un = applyBelfastEventAction(published, { type: "unpublish" });
  assert.ok(un.ok && toBelfastEventPublic(un.record) === null);

  console.log("=== Worker routes ===");
  assert.ok(isBelfastEventsPath("/events/public"));
  assert.ok(isBelfastEventsPath("/owner/belfast-events"));
  assert.ok(isBelfastEventsPath("/owner/belfast-events/action"));
  assert.ok(!isBelfastEventsPath("/events/emerge-belfast-taxi"));
  const kv = new Map<string, string>();
  const store = {
    async get(key: string | string[], type?: string) {
      if (Array.isArray(key)) {
        return new Map(key.map(k => [k, kv.has(k) ? JSON.parse(kv.get(k)!) : null]));
      }
      const v = kv.get(key) ?? null;
      return v !== null && type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
    async list(opts: { prefix?: string }) {
      return { keys: [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
  const env = { TRACKING_STORE: store, OWNER_ACCESS_KEY: "owner-key-123", DRIVER_ACCESS_KEY: "driver-key-456", BESPOKE_QUOTES_ENABLED: "1" };
  const call = async (path: string, init: { method?: string; body?: unknown; owner?: string; env?: Record<string, unknown> } = {}) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.owner) headers["X-Owner-Key"] = init.owner;
    const res = await handleBelfastEventsRoute(
      new Request(`https://worker.example${path}`, { method: init.method ?? "GET", headers, ...(init.body ? { body: JSON.stringify(init.body) } : {}) }),
      { ...env, ...init.env } as never,
      "https://www.myairporttaxini.co.uk",
    );
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text, headers: res.headers };
  };
  const OWNER = "owner-key-123";
  // Public endpoint is off unless the switch is exactly "1".
  assert.equal((await call("/events/public", { env: { BESPOKE_QUOTES_ENABLED: undefined } })).status, 404);
  assert.equal((await call("/events/public", { env: { BESPOKE_QUOTES_ENABLED: "true" } })).status, 404);
  // Owner auth: header only.
  assert.equal((await call("/owner/belfast-events")).status, 401);
  assert.equal((await call("/owner/belfast-events?key=owner-key-123")).status, 400);
  // Create → draft, invisible publicly.
  const c1 = await call("/owner/belfast-events/action", { method: "POST", owner: OWNER, body: { action: "create", fields: valid() } });
  assert.equal(c1.status, 201, c1.text);
  const id = c1.json.record.id as string;
  const publicPickups = async () => (await (await handlePublicGetPricingConfig(env, null)).json() as
    { config: { eventVenuePickups?: unknown[] } }).config.eventVenuePickups ?? [];
  assert.equal((await publicPickups()).length, 0);
  assert.equal((await call("/events/public")).json.events.length, 0, "drafts not public");
  assert.equal((await call("/owner/belfast-events/action", { method: "POST", owner: OWNER, body: { action: "create", fields: valid() } })).status, 409, "no duplicate ids");
  // Stale version is refused.
  const stale = await call("/owner/belfast-events/action", { method: "POST", owner: OWNER, body: { action: "publish", id, expectedVersion: 99 } });
  assert.equal(stale.status, 409);
  const p1 = await call("/owner/belfast-events/action", { method: "POST", owner: OWNER, body: { action: "publish", id, expectedVersion: 1 } });
  assert.equal(p1.status, 200, p1.text);
  assert.equal((await publicPickups()).length, 1, "publishing makes the venue available for pricing");
  const pub1 = await call("/events/public");
  assert.equal(pub1.json.events.length, 1);
  assert.equal(pub1.headers.get("Cache-Control"), "public, max-age=300");
  assert.ok(!/club newsletter|busy night|ownWordsConfirmed|sourceNote/.test(pub1.text), "private fields never public");
  const ownerList = await call("/owner/belfast-events", { owner: OWNER });
  assert.match(ownerList.text, /club newsletter/, "owner sees private notes");
  // Cancelled stays listed with its status.
  await call("/owner/belfast-events/action", { method: "POST", owner: OWNER, body: { action: "cancel", id, expectedVersion: 2 } });
  assert.equal((await call("/events/public")).json.events[0].status, "cancelled");
  assert.equal((await publicPickups()).length, 0, "cancelling removes the calendar pickup rule");
  assert.ok(![...kv.keys()].some((k) => !k.startsWith("bevt:")), "only the bevt: KV prefix is used");

  // Reopening restores pickup pricing. Run the quote endpoint after checking event storage isolation.
  const reopened = await call("/owner/belfast-events/action", { method: "POST", owner: OWNER, body: { action: "publish", id, expectedVersion: 3 } });
  assert.equal(reopened.status, 200);
  await saveOwnerPricingSettings(store, { ...defaultOwnerPricingSettings(), specialDateFares: [] });
  const fare = async (address: string) => {
    await knownToTheServer(address, "The O2 Belfast, Belfast"); // A route from the browser is only priced once the server knows both addresses (#1451).
    const response = await handleQuoteCalculateRequest(new Request("https://worker.example/quote/calculate", {
      method: "POST", body: JSON.stringify({ pickupAddress: address, dropoffAddress: "Dublin Airport",
        vehicleType: "Standard Saloon (1–4 passengers)", passengers: 4, suitcases: 0, returnJourney: false,
        outboundDate: day(10), outboundTime: "20:00", routeMetrics: { distanceKm: 160, durationMinutes: 105 } }),
    }), null, env);
    const result = await response.json() as { amount: number; airportFixedCostsGbp: number; nightWeekendSurchargeLabel: string };
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const arenaFare = await fare("The O2 Belfast, Titanic Quarter, Belfast BT3");
  const hotelFare = await fare("Hotel beside The O2 Belfast, Titanic Quarter, Belfast BT3");
  assert.match(arenaFare.nightWeekendSurchargeLabel, /venue pickup 25% surcharge/);
  assert.ok(arenaFare.amount > hotelFare.amount);
  assert.equal(arenaFare.airportFixedCostsGbp, hotelFare.airportFixedCostsGbp);
  const missingReturnTime = await handleQuoteCalculateRequest(new Request("https://worker.example/quote/calculate", {
    method: "POST", body: JSON.stringify({ pickupAddress: "Dublin Airport", dropoffAddress: "The O2 Belfast, Belfast",
      vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 0, returnJourney: true,
      outboundDate: day(9), outboundTime: "12:00", returnDate: day(10), routeMetrics: { distanceKm: 160, durationMinutes: 105 } }),
  }), null, env);
  assert.equal(missingReturnTime.status, 422);
  assert.equal((await missingReturnTime.json() as { reason: string }).reason, "event_pickup_schedule_required");

  console.log("=== Events page on; request forms stay off until approved ===");
  const flag = read("src/lib/bespoke-public.ts");
  assert.match(flag, /BESPOKE_PUBLIC_PAGES_ENABLED = process\.env\.NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES === "1"/);
  // Owner approved the Events page on its own (15 Nov 2026).
  assert.match(flag, /EVENTS_HUB_PUBLIC_ENABLED = true/);
  assert.match(read("src/app/events/page.tsx"), /if \(!EVENTS_HUB_PUBLIC_ENABLED\) notFound\(\);/, "events page has its own switch");
  // Concerts & Events and Business Class have SEPARATE switches (owner, 8 Dec 2026): switching
  // one on never switches the other's request page on.
  const eventsFlag = read("src/lib/events-public.ts");
  assert.match(eventsFlag, /EVENTS_REQUEST_PAGES_ENABLED = process\.env\.NEXT_PUBLIC_EVENTS_REQUEST_PAGES === "1"/);
  assert.ok(!/BESPOKE_PUBLIC_PAGES_ENABLED\s*[=&|?]/.test(eventsFlag.replace(/\/\*[\s\S]*?\*\//g, "")), "the Events switch does not depend on the Business Class switch");
  for (const [page, switchName] of [
    ["src/app/events/transfer-request/page.tsx", "EVENTS_REQUEST_PAGES_ENABLED"],
    ["src/app/business-class-request/page.tsx", "BESPOKE_PUBLIC_PAGES_ENABLED"],
  ] as const) {
    const src = read(page);
    assert.match(src, new RegExp(`if \\(!${switchName}\\) notFound\\(\\);`), `${page} 404s while its own switch is off`);
    assert.match(src, /robots: \{ index: false/, `${page} noindex while off`);
  }
  assert.ok(!/BESPOKE_PUBLIC_PAGES_ENABLED/.test(read("src/app/events/transfer-request/page.tsx")), "the event request page ignores the Business Class switch");
  assert.ok(!/EVENTS_REQUEST_PAGES_ENABLED/.test(read("src/app/business-class-request/page.tsx")), "the Business Class request page ignores the Events switch");
  // With the forms off, the events page never links to them.
  const hub = read("src/app/events/page.tsx") + read("src/components/BelfastEventsList.tsx");
  assert.match(hub, /FORMS \? \(/, "request links only when the forms are on");
  const sitemap = read("scripts/generate-sitemap.mjs");
  assert.match(sitemap, /\{ path: "\/events\/", source/, "events page in the sitemap");
  assert.match(sitemap, /\.\.\.\(EVENTS_REQUEST_PAGES_ENABLED\s*\?\s*\[\s*\{ path: "\/events\/transfer-request\/"/, "event request page listed only with the Events switch");
  assert.match(sitemap, /\.\.\.\(BESPOKE_PUBLIC_PAGES_ENABLED\s*\?\s*\[\s*\{ path: "\/business-class-request\/"/, "Business Class request page listed only with its own switch");
  const previewBuild = read("scripts/build-bespoke-preview-site.mjs");
  assert.match(previewBuild, /NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES: "1"/, "only the preview build enables the Business Class request page");
  assert.match(previewBuild, /NEXT_PUBLIC_EVENTS_REQUEST_PAGES: "1"/, "only the preview build enables the Events request pages");
  for (const wf of ["deploy-pages.yml", "site-watchdog.yml"]) {
    let text = "";
    try {
      text = read(`.github/workflows/${wf}`);
    } catch {
      continue;
    }
    // Business Class and the draft-tour preview never go live from a workflow.
    assert.ok(!/NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES|NEXT_PUBLIC_EVENT_TOUR_DRAFTS/.test(text), `${wf} never enables Business Class pages or draft tour pages`);
    // Concerts & Events was switched on by the owner on 8 Dec 2026, in the live Pages build only.
    if (wf === "deploy-pages.yml") assert.match(text, /export NEXT_PUBLIC_EVENTS_REQUEST_PAGES="1"/, "the live site build has the Events switch on");
    else assert.ok(!/NEXT_PUBLIC_EVENTS_REQUEST_PAGES/.test(text), `${wf} does not set the Events switch`);
  }
  assert.ok(!/NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES|NEXT_PUBLIC_EVENTS_REQUEST_PAGES/.test(read("src/components/Header.tsx") + read("src/components/Footer.tsx")), "no nav links added");
  // The Worker's own Events switch: off on the live Worker until the owner activates Events.
  assert.match(read("workers/addresses/wrangler.toml"), /^EVENT_REQUESTS_ENABLED = "1"$/m, "the live Worker accepts new Events requests (owner go-live, 8 Dec 2026; rollback: set to \"0\")");

  console.log("=== Copy, capacity and SEO guards ===");
  const pageCopy = [
    "src/lib/belfast-events-content.ts",
    "src/app/events/page.tsx",
    "src/app/events/transfer-request/page.tsx",
    "src/app/business-class-request/page.tsx",
    "src/components/BespokeRequestForm.tsx",
    "src/components/BelfastEventsList.tsx",
    "src/components/PopularEventPicker.tsx",
  ]
    .map(read)
    .join("\n");
  assert.ok(!/guarantee/i.test(pageCopy), "never promise a vehicle");
  assert.ok(!/minibus|coach|16[- ]seater|people carrier|limousine|stretch/i.test(pageCopy), "no vehicles we do not run");
  assert.match(pageCopy, /8-seater[\s\S]{0,40}subject to availability/i, "8-seater always subject to availability");
  assert.match(read("src/lib/bespoke-public.ts"), /EVENT_REQUEST_MAX_PASSENGERS = MINIBUS_MAX_PASSENGERS/);
  const form = read("src/components/BespokeRequestForm.tsx");
  assert.match(form, /BUSINESS_CLASS_MAX_PASSENGERS : EVENT_REQUEST_MAX_PASSENGERS/, "Business Class form capped by the shared 3-passenger limit");
  assert.match(form, /\/bespoke-quotes\/request|submitBespokeRequest/, "uses the existing bespoke backend");
  assert.match(form, /website/, "honeypot present");
  assert.match(form, /BESPOKE_TURNSTILE_ACTION/);
  assert.equal(read("src/lib/bespoke-public.ts").match(/BESPOKE_TURNSTILE_ACTION = "([^"]+)"/)?.[1], "bespoke_quote_request", "Turnstile action matches the Worker");
  assert.ok(!/"@type":\s*"Event"|@type": "Event"/.test(read("src/app/events/page.tsx")), "no Event rich-result markup pointing at our service");
  const popular = read("src/components/PopularEventPicker.tsx");
  assert.match(popular, /data-popular-event-pick/, "popular events use airport-style quick-pick boxes");
  assert.match(popular, /resolveEventVenuePlace|prefillEventQuote/, "popular events fill the shared Events quote tool");
  assert.ok(!/type="radio"/.test(popular), "popular events are not radio choices");
  const fooRedirect = read("src/app/events/foo-fighters-croke-park-taxi/page.tsx");
  assert.match(fooRedirect, /FooFightersEventsRedirect|EVENTS_HUB_PATH/, "old Foo Fighters page sends people to Events");
  assert.ok(!/HeroSlideshow|QuoteCard/.test(fooRedirect), "old Foo Fighters page is not a separate quote tool");
  assert.ok(!/FOO_FIGHTERS_TRANSFER_PATH/.test(read("src/components/BelfastEventsList.tsx")), "event list uses the shared quote button");
  // Address suggestions and Design 3 date/time: reused, never forked.
  assert.match(form, /import AddressInput from "@\/components\/AddressInput"/, "reuses the booking form's address box");
  assert.match(form, /import D3TimePicker from "@\/components\/D3TimePicker"/, "reuses the Design 3 time selector");
  assert.match(form, /useMobileDesign3\(\)/, "Design 3 pickers only where Design 3 is active");
  assert.match(form, /pickupPlaceId: placeIds\.pickup/, "chosen Google place id is sent");
  assert.match(form, /destinationPlaceId: placeIds\.destination/);
  assert.ok(!/requireSuggestion/.test(form), "typed addresses still allowed when suggestions are unavailable");
  const css = read("src/app/globals.css").replace(/\r\n/g, "\n");
  const blockStart = css.indexOf("Event / Business Class request forms");
  // Our block is one "@layer base { … }" ending at the first closing brace in column 0.
  const block = css.slice(blockStart, css.indexOf("\n}\n", blockStart) + 2);
  assert.ok(block.length > 100, "form styles present");
  for (const line of block.split("\n").filter((l) => /\{/.test(l) && !/^\s*@/.test(l))) {
    assert.match(line, /data-bespoke-request-form/, `form styles are scoped to the request forms: ${line.trim().slice(0, 60)}`);
  }
  const scheduleFields = read("src/components/QuoteScheduleFields.tsx");
  assert.match(scheduleFields, /id="date"[\s\S]*?type="date"[\s\S]*?onTripDateChange/, "the outbound date remains editable");
  assert.match(scheduleFields, /id="returnDate"[\s\S]*?type="date"[\s\S]*?onReturnDateChange/, "the return date remains editable");
  assert.ok(!/High demand at/.test(scheduleFields), "quote schedule fields do not show a high-demand banner");
  assert.ok(!/trip-date-demand|return-date-demand/.test(scheduleFields), "high-demand banner ids stay out of the quote tool");
  // Schedule dates stay editable; the airport calculator, map and time picker stay independent.
  const { execFileSync } = await import("node:child_process");
  let changed = "";
  try {
    const base = execFileSync("git", ["merge-base", "HEAD", "origin/main"], { cwd: root, encoding: "utf8" }).trim();
    const pricingAndInputFiles = [
      "src/components/AddressInput.tsx",
      "src/components/D3TimePicker.tsx",
      "src/lib/google-maps.ts",
      "src/lib/addresses-api.ts",
      "src/lib/quote.ts",
      "workers/addresses/src/main-quote-pricing.ts",
    ];
    changed = execFileSync("git", ["diff", "--name-only", base, "--", ...pricingAndInputFiles], { cwd: root, encoding: "utf8" }).trim();
    // Owner-approved exception (9 Dec 2026): D3TimePicker may differ from main ONLY if it is byte-for-byte
    // this approved version (adds optional headingText / confirmLabelText, defaults unchanged). Any other
    // edit to the picker, however small, changes the hash and fails this check again.
    const APPROVED_D3_TIME_PICKER_SHA256 = "ab513500da9fb12911dc01e1facb7c73b85bfa705ad9fe54a0a4430c79a46c72";
    const pickerHash = createHash("sha256").update(readFileSync(join(root, "src/components/D3TimePicker.tsx"))).digest("hex");
    if (pickerHash === APPROVED_D3_TIME_PICKER_SHA256) {
      changed = changed.split("\n").filter((f) => f !== "src/components/D3TimePicker.tsx").join("\n").trim();
    }
  } catch {
    changed = ""; // no git / no origin/main (e.g. shallow CI checkout): skip
  }
  assert.equal(changed, "", "airport calculator and shared address/time components are unchanged since branching from main");
  // Airport instant quote and automatic Business Class untouched by this feature.
  for (const file of ["src/components/QuoteCard.tsx", "shared/executive-vehicle.ts", "shared/business-class-minimum.ts", "workers/addresses/src/main-quote-pricing.ts"]) {
    assert.ok(!/belfast-events|bespoke-public|BespokeRequestForm/.test(read(file)), `${file} unchanged by events feature`);
  }

  console.log("\nAll Belfast events checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
