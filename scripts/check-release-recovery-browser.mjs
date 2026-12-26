/**
 * What a customer sees when a release goes out while they are using the site.
 * Needs a built site in out/. Serves it with the live site's caching (shortened from 10 minutes to
 * seconds), then "releases" a copy in which every script and style file has a new name: the worst case.
 * Nothing leaves this machine: address search, prices and routes are answered inside the page.
 *
 *   PLAYWRIGHT_BROWSER=webkit node scripts/check-release-recovery-browser.mjs
 *   OLD_SITE=/path/out NEW_SITE=/path/out  test two real builds instead (used for the before/after evidence)
 *   EXPECT=before  the releases as they were, with a control visit;  EXPECT=first  the first release with this change
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import * as playwright from "playwright";
import { keepPreviousReleaseFiles, LIST_NAME } from "./keep-previous-release-files.mjs";

const engine = process.env.PLAYWRIGHT_BROWSER || "chromium";
const work = mkdtempSync(join(tmpdir(), "matni-release-"));
const PAGE = "/transfers/belfast-to-dublin-airport/";
const MAX_AGE = 8;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A release in which every hashed file has a new name. */
function renamedRelease(source, target) {
  cpSync(source, target, { recursive: true });
  const base = join(target, "_next", "static");
  rmSync(join(base, LIST_NAME), { force: true });
  const names = new Map();
  const visit = (dir, job) => { for (const name of readdirSync(dir)) { const full = join(dir, name); if (statSync(full).isDirectory()) visit(full, job); job(dir, name); } };
  visit(base, (dir, name) => {
    const hash = name.match(/([0-9a-f]{16})\.(?:js|css)$/)?.[1];
    if (hash) names.set(hash, [...hash].reverse().join(""));
    if (existsSync(join(dir, name, "_buildManifest.js"))) names.set(name, [...name].reverse().join(""));
  });
  const all = new RegExp([...names.keys()].map((n) => n.replace(/[^\w]/g, "\\$&")).join("|"), "g");
  visit(target, (dir, name) => {
    if (!/\.(?:html|js|css|txt)$/.test(name) || statSync(join(dir, name)).isDirectory()) return;
    const before = readFileSync(join(dir, name), "utf8");
    const after = before.replace(all, (hash) => names.get(hash));
    if (after !== before) writeFileSync(join(dir, name), after);
  });
  visit(base, (dir, name) => { const next = name.replace(all, (hash) => names.get(hash)); if (next !== name) renameSync(join(dir, name), join(dir, next)); });
  return names.size;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".txt": "text/plain", ".json": "application/json", ".svg": "image/svg+xml", ".webp": "image/webp", ".avif": "image/avif", ".jpg": "image/jpeg", ".png": "image/png", ".woff2": "font/woff2" };
const live = { root: "", missing: [], pages: 0, block: null, delay: 0 };
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = normalize(join(live.root, path));
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  const found = file.startsWith(live.root) && existsSync(file) && !live.block?.test(path);
  if (live.delay && path.includes("/_next/static/")) await sleep(live.delay);
  if (path === PAGE) live.pages += 1;
  if (!found) {
    if (path.startsWith("/_next/static/") && !path.endsWith(LIST_NAME)) live.missing.push(path);
    res.writeHead(404, { "content-type": "text/html", "cache-control": `max-age=${MAX_AGE}` }).end("Not found");
    return;
  }
  const body = readFileSync(file);
  const etag = `"${createHash("md5").update(body).digest("hex")}"`;
  const headers = { etag, "cache-control": `max-age=${MAX_AGE}`, "content-type": TYPES[extname(file)] ?? "application/octet-stream" };
  if (req.headers["if-none-match"] === etag) return void res.writeHead(304, headers).end();
  res.writeHead(200, { ...headers, "content-length": body.length }).end(body);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
const release = (root, extra = {}) => Object.assign(live, { root, missing: [], pages: 0, block: null, delay: 0 }, extra);

/** Runs inside the page, not with request interception, which would switch the browser's cache off. */
function fakeOutsideWorld() {
  const address = "Belfast City Hall, Donegall Square, Belfast BT1 5GS, UK";
  const real = window.fetch.bind(window);
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  navigator.sendBeacon = () => true;
  window.fetch = async (input, init = {}) => {
    const url = new URL(String(input?.url ?? input), location.href);
    if (url.origin === location.origin) return real(input, init);
    if (url.pathname.includes("/route/v1/driving")) return json({ code: "Ok", routes: [{ distance: 160000, duration: 6600, geometry: { coordinates: [[-5.93, 54.59], [-6.24, 53.42]], type: "LineString" } }] });
    if (url.pathname.endsWith("/addresses")) return json(url.searchParams.has("id")
      ? { placeId: "test", address, formattedAddress: address, lat: 54.5964, lng: -5.9302, countryCode: "GB", postalCode: "BT1 5GS" }
      : { suggestions: [{ id: "test", label: address, mainText: "Belfast City Hall", secondaryText: "Donegall Square, Belfast BT1 5GS, UK" }] });
    if (url.pathname === "/pricing/public") return json(window.__pricing);
    if (url.pathname === "/quote/availability") return json({ blocked: false, available: true, alternativeTimes: [] });
    if (url.pathname === "/quote/calculate") return json({ ok: true, amount: 234, journeyFareGbp: 234, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, vehicleType: JSON.parse(init.body || "{}").vehicleType, returnJourney: false, distanceKm: 160, durationMinutes: 110 });
    throw new TypeError("Failed to fetch");
  };
}
const { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } = await import("../shared/owner-pricing-config.ts");
const pricing = { config: toPublicOwnerPricingConfig(defaultOwnerPricingSettings()) };

