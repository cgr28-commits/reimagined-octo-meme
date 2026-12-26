/**
 * Availability by vehicle, in a real browser: an isolated harness for previews.
 *
 * Serves the REAL Availability page component (src/components/OwnerSmartAvailabilityPanel.tsx) and the REAL
 * Home status card (src/components/OwnerLiveAvailabilityCard.tsx), with the site's own stylesheet, against
 * invented rules and blocks held in this file. Nothing here reaches Cloudflare, the live Worker or the live
 * site: the components' API address is fixed to this harness when they are bundled, and the screenshot
 * script blocks every request that is not for this harness. No customer, booking or live setting is read.
 *
 *   npx tsx scripts/availability-by-vehicle-harness.ts      # then, in another terminal:
 *   node scripts/availability-by-vehicle-screens.mjs
 *
 * The set of blocks is chosen by the owner key the page is given, so one harness serves every state:
 *   /?scenario=seven-seater-day            the Availability page
 *   /?scenario=seven-seater-day&view=card  the Home status card
 *   /harness/scenarios                     the list, the invented "now" and what each should show
 *
 * AVAILABILITY_HARNESS_ROOT=/path/to/another/checkout draws that checkout's components instead (used for the
 * "before" picture from main). AVAILABILITY_HARNESS_FONT=/path/to/manrope.woff2 gives the pictures the
 * dashboard's own typeface; without it the browser's default sans is used.
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import tailwind from "@tailwindcss/postcss";
import { build } from "esbuild";
import postcss from "postcss";
import { normalizeUnavailablePeriod, type UnavailablePeriod } from "../shared/booking-notice";
import {
  buildQuickBlockRule,
  buildUnavailableTimeRule,
  type SmartAvailabilityRule,
} from "../shared/smart-availability";
import { DEFAULT_SMART_OPS_CONFIG } from "../shared/smart-ops-config";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { ownerVehiclesSelling, resolveOwnerAvailabilityView } from "../src/lib/owner-vehicle-availability";

const PORT = Number(process.env.AVAILABILITY_HARNESS_PORT || 8795);
const BASE = `http://127.0.0.1:${PORT}`;
/** The name the browser uses for this harness. On 127.0.0.1 itself the dashboard reads demo prices kept in the browser. */
const PAGE_BASE = `http://availability-harness.test:${PORT}`;
const REPO = process.cwd();
const COMPONENT_ROOT = path.resolve(process.env.AVAILABILITY_HARNESS_ROOT || REPO);
const FONT = process.env.AVAILABILITY_HARNESS_FONT || "";

/* ---------------------------------------------------------------- invented dates, rules and blocks */

/** A Wednesday in winter. Nothing real happens on these dates. */
const TODAY = "2027-02-10";
const TOMORROW = "2027-02-11";
const DAY_AFTER = "2027-02-12";
const SAVED = "2027-02-01T09:00:00.000Z";
const NOW = parseLondonLocalDateTime(TODAY, "10:48")!;

function period(
  id: string,
  startLocal: string,
  endLocal: string,
  options: { mode?: "no_availability" | "request_only"; resource?: "minibus" | "executive"; note?: string },
): UnavailablePeriod {
  return normalizeUnavailablePeriod({
    id,
    startLocal,
    endLocal,
    mode: options.mode ?? "no_availability",
    resource: options.resource,
    note: options.note,
    createdAt: SAVED,
    updatedAt: SAVED,
  })!;
}

function ownerRule(id: string, startLocal: string, endLocal: string, effect: "unavailable" | "request_only"): SmartAvailabilityRule {
  const [date, startTime] = startLocal.split("T");
  const [endDate, endTime] = endLocal.split("T");
  return buildUnavailableTimeRule({ id, repeat: "one_off", effect, date, endDate, startTime, endTime }, new Date(SAVED))!;
}

