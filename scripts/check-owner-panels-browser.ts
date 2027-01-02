/**
 * Owner Dashboard → WhatsApp Message Centre settings panels, AS PUBLISHED, in a real browser on an
 * iPhone-sized touch screen: Chrome's engine, and Safari's (WebKit).
 *
 * 29 Dec 2026 (owner, iPhone): "I can see the settings on the dashboard but the buttons don't work".
 * The published script asked a broken address, so the settings never loaded and every switch stayed
 * locked. Nothing tested the page the way it is published.
 *
 * This check builds the real Message Centre the way a publish does (the site's own minifier, then the
 * real scripts/fix-github-pages-paths.mjs over the folder), serves that folder from this machine, and
 * uses it by touch against a stand-in for the Worker:
 *   - Fare explanation, Picture cards and Save our details load and unlock, and every request goes to
 *     the Worker's exact address;
 *   - a switch can be chosen and saved; turning on for customers takes a second tap;
 *   - a save whose reply is lost is sent once, and is called saved only after the saved settings are
 *     read back; when they don't show the change, the switches show what is saved;
 *   - when it can't be known what was saved, the panel locks and says so beside the Save button;
 *   - a change made on an out-of-date page is not sent;
 *   - when the settings can't be loaded the reason is at the top, above the locked switches.
 *
 *   PLAYWRIGHT_PATH=… OWNER_PANELS_CHROME=/path/to/chrome npm run test:safe -- scripts/check-owner-panels-browser.ts
 *   Safari's engine: OWNER_PANELS_BROWSER=webkit npm run test:safe -- scripts/check-owner-panels-browser.ts
 *
 * Needs `playwright`. Without it this prints SKIP and exits 0, unless OWNER_PANELS_REQUIRE_BROWSER=1
 * (set in the review workflow, so a missing browser there is a failure, not a pass).
 * No outside request: the Worker is a stand-in inside the browser's own request handling, and the key,
 * settings and wording are invented. Screenshots: test-results/owner-panels/*.png
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import {
  OWNER_PANEL_CHANGED_ELSEWHERE,
  OWNER_PANEL_KEY_REFUSED,
  OWNER_PANEL_SAVE_NOT_SHOWN,
  OWNER_PANEL_SAVE_UNKNOWN,
  OWNER_PANEL_SAVED_ON_CHECK,
  OWNER_PANEL_UNREACHABLE,
} from "../src/lib/owner-panel-fetch";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const ENGINE = process.env.OWNER_PANELS_BROWSER === "webkit" ? "webkit" : "chromium";
const shots = join(root, "test-results", "owner-panels");
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const CENTRE = `${WORKER}/owner/whatsapp-centre/`;
/** The 10% website offer, on the Promo Codes page (#1407), with the end date for every 10% offer (#1481). */
const OFFER = `${WORKER}/owner/saved-quote-offer`;

function tryRequire<T>(names: string[]): T | null {
  for (const name of names) {
    try {
      return require(name) as T;
    } catch {
      // try the next one
    }
  }
  return null;
}
type Playwright = typeof import("playwright");
type Page = import("playwright").Page;
type Locator = import("playwright").Locator;
const playwright = tryRequire<Playwright>(["playwright", ...(process.env.PLAYWRIGHT_PATH ? [process.env.PLAYWRIGHT_PATH] : [])]);
if (!playwright) {
  if (process.env.OWNER_PANELS_REQUIRE_BROWSER === "1") {
    console.error("playwright is not installed, and this run requires the browser checks.");
    process.exit(1);
  }
  console.log("SKIP  owner panel browser checks: playwright is not installed.");
  process.exit(0);
}

// ---------------------------------------------------------------------------------------------------
// The page, built and published as the site is.
// ---------------------------------------------------------------------------------------------------
const ENTRY = `
  import { createRoot } from "react-dom/client";
  import { OwnerBelfastDublinOffer } from "@/components/OwnerBelfastDublinOffer";
  import OwnerSavedQuoteOffer from "@/components/OwnerSavedQuoteOffer";
  import OwnerWhatsAppMessageCentre from "@/components/OwnerWhatsAppMessageCentre";
  createRoot(document.getElementById("centre")).render(<><OwnerWhatsAppMessageCentre ownerKey="test-owner-key" /><OwnerBelfastDublinOffer ownerKey="test-owner-key" /><OwnerSavedQuoteOffer ownerKey="test-owner-key" /></>);
`;

