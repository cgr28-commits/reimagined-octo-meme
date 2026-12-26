/**
 * Keeps the script and style files of recent releases available after a new release.
 *
 * Every release gives changed files new names and used to delete the old ones. A customer whose browser
 * still held a page from before the release then asked for files that no longer existed: the page either
 * showed "Application error" or looked normal with a quote form that did nothing.
 *
 * Runs after the site is built. It reads the list of files the live site is serving, downloads the ones
 * this build does not have, and publishes them alongside the new ones. Only files under _next/static/ are
 * handled: their names change with their contents, so an old one can never replace a new one.
 *
 * It asks the live address, not a particular host, so it works the same on GitHub Pages and Cloudflare.
 * It never stops a release: on any problem it warns and publishes the site as built.
 *
 *   node scripts/keep-previous-release-files.mjs [--site https://…] [--out out]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const LIST_NAME = "release-files.json";
/** How long a file stays after the last release that used it, and the most that may be kept. */
export const KEEP_MS = 3 * 24 * 60 * 60 * 1000;
export const MAX_KEPT_FILES = 4000;
export const MAX_KEPT_BYTES = 120 * 1024 * 1024;
const TIME_LIMIT_MS = 3 * 60 * 1000;
const SAFE = /^(?!.*\.\.)[\w@.()[\]~-]+(?:\/[\w@.()[\]~-]+)*\.(?:js|css|woff2?|ttf|png|jpe?g|webp|avif|svg|gif|ico|json|txt)$/;

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const toUrl = (path) => path.split("/").map(encodeURIComponent).join("/");
export const isSafeStaticPath = (path) => typeof path === "string" && path !== LIST_NAME && SAFE.test(path);

function walk(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full, base) : [relative(base, full).split(sep).join("/")];
  });
}

/** Runs jobs a few at a time. */
async function each(items, limit, job) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await job(queue.shift());
  }));
}

/** Which old files to keep: newest first, within the age, count and size limits. */
export function choosePrevious(liveFiles, currentPaths, now) {
  const kept = [];
  let bytes = 0;
  const candidates = Object.entries(liveFiles)
    .filter(([path, file]) => isSafeStaticPath(path) && !currentPaths.has(path) && file && /^[0-9a-f]{64}$/.test(file.sha256))
    // No "retired" date = in use until this release, so its time starts now.
    .map(([path, file]) => ({ path, sha256: file.sha256, size: Number(file.size) || 0, retired: file.retired ? Date.parse(file.retired) : now }))
    .filter((file) => Number.isFinite(file.retired) && now - file.retired < KEEP_MS)
    .sort((a, b) => b.retired - a.retired || a.path.localeCompare(b.path));
  for (const file of candidates) {
    if (kept.length >= MAX_KEPT_FILES || bytes + file.size > MAX_KEPT_BYTES) break;
    kept.push(file);
    bytes += file.size;
  }
  return kept;
}

