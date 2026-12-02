// GENUINE production check in WebKit (Safari's engine, Playwright) on iPhone and iPad sizes:
// pages load, no sideways scrolling, heading and quote form visible, hero image loaded, no page errors.
import fs from "node:fs";
const { webkit, devices } = await import("playwright");
const BASE = "https://www.myairporttaxini.co.uk"; const OUT = process.env.OUT || "test-results/prod2"; fs.mkdirSync(OUT, { recursive: true });
const PAGES = ["/", "/airports/belfast-international/", "/airports/dublin/", "/locations/lisburn-airport-taxis/", "/transfers/belfast-to-dublin-airport/", "/transfers/dublin-airport-to-belfast/", "/long-distance-transfers/", "/belfast-grand-central-station-taxi/", "/events/", "/business-class/"];
const BLOCK = /(google-analytics|googletagmanager|googleadservices|doubleclick|\/ad-fraud\/|\/quote-leads)/;
const b = await webkit.launch(); const out = [];
for (const [name, dev] of [["iPhone 13", devices["iPhone 13"]], ["iPad (gen 7)", devices["iPad (gen 7)"]]]) for (const path of PAGES) {
  const c = await b.newContext({ ...dev, locale: "en-GB" }); await c.addInitScript(() => { try { localStorage.setItem("matni-cookie-consent-v1", "rejected"); } catch {} });
  await c.route("**/*", r => BLOCK.test(r.request().url()) ? r.abort() : r.continue());
  const p = await c.newPage(); const errs = []; p.on("pageerror", e => errs.push(String(e).slice(0, 150)));
  try {
    await p.goto(BASE + path, { waitUntil: "load", timeout: 90000 }); await p.waitForTimeout(3000);
    const m = await p.evaluate(() => { const h1 = document.querySelector("h1"); const q = document.querySelector("#quote [data-quote-presentation], form"); const img = document.querySelector("main img");
      return { width: innerWidth, overflowX: document.documentElement.scrollWidth > innerWidth + 1, h1: h1 ? h1.textContent.trim().slice(0, 50) : null, h1Visible: !!(h1 && h1.getBoundingClientRect().height > 0),
        quote: !!(q && q.getBoundingClientRect().height > 0), split: !!document.querySelector("[data-desktop-split]"), splitGrid: (() => { const l = document.querySelector("[data-desktop-split] .homepage-hero-layout"); return l ? getComputedStyle(l).gridTemplateColumns : ""; })(), img: img ? img.complete && img.naturalWidth > 0 : null }; });
    out.push({ device: name, path, ...m, errors: errs });
    if (path === "/" || path === "/airports/belfast-international/") await p.screenshot({ path: `${OUT}/webkit-${name.replace(/\W+/g, "")}${path.replace(/\//g, "_")}.png` });
  } catch (e) { out.push({ device: name, path, error: String(e).slice(0, 150) }); }
  await c.close();
}
await b.close(); fs.writeFileSync(`${OUT}/webkit.json`, JSON.stringify(out, null, 1));
console.log(out.map(o => `${o.device} ${o.path} overflow=${o.overflowX} h1=${o.h1Visible} quote=${o.quote} grid=${o.splitGrid || "-"} img=${o.img} errors=${(o.errors || []).length} ${o.error || ""}`).join("\n"));
