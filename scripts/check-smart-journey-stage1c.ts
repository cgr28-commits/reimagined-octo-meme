/**
 * Smart Journey Stage 1c: owner dashboard safety checks.
 * Isolated: in-memory storage, stand-in routes, every outside network call refused.
 *
 * Run: npx tsx scripts/check-smart-journey-stage1c.ts
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { buildSmartJourneyDiary, type SjCommitment } from "../shared/smart-journey-diary";
import { DEFAULT_SMART_JOURNEY_SETTINGS } from "../shared/smart-journey-core";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

const roads: SjRouteProvider = async (a, b) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
};

const data = new Map<string, string>();
const kv = {
  async get(key: string, type?: string) {
    const v = data.get(key);
    return v == null ? null : type === "json" ? JSON.parse(v) : v;
  },
  async put(key: string, value: string) {
    data.set(key, value);
  },
  async delete(key: string) {
    data.delete(key);
  },
  async list() {
    return { keys: [], list_complete: true };
  },
} as unknown as KVNamespace;

const OWNER_KEY = "isolated-owner-key-for-stage-1c-tests";
const env = { OWNER_ACCESS_KEY: OWNER_KEY, TRACKING_STORE: kv } as never;
let sketchFetch: typeof fetch = (async () => {
  throw new Error("offline");
}) as typeof fetch;
const deps = { routes: roads, now: () => new Date("2026-12-14T09:00:00Z"), newId: (() => { let i = 0; return () => `id${++i}`; })(), fetchImpl: ((...a: Parameters<typeof fetch>) => sketchFetch(...a)) as typeof fetch };

async function call(method: string, path: string, body?: unknown, key: string | null = OWNER_KEY) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key !== null) headers["X-Owner-Key"] = key;
  const r = await handleOwnerSmartJourney(new Request(`https://worker.invalid${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, deps);
  return r as { status: number; body: Record<string, any> };
}

const read = (f: string) => readFileSync(f, "utf8");

async function main() {
  // ── Off by default; the switch is owner-only and changes nothing else ──────────────────────
  {
    const first = await call("GET", "/owner/smart-journey/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.activated, false, "Smart Journey starts switched off");
    assert.equal((await call("POST", "/owner/smart-journey/settings", { activated: true }, null)).status, 401, "no key, no switch");
    assert.equal((await call("POST", "/owner/smart-journey/settings", { activated: true }, "wrong")).status, 401, "wrong key, no switch");
    const on = await call("POST", "/owner/smart-journey/settings", { activated: true });
    assert.equal(on.body.activated, true);
    assert.deepEqual(on.body.settings, DEFAULT_SMART_JOURNEY_SETTINGS, "switching on does not change any setting");
    const tuned = await call("POST", "/owner/smart-journey/settings", { settings: { safetyMarginMinutes: 40 } });
    assert.equal(tuned.body.activated, true, "saving settings keeps the switch as it is");
    assert.equal(tuned.body.settings.safetyMarginMinutes, 40);
    const off = await call("POST", "/owner/smart-journey/settings", { activated: false });
    assert.equal(off.body.activated, false);
    assert.equal(off.body.settings.safetyMarginMinutes, 40, "switching off keeps the owner's settings");
    assert.deepEqual([...data.keys()].sort(), ["smart-journey:settings:v1"], "the switch is stored only under the smart-journey: settings key");
    ok("off by default; the owner-only switch changes nothing else and is kept apart from every other setting");
  }

  // ── Dashboard hidden in production builds ─────────────────────────────────────────────────
  {
    assert.match(read("src/lib/smart-journey-api.ts"), /SMART_JOURNEY_DASHBOARD_ENABLED = process\.env\.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1"/);
    for (const f of ["src/components/OwnerDashboardToolSwitcher.tsx", "src/components/owner-mobile/OwnerMobileApp.tsx", "src/app/driver/DriverPageClient.tsx"]) {
      const src = read(f);
      for (const m of src.matchAll(/"smart-journey"/g)) {
        const around = src.slice(Math.max(0, (m.index ?? 0) - 400), (m.index ?? 0) + 40);
        if (/\| "smart-journey"/.test(around.slice(-60))) continue; // the type union
        assert.ok(/process\.env\.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1"/.test(around), `${f}: the Smart Journey entry is behind the build flag, read inline`);
      }
    }
    for (const wf of readdirSync(".github/workflows")) {
      const src = read(`.github/workflows/${wf}`);
      if (/NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD/.test(src)) {
        // Owner approval 13 Dec 2026: the live build includes the owner-only dashboard entry.
        assert.ok(/smart-journey-stage1c-review|^deploy-pages\.yml$/.test(wf), `${wf} must not switch the dashboard on (only the live Pages build, by owner approval, and the isolated review)`);
      }
    }
    // The panel is loaded only behind the inline flag, so production builds leave it (and the API client) out.
    const driver = read("src/app/driver/DriverPageClient.tsx");
    assert.match(driver, /process\.env\.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1"\s*\?\s*dynamic\(\(\) => import\("@\/components\/OwnerSmartJourneyPanel"\)/);
    const { execSync } = await import("node:child_process");
    const importers = execSync("grep -rlE \"from \\\"@/(components/OwnerSmartJourneyPanel|lib/smart-journey-api)\\\"\" src || true", { encoding: "utf8" }).split("\n").filter(Boolean).sort();
    assert.deepEqual(importers, ["src/components/OwnerSmartJourneyPanel.tsx"], "nothing imports the panel or its API client statically");
    assert.match(read("next.config.ts"), /NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD: process\.env\.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1" \? "1" : ""/, "the flag is always baked into the build, so production drops the panel");
    ok("the dashboard entry only exists in builds with NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD=1 (read inline, panel loaded only then); only the approved live Pages build sets it");
  }

  // ── Road-route sketch: owner-only, read-only, honest about estimates ──────────────────────
  {
    const q = "/owner/smart-journey/route?from=54.66598,-5.97026&to=54.3503,-6.6528";
    assert.equal((await call("GET", q, undefined, null)).status, 401, "no key, no sketch");
    sketchFetch = (async () =>
      new Response(JSON.stringify({ code: "Ok", routes: [{ geometry: { coordinates: Array.from({ length: 400 }, (_, i) => [-5.97 - i * 0.0017, 54.66 - i * 0.0008]) } }] }), {
        status: 200,
      })) as typeof fetch;
    const road = await call("GET", q);
    assert.equal(road.status, 200);
    assert.equal(road.body.source, "road");
    assert.ok(road.body.points.length <= 121 && road.body.points.length >= 2, "simplified to a small sketch");
    sketchFetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const est = await call("GET", q);
    assert.equal(est.body.source, "straight_line_estimate", "labelled as an estimate when no road route is available");
    assert.equal(est.body.points.length, 2);
    assert.equal((await call("GET", "/owner/smart-journey/route?from=1,2&to=3,4")).status, 400, "only places in Ireland and Great Britain");
    const keys = [...data.keys()];
    assert.deepEqual(keys, ["smart-journey:settings:v1"], "drawing a sketch stores nothing");
    ok("road-route sketch: owner-only, stores nothing, real road shape or a labelled straight-line estimate");
  }

  // ── Every empty drive says which gap it belongs to, and overrides work before planned drives ──
  {
    const HOME = { lat: 54.66598, lng: -5.97026 };
    const place = (label: string, lat: number, lng: number) => ({ label, point: { lat, lng }, area: "NI" as const });
    const COLERAINE = place("Coleraine", 55.1325, -6.6646);
    const BELFAST = place("Belfast", 54.5973, -5.9301);
    const LDY = place("City of Derry Airport", 54.9981, -7.3214);
    const commitments: SjCommitment[] = [
      { id: "school", kind: "school_run", status: "confirmed", date: "2026-12-16", time: "07:45", from: BELFAST, to: COLERAINE },
      { id: "planned", kind: "planned_empty", status: "confirmed", date: "2026-12-17", time: "10:00", from: { label: "Home", point: HOME, area: "NI" }, to: LDY },
    ];
    const build = (choices = {}) => buildSmartJourneyDiary({ commitments, base: HOME, settings: DEFAULT_SMART_JOURNEY_SETTINGS, routes: roads, choices });
    const d = await build();
    const after = d.movements.filter((m) => m.prevId === "school" || m.followedById === "planned");
    assert.ok(after.some((m) => m.kind === "empty_return" && m.from.label === "Coleraine" && m.day === "2026-12-16"), "after the school run the car goes home the same day, not overnight in Coleraine");
    const planned = d.movements.find((m) => m.kind === "planned_empty")!;
    assert.equal(planned.gapKey, null, "your own planned drive is the plan: no override");
    assert.ok(d.movements.filter((m) => m.kind !== "planned_empty").every((m) => typeof m.gapKey === "string" && m.gapKey.includes(">")), "every other drive names its gap");
    const stay = await build({ "school>planned": { choice: "stay" } });
    const stayed = stay.movements.find((m) => m.followedById === "planned" || m.nextId === "planned");
    assert.ok(stayed && stayed.basis === "owner_confirmed" && stayed.day === "2026-12-17", "'stay' keeps the car away overnight, as the owner says");
    ok("every empty drive names its gap; the owner's choice now also applies before his own planned drives");
  }

  // ── Review refinements: safety margin, end times, provisional, saved ratings ──────────────
  {
    const HOME = { lat: 54.66598, lng: -5.97026 };
    const place = (label: string, lat: number, lng: number) => ({ label, point: { lat, lng }, area: "NI" as const });
    const WHITECROSS = place("Whitecross area, Co. Armagh BT60", 54.2117, -6.525);
    const BHD = { label: "Belfast City Airport", point: { lat: 54.6181, lng: -5.8725 }, airportCode: "BHD" as const, area: "NI" as const };
    const GLEN = place("Glengormley BT36", 54.6767, -5.9578);
    const LISBURN = place("Lisburn BT28", 54.5162, -6.058);
    const commitments: SjCommitment[] = [
      { id: "ARMAGH", kind: "website_booking", status: "confirmed", date: "2026-12-15", time: "08:00", from: WHITECROSS, to: BHD, airport: { code: "BHD", role: "dropoff" } },
      { id: "PERSONAL", kind: "personal", status: "confirmed", date: "2026-12-15", time: "19:00", from: GLEN, to: GLEN, durationMinutes: 120 },
      { id: "LATE", kind: "external_booking", status: "confirmed", date: "2026-12-15", time: "21:15", from: LISBURN, to: GLEN },
    ];
    const d = await buildSmartJourneyDiary({ commitments, base: HOME, settings: DEFAULT_SMART_JOURNEY_SETTINGS, routes: roads });
    const out = d.movements.find((m) => m.nextId === "ARMAGH")!;
    const hm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
    assert.equal(hm(out.plannedArriveMs), "07:30", "planned arrival keeps the 30-minute margin before the 08:00 pickup");
    assert.equal(hm(out.arriveLatestMs - out.nextBufferMinutes * 60_000), "07:30", "latest safe arrival");
    const personal = d.segments.find((sg) => sg.type === "commitment" && sg.commitment.id === "PERSONAL") as Extract<(typeof d.segments)[number], { type: "commitment" }>;
    assert.equal(hm(personal.plannedEndMs), "21:00", "a personal commitment holds the car until its end time");
    const after = d.movements.find((m) => m.prevId === "PERSONAL")!;
    assert.ok(after.departEarliestMs >= personal.endMs, "nothing is planned for the car before it is free again");
    const panel = read("src/components/OwnerSmartJourneyPanel.tsx");
    assert.match(panel, /Provisional · only if the job is confirmed/, "provisional drives use the amber pill, not the green one");
    assert.match(panel, /m\.offerable && m\.listed && !m\.provisional/, "only confirmed, offerable drives get the green border");
    assert.match(panel, /available: sum\(\(m\) => m\.offerable && !m\.provisional\)/, "provisional and restricted miles are not counted as room for paying passengers");
    assert.match(panel, /When saved/, "a changed saved opportunity keeps its old figures apart");
    assert.match(panel, /ratingPill\(o\.current\.rating\)/, "saved opportunities keep their Good/Possible rating");
    assert.match(panel, /This is the landing time, not the collection time/, "airport enquiries separate landing from collection");
    assert.match(panel, /No passenger jobs/, "week rows distinguish no passenger jobs from nothing planned");
    assert.match(panel, /ticket !== latest\.current/, "an older diary response can never overwrite a newer one");
    ok("review refinements: safety margin in planned arrivals, end times hold the car, amber provisional, saved ratings kept, landing ≠ collection");
  }

  // ── The dashboard only talks to Smart Journey and the address lookup ──────────────────────
  {
    const panel = read("src/components/OwnerSmartJourneyPanel.tsx");
    const api = read("src/lib/smart-journey-api.ts");
    const imports = [...panel.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(
      imports,
      ["../../shared/served-airports", "./OwnerSmartJourneyPanel.module.css", "@/lib/addresses-api", "@/lib/smart-journey-api", "react"].sort(),
      "the panel uses only Smart Journey, the address search and the airport list",
    );
    assert.ok(!/fetch\(/.test(panel), "the panel makes no calls of its own");
    assert.ok([...api.matchAll(/fetch\(`([^`]+)`/g)].every((m) => m[1].startsWith("${WORKER_BASE}/owner/smart-journey/") || m[1] === "${WORKER_BASE}${path}"), "the API client only calls owner routes");
    // Stage 2c: the one other owner route it may call is reservation activation.
    assert.deepEqual([...api.matchAll(/callRoot<[^>]+>\("([^"]+)"/g)].map((m) => m[1]).sort(), ["/owner/reservations/activation", "/owner/reservations/activation"]);
    // Stage 2b: prices appear only on the owner's Pricing tab (a preview; customers see none of it).
    const pricingStart = panel.indexOf("/* ---------------------------------------------------------------- pricing (Stage 2b) */");
    const pricingEnd = panel.indexOf("/* ---------------------------------------------------------------- main panel */");
    assert.ok(pricingStart > 0 && pricingEnd > pricingStart, "the Pricing tab is its own section");
    const outsidePricing = panel.slice(0, pricingStart) + panel.slice(pricingEnd);
    assert.ok(!/£|discount price|special price/i.test(outsidePricing), "no prices or discounts on the dashboard outside the owner's Pricing tab");
    assert.match(panel, /block that time in Availability as well/, "the form warns that availability must be blocked separately");
    assert.match(panel, /Planning assumptions, not\s+guarantees|planning assumptions, not guarantees/i, "airport timings are labelled as assumptions");
    assert.ok(!/window\.(confirm|alert|prompt)\(/.test(panel), "no browser dialogs");
    ok("the dashboard only uses Smart Journey and address search; no prices, no discounts; availability warning shown");
  }

  // ── Brand rules on the dashboard styles ───────────────────────────────────────────────────
  {
    const css = read("src/components/OwnerSmartJourneyPanel.module.css");
    assert.ok(!/45d704/i.test(css), "no old bright green");
    for (const block of css.split("}")) {
      if (/background:\s*var\(--emerald\)/.test(block)) assert.ok(!/color:\s*#fff\b/i.test(block), `no white text on emerald: ${block.trim().split("{")[0]}`);
    }
    assert.match(css, /font-size:\s*16px;\s*\/\* no zoom on iPhone \*\//, "form fields are 16px so iPhone Safari does not zoom");
    ok("brand: navy and emerald, navy text on emerald, 16px fields for iPhone");
  }

  console.log(`\nAll ${passed} Smart Journey Stage 1c checks passed.`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
