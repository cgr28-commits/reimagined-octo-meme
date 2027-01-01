/**
 * The driver app's own Home Screen icon and name (#1410), separate from the Owner Dashboard's.
 * Run: npm run test:safe -- scripts/check-driver-home-screen-icon.ts
 * After a GITHUB_PAGES=true build it also checks the published pages in out/.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const driver = JSON.parse(readFileSync("public/driver.webmanifest", "utf8"));
const owner = JSON.parse(readFileSync("public/owner.webmanifest", "utf8"));

assert.equal(driver.short_name, "MATNI Driver");
assert.equal(owner.short_name, "MATNI Owner");
for (const key of ["id", "start_url", "scope"]) {
  assert.equal(driver[key], "/driver/", `driver ${key}`);
  assert.notEqual(driver[key], owner[key], `${key} must differ from the owner's`);
}
// Standalone would separate the pinned app from Safari, where My Jobs links sign the driver in.
assert.equal(driver.display, "browser");

function pngSize(path: string): string {
  const png = readFileSync(path);
  assert.equal(png.toString("latin1", 1, 4), "PNG", path);
  assert.equal(png[25], 2, `${path} must have no transparency (iOS fills it with black)`);
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
}
const ownerIcons = owner.icons.map((icon: { src: string }) => icon.src);
for (const icon of driver.icons) {
  assert.equal(pngSize(`public${icon.src}`), icon.sizes, icon.src);
  assert.ok(!ownerIcons.includes(icon.src), "the driver app must not use an owner icon");
}
assert.ok(driver.icons.some((icon: { purpose: string }) => icon.purpose === "maskable"));
assert.equal(pngSize("public/driver-apple-touch-icon.png"), "180x180");

// No service worker: authenticated driver pages must never be cached or intercepted.
assert.ok(!existsSync("public/driver-sw.js"));

const pages: [string, string, string][] = [
  ["out/driver/index.html", "driver", "MATNI Driver"],
  ["out/owner/index.html", "owner", "MATNI Owner"],
];
if (pages.every(([file]) => existsSync(file))) {
  for (const [file, who, title] of pages) {
    const html = readFileSync(file, "utf8");
    const other = who === "driver" ? "owner" : "driver";
    assert.match(html, new RegExp(`<link rel="manifest" href="[^"]*/${who}\\.webmanifest"`), `${file} manifest`);
    assert.match(html, new RegExp(`<link rel="apple-touch-icon" href="[^"]*/${who}-apple-touch-icon\\.png"`), `${file} icon`);
    assert.match(html, new RegExp(`<meta name="apple-mobile-web-app-title" content="${title}"`), `${file} title`);
    assert.ok(!html.includes(`${other}-apple-touch-icon.png`), `${file} must not use the ${other} icon`);
  }
  assert.ok(existsSync("out/driver.webmanifest") && existsSync("out/driver-apple-touch-icon.png"));
  console.log("OK  published pages checked");
} else {
  console.log("SKIP published pages: no out/ build here");
}
console.log("check-driver-home-screen-icon: passed");