async function publishedSite(): Promise<string> {
  const { build } = require("esbuild") as typeof import("esbuild");
  const bundled = await build({
    stdin: { contents: ENTRY, resolveDir: root, loader: "tsx", sourcefile: "owner-panels-page.tsx" },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["safari16", "chrome110"],
    jsx: "automatic",
    alias: { "@": join(root, "src") },
    define: {
      "process.env.NODE_ENV": '"production"',
      // The publish bakes the Worker's address in (deploy-pages.yml).
      "process.env.NEXT_PUBLIC_BOOKINGS_API_URL": JSON.stringify(`${WORKER}/bookings`),
      "process.env.NEXT_PUBLIC_ADDRESSES_API_URL": JSON.stringify(`${WORKER}/addresses`),
      "process.env": "{}",
    },
    logLevel: "silent",
  });
  // The site's minifier, with the options its build passes (next/dist/build/webpack/plugins/minify-webpack-plugin).
  const swc = require("next/dist/build/swc") as { loadBindings: () => Promise<unknown>; minify: (code: string, options: object) => Promise<{ code: string }> };
  await swc.loadBindings();
  const script = (await swc.minify(bundled.outputFiles[0].text, { compress: { inline: 2 }, mangle: { reserved: ["AbortSignal"] }, module: "unknown", output: { comments: false } })).code;

  const { default: postcss } = (await import("postcss")) as { default: (plugins: unknown[]) => { process: (css: string, options: { from: string }) => Promise<{ css: string }> } };
  const { default: tailwind } = (await import("@tailwindcss/postcss")) as { default: () => unknown };
  const from = join(root, "src/app/globals.css");
  const css = (await postcss([tailwind()]).process(readFileSync(from, "utf8"), { from })).css;

  const work = mkdtempSync(join(tmpdir(), "owner-panels-site-"));
  mkdirSync(join(work, "out/_next/static/chunks"), { recursive: true });
  mkdirSync(join(work, "out/_next/static/css"), { recursive: true });
  mkdirSync(join(work, "out/owner"), { recursive: true });
  mkdirSync(join(work, "src/lib"), { recursive: true });
  copyFileSync(join(root, "src/lib/emerge-belfast-config.json"), join(work, "src/lib/emerge-belfast-config.json"));
  writeFileSync(join(work, "out/sitemap.xml"), "<urlset><url><loc>https://example.test/</loc></url></urlset>");
  writeFileSync(join(work, "out/_next/static/chunks/owner-panels.js"), script);
  writeFileSync(join(work, "out/_next/static/css/site.css"), css);
  writeFileSync(
    join(work, "out/owner/index.html"),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Owner dashboard | My Airport Taxi NI</title><link rel="stylesheet" href="/_next/static/css/site.css">
<style>html,body{margin:0;background:#071c38;color:#e8edf5}#centre{padding:12px}</style></head>
<body><div id="centre"></div><script src="/_next/static/chunks/owner-panels.js"></script></body></html>`,
  );
  // The real publishing step, over the whole folder.
  execFileSync(process.execPath, [join(root, "scripts/fix-github-pages-paths.mjs")], { cwd: work, stdio: "pipe" });
  assert.match(readFileSync(join(work, "out/owner/index.html"), "utf8"), /src="\.\.\/_next\/static\/chunks\/owner-panels\.js"/, "the publishing step did not run over the test site");
  assert.equal(readFileSync(join(work, "out/_next/static/chunks/owner-panels.js"), "utf8"), script, "the publishing step altered the Message Centre's script");
  return work;
}

function serve(folder: string): Promise<{ server: Server; origin: string }> {
  const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    const file = join(folder, normalize(path.endsWith("/") ? `${path}index.html` : path));
    if (!file.startsWith(folder) || !existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    response.end(readFileSync(file));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    }),
  );
}

async function launch() {
  if (ENGINE === "webkit") return playwright!.webkit.launch();
  const executablePath = process.env.OWNER_PANELS_CHROME;
  if (executablePath) return playwright!.chromium.launch({ executablePath });
  try {
    return await playwright!.chromium.launch();
  } catch {
    return playwright!.chromium.launch({ channel: "chrome" });
  }
}

// ---------------------------------------------------------------------------------------------------
// A stand-in for the Worker, inside the browser's request handling.
// ---------------------------------------------------------------------------------------------------
type Answer = "ok" | "no reply" | number;
type StandIn = {
  saved: Record<string, Record<string, unknown>>;
  asked: { method: string; url: string }[];
  /** Routes whose reads get this answer until it is taken away. */
  reads: Record<string, Answer>;
  /** The next save: whether the server stores it, how it answers, and whether reads go silent after it. */
  save: { stores: boolean; answer: Answer; thenSilent?: boolean };
  posts: (route: string) => number;
};

async function standIn(page: Page): Promise<StandIn> {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,OPTIONS" };
  const worker: StandIn = {
    saved: {
      "fare-explanation": { whatsapp: "off", email: "off", phone: "off", website: "off", whenAbove: "omit", dublin: "omit", irish: "off", updatedAt: null },
      "price-offer": { whatsapp: "off", quickReminder: "off", updatedAt: null },
      "belfast-dublin-offer": { website: "off", whatsapp: "off", percent: 10, updatedAt: null },
      "picture-cards": { mode: "off", kinds: {}, updatedAt: null },
      "saved-quote-offer": { website: "on", minutes: 1440, minimumVehicleFareGbp: 0, endsAt: null, updatedAt: null },
      "save-details": { enabled: false, text: "Save our details for next time." },
    },
    asked: [],
    reads: {},
    save: { stores: true, answer: "ok" },
    posts: (route) => worker.asked.filter((a) => a.method === "POST" && a.url === (route === "saved-quote-offer" ? OFFER : CENTRE + route)).length,
  };
  await page.route(`${WORKER}/**`, async (route) => {
    const request = route.request();
    const method = request.method();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = request.url();
    worker.asked.push({ method, url });
    const name = url === OFFER ? "saved-quote-offer" : url.startsWith(CENTRE) ? url.slice(CENTRE.length) : "";
    const reply = (answer: Answer, body: () => unknown) => {
      if (answer === "no reply") return route.abort("failed");
      const status = answer === "ok" ? 200 : answer;
      return route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(status === 200 ? body() : { error: status === 401 ? "Unauthorized" : `Refused ${status}` }) });
    };
    const report = () => ({
      ok: true,
      settings: worker.saved[name],
      change: "Changed",
      ownerReady: true,
      runnerReady: true, serverReady: true,
      kinds: name === "picture-cards" ? [{ kind: "booking_confirmed", label: "Booking confirmed", urgent: false }, { kind: "driver_arrived", label: "Driver arrived", urgent: true }] : [],
      whatsappReady: true,
      audit: [],
      history: [],
      totals: { sent: 0, failed: 0 },
      waiting: 0,
      contact: null,
      whatsAppConnected: true,
      ownerTest: { ready: true, phone: "•••0000" },
    });
    if (!(name in worker.saved)) {
      return reply("ok", () => ({ settings: {}, messages: [], ownerTestReady: true, whatsAppConnected: true, audit: [], rows: [] }));
    }
    if (method === "GET") return reply(worker.reads[name] ?? "ok", report);
    const { stores, answer, thenSilent } = worker.save;
    worker.save = { stores: true, answer: "ok" };
    if (stores) worker.saved[name] = { ...(request.postDataJSON() as { settings: Record<string, unknown> }).settings, updatedAt: "2026-12-30T00:00:00.000Z" };
    if (thenSilent) worker.reads[name] = "no reply";
    return reply(answer, report);
  });
  return worker;
}

// ---------------------------------------------------------------------------------------------------
// Looking and touching.
// ---------------------------------------------------------------------------------------------------
let passed = 0;
function ok(label: string) {
  passed += 1;
  console.log(`OK  ${label}`);
}
async function until(what: string, test: () => Promise<boolean>, timeoutMs = 12_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await test().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}
const SAVE = /^(Save|Tap again to turn on for customers)$/;
const saveButton = (panel: Locator) => panel.getByRole("button", { name: SAVE });
const statusOf = async (panel: Locator) => ((await panel.locator("[data-panel-status]").count()) ? (await panel.locator("[data-panel-status]").innerText()).trim() : "");
const says = (panel: Locator, text: string | RegExp) => until(`status ${String(text)}`, async () => (typeof text === "string" ? (await statusOf(panel)) === text : text.test(await statusOf(panel))));
/** Every switch in the panel, and Save, refuse a touch. */
async function locked(panel: Locator): Promise<boolean> {
  const switches = panel.locator('[role="radio"]');
  const count = await switches.count();
  if (!count) return false;
  for (let i = 0; i < count; i += 1) if (!(await switches.nth(i).isDisabled())) return false;
  return saveButton(panel).isDisabled();
}
async function unlocked(panel: Locator): Promise<boolean> {
  const switches = panel.locator('[role="radio"]');
  const count = await switches.count();
  if (!count) return false;
  for (let i = 0; i < count; i += 1) if (await switches.nth(i).isDisabled()) return false;
  return true;
}
const chosen = async (button: Locator) => (await button.getAttribute("aria-checked")) === "true";

async function open(browser: import("playwright").Browser, origin: string, prepare?: (worker: StandIn) => void) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  const worker = await standIn(page);
  prepare?.(worker);
  await page.goto(`${origin}/owner/`);
  const fare = page.locator("[data-fare-explanation]");
  const cards = page.locator("[data-picture-cards]");
  const fareMode = (name: string) => fare.locator(`[data-fare-explanation-mode="${name}"]`);
  const dublin = (name: string) => fare.locator(`[data-fare-explanation-dublin="${name}"]`);
  const cardMode = (name: string) => cards.locator(`[data-picture-card-mode="${name}"]`);
  return { context, page, worker, problems, fare, cards, fareMode, dublin, cardMode };
}

async function main() {
  mkdirSync(shots, { recursive: true });
  const site = await publishedSite();
  const { server, origin } = await serve(join(site, "out"));
  const browser = await launch();
  try {
    // --- 1. The page as published: everything loads, every address is the Worker's ---
    {
      const { context, page, worker, problems, fare, cards, fareMode, dublin, cardMode } = await open(browser, origin);
      await until("Fare explanation unlocks", () => unlocked(fare));
      await until("Picture cards unlock", () => unlocked(cards));
      await until("Save our details loads", async () => !(await page.locator("#save-details-enabled").isDisabled()));
      assert.equal(await fare.locator('[role="radio"]').count(), 15);
      assert.equal(await cards.locator('[role="radio"]').count(), 3);
      assert.ok(await saveButton(fare).isDisabled(), "nothing to save yet");
      assert.equal(await fare.locator("[data-panel-load-failed], [data-panel-unconfirmed]").count(), 0);
      for (const { method, url } of worker.asked) {
        assert.ok((url === OFFER || url.startsWith(CENTRE)) && !url.includes(".."), `${method} ${url}`);
      }
      for (const route of ["fare-explanation", "picture-cards", "save-details", "messages"]) {
        assert.ok(worker.asked.some((a) => a.method === "GET" && a.url === CENTRE + route), `no read of ${route}`);
      }
      assert.equal(worker.asked.filter((a) => a.method !== "GET").length, 0, "loading sends nothing");
      ok("published page: Fare explanation, Picture cards and Save our details load and unlock; every request goes to the Worker's exact address");

      // Choose and save, by touch.
      await fareMode("whatsapp-owner").tap();
      assert.ok(await chosen(fareMode("whatsapp-owner")));
      assert.ok(!(await saveButton(fare).isDisabled()));
      await saveButton(fare).tap();
      await says(fare, "Saved. Changed");
      assert.deepEqual([worker.saved["fare-explanation"].whatsapp, worker.posts("fare-explanation")], ["owner", 1]);
      assert.ok((await chosen(fareMode("whatsapp-owner"))) && (await saveButton(fare).isDisabled()));
      ok("a switch is chosen and saved by touch; the save is sent once");

      // Turning on for customers takes a second tap, and nothing is sent on the first.
      await fareMode("email-on").tap();
      await saveButton(fare).tap();
      await until("the second-tap wording", async () => (await saveButton(fare).innerText()).trim() === "Tap again to turn on for customers");
      assert.equal(worker.posts("fare-explanation"), 1);
      await saveButton(fare).tap();
      await says(fare, "Saved. Changed");
      assert.deepEqual([worker.saved["fare-explanation"].email, worker.posts("fare-explanation")], ["on", 2]);
      ok("turning on for customers takes a second tap; the first sends nothing");

      // The 10% price offer (#1398): off when it loads, the same second tap, and readable at each width.
      const offer = page.locator("[data-price-offer-panel]");
      const offerMode = (name: string) => offer.locator(`[data-price-offer-mode="${name}"]`);
      await until("10% price offer unlocks", () => unlocked(offer));
      assert.ok((await chosen(offerMode("whatsapp-off"))) && (await chosen(offerMode("quickReminder-off"))));
      await offerMode("whatsapp-on").tap();
      await saveButton(offer).tap();
      await until("the second-tap wording", async () => (await saveButton(offer).innerText()).trim() === "Tap again to turn on for customers");
      assert.equal(worker.posts("price-offer"), 0);
      await saveButton(offer).tap();
      await says(offer, "Saved. Changed");
      assert.deepEqual([worker.saved["price-offer"].whatsapp, worker.posts("price-offer")], ["on", 1]);
      for (const width of [320, 390, 820]) {
        await page.setViewportSize({ width, height: 844 });
        const wide = await offer.evaluate((el) => [el, ...el.querySelectorAll("button, p, span")].filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== "inline").length);
        assert.equal(wide, 0, `10% price offer: clipped text at ${width}px`);
        await offer.screenshot({ path: join(shots, `${ENGINE}-price-offer-${width}.png`) });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      ok("10% price offer: off by default, a second tap to turn on, nothing clipped at 320, 390 and 820 px");

      // The Belfast and Dublin offer (#1419), which sits in Promo Codes: off, his percentage, a live example, a second tap.
      const route = page.locator("[data-belfast-dublin-offer-panel]");
      const routeMode = (name: string) => route.locator(`[data-belfast-dublin-offer-mode="${name}"]`);
      const example = async () => (await route.locator("[data-belfast-dublin-offer-example]").innerText()).replace(/\s+/g, " ");
      await until("Belfast and Dublin offer unlocks", () => unlocked(route));
      assert.ok((await chosen(routeMode("website-off"))) && (await chosen(routeMode("whatsapp-off"))));
      assert.match(await example(), /£250 10% off the £230 vehicle fare −£23 Offer price £227/);
      await route.locator("[data-belfast-dublin-offer-percent]").selectOption("7");
      assert.match(await example(), /£250 7% off the £230 vehicle fare −£16\.10 Offer price £233\.90/, "the example follows the percentage");
      assert.equal(await route.locator("[data-belfast-dublin-offer-percent] option").count(), 10);
      await routeMode("website-on").tap();
      await saveButton(route).tap();
      await until("the second-tap wording", async () => (await saveButton(route).innerText()).trim() === "Tap again to turn on for customers");
      assert.equal(worker.posts("belfast-dublin-offer"), 0);
      for (const width of [320, 390, 820, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const wide = await route.evaluate((el) => [el, ...el.querySelectorAll("button, p, span, dt, dd, li, select")].filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== "inline").length);
        assert.equal(wide, 0, `Belfast and Dublin offer: clipped text at ${width}px`);
        await route.screenshot({ path: join(shots, `${ENGINE}-belfast-dublin-offer-${width}.png`) });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await saveButton(route).tap();
      await says(route, "Saved. Changed");
      assert.deepEqual([worker.saved["belfast-dublin-offer"].website, worker.saved["belfast-dublin-offer"].whatsapp, worker.saved["belfast-dublin-offer"].percent, worker.posts("belfast-dublin-offer")], ["on", "off", 7, 1]);
      ok("Belfast and Dublin offer: off by default, 1 to 10%, a live example, a second tap to turn on, nothing clipped at 320 to 1280 px");

      // The reply is lost after the server stored the change.
      worker.save = { stores: true, answer: "no reply" };
      await dublin("show").tap();
      await saveButton(fare).tap();
      await says(fare, OWNER_PANEL_SAVED_ON_CHECK);
      assert.deepEqual([worker.saved["fare-explanation"].dublin, worker.posts("fare-explanation")], ["show", 3]);
      assert.ok(await chosen(dublin("show")));
      ok("reply lost after the server stored it: sent once, called saved only after reading the saved settings back");

      // The save never arrived. The switches go back to what is saved: no draft left to send by mistake.
      worker.save = { stores: false, answer: "no reply" };
      await dublin("off").tap();
      await saveButton(fare).tap();
      await says(fare, OWNER_PANEL_SAVE_NOT_SHOWN);
      assert.deepEqual([worker.saved["fare-explanation"].dublin, worker.posts("fare-explanation")], ["show", 4]);
      assert.ok((await chosen(dublin("show"))) && !(await chosen(dublin("off"))) && (await saveButton(fare).isDisabled()));
      ok("save that never arrived: not called saved, sent once, the switches show what is saved");

      // A server error after storing: the same care, with the second tap still asked for.
      worker.save = { stores: true, answer: 503 };
      await fareMode("phone-on").tap();
      await saveButton(fare).tap();
      await saveButton(fare).tap();
      await says(fare, OWNER_PANEL_SAVED_ON_CHECK);
      assert.deepEqual([worker.saved["fare-explanation"].phone, worker.posts("fare-explanation")], ["on", 5]);
      ok("server error on a save: read back before anything is said");

      // The settings were changed elsewhere after this page loaded: its draft is not sent.
      worker.saved["fare-explanation"] = { ...worker.saved["fare-explanation"], whatsapp: "off" };
      await fare.locator("[data-fare-explanation-when-above]").tap();
      await saveButton(fare).tap();
      await says(fare, OWNER_PANEL_CHANGED_ELSEWHERE);
      assert.equal(worker.posts("fare-explanation"), 5);
      assert.ok((await chosen(fareMode("whatsapp-off"))) && (await saveButton(fare).isDisabled()));
      assert.equal(worker.saved["fare-explanation"].whenAbove, "omit");
      ok("out-of-date page: nothing sent, the switches show what the server holds");

      // The server refuses: nothing changed, and the choice is still there to save after signing in.
      worker.save = { stores: false, answer: 401 };
      await fare.locator("[data-fare-explanation-when-above]").tap();
      await saveButton(fare).tap();
      await says(fare, `Not saved. ${OWNER_PANEL_KEY_REFUSED}`);
      assert.ok((await unlocked(fare)) && !(await saveButton(fare).isDisabled()));
      assert.equal(worker.posts("fare-explanation"), 6);
      ok("refused key on a save: said plainly, nothing changed");

      // No reply to the save, and the saved settings can't be read: locked, with the reason by the Save button.
      worker.save = { stores: true, answer: "no reply", thenSilent: true };
      await saveButton(fare).tap();
      await until("the panel locks", () => locked(fare), 20_000);
      const beside = fare.locator("[data-panel-unconfirmed]");
      await beside.waitFor();
      assert.match(await beside.innerText(), new RegExp(OWNER_PANEL_SAVE_UNKNOWN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(await fare.locator("[data-panel-load-failed]").innerText(), /Check saved settings/);
      assert.equal(worker.posts("fare-explanation"), 7, "the save is not sent again while its outcome is unknown");
      await fare.screenshot({ path: join(shots, `${ENGINE}-fare-locked-unknown.png`) });
      // Tapping a locked switch does nothing.
      await fareMode("whatsapp-on").tap({ force: true }).catch(() => undefined);
      assert.equal(worker.posts("fare-explanation"), 7);
      // "Check saved settings" is a read. Once the server answers, the panel knows and unlocks.
      delete worker.reads["fare-explanation"];
      await beside.getByRole("button", { name: "Check saved settings" }).tap();
      await says(fare, OWNER_PANEL_SAVED_ON_CHECK);
      assert.ok(await unlocked(fare));
      assert.deepEqual([worker.saved["fare-explanation"].whenAbove, worker.posts("fare-explanation")], ["show", 7]);
      ok("outcome unknown: every switch locked, the reason beside Save, the save never repeated; Check saved settings reads and unlocks");

      // The Irish illustration (#1427): turning it on for customers takes the second tap, and it changes nothing else.
      const irish = (mode: string) => fare.locator(`[data-fare-explanation-irish="${mode}"]`);
      const { irish: wasOff, updatedAt: _then, ...others } = worker.saved["fare-explanation"] as Record<string, unknown>;
      assert.ok(wasOff === "off" && (await chosen(irish("off"))));
      await irish("omit").tap();
      await saveButton(fare).tap();
      await until("the second-tap wording for the Irish figure", async () => (await saveButton(fare).innerText()).trim() === "Tap again to turn on for customers");
      assert.equal(worker.posts("fare-explanation"), 7);
      await saveButton(fare).tap();
      await says(fare, "Saved. Changed");
      const { irish: now, updatedAt: _now, ...same } = worker.saved["fare-explanation"] as Record<string, unknown>;
      assert.deepEqual([now, worker.posts("fare-explanation")], ["omit", 8]);
      assert.deepEqual(same, others);
      assert.match(await fare.locator("[data-fare-explanation-rate]").innerText(), /No recent exchange rate yet/);
      await fare.screenshot({ path: join(shots, `${ENGINE}-fare-irish-on.png`) });
      ok("Irish illustration: off to start with, a second tap to turn on, and no other choice moves");

      // Picture cards: the same panel behaviour.
      await cardMode("owner").tap();
      await saveButton(cards).tap();
      await says(cards, "Saved. Changed");
      await cardMode("on").tap();
      await saveButton(cards).tap();
      await until("the second-tap wording", async () => (await saveButton(cards).innerText()).trim() === "Tap again to turn on for customers");
      assert.deepEqual([worker.saved["picture-cards"].mode, worker.posts("picture-cards")], ["owner", 1]);
      await saveButton(cards).tap();
      await says(cards, "Saved. Changed");
      assert.deepEqual([worker.saved["picture-cards"].mode, worker.posts("picture-cards")], ["on", 2]);
      worker.save = { stores: true, answer: "no reply" };
      await cards.locator('input[type="checkbox"]').first().tap();
      await saveButton(cards).tap();
      await says(cards, OWNER_PANEL_SAVED_ON_CHECK);
      assert.deepEqual([(worker.saved["picture-cards"].kinds as Record<string, boolean>).booking_confirmed, worker.posts("picture-cards")], [false, 3]);
      ok("Picture cards: chosen and saved by touch, second tap to turn on, lost reply read back");

      await page.screenshot({ path: join(shots, `${ENGINE}-message-centre.png`), fullPage: true });
      assert.deepEqual(problems, []);
      for (const { method, url } of worker.asked) assert.ok((url === OFFER || url.startsWith(CENTRE)) && !url.includes(".."), `${method} ${url}`);
      await context.close();
    }

    // --- 2. The settings can't be loaded ---
    {
      const { context, worker, fare, cards } = await open(browser, origin, (w) => {
        w.reads["fare-explanation"] = "no reply";
        w.reads["picture-cards"] = "no reply";
      });
      // While it is still trying, the panel says it is loading, and is locked.
      await fare.locator("[data-panel-loading]").waitFor();
      assert.ok(await locked(fare));
      for (const panel of [fare, cards]) {
        const notice = panel.locator("[data-panel-load-failed]");
        await notice.waitFor({ timeout: 20_000 });
        const text = await notice.innerText();
        assert.ok(text.includes(OWNER_PANEL_UNREACHABLE) && text.includes("Nothing has been changed") && text.includes("Try again"), text);
        assert.ok(await locked(panel));
        // The reason is above the first switch, not below the last.
        const [noticeBox, firstSwitch] = [await notice.boundingBox(), await panel.locator('[role="radio"]').first().boundingBox()];
        assert.ok(noticeBox && firstSwitch && noticeBox.y + noticeBox.height <= firstSwitch.y, "the reason must be above the switches");
      }
      assert.ok(worker.asked.filter((a) => a.url === `${CENTRE}fare-explanation`).length >= 2, "the read was asked again by itself");
      assert.equal(worker.asked.filter((a) => a.method !== "GET").length, 0);
      await fare.screenshot({ path: join(shots, `${ENGINE}-fare-cannot-load.png`) });
      // Each panel's own Try again reads again and unlocks it.
      delete worker.reads["fare-explanation"];
      await fare.getByRole("button", { name: "Try again" }).tap();
      await until("Fare explanation unlocks after Try again", () => unlocked(fare));
      assert.ok(await locked(cards), "Picture cards has its own Try again");
      delete worker.reads["picture-cards"];
      await cards.getByRole("button", { name: "Try again" }).tap();
      await until("Picture cards unlock after Try again", () => unlocked(cards));
      ok("settings can't be loaded: loading shown, then the reason and Try again above the locked switches; Try again unlocks");
      await context.close();
    }

    // --- 3. The owner key is refused ---
    {
      const { context, worker, fare, cards } = await open(browser, origin, (w) => {
        w.reads["fare-explanation"] = 401;
        w.reads["picture-cards"] = 403;
      });
      for (const panel of [fare, cards]) {
        const notice = panel.locator("[data-panel-load-failed]");
        await notice.waitFor();
        assert.ok((await notice.innerText()).includes(OWNER_PANEL_KEY_REFUSED));
        assert.ok(await locked(panel));
      }
      assert.equal(worker.asked.filter((a) => a.url === `${CENTRE}fare-explanation`).length, 1, "a refusal is not asked again");
      ok("refused key: said plainly at the top, switches locked, not asked again");
      await context.close();
    }

    // --- 4. The end date for every 10% offer (owner, 1 Jan 2027): set, saved, read back and cleared, at each size ---
    for (const [width, scale] of [[320, 1], [390, 1], [820, 1], [1440, 1], [390, 1.5]] as const) {
      const { context, page, worker, problems } = await open(browser, origin);
      await page.setViewportSize({ width, height: 844 });
      if (scale !== 1) await page.addStyleTag({ content: `html{font-size:${scale * 100}%!important}` });
      const panel = page.locator("[data-owner-saved-quote-offer]"), ends = panel.locator("[data-offer-ends]"), note = panel.locator("[data-offer-ends-note]");
      const save = panel.locator("[data-offer-save]"), status = panel.getByRole("status");
      await until("the end date unlocks", async () => !(await ends.isDisabled()));
      assert.equal(await ends.inputValue(), "");
      assert.match(await note.innerText(), /^No end date/);
      assert.ok(await save.isDisabled(), "nothing to save yet");
      await ends.fill("2099-01-07T23:59");
      assert.match(await note.innerText(), /^New offers stop on Wednesday 7 January 2099, 11:59pm: the website, Belfast ⇄ Dublin, WhatsApp and Olivia\. Offers already sent keep their own deadline\.$/);
      assert.equal(await panel.locator("[data-offer-ends-chosen]").innerText(), "Chosen: Wednesday 7 January 2099, 11:59pm (UK time)");
      const faults = await panel.evaluate((el) => [...el.querySelectorAll("label, input, button, p")].filter((x) => x.getClientRects().length && (x.getBoundingClientRect().right > el.getBoundingClientRect().right + 1 || x.scrollWidth > x.clientWidth + 1 && x.tagName !== "INPUT")).map((x) => x.textContent));
      assert.deepEqual(faults, [], "nothing cut or outside the panel");
      assert.ok((await ends.boundingBox())!.height >= 44);
      await panel.screenshot({ path: join(shots, `${ENGINE}-offer-ends-${width}${scale === 1 ? "" : "-large-text"}.png`) });
      await save.tap();
      await until("it is saved", async () => (await status.innerText()) === "Saved.");
      assert.equal(worker.posts("saved-quote-offer"), 1);
      assert.deepEqual([worker.saved["saved-quote-offer"]!.endsAt, worker.saved["saved-quote-offer"]!.website], ["2099-01-07T23:59:00.000Z", "on"]);
      await page.reload();
      await until("it is read back", async () => (await ends.inputValue()) === "2099-01-07T23:59");
      assert.match(await panel.locator("[data-offer-ends-chosen]").innerText(), /^Chosen: Wednesday 7 January 2099/);
      await ends.fill("2026-01-07T23:59");
      assert.match(await note.innerText(), /^Wednesday 7 January 2026, 11:59pm has passed, so no new offers are given, even with a switch on\.$/);
      await panel.locator("[data-offer-ends-clear]").tap();
      assert.match(await note.innerText(), /^No end date/);
      await save.tap();
      await until("no end is saved", async () => worker.saved["saved-quote-offer"]!.endsAt === null && (await status.innerText()) === "Saved.");
      assert.deepEqual(problems, []);
      ok(`10% offers' end date at ${width}px${scale === 1 ? "" : " and 150% text"}: set, saved, read back and cleared`);
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
    rmSync(site, { recursive: true, force: true });
  }
  console.log(`Owner panel browser checks passed on ${ENGINE}: ${passed} groups.`);
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
