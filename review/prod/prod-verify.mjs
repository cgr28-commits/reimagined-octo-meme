// Post-deploy verification: crawl every page with the quote layout inventory, record SEO fields,
// hero imagery, console errors and failed requests, and phone/tablet geometry on representative pages.
// Read-only: every POST except price/availability lookups is blocked, and analytics/ads hits are aborted.
import fs from "node:fs"; import crypto from "node:crypto";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const BASE = process.env.BASE.replace(/\/$/, ""); const TAG = process.env.TAG; const OUT = process.env.OUT;
fs.mkdirSync(OUT, { recursive: true });
const urls = fs.readFileSync(new URL("./urls.txt", import.meta.url), "utf8").split("\n").map(s => s.trim()).filter(Boolean);
const REPS = ["/","/airports/belfast-international/","/airports/","/locations/lisburn-airport-taxis/","/locations/newry-airport-taxis/","/locations/","/transfers/belfast-to-dublin-airport/","/transfers/dublin-airport-to-belfast/","/transfers/belfast-to-cork/","/transfers/belfast-to-derry/","/transfers/7-seater-airport-transfers-belfast/","/long-distance-transfers/","/belfast-cruise-terminal-transfers/","/belfast-grand-central-station-taxi/","/events/"];
const ALLOW_POST = /\/quote\/(calculate|availability)$/;
const ANALYTICS_HIT = /(google-analytics\.com\/(g\/)?collect|googleadservices\.com|doubleclick\.net|\/pagead\/|googlesyndication|facebook\.com\/tr|clarity\.ms\/collect)/;
const md5 = s => crypto.createHash("md5").update(s).digest("hex").slice(0, 10);
const browser = await chromium.launch({ args: ["--no-sandbox"] });
async function newPage(w, h, log) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, locale: "en-GB", timezoneId: "Europe/London" });
  await ctx.addInitScript(() => { try { localStorage.setItem("matni-cookie-consent-v1", "rejected"); } catch {} });
  const pg = await ctx.newPage();
  await pg.route("**/*", route => {
    const r = route.request(); const u = r.url();
    if (ANALYTICS_HIT.test(u)) { log && log.blocked.push("hit " + u.split("?")[0]); return route.abort("blockedbyclient"); }
    if (r.method() !== "GET" && r.method() !== "HEAD" && r.method() !== "OPTIONS" && !ALLOW_POST.test(u.split("?")[0])) { log && log.blocked.push(r.method() + " " + u.split("?")[0]); return route.abort("blockedbyclient"); }
    return route.continue();
  });
  if (log) {
    pg.on("console", m => { if (m.type() === "error") log.console.push(m.text().slice(0, 200)); });
    pg.on("pageerror", e => log.console.push("pageerror: " + String(e).slice(0, 200)));
    pg.on("requestfailed", r => { const f = r.failure()?.errorText || ""; if (!/BLOCKED_BY_CLIENT|blockedbyclient/i.test(f)) log.failed.push(`${f} ${r.url().split("?")[0]}`); });
    pg.on("response", r => { if (r.status() >= 400) log.failed.push(`${r.status()} ${r.url().split("?")[0]}`); });
  }
  return { ctx, pg };
}
const EXTRACT = () => {
  const sec = document.querySelector("section.homepage-hero");
  const img = sec ? sec.querySelector(".homepage-hero-media img") : null;
  const meta = n => { const e = document.querySelector(`meta[name="${n}"]`); return e ? e.content : null; };
  const prop = n => { const e = document.querySelector(`meta[property="${n}"]`); return e ? e.content : null; };
  const scripts = [...document.scripts].map(s => (s.src || "") + " " + (s.src ? "" : s.textContent.slice(0, 4000))).join(" ");
  const ids = [...new Set(scripts.match(/\b(AW|G|GTM|GT)-[A-Z0-9]{6,}\b/g) || [])].sort();
  const before = sec ? getComputedStyle(sec, "::before").backgroundImage : "";
  const layout = sec ? sec.querySelector(".homepage-hero-layout") : null;
  return {
    title: document.title, canonical: (document.querySelector("link[rel=canonical]") || {}).href || null,
    description: meta("description"), robots: meta("robots"), ogTitle: prop("og:title"), ogImage: prop("og:image"),
    h1: [...document.querySelectorAll("h1")].map(h => h.textContent.trim().replace(/\s+/g, " ")),
    ld: [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent).join("|"),
    links: [...document.querySelectorAll("main a[href]")].map(a => a.getAttribute("href")).join(" "),
    tagIds: ids, gtagFn: typeof window.gtag === "function", dataLayer: Array.isArray(window.dataLayer),
    hero: !!sec, quote: !!(sec && sec.querySelector("#quote [data-quote-presentation]")),
    split: sec ? sec.hasAttribute("data-desktop-split") : false,
    gridCols: layout ? getComputedStyle(layout).gridTemplateColumns : "",
    d3img: sec ? getComputedStyle(sec).getPropertyValue("--design3-hero-image").trim() : "",
    heroImg: img ? (img.currentSrc || img.src).replace(location.origin, "") : null,
    heroImgLoaded: img ? (img.complete && img.naturalWidth > 0) : null,
    beforeImg: before && before !== "none" ? before.replace(location.origin, "") : "",
  };
};
const res = {};
for (const u of urls) {
  const log = { console: [], failed: [], blocked: [] };
  const { ctx, pg } = await newPage(1440, 900, log);
  try {
    const r = await pg.goto(BASE + u, { waitUntil: "load", timeout: 90000 });
    await pg.waitForTimeout(2500);
    const d = await pg.evaluate(EXTRACT);
    if (d.beforeImg) { const m = d.beforeImg.match(/url\("?([^")]+)"?\)/); if (m) d.beforeImgLoaded = await pg.evaluate(src => new Promise(ok => { const i = new Image(); i.onload = () => ok(i.naturalWidth > 0); i.onerror = () => ok(false); i.src = src; }), m[1]); }
    d.status = r ? r.status() : null; d.ldHash = md5(d.ld); d.linksHash = md5(d.links); delete d.ld; delete d.links;
    d.console = [...new Set(log.console)]; d.failed = [...new Set(log.failed)]; d.blocked = [...new Set(log.blocked)];
    res[u] = d;
  } catch (e) { res[u] = { error: String(e).slice(0, 200) }; }
  await ctx.close();
}
fs.writeFileSync(`${OUT}/${TAG}-crawl.json`, JSON.stringify(res, null, 1));
const rects = {};
for (const u of REPS) for (const [w, h] of [[390, 844], [768, 1024], [1024, 768], [1180, 820]]) {
  const { ctx, pg } = await newPage(w, h, null);
  try {
    await pg.goto(BASE + u, { waitUntil: "load", timeout: 90000 });
    await pg.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await pg.evaluate(() => document.fonts.ready); await pg.waitForTimeout(2500);
    rects[`${u}@${w}`] = await pg.evaluate(() => { const o = []; for (const e of document.querySelectorAll("main *")) { const s = getComputedStyle(e); if (s.display === "none" || s.visibility === "hidden") continue; const r = e.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue; o.push([e.tagName, e.id || "", Math.round(r.x), Math.round(r.y + scrollY), Math.round(r.width), Math.round(r.height)].join(",")); if (o.length > 2500) break; } return o; });
    if (w === 390 || w === 1024) await pg.screenshot({ path: `${OUT}/${TAG}-${u.replace(/\//g, "_") || "home"}-${w}.png` });
  } catch (e) { rects[`${u}@${w}`] = ["ERROR " + String(e).slice(0, 120)]; }
  await ctx.close();
}
for (const u of ["/", "/airports/belfast-international/", "/locations/lisburn-airport-taxis/", "/transfers/belfast-to-dublin-airport/", "/events/"]) {
  const { ctx, pg } = await newPage(1440, 900, null);
  try { await pg.goto(BASE + u, { waitUntil: "load", timeout: 90000 }); await pg.waitForTimeout(3000); await pg.screenshot({ path: `${OUT}/${TAG}-desktop${u.replace(/\//g, "_")}.png` }); } catch {}
  await ctx.close();
}
fs.writeFileSync(`${OUT}/${TAG}-rects.json`, JSON.stringify(rects));
await browser.close();
console.log(TAG, Object.keys(res).length, "pages;", Object.values(res).filter(v => v.error).length, "errors");
