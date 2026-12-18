/**
 * Throwaway (temporary branch only, never merged): compares the website exactly as it was deployed
 * before and after #1228, and checks the live site is serving the "after" files.
 *
 *   node scripts/compare-deployed-design-temp.mjs <before dir> <after dir> [live origin]
 *
 * Read only. Opens the two deployed packages from local folders; the only requests to the live
 * website are plain file downloads (no forms, no quotes, nothing submitted).
 * It reports what it finds; it does not decide anything.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { PNG } from "pngjs";

const [beforeDir, afterDir, liveOrigin, workerOrigin] = process.argv.slice(2);
const sha = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const note = (text) => console.log(text);
const cut = (text, n = 200) => (text.length > n ? `${text.slice(0, n)}…` : text);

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
const count = (file, what) => { const g = (groups[kind(file)] ??= { same: 0, changed: 0, added: 0, removed: 0, list: [] }); g[what] += 1; if (what !== "same") g.list.push([what, file]); };
const unbuild = (file, id) => file.replace(`_next/static/${id}/`, "_next/static/BUILD/");
const beforeByName = new Map([...before].map(([file, hash]) => [unbuild(file, ids[0]), hash]));
const afterByName = new Map([...after].map(([file, hash]) => [unbuild(file, ids[1]), hash]));
for (const [file, hash] of afterByName) count(file, !beforeByName.has(file) ? "added" : beforeByName.get(file) === hash ? "same" : "changed");
for (const file of beforeByName.keys()) if (!afterByName.has(file)) count(file, "removed");
for (const [name, g] of Object.entries(groups).sort()) note(`   ${name}: ${g.same} identical, ${g.changed} changed, ${g.added} added, ${g.removed} removed`);
for (const name of ["styles (css)", "images", "fonts", "other files"]) {
  const g = groups[name];
  if (!g || g.changed + g.added + g.removed === 0) { note(`   OK ${name}: every file is byte-for-byte identical before and after`); continue; }
  note(`   LOOK ${name} are not all identical:`);
  for (const [what, file] of g.list.slice(0, 20)) {
    note(`      ${what}: ${file}`);
    if (what !== "changed" || !/\.(xml|json|txt|webmanifest|vcf)$/.test(file)) continue;
    const split = (root) => fs.readFileSync(path.join(root, file), "utf8").replace(/></g, ">\n<").replace(/,"/g, ',\n"').split("\n");
    const a = split(beforeDir), b = split(afterDir);
    const setA = new Set(a), setB = new Set(b);
    const gone = a.filter((line) => !setB.has(line)), added = b.filter((line) => !setA.has(line));
    note(`         ${a.length} -> ${b.length} lines; ${gone.length} line(s) only before, ${added.length} only after`);
    gone.slice(0, 5).forEach((line) => note(`         before: ${cut(line.trim(), 220)}`));
    added.slice(0, 5).forEach((line) => note(`         after:  ${cut(line.trim(), 220)}`));
    const shape = (lines) => [...new Set(lines.map((line) => line.trim().replace(/\d/g, "#")))].slice(0, 6);
    note(`         kinds of line that differ: ${JSON.stringify(shape([...gone, ...added]))}`);
  }
}
for (const name of ["scripts (js)"]) (groups[name]?.list ?? []).forEach(([what, file]) => note(`      ${name} ${what}: ${file}`));
// What changed inside the script files that were replaced.
const pieces = (text) => text.split('"');
const showPairs = (gone, added, indent, limit = 8) => {
  for (let i = 0; i < Math.min(limit, Math.max(gone.length, added.length)); i += 1) {
    const from = gone[i] ?? "", to = added[i] ?? "";
    let at = 0;
    while (at < Math.min(from.length, to.length) && from[at] === to[at]) at += 1;
    const start = Math.max(0, at - 60);
    if (from) note(`${indent}before: ${start ? "…" : ""}${cut(from.slice(start), 230)}`);
    if (to) note(`${indent}after:  ${start ? "…" : ""}${cut(to.slice(start), 270)}`);
  }
};
const jsList = groups["scripts (js)"]?.list ?? [];
const renamed = [];
for (const [, oldFile] of jsList.filter(([what]) => what === "removed")) {
  const stem = path.basename(oldFile).split("-")[0];
  const newFile = (jsList.find(([what, file]) => what === "added" && path.basename(file).split("-")[0] === stem) ?? [])[1];
  if (!newFile) { note(`   LOOK script ${oldFile} was removed with no replacement`); continue; }
  renamed.push([path.basename(oldFile, ".js"), path.basename(newFile, ".js"), stem]);
  const a = fs.readFileSync(path.join(beforeDir, oldFile), "utf8"), b = fs.readFileSync(path.join(afterDir, newFile), "utf8");
  const setA = new Set(pieces(a)), setB = new Set(pieces(b));
  const gone = [...new Set(pieces(a).filter((t) => !setB.has(t)))], added = [...new Set(pieces(b).filter((t) => !setA.has(t)))];
  note(`   script file ${stem}: ${a.length} -> ${b.length} characters; ${gone.length} piece(s) of text only in the old one, ${added.length} only in the new one`);
  showPairs(gone, added, "      ");
}
// Page data files (what the site loads when you move between pages): ignore file names that changed, then compare.
const tidy = (text, id) => { let out = text.replaceAll(id, "BUILD"); for (const [oldName, newName, stem] of renamed) out = out.replaceAll(oldName, `${stem}-X`).replaceAll(newName, `${stem}-X`); return out; };
const dataChanges = new Map();
let dataSame = 0, dataDiffer = 0;
for (const [what, file] of groups["page data (txt)"]?.list ?? []) {
  if (what !== "changed") continue;
  const a = tidy(fs.readFileSync(path.join(beforeDir, file), "utf8"), ids[0]), b = tidy(fs.readFileSync(path.join(afterDir, file), "utf8"), ids[1]);
  if (a === b) { dataSame += 1; continue; }
  dataDiffer += 1;
  const setA = new Set(pieces(a)), setB = new Set(pieces(b));
  const gone = [...new Set(pieces(a).filter((t) => !setB.has(t)))], added = [...new Set(pieces(b).filter((t) => !setA.has(t)))];
  for (let i = 0; i < Math.max(gone.length, added.length); i += 1) {
    const from = gone[i] ?? "", to = added[i] ?? "";
    let at = 0;
    while (at < Math.min(from.length, to.length) && from[at] === to[at]) at += 1;
    const start = Math.max(0, at - 50);
    const key = `${cut(from.slice(start), 150)} ==> ${cut(to.slice(start), 190)}`;
    (dataChanges.get(key) ?? dataChanges.set(key, []).get(key)).push(file);
  }
}
note(`   page data: of the changed files, ${dataSame} are identical once the renamed script files and build id are ignored; ${dataDiffer} differ further, in ${dataChanges.size} way(s):`);
for (const [key, files] of [...dataChanges].slice(0, 14)) note(`      in ${files.length} file(s) [${cut(files.join(" "), 120)}]: ${key}`);
// Sitemap: which pages have a new "last changed" date.
if (fs.existsSync(path.join(beforeDir, "sitemap.xml")) && fs.existsSync(path.join(afterDir, "sitemap.xml"))) {
  const dates = (root) => new Map([...fs.readFileSync(path.join(root, "sitemap.xml"), "utf8").matchAll(/<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g)].map((m) => [m[1], m[2] ?? "(none)"]));
  const da = dates(beforeDir), db = dates(afterDir);
  const moved = [...db].filter(([loc, date]) => da.get(loc) !== date);
  note(`   sitemap: ${da.size} -> ${db.size} addresses; ${[...db.keys()].filter((loc) => !da.has(loc)).length} added, ${[...da.keys()].filter((loc) => !db.has(loc)).length} removed; ${moved.length} with a new "last changed" date:`);
  moved.slice(0, 20).forEach(([loc, date]) => note(`      ${loc.replace(/^https?:\/\/[^/]+/, "")}  ${da.get(loc) ?? "(new)"} -> ${date}`));
}

// Pages: ignore the build id and the script tags (they carry file hashes), then compare what is left.
const stripScripts = (html, id) => html
  .replace(/<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/g, "")
  .replace(/<link\b[^>]*\bas="script"[^>]*>/g, "")
  .replaceAll(id, "BUILD");
const tagsOf = (html) => html.match(/<[^>]+>/g) ?? [];
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, "\n").split("\n").map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
const attributes = (tag) => new Map([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const htmlFiles = [...after.keys()].filter((file) => file.endsWith(".html") && before.has(file)).sort();
const wordChanges = new Map(), tagPatterns = new Map(), structural = [];
let pagesWithWordChange = 0, pagesWithTagChange = 0, pagesDiffering = 0;
for (const file of htmlFiles) {
  const a = stripScripts(fs.readFileSync(path.join(beforeDir, file), "utf8"), ids[0]);
  const b = stripScripts(fs.readFileSync(path.join(afterDir, file), "utf8"), ids[1]);
  if (a === b) continue;
  pagesDiffering += 1;
  const route = `/${file.replace(/index\.html$/, "")}`;
  // Words.
  const ta = textOf(a), tb = textOf(b);
  const setA = new Set(ta), setB = new Set(tb);
  const gone = [...new Set(ta.filter((t) => !setB.has(t)))], added = [...new Set(tb.filter((t) => !setA.has(t)))];
  if (gone.length + added.length) pagesWithWordChange += 1;
  for (let i = 0; i < Math.max(gone.length, added.length); i += 1) {
    const from = gone[i] ?? "", to = added[i] ?? "";
    let at = 0;
    while (at < Math.min(from.length, to.length) && from[at] === to[at]) at += 1;
    const start = Math.max(0, at - 60);
    const key = `${from.slice(start, at + 150)} ==> ${to.slice(start, at + 190)}`;
    (wordChanges.get(key) ?? wordChanges.set(key, []).get(key)).push(route);
  }
  // Tags and attributes.
  const ga = tagsOf(a), gb = tagsOf(b);
  if (ga.length !== gb.length) {
    let i = 0;
    while (i < Math.min(ga.length, gb.length) && ga[i] === gb[i]) i += 1;
    structural.push({ route, counts: `${ga.length} -> ${gb.length} tags`, before: ga.slice(Math.max(0, i - 1), i + 3).map((t) => cut(t, 160)).join(" "), after: gb.slice(Math.max(0, i - 1), i + 3).map((t) => cut(t, 160)).join(" ") });
    pagesWithTagChange += 1;
    continue;
  }
  let any = false;
  for (let i = 0; i < ga.length; i += 1) {
    if (ga[i] === gb[i]) continue;
    any = true;
    const x = attributes(ga[i]), y = attributes(gb[i]);
    const names = [...new Set([...x.keys(), ...y.keys()])].filter((name) => x.get(name) !== y.get(name));
    const tagName = (ga[i].match(/^<\/?([\w-]+)/) ?? ["", "?"])[1];
    const label = `${tagName}${x.get("id") ? `#${x.get("id")}` : ""}${x.get("name") ? `[name=${x.get("name")}]` : ""}${x.get("property") ? `[property=${x.get("property")}]` : ""} : ${names.join(", ") || "(other)"}`;
    const entry = tagPatterns.get(label) ?? tagPatterns.set(label, { pages: new Set(), times: 0, examples: [] }).get(label);
    entry.pages.add(route); entry.times += 1;
    const example = names.length ? names.map((name) => `${name}: ${cut(x.get(name) ?? "(none)", 150)} ==> ${cut(y.get(name) ?? "(none)", 190)}`).join(" | ") : `${cut(ga[i], 150)} ==> ${cut(gb[i], 190)}`;
    if (entry.examples.length < 3 && !entry.examples.includes(example)) entry.examples.push(example);
  }
  if (any) pagesWithTagChange += 1;
}
note(`   pages: ${htmlFiles.length} compared; ${htmlFiles.length - pagesDiffering} identical; ${pagesDiffering} differ (${pagesWithWordChange} in words, ${pagesWithTagChange} in tags or attributes)`);
note(`   WORD CHANGES (${wordChanges.size} different change(s)):`);
for (const [key, routes] of wordChanges) note(`      on ${routes.length} page(s) [${cut(routes.join(" "), 200)}]: ${key}`);
note(`   TAG AND ATTRIBUTE CHANGES (${tagPatterns.size} kind(s)):`);
for (const [label, entry] of [...tagPatterns].sort((p, q) => q[1].pages.size - p[1].pages.size).slice(0, 40)) {
  note(`      ${label} — ${entry.pages.size} page(s), ${entry.times} time(s) [${cut([...entry.pages].join(" "), 160)}]`);
  entry.examples.forEach((example) => note(`         e.g. ${example}`));
}
note(`   PAGES WHERE THE NUMBER OF TAGS CHANGED (${structural.length}):`);
structural.slice(0, 12).forEach((s) => { note(`      ${s.route} (${s.counts})`); note(`         before: ${s.before}`); note(`         after:  ${s.after}`); });
const designSwitch = (root) => (fs.readFileSync(path.join(root, "index.html"), "utf8").match(/<script id="matni-mobile-design">[\s\S]*?<\/script>/) ?? [""])[0];
note(designSwitch(beforeDir) && designSwitch(beforeDir) === designSwitch(afterDir)
  ? `   OK the script that switches phones and tablets to Design 3 is identical before and after (${designSwitch(afterDir).length} characters)`
  : "   LOOK the Design 3 switch script differs or is missing");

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
// Both versions are shown the same frozen clock, so anything the page works out from the time of day
// (for example the earliest pickup time) cannot differ just because the two pictures were taken seconds apart.
const frozen = new Date(Math.floor(Date.now() / 3600000) * 3600000 + 20 * 60000);
note(`== 2. Pictures of the deployed pages, before and after (phone, tablet, desktop). Clock held at ${frozen.toISOString()} for both.`);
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
  await context.clock.setFixedTime(frozen);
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
  return { top, whole, design3, page, context };
}
function difference(a, b) {
  const x = PNG.sync.read(a), y = PNG.sync.read(b);
  if (x.width !== y.width || x.height !== y.height) return { sameSize: false, pixels: -1, heights: [x.height, y.height], bands: [] };
  let pixels = 0;
  const rows = new Map(); // row -> [minX, maxX]
  for (let i = 0; i < x.data.length; i += 4) {
    if (x.data[i] !== y.data[i] || x.data[i + 1] !== y.data[i + 1] || x.data[i + 2] !== y.data[i + 2] || x.data[i + 3] !== y.data[i + 3]) {
      pixels += 1;
      const p = i / 4, row = Math.floor(p / x.width), col = p % x.width;
      const r = rows.get(row);
      if (!r) rows.set(row, [col, col]); else { if (col < r[0]) r[0] = col; if (col > r[1]) r[1] = col; }
    }
  }
  const bands = [];
  for (const [row, [minX, maxX]] of [...rows].sort((p, q) => p[0] - q[0])) {
    const last = bands.at(-1);
    if (last && row - last.to <= 30) { last.to = row; last.minX = Math.min(last.minX, minX); last.maxX = Math.max(last.maxX, maxX); }
    else bands.push({ from: row, to: row, minX, maxX });
  }
  return { sameSize: true, pixels, total: x.width * x.height, heights: [x.height, y.height], bands };
}
const whatIsAt = (page, x, y) => page.evaluate(([x, y]) => {
  window.scrollTo(0, Math.max(0, y - window.innerHeight / 2));
  const element = document.elementFromPoint(x, y - window.scrollY);
  if (!element) return "nothing found there";
  let block = element;
  while (block.parentElement && block !== document.body && (block.innerText ?? "").trim().length < 12) block = block.parentElement;
  const value = element.matches("input,select,textarea") ? ` value=${JSON.stringify(element.value)}` : "";
  return `<${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}>${value} ${JSON.stringify((block.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 240))}`;
}, [x, y]).catch((error) => `could not look (${error.message.slice(0, 80)})`);
for (const [route, label] of PAGES.filter(([route]) => !process.env.ONLY || process.env.ONLY.split(",").includes(route))) {
  for (const [name, width, height] of SIZES) {
    let a, b, top, whole, tries = 0;
    for (;;) {
      tries += 1;
      a = await shots(sites[0].origin, route, width, height); b = await shots(sites[1].origin, route, width, height);
      top = difference(a.top, b.top); whole = difference(a.whole, b.whole);
      if ((top.pixels === 0 && (!whole.sameSize || whole.pixels / whole.total <= 0.01)) || tries >= 3) break;
      await a.context.close(); await b.context.close();
    }
    const marker = a.design3 === b.design3 ? `Design 3 ${b.design3 ? "on" : "off (desktop layout)"} before and after` : `LOOK DESIGN 3 MARKER CHANGED ${a.design3} -> ${b.design3}`;
    const topLine = top.pixels === 0 ? `first screen identical pixel for pixel${tries > 1 ? ` (attempt ${tries})` : ""}` : `FIRST SCREEN DIFFERS after ${tries} attempts (${top.pixels} pixels)`;
    const wholeLine = whole.pixels === 0 ? `whole page identical (${whole.heights[0]}px tall)` : whole.sameSize ? `whole page same height (${whole.heights[0]}px), ${whole.pixels} pixels differ (${(100 * whole.pixels / whole.total).toFixed(3)}%)` : `whole page height ${whole.heights[0]}px -> ${whole.heights[1]}px`;
    note(`   ${top.pixels === 0 ? "OK" : "LOOK"} ${label}, ${name}: ${marker}; ${topLine}; ${wholeLine}`);
    for (const [which, result] of [["first screen", top], ["whole page", whole]]) {
      for (const band of result.bands.slice(0, 4)) {
        const x = Math.round((band.minX + band.maxX) / 2), y = Math.round((band.from + band.to) / 2);
        note(`        ${which}: rows ${band.from}-${band.to}, columns ${band.minX}-${band.maxX}`);
        if (process.env.SAVE_DIR) {
          // Local dry runs only: keep a small cut-out of each version to look at.
          const crop = (buffer, file) => {
            const png = PNG.sync.read(buffer);
            const x0 = Math.max(0, band.minX - 60), y0 = Math.max(0, band.from - 40);
            const w = Math.min(png.width - x0, band.maxX - band.minX + 120), h = Math.min(png.height - y0, band.to - band.from + 80);
            const out = new PNG({ width: w, height: h });
            PNG.bitblt(png, out, x0, y0, w, h, 0, 0);
            fs.writeFileSync(path.join(process.env.SAVE_DIR, file), PNG.sync.write(out));
          };
          const stem = `${label.split(" ")[0]}-${name}-${which.replace(" ", "-")}-${band.from}`;
          crop(which === "first screen" ? a.top : a.whole, `${stem}-before.png`);
          crop(which === "first screen" ? b.top : b.whole, `${stem}-after.png`);
        }
        note(`           before: ${await whatIsAt(a.page, x, y)}`);
        note(`           after:  ${await whatIsAt(b.page, x, y)}`);
      }
      if (result.bands.length > 4) note(`        ${which}: and ${result.bands.length - 4} more area(s)`);
    }
    await a.context.close(); await b.context.close();
  }
}
await browser.close();
sites.forEach((s) => s.server.close());

// ---------- 3. Is the live website serving the "after" files? ----------
if (liveOrigin) {
  note(`== 3. Live website ${liveOrigin} against the deployed package`);
  const css = [...after.keys()].filter((file) => file.endsWith(".css")).map((file) => `/${file}`);
  let same = 0;
  const routes = ["/", "/long-distance-transfers/", "/belfast-cruise-terminal-transfers/", "/airports/dublin/", "/airports/belfast-international/", "/pay/card/", "/sitemap.xml", ...css];
  for (const route of routes) {
    const file = path.join(afterDir, route.endsWith("/") ? `${route}index.html` : route);
    try {
      const response = await fetch(liveOrigin + route, { cache: "no-store", headers: { "user-agent": "MyAirportTaxiNI-deploy-check" } });
      const body = Buffer.from(await response.arrayBuffer());
      const local = fs.readFileSync(file);
      if (response.status === 200 && sha(body) === sha(local)) { same += 1; if (!route.endsWith(".css")) note(`   OK live ${route} is byte-for-byte the deployed file (${body.length} bytes)`); }
      else {
        let at = 0;
        while (at < Math.min(body.length, local.length) && body[at] === local[at]) at += 1;
        note(`   LOOK live ${route}: status ${response.status}, ${body.length} bytes live against ${local.length} in the package, first difference at byte ${at}`);
        note(`      live:    ${JSON.stringify(body.subarray(Math.max(0, at - 60), at + 140).toString("utf8"))}`);
        note(`      package: ${JSON.stringify(local.subarray(Math.max(0, at - 60), at + 140).toString("utf8"))}`);
      }
    } catch (error) { note(`   LOOK live ${route}: could not be downloaded (${error.message})`); }
  }
  note(`   ${same} of ${routes.length} live files checked are byte-for-byte the deployed package (${css.length} of them style files)`);
}
// ---------- 4. Card payment switch on the live booking service (read only, public, no secrets) ----------
if (workerOrigin) {
  note(`== 4. Card payment settings on the live booking service after the deployment (read only)`);
  try {
    const response = await fetch(`${workerOrigin}/payments/provider-status`, { cache: "no-store", headers: { accept: "application/json" } });
    const status = await response.json();
    const mode = (value) => (/\(live\)/.test(String(value)) ? "live" : /\(test\)/.test(String(value)) ? "test" : String(value));
    note(`   status ${response.status}: provider setting "${status.paymentProvider}"; secret key ${mode(status.secretKey)}; publishable key ${mode(status.publishableKey)}; webhook secret ${status.webhookSecret}; every customer pays by Stripe: ${status.everyoneUsesStripe}`);
  } catch (error) { note(`   LOOK could not read the payment settings (${error.message})`); }
}
note("DONE");
