/**
 * The Add a stop preview (#1462): the site's own quote form with stops, no sign-in, made-up addresses, and not one
 * request to a server of ours or anyone else's.
 *   PREVIEW_URL=http://127.0.0.1:3000 NODE_OPTIONS="--require=./scripts/test-safety/guard.cjs" node --import tsx scripts/check-add-a-stop-preview-browser.mjs
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, webkit } from "playwright";

const base = process.env.PREVIEW_URL ?? "http://127.0.0.1:3000";
const engine = process.env.PLAYWRIGHT_BROWSER === "webkit" ? "webkit" : "chromium";
const folder = "test-results/journey-stops";
await mkdir(folder, { recursive: true });
const browser = await (engine === "webkit" ? webkit : chromium).launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const pounds = (text) => Math.round(Number(text.replace(/[^\d.]/g, "")) * 100) * (/[−-]/.test(text) ? -1 : 1);
try {
  for (const width of [320, 390, 430, 820, 1440]) {
    const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
    const errors = [], outside = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(base).origin) return route.continue();
      outside.push(`${route.request().method()} ${url.host}${url.pathname}`);
      return route.abort();
    });
    await page.addInitScript(() => localStorage.setItem("matni-cookie-consent", "essential"));
    await page.goto(`${base}/owner/pricing-preview/stops/`, { waitUntil: "load", timeout: 120_000 });
    const main = page.locator("[data-add-a-stop-preview]");
    await main.waitFor({ timeout: 60_000 });
    const decline = page.getByRole("button", { name: /decline all/i });
    await decline.waitFor({ timeout: 6_000 }).then(() => decline.click()).catch(() => {});
    await main.getByText("with example mileage and prices").waitFor();
    const pick = async (box, typed, choose) => {
      await box.click();
      await box.pressSequentially(typed, { delay: 15 });
      await page.locator(".address-suggestions").getByText(choose).first().click({ timeout: 15_000 });
    };
    const stops = (way) => main.locator(`[data-journey-stops="${way}"]`);
    const box = (way, i = 0) => stops(way).locator("input[role=combobox]").nth(i);
    const add = (way) => main.locator(`[data-add-stop="${way}"]`);
    assert.equal(await main.locator("[data-journey-stop]").count(), 0, "only the button until a stop is added");
    await pick(main.locator("input#pickup"), "Bangor", "Sample Road");
    await main.locator('[data-quick-pick="BFS"]:visible').first().click();
    assert.match(await main.locator("input#dropoff").inputValue(), /International/);
    const after = async (a, b) => { const [x, y] = [await a.boundingBox(), await b.boundingBox()]; assert.ok(y.y >= x.y + x.height - 1, `in order down the form: ${JSON.stringify([x, y])}`); };
    await after(main.locator("input#dropoff"), add("outbound"));
    await after(add("outbound"), main.locator("#quote-section-passengers"));
    await after(add("outbound"), main.getByRole("button", { name: /^Return/ }).locator("visible=true"));
    assert.ok((await add("outbound").boundingBox()).height >= (width >= 1200 ? 36 : 44), "easy to tap");
    await page.screenshot({ path: `${folder}/preview-${engine}-${width}-form.png`, fullPage: true });

    const submit = main.locator("[data-get-fixed-price]");
    await submit.click();
    const total = async () => pounds(await main.locator("[data-preview-price] p.text-4xl").innerText());
    const adds = async () => { const all = (await main.locator("[data-preview-price] dd").allInnerTexts()).map(pounds); assert.equal(all.slice(0, -1).reduce((x, y) => x + y, 0), all.at(-1), "the parts add up"); assert.equal(all.at(-1), await total()); return all; };
    await adds();
    const direct = await total();
    assert.ok(direct >= 4500 && direct < 15000, `a sensible example: ${direct}`);
    await add("outbound").click();
    assert.equal(await main.locator("[data-preview-price]").count(), 0, "a change takes the old price away");
    assert.equal(await box("outbound").evaluate((node) => node === document.activeElement), true);
    await submit.click();
    await main.getByText("Choose this stop from the suggestions, or remove it.").waitFor();
    await pick(box("outbound"), "Lisburn", "Example Street");
    await add("outbound").click();
    await pick(box("outbound", 1), "Antrim", "Sample Road");
    await submit.click();
    await main.getByText("2 stops at £5").waitFor();
    await adds();
    assert.ok((await total()) >= direct + 1000);
    assert.match(await main.locator('[data-preview-leg="outbound"]').innerText(), /Bangor[\s\S]*Stop 1:[\s\S]*Lisburn[\s\S]*Stop 2:[\s\S]*Antrim[\s\S]*International/);

    assert.equal(await add("return").count(), 0, "no return stops on a one-way");
    await main.getByRole("button", { name: /^Return/ }).locator("visible=true").click();
    await main.getByText("Your return goes straight back unless you add a stop.").waitFor();
    await add("return").click();
    await pick(box("return"), "Newry", "Example Street");
    await after(main.getByRole("button", { name: /^Return/ }).locator("visible=true"), box("return"));
    // Every word in the stop rows, in the colour it is really drawn, against the panel it is really on.
    const faint = await main.locator("[data-journey-stops] :is(span, button, p)").evaluateAll((nodes) => nodes.filter((node) => !node.closest(".grid-rows-\\[0fr\\]") && node.checkVisibility() && node.getClientRects().length && node.clientWidth > 2 && [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).flatMap((node) => {
      const parse = (c) => c.match(/[\d.]+/g).map(Number), lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      let back = node, colour = [0, 0, 0, 0];
      while (back && (colour[3] ?? 1) < 0.9) { colour = parse(getComputedStyle(back).backgroundColor); back = back.parentElement; }
      const a = lum(parse(getComputedStyle(node).webkitTextFillColor)), b = lum(colour), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      return ratio >= 4.5 ? [] : [`${node.textContent.trim().slice(0, 40)} ${ratio.toFixed(1)}`];
    }));
    assert.deepEqual(faint, [], "all lettering can be read");
    await page.screenshot({ path: `${folder}/preview-${engine}-${width}-stops.png`, fullPage: true });
    await submit.click();
    await main.getByText("3 stops at £5").waitFor();
    const parts = await adds();
    assert.equal(parts.at(-2), -Math.round((parts[0] + parts[1] + parts[2]) * 0.05 + 1e-6), "5% off the fare, the extra miles and the stops");
    await page.waitForTimeout(600);
    const benefits = main.locator("[data-d2-benefits]");
    if (await benefits.isVisible()) {
      const lowest = await benefits.evaluate((list) => Math.max(...[...list.querySelectorAll("span")].map((word) => word.getBoundingClientRect().bottom)));
      assert.ok((await main.locator("[data-preview-price]").boundingBox()).y >= lowest, "the price box is clear of the benefits");
    }
    await page.screenshot({ path: `${folder}/preview-${engine}-${width}-price.png`, fullPage: true });

    await stops("outbound").getByRole("button", { name: "Remove stop 1" }).click();
    assert.match(await box("outbound").inputValue(), /Antrim/);
    await add("outbound").click(); await add("outbound").click();
    assert.equal(await add("outbound").count(), 0, "three at most");
    for (const input of await main.locator("input[role=combobox]").all()) {
      const look = await input.evaluate((node) => { const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).map(Number); return (r * 299 + g * 587 + b * 114) / 1000; }; let n = node, back = "rgba(0, 0, 0, 0)"; while (n && /, 0\)$|transparent/.test(back)) { back = getComputedStyle(n).backgroundColor; n = n.parentElement; } return { ink: lum(getComputedStyle(node).webkitTextFillColor), back: lum(back), raw: back }; });
      assert.ok(Math.abs(look.ink - look.back) > 110, `lettering can be read: ${JSON.stringify(look)}`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
    assert.deepEqual(errors, []);
    assert.deepEqual(outside.filter((request) => /address|quote|worker|8787|google\w*apis|osrm|openstreetmap|stripe/i.test(request)), [], "nothing looked up, priced or saved anywhere");
    console.log(`OK  ${engine} ${width}px: preview works with no sign-in and no server`);
    await page.context().close();
  }
} finally {
  await browser.close();
}
process.exit(0);
