// Compare the desktop-layout preview with the live site (read-only; writes blocked).
import fs from "node:fs";
const { chromium } = await import("playwright");
const LIVE = "https://www.myairporttaxini.co.uk", PREV = process.env.PREV; const OUT = "test-results/pv"; fs.mkdirSync(OUT, { recursive: true });
const PAGES = ["/business-class/", "/events/emerge-belfast-taxi/", "/", "/airports/belfast-international/", "/transfers/belfast-to-dublin-airport/", "/events/"];
const BLOCK = /(google-analytics|googletagmanager|googleadservices|doubleclick|\/ad-fraud\/|\/quote-leads)/;
const b = await chromium.launch(); const out = {};
for (const path of PAGES) for (const [w, h] of [[390, 844], [768, 1024], [1024, 768], [1180, 820], [1440, 900]]) for (const [tag, base] of [["live", LIVE], ["preview", PREV]]) {
  const c = await b.newContext({ viewport: { width: w, height: h } }); await c.addInitScript(() => { try { localStorage.setItem("matni-cookie-consent-v1", "rejected"); } catch {} });
  await c.route("**/*", r => BLOCK.test(r.request().url()) || (r.request().method() === "POST" && !/quote\/(calculate|availability)/.test(r.request().url())) ? r.abort() : r.continue());
  const p = await c.newPage(); const errs = []; p.on("pageerror", e => errs.push(String(e).slice(0, 120)));
  try {
    const r = await p.goto(base + path, { waitUntil: "load", timeout: 90000 });
    await p.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" }); await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(3000);
    const m = await p.evaluate(() => { const o = []; for (const e of document.querySelectorAll("main *")) { const s = getComputedStyle(e); if (s.display === "none" || s.visibility === "hidden") continue; const r = e.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue; o.push([e.tagName, Math.round(r.x), Math.round(r.y + scrollY), Math.round(r.width), Math.round(r.height)].join(",")); if (o.length > 2500) break; }
      const form = document.querySelector("form"); const fr = form ? form.getBoundingClientRect() : null; const h1 = document.querySelector("h1"); const hr = h1 ? h1.getBoundingClientRect() : null;
      return { rects: o, title: document.title, h1: h1 ? h1.textContent.trim().slice(0, 60) : null, h1Box: hr ? [Math.round(hr.x), Math.round(hr.y), Math.round(hr.width)] : null, formBox: fr ? [Math.round(fr.x), Math.round(fr.y), Math.round(fr.width)] : null, overflowX: document.documentElement.scrollWidth > innerWidth, notFound: /not found/i.test(document.title + " " + (h1 ? h1.textContent : "")) }; });
    out[`${tag} ${path}@${w}`] = { status: r ? r.status() : null, ...m, errors: errs };
    if (w === 1440 || (w === 390 && path === "/business-class/")) await p.screenshot({ path: `${OUT}/${tag}${path.replace(/\//g, "_")}${w}.png` });
  } catch (e) { out[`${tag} ${path}@${w}`] = { error: String(e).slice(0, 150) }; }
  await c.close();
}
await b.close();
const lines = [];
for (const path of PAGES) for (const w of [390, 768, 1024, 1180, 1440]) { const L = out[`live ${path}@${w}`], P = out[`preview ${path}@${w}`]; const same = JSON.stringify(L.rects) === JSON.stringify(P.rects);
  lines.push(`${path}@${w}: rects ${same ? "IDENTICAL" : "differ"} | status ${L.status}/${P.status} | title same ${L.title === P.title} | h1 same ${L.h1 === P.h1} | notFound ${L.notFound}/${P.notFound} | h1 ${JSON.stringify(L.h1Box)}→${JSON.stringify(P.h1Box)} form ${JSON.stringify(L.formBox)}→${JSON.stringify(P.formBox)} | overflow ${L.overflowX}/${P.overflowX} | errors ${(P.errors||[]).length}`); }
fs.writeFileSync(`${OUT}/summary.txt`, lines.join("\n") + "\n"); console.log(lines.join("\n"));
