/**
 * Throwaway (temporary branch only, never merged): compares the website exactly as it was deployed
 * before and after #1228, and checks the live site is serving the "after" files.
 *
 *   node scripts/compare-deployed-design-temp.mjs <before dir> <after dir> [live origin]
 *
 * Read only. Opens the two deployed packages from local folders; the only requests to the live
 * website are plain page downloads (no forms, no quotes, nothing submitted).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { PNG } from "pngjs";

const [beforeDir, afterDir, liveOrigin] = process.argv.slice(2);
const sha = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
let problems = 0;
const note = (text) => console.log(text);
const problem = (text) => { problems += 1; console.log(`PROBLEM ${text}`); };

// ---------- 1. File by file ----------
function walk(root, dir = "") {
  const out = new Map();
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) for (const [k, v] of walk(root, rel)) out.set(k, v);
    else if (entry.isFile()) out.set(rel, sha(fs.readFileSync(path.join(root, rel))));
  }
  return out;
}
const kind = (file) => {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".html") return "pages (html)";
  if (ext === ".css") return "styles (css)";
  if (ext === ".js") return "scripts (js)";
  if (ext === ".txt") return "page data (txt)";
  if ([".png", ".jpg", ".jpeg", ".webp", ".avif", ".svg", ".ico", ".gif"].includes(ext)) return "images";
  if ([".woff", ".woff2", ".ttf", ".otf"].includes(ext)) return "fonts";
  return "other files";
};
const buildId = (root) => fs.readdirSync(path.join(root, "_next/static")).find((name) => fs.existsSync(path.join(root, "_next/static", name, "_buildManifest.js")));
const before = walk(beforeDir), after = walk(afterDir);
const ids = [buildId(beforeDir), buildId(afterDir)];
note(`== 1. File by file: ${before.size} files before, ${after.size} files after (build ids ${ids.join(" -> ")})`);
const groups = {};
const count = (file, what) => { const g = (groups[kind(file)] ??= { same: 0, changed: 0, added: 0, removed: 0, list: [] }); g[what] += 1; if (what !== "same") g.list.push(`${what}: ${file}`); };
const unbuild = (file, id) => file.replace(`_next/static/${id}/`, "_next/static/BUILD/");
const beforeByName = new Map([...before].map(([file, hash]) => [unbuild(file, ids[0]), hash]));
const afterByName = new Map([...after].map(([file, hash]) => [unbuild(file, ids[1]), hash]));
for (const [file, hash] of afterByName) count(file, !beforeByName.has(file) ? "added" : beforeByName.get(file) === hash ? "same" : "changed");
for (const file of beforeByName.keys()) if (!afterByName.has(file)) count(file, "removed");
for (const [name, g] of Object.entries(groups).sort()) note(`   ${name}: ${g.same} identical, ${g.changed} changed, ${g.added} added, ${g.removed} removed`);
for (const name of ["styles (css)", "images", "fonts", "other files"]) {
  const g = groups[name];
  if (g && g.changed + g.added + g.removed > 0) { problem(`${name} are not identical before and after:`); g.list.slice(0, 40).forEach((line) => note(`      ${line}`)); }
  else note(`   OK ${name}: every file is byte-for-byte identical before and after`);
}
for (const name of ["scripts (js)", "page data (txt)"]) (groups[name]?.list ?? []).slice(0, 60).forEach((line) => note(`      ${name} ${line}`));

// Pages: ignore the build id and the script tags (they carry file hashes), then compare what is left.
const stripScripts = (html, id) => html
  .replace(/<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/g, "")
  .replace(/<link\b[^>]*\bas="script"[^>]*>/g, "")
  .replaceAll(id, "BUILD");
const skeleton = (html) => html.replace(/>[^<]+</g, "><");
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, "\n").split("\n").map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
const htmlFiles = [...after.keys()].filter((file) => file.endsWith(".html") && before.has(file)).sort();
const changedPages = [];
let markupChanged = 0;
for (const file of htmlFiles) {
  const a = stripScripts(fs.readFileSync(path.join(beforeDir, file), "utf8"), ids[0]);
  const b = stripScripts(fs.readFileSync(path.join(afterDir, file), "utf8"), ids[1]);
  if (a === b) continue;
  const sameMarkup = skeleton(a) === skeleton(b);
  if (!sameMarkup) markupChanged += 1;
  const ta = textOf(a), tb = textOf(b);
  const setA = new Set(ta), setB = new Set(tb);
  changedPages.push({ file, sameMarkup, gone: [...new Set(ta.filter((t) => !setB.has(t)))], added: [...new Set(tb.filter((t) => !setA.has(t)))] });
}
note(`   pages: ${htmlFiles.length} compared, ${htmlFiles.length - changedPages.length} have identical markup and words, ${changedPages.length} differ`);
for (const page of changedPages) {
  note(`   CHANGED PAGE /${page.file.replace(/index\.html$/, "")} (${page.sameMarkup ? "same layout markup, words only" : "MARKUP ALSO DIFFERS"})`);
  for (let i = 0; i < Math.min(6, Math.max(page.gone.length, page.added.length)); i += 1) {
    const from = page.gone[i] ?? "", to = page.added[i] ?? "";
    let at = 0;
    while (at < Math.min(from.length, to.length) && from[at] === to[at]) at += 1;
    const start = Math.max(0, at - 70);
    if (from) note(`      before: ${start ? "..." : ""}${from.slice(start, at + 200)}`);
    if (to) note(`      after:  ${start ? "..." : ""}${to.slice(start, at + 200)}`);
  }
}
const designSwitch = (root) => (fs.readFileSync(path.join(root, "index.html"), "utf8").match(/<script id="matni-mobile-design">[\s\S]*?<\/script>/) ?? [""])[0];
if (designSwitch(beforeDir) && designSwitch(beforeDir) === designSwitch(afterDir)) note(`   OK the script that switches phones and tablets to Design 3 is identical before and after (${designSwitch(afterDir).length} characters)`);
else problem("the Design 3 switch script differs or is missing");
if (markupChanged) problem(`${markupChanged} page(s) changed in layout markup, not only in words`);
else note("   OK no page changed in layout markup (tags, classes, attributes): only words changed");

// ---------- 2. Pictures of the pages, before and after ----------
const serve = (root) => new Promise((resolve) => {
  const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".ico": "image/x-icon", ".txt": "text/plain" };
  const server = http.createServer((request, response) => {
    let rel = decodeURIComponent(new URL(request.url, "http://x").pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.join(root, path.normalize(rel));
    if (!file.startsWith(path.resolve(root)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404); return response.end("not found"); }
    response.writeHead(200, { "content-type": types[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(response);
  });
  server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://localhost:${server.address().port}` }));
});
const sites = [await serve(path.resolve(beforeDir)), await serve(path.resolve(afterDir))];
const browser = await chromium.launch();
const SIZES = [["phone", 390, 844], ["tablet", 820, 1180], ["desktop", 1440, 900]];
const PAGES = [
  ["/", "homepage (Design 3)"],
  ["/long-distance-transfers/", "long-distance page"],
  ["/belfast-cruise-terminal-transfers/", "cruise terminal page"],
  ["/airports/dublin/", "Dublin Airport guide"],
  ["/airports/belfast-international/", "Belfast International page (no wording change)"],
  ["/belfast-grand-central-station-taxi/", "Grand Central page (no wording change)"],
];
async function shots(origin, route, width, height) {
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
  await context.addInitScript(() => { try { localStorage.setItem("matni-cookie-consent-v1", "rejected"); } catch { /* ignore */ } });
  const page = await context.newPage();
  await page.route(/^https?:\/\/(?!localhost)/, (r) => r.abort());
  await page.goto(origin + route, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => [...document.images].filter((img) => img.loading !== "lazy").every((img) => img.complete), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const design3 = await page.evaluate(() => document.documentElement.hasAttribute("data-mobile-d3"));
  const top = await page.screenshot({ animations: "disabled" });
  // Scroll through once so lazy pictures load, then back to the top for the whole-page picture.
  await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); } window.scrollTo(0, 0); });
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  const whole = await page.screenshot({ animations: "disabled", fullPage: true });
  await context.close();
  return { top, whole, design3 };
}
function difference(a, b) {
  const x = PNG.sync.read(a), y = PNG.sync.read(b);
  if (x.width !== y.width || x.height !== y.height) return { sizes: `${x.width}x${x.height} -> ${y.width}x${y.height}`, sameSize: false, pixels: -1, heights: [x.height, y.height] };
  let pixels = 0, first = -1, last = -1;
  for (let i = 0; i < x.data.length; i += 4) {
    if (x.data[i] !== y.data[i] || x.data[i + 1] !== y.data[i + 1] || x.data[i + 2] !== y.data[i + 2] || x.data[i + 3] !== y.data[i + 3]) {
      pixels += 1;
      const row = Math.floor(i / 4 / x.width);
      if (first < 0) first = row;
      last = row;
    }
  }
  return { sameSize: true, pixels, first, last, total: x.width * x.height, heights: [x.height, y.height] };
}
note("== 2. Pictures of the deployed pages, before and after (phone, tablet, desktop)");
for (const [route, label] of PAGES.filter(([route]) => !process.env.ONLY || process.env.ONLY.split(",").includes(route))) {
  for (const [name, width, height] of SIZES) {
    let top, whole, tries = 0, marker = "";
    do {
      tries += 1;
      const a = await shots(sites[0].origin, route, width, height), b = await shots(sites[1].origin, route, width, height);
      top = difference(a.top, b.top);
      const wholeNow = difference(a.whole, b.whole);
      // A picture still loading can make one attempt differ, so keep the closest of up to five.
      if (!whole || (wholeNow.sameSize && (!whole.sameSize || wholeNow.pixels < whole.pixels))) whole = wholeNow;
      marker = a.design3 === b.design3 ? `Design 3 ${b.design3 ? "on" : "off (desktop layout)"} before and after` : `DESIGN 3 MARKER CHANGED ${a.design3} -> ${b.design3}`;
      if (a.design3 !== b.design3) problem(`${label}, ${name}: ${marker}`);
    } while ((top.pixels !== 0 || (whole.sameSize && whole.pixels / whole.total > 0.01)) && tries < 5);
    const topLine = top.pixels === 0 ? `first screen identical pixel for pixel${tries > 1 ? ` (on attempt ${tries})` : ""}` : `FIRST SCREEN DIFFERS (${top.sameSize ? `${top.pixels} pixels, rows ${top.first}-${top.last}` : top.sizes})`;
    const wholeLine = whole.pixels === 0 ? `whole page identical (${whole.heights[0]}px tall)` : whole.sameSize ? `whole page same height (${whole.heights[0]}px), ${whole.pixels} pixels differ (${(100 * whole.pixels / whole.total).toFixed(3)}%), all between rows ${whole.first} and ${whole.last}` : `whole page height ${whole.heights[0]}px -> ${whole.heights[1]}px`;
    if (top.pixels !== 0) problem(`${label}, ${name}: ${topLine}`);
    note(`   ${top.pixels === 0 ? "OK" : "!!"} ${label}, ${name}: ${marker}; ${topLine}; ${wholeLine}`);
  }
}
await browser.close();
sites.forEach((s) => s.server.close());

