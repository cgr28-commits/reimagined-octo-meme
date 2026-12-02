// Behavioural check for scripts/fix-github-pages-paths.mjs:
// - out/404.html keeps root-absolute asset links (GitHub Pages serves it at any URL depth),
// - every other page still gets depth-relative links, exactly as before.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "pages-404-"));
const page = (css) =>
  `<html><head><link rel="stylesheet" href="${css}"/></head><body><img src="/images/logo.png"/><script src="/_next/static/chunks/main.js"></script></body></html>`;

try {
  mkdirSync(join(work, "out/airports/belfast"), { recursive: true });
  mkdirSync(join(work, "src/lib"), { recursive: true });
  copyFileSync(join(repo, "src/lib/emerge-belfast-config.json"), join(work, "src/lib/emerge-belfast-config.json"));
  writeFileSync(join(work, "out/sitemap.xml"), "<urlset><url><loc>https://example.test/</loc></url></urlset>");
  writeFileSync(join(work, "out/404.html"), page("/_next/static/css/app.css"));
  writeFileSync(join(work, "out/index.html"), page("/_next/static/css/app.css"));
  writeFileSync(join(work, "out/airports/belfast/index.html"), page("/_next/static/css/app.css"));

  execFileSync(process.execPath, [join(repo, "scripts/fix-github-pages-paths.mjs")], { cwd: work, stdio: "pipe" });

  const notFound = readFileSync(join(work, "out/404.html"), "utf8");
  assert.match(notFound, /href="\/_next\/static\/css\/app\.css"/, "404 stylesheet must stay root-absolute");
  assert.match(notFound, /src="\/_next\/static\/chunks\/main\.js"/, "404 scripts must stay root-absolute");
  assert.match(notFound, /src="\/images\/logo\.png"/, "404 images must stay root-absolute");
  assert.doesNotMatch(notFound, /"\.\.?\/_next\//, "404 must not contain relative _next links");
  assert.match(notFound, /<head><base href="\/"\/>/, "404 must resolve runtime chunks from the site root");
  assert.equal(notFound.match(/<base /g).length, 1, "exactly one base element");
  console.log("OK  404.html keeps root-absolute assets (styled at any URL depth)");

  const home = readFileSync(join(work, "out/index.html"), "utf8");
  assert.match(home, /href="\.\/_next\/static\/css\/app\.css"/);
  assert.doesNotMatch(home, /<base /, "normal pages get no base element");
  const nested = readFileSync(join(work, "out/airports/belfast/index.html"), "utf8");
  assert.match(nested, /href="\.\.\/\.\.\/_next\/static\/css\/app\.css"/);
  assert.match(nested, /src="\.\.\/\.\.\/images\/logo\.png"/);
  console.log("OK  other pages still get depth-relative links (unchanged behaviour)");
} finally {
  rmSync(work, { recursive: true, force: true });
}
