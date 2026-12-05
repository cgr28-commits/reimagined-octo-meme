// Read-only: preview quote (no booking). Measures luggage lines on the vehicle cards at phone widths.
import { webkit, chromium, devices } from "playwright";
const URL = "https://claude-luggage-wording.my-airport-taxi-ni-preview.pages.dev/belfast-grand-central-station-taxi/";
const BLOCK = /googletagmanager|google-analytics|googleadservices|doubleclick|clarity\.ms|facebook|\/quote-leads|\/track|beacon/i;
for (const [engine, dev, name] of [[webkit, devices["iPhone SE"], "iphone-se-320"], [webkit, devices["iPhone 15"], "iphone15-393"], [chromium, devices["Pixel 7"], "pixel7-412"]]) {
  const b = await engine.launch();
  const ctx = await b.newContext({ ...dev });
  await ctx.route("**/*", (r) => (BLOCK.test(r.request().url()) ? r.abort() : r.continue()));
  const p = await ctx.newPage();
  try {
    await p.goto(URL, { waitUntil: "networkidle" });
    const wall = p.locator("[data-cookie-consent-overlay]"); if (await wall.count()) await wall.locator("button").filter({ hasText: /decline/i }).first().click().catch(() => {});
    await p.waitForTimeout(800);
    const xm = p.locator("[data-christmas-welcome]"); if (await xm.count()) { const c = xm.locator('button[aria-label*="lose" i], button:has-text("Close"), button:has-text("Skip")').first(); if (await c.count()) await c.click().catch(() => {}); else await p.keyboard.press("Escape"); }
    await p.waitForTimeout(600);
    const inputs = p.locator('input[role="combobox"]');
    async function pick(idx, text, want) {
      const inp = inputs.nth(idx); await inp.click(); await inp.fill(""); await inp.type(text, { delay: 50 }); await p.waitForTimeout(2500);
      const opts = p.locator('[role="listbox"] [role="option"]');
      const t = opts.filter({ hasText: want }).first(); if (await t.count()) await t.click().catch(async () => t.locator("button").first().click({ force: true }));
      await p.waitForTimeout(2000);
    }
    await pick(0, "Belfast City Hall", "Donegall Square");
    await pick(1, "Belfast International Airport", "Aldergrove");
    await p.locator('input[aria-label="Pickup date"], input[type="date"]').first().fill("2027-01-20").catch(() => {});
    await p.locator('input[aria-label="Pickup time"], input[type="time"]').first().fill("12:00").catch(() => {});
    const sels = p.locator("select");
    for (let i = 0; i < await sels.count(); i++) { const lab = await sels.nth(i).evaluate((s) => s.closest("label,div")?.textContent ?? ""); if (/Passengers|Suitcases/i.test(lab)) await sels.nth(i).selectOption("2").catch(() => {}); }
    await p.getByRole("button", { name: /Get My Fixed Price/i }).first().click({ timeout: 8000 }).catch((e) => console.log("BTNERR", String(e).slice(0, 120)));
    await p.waitForTimeout(6000);
    const res = await p.evaluate(() => {
      const out = [];
      for (const card of document.querySelectorAll('[aria-label="Vehicle options for this journey"] button')) {
        const name = card.querySelector("*")?.textContent?.trim().slice(0, 20);
        for (const el of card.querySelectorAll("*")) {
          if (el.children.length > 2) continue;
          const t = el.textContent.trim();
          if (!/suitcases/.test(t) || t.length > 60) continue;
          const r = el.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
          out.push({ card: card.textContent.trim().slice(0, 14), text: t, width: Math.round(r.width), height: Math.round(r.height), lines: Math.round(r.height / lh), overflow: el.scrollWidth > el.clientWidth + 1, right: Math.round(r.right), vw: innerWidth });
          break;
        }
      }
      return { out, hScroll: document.documentElement.scrollWidth > innerWidth };
    });
    console.log("LUG", name, JSON.stringify(res));
    await p.locator('[aria-label="Vehicle options for this journey"]').first().screenshot({ path: `review/pv2/out/luggage-${name}.png` }).catch(() => {});
  } catch (e) { console.log("ERR", name, String(e).slice(0, 200)); }
  await b.close();
}