// ---------- 3. Is the live website serving the "after" files? ----------
if (liveOrigin) {
  note(`== 3. Live website ${liveOrigin} against the deployed package`);
  const homepage = fs.readFileSync(path.join(afterDir, "index.html"), "utf8");
  const css = [...homepage.matchAll(/href="(\/_next\/static\/css\/[^"]+\.css)"/g)].map((m) => m[1]);
  for (const route of ["/", "/long-distance-transfers/", "/belfast-cruise-terminal-transfers/", "/airports/dublin/", ...new Set(css)]) {
    const file = path.join(afterDir, route.endsWith("/") ? `${route}index.html` : route);
    try {
      const response = await fetch(liveOrigin + route, { cache: "no-store", headers: { "user-agent": "MyAirportTaxiNI-deploy-check" } });
      const body = Buffer.from(await response.arrayBuffer());
      const local = fs.readFileSync(file);
      if (response.status === 200 && sha(body) === sha(local)) note(`   OK live ${route} is byte-for-byte the deployed file (${body.length} bytes)`);
      else {
        let at = 0;
        while (at < Math.min(body.length, local.length) && body[at] === local[at]) at += 1;
        problem(`live ${route}: status ${response.status}, ${body.length} bytes live against ${local.length} in the package, first difference at byte ${at}`);
        note(`      live:    ${JSON.stringify(body.subarray(Math.max(0, at - 60), at + 140).toString("utf8"))}`);
        note(`      package: ${JSON.stringify(local.subarray(Math.max(0, at - 60), at + 140).toString("utf8"))}`);
      }
    } catch (error) { problem(`live ${route}: could not be downloaded (${error.message})`); }
  }
}
note(problems ? `RESULT: ${problems} point(s) to look at` : "RESULT: no differences other than the wording");
process.exit(problems ? 1 : 0);