const DEVICES = {
  iPhone: { ...playwright.devices["iPhone 15"] },
  Android: { ...playwright.devices["Pixel 7"] },
  desktop: { viewport: { width: 1440, height: 900 } },
};
if (engine === "webkit") delete DEVICES.Android;
else for (const device of Object.values(DEVICES)) delete device.defaultBrowserType;

const isBroken = (page) => page.evaluate(() => /Application error/.test(document.body.innerText));
async function findAddress(page) {
  // The cookie notice can cover the suggestions on a small screen: answer it first, as a customer would.
  const decline = page.getByRole("button", { name: /^(Decline|Reject) all$/i }).first();
  await decline.click({ timeout: 2500 }).catch(() => {});
  await page.locator("#pickup").fill("Belfast City Hall", { timeout: 5000 });
  await page.getByRole("button", { name: /Belfast City Hall.*Donegall/s }).first().click({ timeout: 6000 });
}
async function formWorks(page) { try { await findAddress(page); return true; } catch { return false; } }
async function getQuote(page) {
  await page.waitForTimeout(1200);
  await findAddress(page);
  await page.locator("#date").fill(new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10));
  await page.locator("#time").fill("12:00");
  for (const [id, value] of [["passengers", "2"], ["suitcases", "0"]]) {
    const select = page.locator(`select#quote-section-${id}`);
    if (await select.isVisible().catch(() => false)) await select.selectOption(value);
  }
  await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
  await page.locator('[data-quote-fare-status="ready"]').first().waitFor({ state: "attached", timeout: 20000 });
  await page.waitForTimeout(800);
}
async function finishDetails(page) {
  const dialog = page.locator("[data-quote-action-dialog]");
  if (await dialog.count()) { await dialog.getByRole("button", { name: /close|✕|×/i }).first().click(); await dialog.waitFor({ state: "detached" }); }
  await page.getByRole("button", { name: /^(BOOK THIS TRANSFER|Continue (with|to booking))/ }).locator("visible=true").first().click();
  await page.locator("#name").waitFor({ timeout: 10000 });
  await page.locator("#name").fill("Preview Test");
  await page.locator("#mobile").fill("07700900123");
  await page.locator("#email").fill("preview@example.invalid");
  const summary = await page.locator("#quote-price-summary").innerText();
  return /Belfast City Hall/.test(summary) && /Dublin Airport/.test(summary) && (await page.locator("#name").inputValue()) === "Preview Test";
}
const message = (page) => page.locator("#matni-page-recovery");

/** Looks at the site, opens the route page a little later, leaves; the release goes out; comes back while
 *  the browser still trusts its copy of the page but no longer its copies of the older files. */
async function comesBack(page, before, after) {
  release(before);
  await page.goto(`${base}/`, { waitUntil: "load" });
  await sleep(MAX_AGE * 700);
  await page.goto(`${base}${PAGE}?gclid=test-click`, { waitUntil: "load" });
  await page.goto("about:blank");
  after();
  await sleep(MAX_AGE * 450);
  await page.goto(`${base}${PAGE}?gclid=test-click`, { waitUntil: "load" }).catch(() => {}); // a refresh may interrupt it
  await page.waitForTimeout(3000);
}

const results = [];
const browser = await playwright[engine].launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE || undefined });
async function scenario(name, device, run) {
  const context = await browser.newContext({ ...DEVICES[device] });
  await context.addInitScript(`window.__pricing=${JSON.stringify(pricing)};(${fakeOutsideWorld})()`);
  const page = await context.newPage();
  try { const note = await run(page); results.push([device, name, "pass", note ?? ""]); }
  catch (error) { results.push([device, name, "FAIL", String(error.message).split("\n")[0].slice(0, 170)]); }
  finally { await context.close(); }
  console.log(results.at(-1).join(" | "));
}