/** Files named in a page or script, for the first run, when the live site has no list yet. */
export function findStaticPaths(text) {
  const found = new Set();
  for (const [, path] of text.matchAll(/(?:_next\/)?static\/((?:chunks|css|media|[\w-]{21})\/[^"'\\\s<>?&,;]+?\.(?:js|css|woff2?))/g)) {
    try { found.add(decodeURIComponent(path)); } catch { /* not a real path */ }
  }
  return [...found].filter(isSafeStaticPath);
}
/** The loader script lists parts that load later (such as the map) as number:"hash". */
export function findLazyPaths(loader) {
  // A few parts are listed under a name instead of their number: 5407===e?"4a22a0a1":e
  const names = new Map([...loader.matchAll(/(\d+)===\w+\?"([\w-]+)"/g)].map(([, id, name]) => [id, name]));
  return [...findStaticPaths(loader), ...[...loader.matchAll(/(\d+):"([0-9a-f]{16})"/g)]
    .flatMap(([, id, hash]) => [`chunks/${names.get(id) ?? id}.${hash}.js`, `css/${hash}.css`])];
}

export async function keepPreviousReleaseFiles({ site, out, now = Date.now(), log = console.log }) {
  const dir = join(out, "_next", "static");
  const current = walk(dir).filter((path) => path !== LIST_NAME);
  const currentPaths = new Set(current);
  const files = Object.fromEntries(current.map((path) => {
    const bytes = readFileSync(join(dir, path));
    return [path, { sha256: sha(bytes), size: bytes.length }];
  }));
  const writeList = () => writeFileSync(join(dir, LIST_NAME), JSON.stringify({ version: 1, files }));
  writeList();

  const deadline = Date.now() + TIME_LIMIT_MS;
  const get = async (path) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("time limit reached");
    return fetch(`${site}/${path}`, { signal: AbortSignal.timeout(Math.min(left, 20000)), headers: { "Cache-Control": "no-cache" } });
  };
  let missed = 0;
  let kept = 0;
  let keptBytes = 0;
  const save = async (path, expected, retired) => {
    try {
      const res = await get(`_next/static/${toUrl(path)}`);
      if (!res.ok) { if (expected) missed += 1; return null; }
      const bytes = Buffer.from(await res.arrayBuffer());
      // A host that answers a missing file with a web page must not have that page saved as a script.
      if (/text\/html/i.test(res.headers.get("content-type") ?? "")) return null;
      const hash = sha(bytes);
      if (expected && hash !== expected) { missed += 1; return null; }
      if (kept >= MAX_KEPT_FILES || keptBytes + bytes.length > MAX_KEPT_BYTES) return null;
      const target = join(dir, path);
      if (existsSync(target)) return null;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      files[path] = { sha256: hash, size: bytes.length, retired: new Date(retired).toISOString() };
      kept += 1;
      keptBytes += bytes.length;
      return bytes;
    } catch { missed += 1; return null; }
  };

  const res = await get(`_next/static/${LIST_NAME}?t=${now}`);
  if (res.ok) {
    const list = await res.json();
    if (list?.version !== 1 || typeof list.files !== "object" || !list.files) throw new Error("the live site's file list is not readable");
    await each(choosePrevious(list.files, currentPaths, now), 16, (file) => save(file.path, file.sha256, file.retired));
  } else if (res.status === 404) {
    log("No file list on the live site yet: reading its pages instead (first run only).");
    const wanted = new Set();
    const pages = walk(out).filter((path) => path.endsWith("index.html") && !path.startsWith("_next/"));
    await each(pages, 10, async (path) => {
      try {
        const page = await get(toUrl(path.slice(0, -"index.html".length)));
        if (page.ok) findStaticPaths(await page.text()).forEach((found) => wanted.add(found));
      } catch { missed += 1; }
    });
    const done = new Set(currentPaths);
    let next = [...wanted];
    // Two rounds: what the pages name, then what those scripts and styles load later.
    for (let round = 0; round < 2; round += 1) {
      const later = new Set();
      const batch = next.filter((path) => !done.has(path));
      batch.forEach((path) => done.add(path));
      await each(batch, 16, async (path) => {
        const bytes = await save(path, "", now);
        if (!bytes) return;
        const text = path.endsWith(".js") || path.endsWith(".css") ? bytes.toString("utf8") : "";
        if (path.includes("webpack-")) findLazyPaths(text).forEach((found) => later.add(found));
        if (path.endsWith(".css")) [...text.matchAll(/\/_next\/static\/(media\/[\w.-]+)/g)].forEach(([, found]) => later.add(found));
      });
      next = [...later].filter(isSafeStaticPath);
    }
  } else throw new Error(`the live site answered ${res.status}`);

  writeList();
  log(`This release: ${current.length} files. Kept from earlier releases: ${kept} files, ${(keptBytes / 1048576).toFixed(1)} MB.`);
  if (missed) log(`::warning::${missed} earlier page files could not be fetched. The release goes ahead without them.`);
  return { current: current.length, kept, keptBytes, missed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = (name, fallback) => {
    const at = process.argv.indexOf(`--${name}`);
    return at > 0 ? process.argv[at + 1] : fallback;
  };
  try {
    await keepPreviousReleaseFiles({ site: option("site", "https://www.myairporttaxini.co.uk").replace(/\/$/, ""), out: option("out", "out") });
  } catch (error) {
    console.log(`::warning::Earlier releases' page files were not kept (${error instanceof Error ? error.message : error}). The release goes ahead without them.`);
  }
}
