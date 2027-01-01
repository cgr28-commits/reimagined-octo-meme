// Home page sentence linking to the Belfast to Dublin and Dublin to Belfast taxi pages (PR #1474), in Chromium and
// WebKit (the engine Safari uses) at phone, tablet and desktop widths. Local static build only; nothing outside.
//
//   GITHUB_PAGES=true npm run build && python3 -m http.server 3000 --directory out &
//   node scripts/check-homepage-dublin-city-links.mjs
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";

const outDir = "test-results/homepage-dublin-city-links";
await mkdir(outDir, { recursive: true });
const SENTENCE =
  "Travelling between Belfast and Dublin city? See our Belfast to Dublin taxi and Dublin to Belfast taxi pages for door-to-door transfers to and from your Dublin hotel, home or office.";
const WIDTHS = [[320, 700], [360, 740], [390, 844], [768, 1024], [1024, 768], [1440, 900]];
const engines = (process.env.ENGINES ?? "chromium,webkit").split(",");
const report = [];

for (const name of engines) {
  const browser = await { chromium, webkit }[name].launch();
  try {
    for (const [width, height] of WIDTHS) {
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.hostname === "127.0.0.1" || url.hostname === "localhost" ? route.continue() : route.abort();
      });
      await page.goto("http://127.0.0.1:3000/", { waitUntil: "networkidle" });
      const reject = page.getByRole("button", { name: "Reject optional", exact: true });
      if (await reject.count()) await reject.first().click();

      assert.equal(await page.title(), "Airport Taxi Belfast, NI & Ireland | My Airport Taxi NI", `${name} ${width}: title unchanged`);
      assert.equal((await page.locator("h1").first().textContent())?.trim(), "Belfast & Dublin Airport Transfers", `${name} ${width}: H1 unchanged`);
      const p = page.locator("[data-dublin-city-links]");
      assert.equal(await p.count(), 1, `${name} ${width}: one sentence`);
      await p.scrollIntoViewIfNeeded();
      assert.equal((await p.textContent())?.replace(/\s+/g, " ").trim(), SENTENCE, `${name} ${width}: exact wording`);
      assert.deepEqual(
        await p.locator("a").evaluateAll((links) => links.map((a) => [a.textContent, a.getAttribute("href")])),
        [["Belfast to Dublin taxi", "/transfers/belfast-to-dublin-city/"], ["Dublin to Belfast taxi", "/transfers/dublin-to-belfast/"]],
        `${name} ${width}: both links`,
      );
      for (const href of ["/transfers/belfast-to-dublin-city/", "/transfers/dublin-to-belfast/"]) {
        const status = (await page.request.get(`http://127.0.0.1:3000${href}`)).status();
        assert.equal(status, 200, `${name} ${width}: ${href} opens`);
      }
      const layout = await p.evaluate((el) => {
        const words = [];
        const range = document.createRange();
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const m of node.data.matchAll(/\S+/g)) {
            range.setStart(node, m.index);
            range.setEnd(node, m.index + m[0].length);
            const r = range.getBoundingClientRect();
            words.push({ word: m[0], top: Math.round(r.top), right: r.right });
          }
        }
        const lines = [];
        for (const w of words) {
          const line = lines.find((l) => Math.abs(l.top - w.top) <= 3);
          if (line) line.words.push(w.word); else lines.push({ top: w.top, words: [w.word] });
        }
        const box = el.getBoundingClientRect();
        return {
          lines: lines.map((l) => l.words.join(" ")),
          insideBox: words.every((w) => w.right <= box.right + 1),
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      assert.equal(layout.pageOverflow, false, `${name} ${width}: no horizontal scroll`);
      assert.ok(layout.insideBox, `${name} ${width}: text stays inside its box`);
      assert.ok(layout.lines.at(-1).split(" ").length >= 2, `${name} ${width}: no lone word on the last line (${layout.lines.at(-1)})`);
      await p.screenshot({ path: `${outDir}/${name}-${width}-sentence.png` });
      await page.screenshot({ path: `${outDir}/${name}-${width}-viewport.png` });
      assert.deepEqual(errors, [], `${name} ${width}: no page errors`);
      report.push(`${name} ${width}px: ${layout.lines.length} line(s), last line "${layout.lines.at(-1)}"`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
console.log(report.join("\n"));
console.log("Home page Dublin city links checks passed.");
