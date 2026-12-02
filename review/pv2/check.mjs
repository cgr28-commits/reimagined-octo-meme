// Read-only preview checks. Blocks analytics/ads beacons. No form submissions.
import { chromium } from "playwright";
const DESK = "https://claude-desktop-layout-emerge.my-airport-taxi-ni-preview.pages.dev";
const P404 = "https://claude-fix-404-page-styles.my-airport-taxi-ni-preview.pages.dev";
const LIVE = "https://www.myairporttaxini.co.uk";
const BLOCK = /googletagmanager|google-analytics|googleadservices|doubleclick|clarity\.ms|facebook|\/quote-leads|\/track|beacon/i;
const out = [];
const log = (k, v) => { out.push([k, v]); console.log("RESULT", k, JSON.stringify(v)); };
const browser = await chromium.launch();
async function page(w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.route("**/*", (r) => (BLOCK.test(r.request().url()) ? r.abort() : r.continue()));
  return [ctx, await ctx.newPage()];
}
async function declineCookies(p) {
  const wall = p.locator("[data-cookie-consent-overlay]");
  if (!(await wall.count())) return "none";
  const btns = await wall.locator("button").allTextContents();
  const btn = wall.locator("button").filter({ hasText: /reject|decline|essential|necessary|only/i }).first();
  if (await btn.count()) { await btn.click(); await p.waitForTimeout(600); return "declined:" + btns.join("|"); }
  return "no-decline-button:" + btns.join("|");
}
for (const [w, h] of []) {
  const [ctx, p] = await page(w, h);
  await p.goto(`${DESK}/business-class/`, { waitUntil: "networkidle" });
  await p.waitForTimeout(1000);
  const cookie = await declineCookies(p);
  await p.waitForTimeout(2000);
  const xmas = p.locator("[data-christmas-welcome]");
  if (await xmas.count()) {
    const close = xmas.locator('button[aria-label*="lose" i], button:has-text("Close"), button:has-text("No thanks"), button:has-text("Not now")').first();
    if (await close.count()) await close.click(); else await p.keyboard.press("Escape");
    await p.waitForTimeout(800);
  }
  const ts = await p.evaluate(() => ({
    widgets: document.querySelectorAll(".cf-turnstile, [data-turnstile], iframe[src*='challenges.cloudflare']").length,
    iframes: document.querySelectorAll("iframe[src*='challenges.cloudflare']").length,
    visibleForms: [...document.querySelectorAll("[data-bc-executive-quote-form]")].filter((f) => f.getBoundingClientRect().height > 0 && getComputedStyle(f).visibility !== "hidden").length,
  }));
  const link = p.locator('a[href$="#executive-quote"]').filter({ hasText: /quote/i }).first();
  let landing = null;
  if (await link.count()) {
    await link.scrollIntoViewIfNeeded(); await link.click(); await p.waitForTimeout(1500);
    landing = await p.evaluate(() => {
      const forms = [...document.querySelectorAll("[data-bc-executive-quote-form]")].filter((f) => f.getBoundingClientRect().height > 0);
      const f = forms[0]; const r = f?.getBoundingClientRect();
      const a = document.activeElement;
      return { formTop: r ? Math.round(r.top) : null, inView: r ? r.top >= 0 && r.top < innerHeight : false, focusedInForm: !!(f && a && f.contains(a)), hash: location.hash, inHero: !!f?.closest("[data-desktop-split-slot]") };
    });
  }
  log(`bc-${w}`, { cookie, ...ts, landing });
  await ctx.close();
}
for (const [base, name] of []) {
  const [ctx, p] = await page(1440, 900);
  const r = await p.goto(`${base}/events/emerge-belfast-taxi/`);
  log(`emerge-${name}`, r?.status());
  await ctx.close();
}
for (const [base, name] of [[P404, "fix"], [LIVE, "live"]]) {
  for (const path of (name === "fix" ? ["/no-such-page/", "/airports/x/", "/airports/no/such/page/", "/a/b/c/d/e/f/", "/no-such-page.html"] : ["/airports/no/such/page/"])) {
    const [ctx, p] = await page(390, 844);
    const css = []; const errs = []; p.on("pageerror", (e) => errs.push(String(e).slice(0, 160)));
    p.on("response", (res) => { if (res.url().includes(".css")) css.push(res.status()); });
    const r = await p.goto(base + path, { waitUntil: "networkidle" });
    await declineCookies(p);
    const styled = await p.evaluate(() => ({ bodyFont: getComputedStyle(document.body).fontFamily.slice(0, 40), bg: getComputedStyle(document.body).backgroundColor, h1: document.querySelector("h1")?.textContent?.trim().slice(0, 60), text: document.body.innerText.replace(/\s+/g, " ").slice(0, 300) }));
    await p.screenshot({ path: `review/pv2/out/404-${name}${path.replace(/\//g, "_")}.png` });
    let home = null;
    const back = p.getByRole("link", { name: /back to home/i }).first();
    const xm = p.locator("[data-christmas-welcome]");
    if (await xm.count()) { const c = xm.locator('button[aria-label*="lose" i], button:has-text("Close")').first(); if (await c.count()) await c.click().catch(() => {}); else await p.keyboard.press("Escape"); await p.waitForTimeout(500); }
    if (await back.count()) {
      const href = await back.getAttribute("href");
      try { await back.click({ timeout: 8000 }); await p.waitForURL((u) => !u.pathname.includes("no") && !u.pathname.includes("/a/b") && !u.pathname.includes("/x/"), { timeout: 10000 }); } catch (e) { home = { href, err: String(e).slice(0, 120) }; }
      if (!home) home = { href, url: p.url(), h1: (await p.locator("h1").first().textContent())?.trim().slice(0, 50) };
    }
    log(`404-${name}${path}`, { status: r?.status(), css, errs, ...styled, text: styled.text.slice(0, 80), home });
    await ctx.close();
  }
}
await browser.close();