try {
  const oldSite = process.env.OLD_SITE || "out";
  const old = join(work, "old"); cpSync(oldSite, old, { recursive: true });
  const bare = join(work, "bare"); // the release as it was published before this change
  if (process.env.NEW_SITE) cpSync(process.env.NEW_SITE, bare, { recursive: true });
  else console.log(`${renamedRelease(old, bare)} file names changed in the test release`);
  const kept = join(work, "kept"); // the same release with earlier files kept
  cpSync(bare, kept, { recursive: true });
  release(old);
  const first = await keepPreviousReleaseFiles({ site: base, out: kept });
  assert.ok(first.kept > 0, "earlier files must be kept");
  console.log(`${engine} ${browser.version()}`);

  const before = process.env.EXPECT === "before";
  for (const device of Object.keys(DEVICES)) {
    const target = before ? bare : kept;
    await scenario("comes back just after a release", device, async (page) => {
      await comesBack(page, old, () => release(target));
      assert.equal(await isBroken(page), false, "Application error shown");
      const missing = live.missing.length;
      assert.ok(await formWorks(page), `page looks normal but the quote form does not respond (${missing} files missing)`);
      assert.equal(missing, 0);
    });
    await scenario("journey entered, release, opens the map, books", device, async (page) => {
      release(old); await page.goto(`${base}${PAGE}`, { waitUntil: "load" }); await getQuote(page);
      release(target);
      await page.getByRole("button", { name: /View route|route/i }).locator("visible=true").first().click();
      await page.waitForTimeout(2500);
      assert.equal(await isBroken(page), false, "Application error shown: journey lost");
      assert.ok(await finishDetails(page), "journey or details lost");
      assert.deepEqual(live.missing, []);
    });
    if (before) {
      // Control: without a release in between, the same steps must work, or the failures above prove nothing.
      await scenario("control: same visit, no release", device, async (page) => {
        await comesBack(page, old, () => {});
        assert.ok(await formWorks(page), "control failed");
      });
      continue;
    }

    if (process.env.EXPECT === "first") continue; // the old site is from before this change, so it has no safety net

    // The safety net, with no earlier files kept.
    await scenario("safety net: one refresh, then the form works", device, async (page) => {
      await comesBack(page, old, () => release(bare));
      assert.ok(live.missing.length > 0, "test must have missing files");
      assert.equal(await isBroken(page), false);
      assert.equal(live.pages, 1, "exactly one refresh");
      assert.match(page.url(), /gclid=test-click/, "ad click ID kept");
      assert.ok(await formWorks(page), "form must respond after the refresh");
      assert.equal(await message(page).count(), 0);
    });
    await scenario("safety net: file never comes back, no refresh loop", device, async (page) => {
      release(old, { block: /\/chunks\/webpack-/ });
      await page.goto(`${base}${PAGE}`, { waitUntil: "load" }).catch(() => {});
      await page.waitForTimeout(6000);
      assert.equal(live.pages, 2, "one automatic refresh and no more");
      assert.ok(await message(page).isVisible(), "message with a Refresh button");
      await message(page).getByRole("button").click(); await page.waitForTimeout(3000);
      assert.equal(live.pages, 3, "the button refreshes once");
    });
    await scenario("safety net: never refreshes once details are being typed", device, async (page) => {
      release(old, { block: /\/chunks\/app\/transfers\//, delay: 1500 });
      await page.goto(`${base}${PAGE}`, { waitUntil: "commit" });
      await page.locator("#pickup").fill("1 Example Street", { timeout: 10000 });
      await page.waitForTimeout(6000);
      assert.equal(live.pages, 1, "no automatic refresh");
      assert.ok(await message(page).isVisible() || !(await isBroken(page)));
    });
    await scenario("safety net: storage blocked, never refreshes by itself", device, async (page) => {
      await page.addInitScript(() => { Storage.prototype.setItem = () => { throw new Error("blocked"); }; });
      release(old, { block: /\/chunks\/webpack-/ });
      await page.goto(`${base}${PAGE}`, { waitUntil: "load" }); await page.waitForTimeout(3000);
      assert.equal(live.pages, 1);
      assert.ok(await message(page).isVisible());
    });
    await scenario("map file missing: the booking carries on", device, async (page) => {
      release(old); await page.goto(`${base}${PAGE}`, { waitUntil: "load" }); await getQuote(page);
      release(bare);
      await page.getByRole("button", { name: /View route|route/i }).locator("visible=true").first().click();
      await page.locator("[data-map-unavailable]").waitFor({ timeout: 8000 });
      assert.ok(await finishDetails(page), "journey or details lost");
      assert.equal(live.pages, 0, "no refresh");
    });
    await scenario("ordinary visit: nothing happens", device, async (page) => {
      release(old); await page.goto(`${base}${PAGE}`, { waitUntil: "load" }); await page.waitForTimeout(2000);
      assert.equal(live.pages, 1); assert.equal(await message(page).count(), 0);
      assert.ok(await formWorks(page), "the quote form must respond");
      assert.equal(await page.evaluate(() => sessionStorage.getItem("matni-page-recovery")), null);
    });
  }
} finally {
  await browser.close(); server.close(); rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((row) => row[2] === "FAIL");
console.log(`\n${engine}: ${results.length - failed.length} of ${results.length} passed`);
if (failed.length) process.exitCode = 1;
