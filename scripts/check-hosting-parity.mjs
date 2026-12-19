#!/usr/bin/env node
/**
 * Hosting parity: does the candidate host (Cloudflare) answer every public URL the way the live
 * site (GitHub Pages) does? Read-only: GET and HEAD requests only, no forms, no bookings.
 *
 *   node scripts/check-hosting-parity.mjs --live https://www.myairporttaxini.co.uk \
 *        --candidate https://matni-site-staging.<sub>.workers.dev [--auth owner:KEY] [--limit 0]
 *
 * Compared for every sitemap URL, its no-trailing-slash form, legacy transfer redirects, robots.txt,
 * sitemap.xml, a missing page and the contact card: status code, redirect target (path), content type,
 * and for pages <title>, canonical, meta robots and <h1>. Build-specific bytes (script hashes) are not
 * compared because the two hosts may serve different builds of the same commit.
 * Prints counts and public URL paths only; never page content.
 */
import { transferLegacyRedirectEntries } from "../src/lib/transfer-legacy-redirects.mjs";

const arg = (name, fallback = "") => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const live = arg("--live", "https://www.myairporttaxini.co.uk").replace(/\/$/, "");
const candidate = arg("--candidate").replace(/\/$/, "");
const auth = arg("--auth", process.env.PARITY_AUTH ?? "");
const limit = Number(arg("--limit", "0"));
if (!candidate) {
  console.error("Usage: --candidate <url> [--live <url>] [--auth user:pass]");
  process.exit(2);
}

async function get(base, path, withAuth) {
  const headers = { "user-agent": "MyAirportTaxiNI-hosting-parity/1.0" };
  if (withAuth && auth) headers.authorization = `Basic ${Buffer.from(auth).toString("base64")}`;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(base + path, { redirect: "manual", headers });
      // A passing 5xx (GitHub Pages or Cloudflare having a moment) is retried, not reported as a difference.
      if (res.status >= 500 && attempt < 3) {
        await res.arrayBuffer();
        await new Promise((r) => setTimeout(r, 2000 * attempt));
        continue;
      }
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
      const location = res.headers.get("location") ?? "";
      const body = type === "text/html" && res.status === 200 ? await res.text() : (await res.arrayBuffer(), "");
      return { status: res.status, type, location: location ? new URL(location, base + path).pathname + new URL(location, base + path).search : "", body };
    } catch (error) {
      if (attempt === 3) return { status: 0, type: "", location: "", body: "", error: String(error) };
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

const pick = (html, re) => (html.match(re)?.[1] ?? "").replace(/\s+/g, " ").trim();
function facts(html) {
  return {
    title: pick(html, /<title[^>]*>([\s\S]*?)<\/title>/i),
    canonical: pick(html, /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i),
    robots: pick(html, /<meta[^>]+name=["']robots["'][^>]+content=["']([^"']+)["']/i),
    h1: pick(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i).replace(/<[^>]+>/g, ""),
  };
}

const sitemap = await (await fetch(`${live}/sitemap.xml`)).text();
let paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
const extra = ["/robots.txt", "/sitemap.xml", "/this-page-does-not-exist-parity-check/", "/My-Airport-Taxi-NI.vcf"];
for (const p of [...paths]) if (p.length > 1 && p.endsWith("/")) extra.push(p.slice(0, -1));
try {
  for (const entry of transferLegacyRedirectEntries()) if (entry?.source && !entry.source.includes(":")) extra.push(entry.source);
} catch {
  /* legacy redirect list unavailable: sitemap URLs still checked */
}
paths = [...new Set([...paths, ...extra])];
if (limit > 0) paths = paths.slice(0, limit);

const problems = [];
let checked = 0;
const queue = [...paths];
async function worker() {
  while (queue.length) {
    const path = queue.shift();
    const [a, b] = await Promise.all([get(live, path, false), get(candidate, path, true)]);
    checked += 1;
    const diff = [];
    if (a.status !== b.status) diff.push(`status ${a.status} → ${b.status}`);
    if (a.location !== b.location) diff.push(`redirect ${a.location || "-"} → ${b.location || "-"}`);
    if (a.status === 200 && b.status === 200 && a.type !== b.type) diff.push(`type ${a.type} → ${b.type}`);
    if (a.body && b.body) {
      const fa = facts(a.body);
      const fb = facts(b.body);
      for (const key of Object.keys(fa)) if (fa[key] !== fb[key]) diff.push(`${key} differs`);
    }
    if (diff.length) problems.push(`${path}: ${diff.join("; ")}`);
  }
}
await Promise.all(Array.from({ length: 6 }, worker));

console.log(`hosting parity: ${checked} URL(s) checked, ${problems.length} difference(s).`);
for (const line of problems.slice(0, 200)) console.log(`  ${line}`);
if (problems.length > 200) console.log(`  ... and ${problems.length - 200} more.`);
process.exit(problems.length ? 1 : 0);
