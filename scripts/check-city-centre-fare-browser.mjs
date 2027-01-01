/**
 * The city centre price in the dashboard's Pricing screen, on a phone and a laptop: switch on, save, reload, bad price.
 *   PREVIEW_URL=http://127.0.0.1:3000 npx tsx scripts/check-city-centre-fare-browser.mjs
 * Isolated pricing preview only: settings live in the page, and any outside request is refused.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config.ts";
import { defaultProfitabilitySettings } from "../src/lib/owner-profitability-settings.ts";

const base = process.env.PREVIEW_URL ?? "http://127.0.0.1:3000";
await mkdir("test-results/city-centre-fare", { recursive: true });
const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await (await browser.newContext({ viewport: { width, height: 844 } })).newPage();
    let writes = 0;
    await page.route("**/*", (route) => {
      if (["127.0.0.1", "localhost"].includes(new URL(route.request().url()).hostname)) return route.continue();
      if (route.request().method() !== "GET") writes += 1;
      return route.abort();
    });
    const { cityCentreFare: _absent, ...stored } = defaultOwnerPricingSettings();
    void _absent;
    await page.addInitScript((s) => { sessionStorage.getItem("matni:preview-pricing-settings") ?? sessionStorage.setItem("matni:preview-pricing-settings", JSON.stringify(s)); },
      { ...stored, terminalAccess: { bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true }, profitability: defaultProfitabilitySettings() });
    await page.goto(`${base}/owner/pricing-preview/`, { waitUntil: "load" });
    const card = page.locator("[data-city-centre-fare]");
    await card.waitFor({ timeout: 90_000 });
    const toggle = card.locator("#city-centre-fare-enabled");
    const price = card.getByLabel("Saloon price, one way (weekday daytime)");
    const night = card.getByLabel("Extra at night");
    const save = page.getByRole("button", { name: "Save Changes", exact: true });
    await card.getByText("It includes the £4.00 Terminal Access charge").waitFor({ timeout: 30_000 }); // his own settings have loaded
    const isOn = async () => (await toggle.getAttribute("aria-checked")) ?? String(await toggle.isChecked());
    assert.equal(await isOn(), "false", "settings saved before this existed: off");
    assert.equal(Number(await price.inputValue()), 29);
    assert.equal(Number(await night.inputValue()), 9);
    await toggle.click();
    await page.addStyleTag({ content: "[data-pricing-save-bar],.fixed,.sticky{visibility:hidden}" }).then((tag) => card.screenshot({ path: `test-results/city-centre-fare/${width}.png` }).then(() => tag.evaluate((node) => node.remove())));
    await price.fill("5");
    assert.equal(await save.isDisabled(), true, "a price below the limit can't be saved");
    await price.fill("29");
    await night.fill("8");
    await card.scrollIntoViewIfNeeded();
    await save.click();
    const dialog = page.getByRole("dialog", { name: "Confirm pricing changes" });
    assert.match(await dialog.innerText(), /Belfast city centre ↔ Belfast City Airport price/);
    await dialog.getByRole("button", { name: "Save Pricing", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload({ waitUntil: "load" });
    await card.waitFor({ timeout: 90_000 });
    await page.waitForFunction(() => document.querySelector("#city-centre-fare-enabled")?.getAttribute("aria-checked") === "true" || document.querySelector("#city-centre-fare-enabled")?.checked === true);
    assert.equal(Number(await price.inputValue()), 29);
    assert.equal(Number(await night.inputValue()), 8);
    // Belfast International: its own box, off at first, £57, and saving it leaves the City Airport box alone.
    const bfs = page.locator("[data-bfs-city-centre-fare]");
    const bfsToggle = bfs.locator("#bfs-city-centre-fare-enabled");
    assert.notEqual(await bfsToggle.getAttribute("aria-checked"), "true");
    assert.equal(Number(await bfs.getByLabel("Saloon price, one way (weekday daytime)").inputValue()), 57);
    assert.equal(Number(await bfs.getByLabel("Extra at night").inputValue()), 0);
    await bfs.getByText("It includes the £5.00 Terminal Access charge").waitFor();
    await bfsToggle.click();
    await page.addStyleTag({ content: "[data-pricing-save-bar],.fixed,.sticky{visibility:hidden}" }).then((tag) => bfs.screenshot({ path: `test-results/city-centre-fare/bfs-${width}.png` }).then(() => tag.evaluate((node) => node.remove())));
    await save.click();
    assert.match(await dialog.innerText(), /Belfast city centre ↔ Belfast International price/);
    await dialog.getByRole("button", { name: "Save Pricing", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload({ waitUntil: "load" });
    await bfs.waitFor({ timeout: 90_000 });
    await page.waitForFunction(() => document.querySelector("#bfs-city-centre-fare-enabled")?.getAttribute("aria-checked") === "true" || document.querySelector("#bfs-city-centre-fare-enabled")?.checked === true);
    assert.equal(Number(await night.inputValue()), 8);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(writes, 0);
    console.log(`OK  ${width}px: off at first, bad price refused, switched on, listed before saving, kept after reload`);
  }
} finally {
  await browser.close();
}
