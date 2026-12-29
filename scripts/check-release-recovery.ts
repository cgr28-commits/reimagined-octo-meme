/** Release recovery: keeping earlier releases' files, and the page's safety net. No browser, no internet. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PAGE_RECOVERY_SCRIPT } from "../src/lib/page-recovery";

async function main() {
  const { choosePrevious, isSafeStaticPath, keepPreviousReleaseFiles, KEEP_MS, LIST_NAME, MAX_KEPT_FILES, MAX_KEPT_BYTES } =
    await import("./keep-previous-release-files.mjs");
  const work = mkdtempSync(join(tmpdir(), "matni-keep-"));
  const site = (name: string, files: Record<string, string>) => {
    const root = join(work, name);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  };
  let live = "";
  let answer: ((path: string) => { status: number; type: string; body: string } | null) | null = null;
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url!, "http://x").pathname);
    const special = answer?.(path);
    if (special) return void res.writeHead(special.status, { "content-type": special.type }).end(special.body);
    const file = join(live, path.endsWith("/") ? `${path}index.html` : path);
    if (!existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/javascript" }).end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const S = "_next/static";
  const day = 86_400_000;
  const t0 = Date.parse("2026-12-26T12:00:00Z");
  const keep = (out: string, now: number) => keepPreviousReleaseFiles({ site: base, out, now, log: () => {} });
  const list = (root: string) => JSON.parse(readFileSync(join(root, S, LIST_NAME), "utf8")).files;

  try {
    // First run: no list on the live site, so its pages are read, and the parts its loader names.
    live = site("r1", {
      "index.html": `<link href="/${S}/css/aaaa.css"><script src="./${S}/chunks/webpack-1.js"></script><script src="/${S}/chunks/app/t/%5Bslug%5D/page-1.js"></script>`,
      [`${S}/css/aaaa.css`]: "a{src:url(/_next/static/media/f1.woff2)}", [`${S}/media/f1.woff2`]: "font",
      [`${S}/chunks/webpack-1.js`]: `"static/chunks/"+(5===e?"named":e)+"."+({5:"0123456789abcdef"})[e]+".js"`,
      [`${S}/chunks/named.0123456789abcdef.js`]: "map", [`${S}/chunks/app/t/[slug]/page-1.js`]: "one", [`${S}/chunks/same.js`]: "same",
    });
    const r2 = site("r2", { "index.html": "two", [`${S}/chunks/page-2.js`]: "two", [`${S}/chunks/same.js`]: "same" });
    await keep(r2, t0);
    for (const path of ["css/aaaa.css", "media/f1.woff2", "chunks/webpack-1.js", "chunks/named.0123456789abcdef.js", "chunks/app/t/[slug]/page-1.js"]) {
      assert.ok(existsSync(join(r2, S, path)), `kept on the first run: ${path}`);
    }

    // Next releases read the list. A file's three days start when a release stops using it.
    live = r2;
    const r3 = site("r3", { "index.html": "three", [`${S}/chunks/page-3.js`]: "three", [`${S}/chunks/same.js`]: "same" });
    await keep(r3, t0 + 2 * day);
    assert.equal(readFileSync(join(r3, S, "chunks/page-2.js"), "utf8"), "two");
    assert.ok(existsSync(join(r3, S, "chunks/webpack-1.js")), "two releases back, two days old: still kept");
    assert.equal(list(r3)["chunks/page-3.js"].retired, undefined);
    live = r3;
    const r4 = site("r4", { "index.html": "four", [`${S}/chunks/page-4.js`]: "four" });
    await keep(r4, t0 + 4 * day);
    assert.ok(!existsSync(join(r4, S, "chunks/webpack-1.js")), "past three days: dropped");
    assert.ok(existsSync(join(r4, S, "chunks/page-2.js")) && existsSync(join(r4, S, "chunks/page-3.js")));

    // Rolling back: the newer release's files stay for customers who already have its pages.
    live = r4;
    const back = site("back", { "index.html": "three", [`${S}/chunks/page-3.js`]: "three" });
    await keep(back, t0 + 4 * day);
    assert.ok(existsSync(join(back, S, "chunks/page-4.js")));
    assert.equal(list(back)["chunks/page-3.js"].retired, undefined, "in use again");

    // Never replaces a new file, never saves a changed file or an error page as a script.
    live = r4;
    answer = (path) => path.endsWith("page-4.js") ? { status: 200, type: "application/javascript", body: "tampered" }
      : path.endsWith("page-3.js") ? { status: 200, type: "text/html", body: "<h1>Not found</h1>" } : null;
    const r5 = site("r5", { "index.html": "five", [`${S}/chunks/page-2.js`]: "new text" });
    await keep(r5, t0 + 4 * day);
    assert.equal(readFileSync(join(r5, S, "chunks/page-2.js"), "utf8"), "new text");
    assert.ok(!existsSync(join(r5, S, "chunks/page-4.js")) && !existsSync(join(r5, S, "chunks/page-3.js")));

    // A live site that is down: the caller warns and carries on, and the new build is complete with its own list.
    answer = () => ({ status: 503, type: "text/plain", body: "" });
    const r6 = site("r6", { "index.html": "six", [`${S}/chunks/page-6.js`]: "six" });
    await assert.rejects(keep(r6, t0));
    assert.deepEqual(Object.keys(list(r6)), ["chunks/page-6.js"]);
  } finally {
    server.close();
    rmSync(work, { recursive: true, force: true });
  }

  for (const bad of ["../x.js", "a/../../x.js", "/etc/x.js", "x.html", "a//b.js", "a\\b.js", LIST_NAME, ""]) assert.equal(isSafeStaticPath(bad), false, bad);
  assert.ok(isSafeStaticPath("chunks/app/transfers/[slug]/page-67f2fbeef4cdaae6.js"));

  // Limits: Cloudflare's free plan allows 20,000 files a release; the site itself has under 2,000.
  const many = Object.fromEntries(Array.from({ length: MAX_KEPT_FILES + 500 }, (_, i) => [`chunks/${i}.js`, { sha256: "a".repeat(64), size: 1000, retired: new Date(t0 - i * 1000).toISOString() }]));
  const chosen = choosePrevious(many, new Set(), t0);
  assert.equal(chosen.length, MAX_KEPT_FILES);
  assert.equal(chosen[0].path, "chunks/0.js", "newest first");
  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`chunks/${i}.js`, { sha256: "a".repeat(64), size: 10 * 1024 * 1024 }]));
  assert.ok(choosePrevious(big, new Set(), t0).length * 10 * 1024 * 1024 <= MAX_KEPT_BYTES);
  assert.ok(MAX_KEPT_FILES < 10_000 && KEEP_MS >= day);

  // The release step: after the build is finished, before it is packed, and unable to stop a release.
  const workflow = readFileSync(".github/workflows/deploy-pages.yml", "utf8");
  const at = (text: string) => { const i = workflow.indexOf(text); assert.ok(i > 0, text); return i; };
  assert.ok(at("fix-github-pages-paths.mjs") < at("keep-previous-release-files.mjs") && at("keep-previous-release-files.mjs") < at("actions/upload-pages-artifact"));
  assert.match(workflow, /timeout-minutes: 5\n\s+continue-on-error: true\n\s+run: node scripts\/keep-previous-release-files\.mjs/);

  // The page script.
  new Function(PAGE_RECOVERY_SCRIPT);
  assert.doesNotMatch(PAGE_RECOVERY_SCRIPT, /["'`(]\//, "a path starting with a slash would be rewritten in the built pages and blank them");
  assert.doesNotMatch(PAGE_RECOVERY_SCRIPT, /<\//);
  assert.ok(PAGE_RECOVERY_SCRIPT.length < 2600, "stays small: it is on every page");
  assert.match(PAGE_RECOVERY_SCRIPT, /slice\(0,3\)==="pay"\|\|at\.slice\(0,17\)==="booking-confirmed"/, "never refreshes a payment page by itself");
  const layout = readFileSync("src/app/layout.tsx", "utf8");
  assert.ok(layout.indexOf("PAGE_RECOVERY_SCRIPT }}") < layout.indexOf('id="matni-mobile-design"'), "first in <head>");
  for (const file of ["src/components/QuoteJourneyMap.tsx", "src/components/TripMap.tsx", "src/app/track/TrackPageClient.tsx"]) {
    assert.match(readFileSync(file, "utf8"), /import\("@\/components\/\w+"\)\.catch\(/, `${file}: a map that can't load must not take the page down`);
  }
  console.log("Release recovery checks passed.");
}
void main().catch((error) => { console.error(error); process.exit(1); });
