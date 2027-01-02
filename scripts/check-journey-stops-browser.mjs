/**
 * Start the site first with NEXT_PUBLIC_ADDRESSES_API_URL=http://localhost:8787/addresses and
 * NEXT_PUBLIC_BOOKINGS_API_URL=http://localhost:8787/bookings: nothing listens there, this check answers it.
 *
 * Add a stop (#1462) on the owner's private page, phone to desktop, with the real Worker code behind it and invented places.
 *   PREVIEW_URL=http://127.0.0.1:3000 NODE_OPTIONS="--require=./scripts/test-safety/guard.cjs" node --import tsx scripts/check-journey-stops-browser.mjs
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, webkit } from "playwright";
import { SERVED_AIRPORTS } from "../shared/served-airports.ts";
import { standardFareTestDate } from "./lib/standard-fare-date.ts";
import { mockOutside } from "./lib/mock-outside.ts";
import workerModule from "../workers/addresses/src/index.ts";

const worker = workerModule.default ?? workerModule;
const base = process.env.PREVIEW_URL ?? "http://127.0.0.1:3000";
const KEY = "invented-owner-key";
const bfs = SERVED_AIRPORTS.find((a) => a.code === "BFS");
const PLACES = {
  "place-bangor": { lat: 54.66, lng: -5.67, address: "5 Sample Road, Bangor, UK" },
  "place-lisburn": { lat: 54.512, lng: -6.045, address: "12 Example Street, Lisburn, UK" },
  "place-moira": { lat: 54.48, lng: -6.23, address: "3 Sample Road, Moira, UK" },
  "place-newry": { lat: 54.176, lng: -6.349, address: "8 Example Street, Newry, UK" },
};
const road = (request) => {
  const pts = new URL(request.url).pathname.split("/driving/")[1].split(";").map((p) => p.split(",").map(Number));
  let km = 0;
  for (let i = 1; i < pts.length; i++) km += Math.hypot((pts[i][1] - pts[i - 1][1]) * 111.2, (pts[i][0] - pts[i - 1][0]) * 64.5) * 1.3;
  return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 60 }] });
};
mockOutside({
  "places.googleapis.com": (request) => {
    const id = decodeURIComponent(new URL(request.url).pathname.split("/").at(-1));
    const hit = PLACES[id];
    return hit ? Response.json({ id, formattedAddress: hit.address, location: { latitude: hit.lat, longitude: hit.lng } }) : new Response(null, { status: 404 });
  },
  "router.project-osrm.org": road, "routing.openstreetmap.de": road,
});
function invented() {
  const saved = new Map();
  return {
    OWNER_ACCESS_KEY: KEY, GOOGLE_PLACES_API_KEY: "mock-google",
    TRACKING_STORE: {
      async get(key, type) { const v = saved.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
      async put(key, value) { saved.set(key, value); }, async delete(key) { saved.delete(key); }, async list() { return { keys: [], list_complete: true }; },
    },
  };
}
await mkdir("test-results/journey-stops", { recursive: true });
const engine = process.env.PLAYWRIGHT_BROWSER === "webkit" ? "webkit" : "chromium";
const browser = await (engine === "webkit" ? webkit : chromium).launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
try {
  for (const width of [320, 390, 430, 820, 1440]) {
    const env = invented();
    const page = await (await browser.newContext({ viewport: { width, height: 844 } })).newPage();
    const errors = [], asked = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.port !== "8787") return ["127.0.0.1", "localhost"].includes(url.hostname) ? route.continue() : route.abort();
      const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      if (url.pathname === "/addresses") {
        const id = url.searchParams.get("id");
        if (id && PLACES[id]) return route.fulfill({ json: { ...PLACES[id], formattedAddress: PLACES[id].address, displayAddress: PLACES[id].address, placeId: id, countryCode: "GB" }, headers: cors });
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return route.fulfill({ json: { suggestions: Object.entries(PLACES).filter(([, p]) => p.address.toLowerCase().includes(q)).map(([placeId, p]) => ({ id: placeId, label: p.address, address: p.address, mainText: p.address.split(", ")[0], secondaryText: p.address.split(", ").slice(1).join(", ") })) }, headers: cors });
      }
      if (!url.pathname.includes("with-stops") && !url.pathname.includes("journey-stops")) return route.abort();
      asked.push(url.pathname);
      const reply = await worker.fetch(new Request(request.url(), { method: request.method(), headers: { "X-Owner-Key": request.headers()["x-owner-key"] ?? "", "Content-Type": "application/json" }, body: request.postData() ?? undefined }), env, { waitUntil() {} });
      return route.fulfill({ status: reply.status, body: await reply.text(), headers: { ...cors, "Content-Type": "application/json" } });
    });
    await page.addInitScript((key) => sessionStorage.setItem("matni-owner-key", key), KEY);
    await page.goto(`${base}/owner/add-a-stop/`, { waitUntil: "load", timeout: 120_000 });
    const sw = page.locator("[data-stops-switch]"), trial = page.locator("[data-stops-trial]");
    await page.getByText("Choose Owner only and save to try a price.").waitFor({ timeout: 60_000 }).catch(async (error) => { await page.screenshot({ path: `test-results/journey-stops/${engine}-${width}-failed.png` }); throw new Error(`${(await page.locator("main").innerText()).slice(0, 400)} | ${errors.join(" | ")} | asked ${asked.join()}`, { cause: error }); });
    assert.equal(await sw.getByRole("radio", { name: "Off" }).getAttribute("aria-checked"), "true");
    assert.equal(await sw.getByRole("radio", { name: "On", exact: true }).isDisabled(), true);
    assert.equal(await trial.count(), 0, "off: nothing to try");
    await sw.getByRole("radio", { name: "Owner only" }).click();
    await sw.getByRole("button", { name: "Save" }).click();
    await sw.getByText("Saved. Add a stop: Off → Owner only").waitFor();

    const pick = async (box, typed, choose) => {
      await box.click();
      await box.pressSequentially(typed, { delay: 15 });
      await page.locator(".address-suggestions").getByText(choose).first().click({ timeout: 15_000 });
    };
    assert.equal(await trial.locator("[data-journey-stop]").count(), 0, "no stop rows until one is added");
    await pick(trial.locator("#trial-pickup"), "Bangor", "Bangor");
    await pick(trial.locator("#trial-dropoff"), "Belfast International", /International/);
    await page.screenshot({ path: `test-results/journey-stops/${engine}-${width}-before.png`, fullPage: true });
    const add = trial.locator('[data-add-stop="outbound"]');
    assert.ok((await add.boundingBox()).height >= 44);
    await add.click();
    const first = trial.locator('[data-journey-stops="outbound"] input[role=combobox]').first();
    assert.equal(await first.evaluate((node) => node === document.activeElement), true, "the new box is ready to type in");
    await trial.getByRole("button", { name: "Get price" }).click();
    await trial.getByText("Choose this stop from the suggestions, or remove it.").waitFor();
    await pick(first, "Lisburn", "Lisburn");
    await add.click();
    await pick(trial.locator('[data-journey-stops="outbound"] input[role=combobox]').nth(1), "Moira", "Moira");
    await trial.getByRole("radio", { name: "Return" }).click();
    await trial.getByText("Your return goes straight back unless you add a stop.").waitFor();
    const date = standardFareTestDate(30), home = standardFareTestDate(37);
    await trial.getByLabel("Date", { exact: true }).fill(date); await trial.getByLabel("Time", { exact: true }).fill("12:00");
    await trial.getByLabel("Return date").fill(home); await trial.getByLabel("Return time").fill("12:00");
    await trial.locator('[data-add-stop="return"]').click();
    await pick(trial.locator('[data-journey-stops="return"] input[role=combobox]').first(), "Newry", "Newry");
    await trial.getByRole("button", { name: "Get price" }).click();
    const result = trial.locator("[data-stops-result]");
    await result.waitFor({ timeout: 20_000 });
    const text = await result.innerText();
    assert.match(text, /Via 12 Example Street, Lisburn, UK, then 3 Sample Road, Moira, UK/);
    assert.match(text, /Via 8 Example Street, Newry, UK/);
    assert.match(text, /3 stops at £5\s+£15/);
    assert.match(text, /can't be booked/);
    assert.match(text, /Return discount on the stops\s+−£/);
    const pence = (value) => Math.round(Number(value.replace(/[^\d.]/g, "")) * 100) * (value.includes("−") ? -1 : 1);
    const parts = (await result.locator("dd").allInnerTexts()).map(pence);
    assert.equal(parts.reduce((sum, part) => sum + part, 0), pence(await result.locator("p").first().innerText()), "the parts add up to the price");
    await page.screenshot({ path: `test-results/journey-stops/${engine}-${width}-price.png`, fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
    const boxes = await trial.locator("input[role=combobox]").evaluateAll((nodes) => nodes.map((node) => { const s = getComputedStyle(node); return `${s.webkitTextFillColor} on ${s.backgroundColor}`; }));
    assert.equal(boxes.length, 5);
    for (const look of boxes) assert.match(look, /^rgb\(7, 28, 56\) on rgb\(255, 255, 255\)$/, "navy text on a white box");
    for (const hint of await trial.locator(".quote-secondary").all()) {
      const colour = await hint.evaluate((node) => getComputedStyle(node).color);
      assert.ok(colour.match(/\d+/g).slice(0, 3).every((part) => Number(part) <= 130), `the hint can be read on white: ${colour}`);
    }
    for (const block of await trial.locator("[data-journey-stops]").all()) assert.equal(await block.evaluate((node) => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)");
    assert.ok((await trial.boundingBox()).width <= 576, "a readable width on a laptop");

    await trial.getByRole("button", { name: "Remove stop 1" }).click();
    assert.equal(await result.count(), 0, "changing a stop takes the old price away");
    assert.equal(await trial.locator('[data-journey-stops="outbound"] input[role=combobox]').first().inputValue(), "3 Sample Road, Moira, UK", "the other stop stays");
    await add.click(); await add.click();
    assert.equal(await add.count(), 0, "three at most");
    assert.deepEqual(errors, []);
    assert.equal(asked.filter((path) => path.includes("with-stops")).length, 1, "one price request");
    console.log(`OK  ${engine} ${width}px: off first, owner only, stops added and removed in order, return separate, price adds up`);
    await page.context().close();
  }
} finally {
  await browser.close();
}
process.exit(0);
