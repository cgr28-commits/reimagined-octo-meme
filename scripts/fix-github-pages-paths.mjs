import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { writeGitHubPagesLegacyRedirects } from "../src/lib/transfer-legacy-redirects.mjs";

const root = "out";
const NOT_FOUND_PAGE = "404.html";

const sitemapPath = join(root, "sitemap.xml");
if (!existsSync(sitemapPath)) {
  throw new Error("out/sitemap.xml missing after build — static sitemap must be in public/");
}
const sitemap = readFileSync(sitemapPath, "utf8");
if (!sitemap.includes("<urlset") || !sitemap.includes("<loc>")) {
  throw new Error("out/sitemap.xml is invalid or empty");
}

function getRelativePrefix(relativePath) {
  const depth = relativePath.split("/").length - 1;

  if (depth === 0) {
    return "./";
  }

  return "../".repeat(depth);
}

function buildReplacements(prefix) {
  return [
    [/="\/_next\//g, `="${prefix}_next/`],
    [/='\/_next\//g, `='${prefix}_next/`],
    [/="\/images\//g, `="${prefix}images/`],
    [/='\/images\//g, `='${prefix}images/`],
    [/="\/logo\.png"/g, `="${prefix}logo.png"`],
    [/="\/icon\.png"/g, `="${prefix}icon.png"`],
    [/="\/og-image\.png"/g, `="${prefix}og-image.png"`],
    [/="\/og-image-square\.png"/g, `="${prefix}og-image-square.png"`],
    [/="\/favicon\.png"/g, `="${prefix}favicon.png"`],
    [/="\/favicon\.ico"/g, `="${prefix}favicon.ico"`],
    [/="\/favicon-32\.png"/g, `="${prefix}favicon-32.png"`],
    [/="\/terms\//g, `="${prefix}terms/`],
    [/='\/terms\//g, `='${prefix}terms/`],
    [/="\/track\//g, `="${prefix}track/`],
    [/='\/track\//g, `='${prefix}track/`],
    [/="\/driver\//g, `="${prefix}driver/`],
    [/='\/driver\//g, `='${prefix}driver/`],
    [/="\/owner\//g, `="${prefix}owner/`],
    [/='\/owner\//g, `='${prefix}owner/`],
    [/="\/contact\//g, `="${prefix}contact/`],
    [/='\/contact\//g, `='${prefix}contact/`],
    [/="\/tours\//g, `="${prefix}tours/`],
    [/='\/tours\//g, `='${prefix}tours/`],
    [/url\(\/_next\//g, `url(${prefix}_next/`],
    [/url\(\/images\//g, `url(${prefix}images/`],
    [/"\/_next\//g, `"${prefix}_next/`],
    [/'\/_next\//g, `'${prefix}_next/`],
    [/"\/images\//g, `"${prefix}images/`],
    [/'\/images\//g, `'${prefix}images/`],
  ];
}

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);

    if (statSync(path).isDirectory()) {
      walk(path);
      continue;
    }

    if (!/\.(html|js|css)$/.test(name)) {
      continue;
    }

    const relativePath = relative(root, path).replace(/\\/g, "/");
    // GitHub Pages serves out/404.html for a missing URL at ANY depth (e.g. /a/b/c/),
    // so relative "./_next/" links would break there and the page loads unstyled.
    // Keep its root-absolute links (the site is always served from the domain root) and
    // add <base href="/"> so the shared webpack runtime, whose chunk path is relativised
    // in its own JS file, also resolves from the root instead of the requested URL.
    if (relativePath === NOT_FOUND_PAGE) {
      const html = readFileSync(path, "utf8");
      if (!/<base\s/i.test(html)) {
        const withBase = html.replace(/<head([^>]*)>/i, '<head$1><base href="/"/>');
        if (withBase !== html) writeFileSync(path, withBase);
      }
      continue;
    }
    const prefix = getRelativePrefix(relativePath);
    const replacements = buildReplacements(prefix);

    let content = readFileSync(path, "utf8");
    let next = content;

    for (const [from, to] of replacements) {
      next = next.replace(from, to);
    }

    if (next !== content) {
      writeFileSync(path, next);
    }
  }
}

walk(root);

/**
 * GitHub Pages static export serves every generated HTML file as HTTP 200.
 * Routes that call notFound() still emit a file at that path (error-page shell).
 * Remove only those known hidden/expired paths so Pages serves out/404.html
 * with a genuine 404.
 */
function removeGeneratedPath(relPath) {
  const target = join(root, relPath);
  if (!existsSync(target)) return;
  rmSync(target, { recursive: true, force: true });
  console.log(`Removed out/${relPath} so GitHub Pages returns HTTP 404`);
}

const emergeConfig = JSON.parse(
  readFileSync(join(process.cwd(), "src/lib/emerge-belfast-config.json"), "utf8"),
);
if (emergeConfig.publiclyVisible === false) {
  removeGeneratedPath("events/emerge-belfast-taxi");
}

// Keep in sync with SERVICE_FLAGS.dayTrips in src/lib/data.ts
const DAY_TRIPS_ENABLED = true;
if (!DAY_TRIPS_ENABLED) {
  removeGeneratedPath("tours");
}

// Keep in sync with SERVICE_FLAGS.trackingDemo in src/lib/data.ts.
// Removes only out/track/demo (and its child demo routes). out/track/index.html stays.
const TRACKING_DEMO_ENABLED = false;
if (!TRACKING_DEMO_ENABLED) {
  removeGeneratedPath("track/demo");
}

writeGitHubPagesLegacyRedirects(root);
console.log("Wrote GitHub Pages legacy transfer redirect HTML");
