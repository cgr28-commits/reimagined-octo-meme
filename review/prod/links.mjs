import fs from "node:fs";
const { chromium } = await import("playwright");
const pages = ["/","/belfast-grand-central-station-taxi/","/tours/giants-causeway/","/tours/belfast-city/","/tours/game-of-thrones/","/tours/antrim-coast/","/cancellation/","/contact/","/belfast-cruise-terminal-transfers/","/business-class/","/events/"];
const b = await chromium.launch({ args: ["--no-sandbox"] }); const out = {};
for (const [tag, base] of [["old", "http://127.0.0.1:3000"], ["prod", "https://www.myairporttaxini.co.uk"]]) for (const u of pages) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("matni-cookie-consent-v1", "rejected"); } catch {} });
  const pg = await ctx.newPage();
  await pg.route("**/*", r => (r.request().method() !== "GET" && !/quote\/(calculate|availability)/.test(r.request().url())) || /collect|googleadservices|doubleclick/.test(r.request().url()) ? r.abort() : r.continue());
  await pg.goto(base + u, { waitUntil: "load", timeout: 90000 }); await pg.waitForTimeout(2500);
  out[`${tag} ${u}`] = await pg.evaluate(() => [...document.querySelectorAll("main a[href]")].map(a => a.getAttribute("href")));
  await ctx.close();
}
await b.close();
const lines = [];
for (const u of pages) { const o = out[`old ${u}`], p = out[`prod ${u}`]; const ro = o.filter(x => !p.includes(x)), rp = p.filter(x => !o.includes(x)); lines.push(u === "/business-class/" ? `FULL ${u}\n old: ${JSON.stringify(o)}\n prod: ${JSON.stringify(p)}` : "");lines.push(`${u}: old ${o.length} links, prod ${p.length} | only old: ${JSON.stringify(ro.slice(0,8))} | only prod: ${JSON.stringify(rp.slice(0,8))} | identical (same hrefs, same order): ${JSON.stringify(o) === JSON.stringify(p)}`); }
fs.mkdirSync("review/prod/out", { recursive: true }); fs.writeFileSync("review/prod/out/links.txt", lines.join("\n") + "\n"); console.log(lines.join("\n"));