const sevenSeaterDay = period("seven-seater-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus", note: "7-Seater unavailable" });
const executiveDay = period("executive-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "executive", note: "Executive unavailable" });
const restOfToday = buildQuickBlockRule("rest_of_today", 0, NOW)!;
/** Overnight the website takes a request for any time later the same day, so the exception line is longer. */
const OVERNIGHT = parseLondonLocalDateTime(TODAY, "01:00")!;
const restOfTodayOvernight = buildQuickBlockRule("rest_of_today", 0, OVERNIGHT)!;
const untilQuarterToEight = ownerRule("until-quarter-to-eight", `${TODAY}T01:00`, `${TODAY}T07:45`, "unavailable");
const requestOnlyUntilThree = ownerRule("request-until-three", `${TODAY}T09:00`, `${TODAY}T15:00`, "request_only");

type Scenario = {
  id: string;
  title: string;
  rules: SmartAvailabilityRule[];
  periods: UnavailablePeriod[];
  /** Fares & pricing. Usual: both the 7-Seater and Business Class offered, on request. */
  sold?: "seven-off" | "both-off" | "instant";
  /** The dashboard's request for the saved periods fails. */
  fails?: boolean;
  /** Its request for Fares & pricing fails. */
  pricingFails?: boolean;
  /** The time on the clock. Usual: 10:48. */
  now?: Date;
  /** His minimum notice in hours. Usual: 2. */
  noticeHours?: number;
};

function pricingFor(scenario: Scenario) {
  const settings = defaultOwnerPricingSettings();
  const request = scenario.sold !== "instant";
  settings.minibus = { ...settings.minibus, publicEnabled: scenario.sold !== "seven-off" && scenario.sold !== "both-off", requestQuote: request };
  settings.executive = { ...settings.executive, publicEnabled: scenario.sold !== "both-off", requestQuote: request, instantFromMiles: 50 };
  return settings;
}

export const SCENARIOS: Scenario[] = [
  { id: "all-available", title: "Nothing blocked", rules: [], periods: [] },
  { id: "seven-seater-day", title: "7-Seater blocked for the day", rules: [], periods: [sevenSeaterDay] },
  { id: "rest-of-today", title: "“Rest of today” pressed", rules: [restOfToday], periods: [] },
  { id: "rest-of-today-overnight", title: "“Rest of today” pressed at 01:00", rules: [restOfTodayOvernight], periods: [], now: OVERNIGHT },
  { id: "short-overnight", title: "Blocked from 01:00 until 07:45", rules: [untilQuarterToEight], periods: [], now: OVERNIGHT },
  {
    id: "saved-block-inside",
    title: "“Rest of today” pressed, with a saved block at noon",
    rules: [restOfToday],
    periods: [period("own-noon", `${TODAY}T12:00`, `${TODAY}T12:30`, { note: "Unavailable" })],
  },
  {
    id: "overlapping",
    title: "Two overlapping blocks and a saved block across their end",
    rules: [ownerRule("overlap-a", `${TODAY}T09:00`, `${TODAY}T12:00`, "unavailable"), ownerRule("overlap-b", `${TODAY}T11:30`, `${TODAY}T14:00`, "unavailable")],
    periods: [period("overlap-saved", `${TODAY}T12:20`, `${TODAY}T18:00`, { note: "Unavailable" })],
  },
  {
    id: "across-midnight",
    title: "Blocked at 23:30 until noon tomorrow, 12 hours’ notice",
    rules: [ownerRule("across-midnight", `${TODAY}T23:30`, `${TOMORROW}T12:00`, "unavailable")],
    periods: [],
    now: parseLondonLocalDateTime(TODAY, "23:30")!,
    noticeHours: 12,
  },
  { id: "request-only", title: "Saloon and Estate on request only", rules: [requestOnlyUntilThree], periods: [] },
  {
    id: "mixed",
    title: "Three different restrictions at once",
    rules: [requestOnlyUntilThree],
    periods: [
      period("seven-two-days", `${TODAY}T00:00`, `${DAY_AFTER}T08:00`, { resource: "minibus", note: "7-Seater unavailable" }),
      period("executive-evening", `${TODAY}T09:00`, `${TODAY}T20:00`, { resource: "executive", note: "Executive unavailable" }),
    ],
  },
  { id: "all-blocked", title: "Every vehicle blocked", rules: [restOfToday], periods: [sevenSeaterDay, executiveDay] },
  {
    id: "all-blocked-staggered",
    title: "Every vehicle blocked, to different times",
    rules: [ownerRule("own-until-six", `${TODAY}T09:00`, `${TODAY}T18:00`, "unavailable")],
    periods: [sevenSeaterDay, period("executive-evening", `${TODAY}T09:00`, `${TODAY}T20:00`, { resource: "executive", note: "Executive unavailable" })],
  },
  { id: "seven-not-offered", title: "7-Seater switched off online", rules: [], periods: [], sold: "seven-off" },
  { id: "instant-prices", title: "Business Class on request under 50 miles", rules: [], periods: [sevenSeaterDay], sold: "instant" },
  { id: "all-offered-blocked", title: "Only Saloon and Estate offered, both blocked", rules: [restOfToday], periods: [], sold: "both-off" },
  { id: "pricing-not-loaded", title: "Fares & pricing not loaded, nothing blocked", rules: [], periods: [], pricingFails: true },
  { id: "pricing-not-loaded-own-closed", title: "Fares & pricing not loaded, Saloon and Estate closed", rules: [restOfToday], periods: [], sold: "both-off", pricingFails: true },
  { id: "not-loaded", title: "Settings could not be loaded", rules: [], periods: [], fails: true },
];

const scenarioFor = (key: string | undefined) => SCENARIOS.find((scenario) => scenario.id === key) ?? SCENARIOS[0]!;

/** What this branch's own working-out says each state should show. The screenshot script compares the page with it. */
function expected(scenario: Scenario) {
  const overview = resolveOwnerAvailabilityView({
    rules: scenario.rules,
    periods: scenario.fails ? null : scenario.periods,
    selling: scenario.pricingFails ? null : ownerVehiclesSelling(pricingFor(scenario)),
    notice: { noticeHours: scenario.noticeHours ?? 2, leadHours: 1 },
    settled: true,
    now: scenario.now ?? NOW,
  });
  const rows = overview.vehicles.map((vehicle) => ({ key: vehicle.key, label: vehicle.label, state: vehicle.offered ? vehicle.state : "not_offered",
    text: vehicle.offered ? [vehicle.label, vehicle.sellingLabel, vehicle.statusText].filter(Boolean).join(" ") : `${vehicle.label} ${vehicle.sellingLabel}`,
  }));
  const exceptions = overview.requests.length
    ? ["🟡 Exceptions requiring your approval Saloon and Estate pickups", ...overview.requests.map((line) => `${line.times} — ${line.need}`)].join(" ")
    : "";
  return {
    overall: overview.overall,
    headline: overview.headline,
    note: overview.note ?? "",
    exceptions,
    /** Every word of the summary, in order: the page and the Jobs card must both show exactly this. */
    text: [overview.headline, overview.note, ...rows.map((row) => row.text), exceptions].filter(Boolean).join(" "),
    rows,
    vehicleOnlyRestriction: overview.vehicleOnlyRestriction,
    ownerDiaryState: overview.ownerDiaryState,
  };
}

/* ---------------------------------------------------------------- stand-in answers for the dashboard's requests */

function answer(pathname: string, scenario: Scenario): unknown {
  if (pathname === "/owner/smart-ops") {
    return {
      ok: true,
      state: { config: DEFAULT_SMART_OPS_CONFIG, rules: scenario.rules, exceptions: [], links: [], updatedAt: SAVED },
      shadow: [],
    };
  }
  if (pathname === "/owner/pricing") return { settings: pricingFor(scenario), defaults: defaultOwnerPricingSettings(), audit: [] };
  if (pathname === "/owner/smart-ops/calendar") return { ok: true, bookings: [], unavailable: [] };
  if (pathname === "/owner/booking-settings") {
    return {
      settings: {
        unavailablePeriods: scenario.periods,
        activeUnavailablePeriods: scenario.periods,
        activeCount: scenario.periods.length,
        minimumBookingNoticeHours: scenario.noticeHours ?? 2,
        minibusMinimumBookingNoticeHours: 12,
        minimumShortNoticeLeadHours: 1,
        shortNoticeConfirmationWindowHours: 4,
        customerPaymentWindowMinutes: 60,
        depositCash: { enabled: false, percent: 20, minimumGbp: 10 },
        cardBalanceDeposit: { enabled: false },
        ownerMorningStartTime: "07:00",
        updatedAt: SAVED,
      },
    };
  }
  if (pathname === "/owner/short-notice" || pathname === "/owner/short-notice/archived") return { bookings: [] };
  return null;
}

/* ---------------------------------------------------------------- the real components and the site's stylesheet */

async function bundleComponents(): Promise<string> {
  const entry = `
    import { createElement, useState } from "react";
    import { createRoot } from "react-dom/client";
    import OwnerSmartAvailabilityPanel from "./src/components/OwnerSmartAvailabilityPanel";
    import OwnerLiveAvailabilityCard from "./src/components/OwnerLiveAvailabilityCard";
    const query = new URLSearchParams(window.location.search);
    const scenario = query.get("scenario") || "all-available";
    // The dashboard's own tab switch: only the open tab is on the page.
    function Tabs() {
      const [tab, setTab] = useState("availability");
      return createElement("div", null,
        createElement("button", { onClick: () => setTab(tab === "jobs" ? "availability" : "jobs") }, "Switch tab"),
        tab === "jobs"
          ? createElement(OwnerLiveAvailabilityCard, { ownerKey: scenario, onOpenAvailability: () => setTab("availability") })
          : createElement(OwnerSmartAvailabilityPanel, { ownerKey: scenario }));
    }
    createRoot(document.getElementById("root")).render(
      query.get("view") === "tabs" ? createElement(Tabs) : query.get("view") === "card"
        ? createElement(OwnerLiveAvailabilityCard, { ownerKey: scenario, onOpenAvailability: () => undefined })
        : createElement(OwnerSmartAvailabilityPanel, { ownerKey: scenario }),
    );
  `;
  const out = await build({
    stdin: { contents: entry, resolveDir: COMPONENT_ROOT, loader: "tsx", sourcefile: "availability-harness-entry.tsx" },
    absWorkingDir: COMPONENT_ROOT,
    bundle: true,
    write: false,
    outdir: "availability-harness-out",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    tsconfig: path.join(COMPONENT_ROOT, "tsconfig.json"),
    nodePaths: [path.join(REPO, "node_modules")],
    // The dashboard's API address: this harness, never the live Worker.
    define: { "process.env": JSON.stringify({ NODE_ENV: "production", NEXT_PUBLIC_BOOKINGS_API_URL: `${PAGE_BASE}/bookings` }) },
    logLevel: "error",
  });
  const js = out.outputFiles.find((file) => file.path.endsWith(".js"))?.text ?? "";
  if (!js.includes(`${PAGE_BASE}/bookings`)) throw new Error("The dashboard was not bundled against this harness. Nothing was served.");
  if (js.includes("workers.dev/owner")) throw new Error("The bundle names a live owner address. Nothing was served.");
  return js;
}

async function siteStylesheet(): Promise<string> {
  const file = path.join(REPO, "src/app/globals.css");
  const result = await postcss([tailwind({ base: REPO })]).process(readFileSync(file, "utf8"), { from: file });
  return result.css;
}

function page(): string {
  const font = FONT && existsSync(FONT)
    ? `@font-face{font-family:"Manrope";src:url("/harness/font.woff2") format("woff2");font-weight:200 800;font-display:block}`
    : "";
  // The same wrappers as the Owner Dashboard page (src/app/driver/DriverPageClient.tsx), with the banner the
  // dashboard itself shows on a test system.
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Availability by vehicle (isolated harness)</title>
<script>/* Below 1200 px the site switches to its light phone and tablet design (src/app/layout.tsx). */
(()=>{const q=matchMedia("(max-width: 1199.98px)"),on=()=>{for(const n of ["data-mobile-light","data-mobile-d3"])document.documentElement.toggleAttribute(n,q.matches)};on();q.addEventListener("change",on)})()</script>
<style>${font}:root{--font-manrope:"Manrope"}</style>
<link rel="stylesheet" href="/harness/site.css">
</head><body class="overflow-x-clip antialiased">
<main data-staff-page class="min-h-screen overflow-x-clip bg-navy pb-16 pt-6">
<div class="mx-auto w-full min-w-0 max-w-5xl px-4 sm:px-6 min-[64rem]:px-8">
<div class="mb-6 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald-light"><p>Test dashboard — test data only, not your live bookings.</p></div>
<div id="root"></div>
</div></main>
<script src="/harness/app.js"></script></body></html>`;
}

const fixedClock = (ms: number) =>
  `(()=>{const R=Date;class D extends R{constructor(...a){a.length?super(...a):super(${ms})}static now(){return ${ms}}}window.Date=D;window.pageErrors=[];addEventListener("error",e=>pageErrors.push(String(e.message)));addEventListener("unhandledrejection",e=>pageErrors.push(String(e.reason)))})()`;

async function main() {
  const [js, css] = await Promise.all([bundleComponents(), siteStylesheet()]);
  const html = page();
  const unanswered = new Set<string>();

  createServer((req, res) => {
    const url = new URL(req.url ?? "/", BASE);
    const send = (statusCode: number, body: string | Buffer, type: string) => {
      res.writeHead(statusCode, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(body);
    };
    const json = (statusCode: number, body: unknown) => send(statusCode, JSON.stringify(body), "application/json");
    if (url.pathname === "/") {
      // For a browser whose clock cannot be set from outside (the Safari engine script): the page sets its own.
      const clock = url.searchParams.get("clock") === "fixed" ? (scenarioFor(url.searchParams.get("scenario") ?? undefined).now ?? NOW).getTime() : null;
      return send(200, clock === null ? html : html.replace("<head>", `<head><script>${fixedClock(clock)}</script>`), "text/html; charset=utf-8");
    }
    if (url.pathname === "/favicon.ico") return send(204, "", "image/x-icon");
    // A phone-width frame, for a browser whose own window cannot be made that narrow.
    if (url.pathname === "/harness/phone") {
      const inner = url.search.replace(/[^\w=&?-]/g, "");
      return send(200, `<!doctype html><html><body style="margin:0"><iframe src="/${inner}" style="display:block;border:0;width:390px;height:844px"></iframe></body></html>`, "text/html; charset=utf-8");
    }
    if (url.pathname === "/harness/app.js") return send(200, js, "text/javascript; charset=utf-8");
    if (url.pathname === "/harness/site.css") return send(200, css, "text/css; charset=utf-8");
    if (url.pathname === "/harness/font.woff2" && FONT && existsSync(FONT)) return send(200, readFileSync(FONT), "font/woff2");
    if (url.pathname === "/harness/scenarios") {
      return json(200, {
        now: NOW.toISOString(),
        componentRoot: path.relative(REPO, COMPONENT_ROOT) || ".",
        scenarios: SCENARIOS.map((scenario) => ({ id: scenario.id, title: scenario.title, now: (scenario.now ?? NOW).toISOString(), expected: expected(scenario) })),
      });
    }
    if (url.pathname === "/harness/unanswered") return json(200, { paths: [...unanswered].sort() });
    // The dashboard's own requests. The owner key it sends is the name of the set of blocks to show.
    const key = typeof req.headers["x-owner-key"] === "string" ? req.headers["x-owner-key"] : undefined;
    if (scenarioFor(key).fails && url.pathname === "/owner/booking-settings") return json(503, { error: "Not answering (isolated harness)" });
    // "Rest of today" is saved, but later reads still return the copy from before it, as the live store can for a while.
    if (req.method === "POST" && url.pathname === "/owner/smart-ops") {
      return json(200, { ok: true, state: { config: DEFAULT_SMART_OPS_CONFIG, rules: [restOfToday], exceptions: [], links: [], updatedAt: NOW.toISOString() } });
    }
    if (scenarioFor(key).pricingFails && url.pathname === "/owner/pricing") return json(503, { error: "Not answering (isolated harness)" });
    const body = answer(url.pathname, scenarioFor(key));
    if (body) return json(200, body);
    unanswered.add(`${req.method} ${url.pathname}`);
    return json(404, { error: "Not found (isolated harness)" });
  }).listen(PORT, "127.0.0.1", () =>
    console.log(`Availability harness on ${BASE} (components from ${path.relative(REPO, COMPONENT_ROOT) || "this checkout"}; invented data; nothing live is reachable from here)`),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
