/**
 * The addresses the Owner Dashboard's WhatsApp Message Centre asks the Worker, AS THE WEBSITE IS PUBLISHED.
 *
 * 29 Dec 2026: Fare explanation, Picture cards and Save our details never loaded on the live site,
 * so their switches stayed locked. Each kept its address in a constant. The publishing step,
 * scripts/fix-github-pages-paths.mjs, rewrites ="/owner/ in every built script to a relative path, and
 * the browser was handed https://…workers.dev../../../owner/whatsapp-centre/… which it refused without
 * sending anything. Previews and the other checks don't run that step, so all of them passed.
 *
 * This check does to that code what a publish does:
 *   1. bundles the Message Centre's request modules into one script, inside a function as the build does;
 *   2. minifies it with the site's own minifier (Next's SWC) and the options the site's build passes it;
 *   3. puts it where built scripts go, out/_next/static/chunks/, and runs the real publishing step;
 *   4. runs the published script against a stand-in server and looks at every address it asks.
 *
 * It also runs the same four steps over the code as it was (a constant holding the path). While the
 * publishing step still rewrites scripts, that must come out as the broken address the owner's browser
 * was given, which shows this check can see the fault.
 *
 *   npm run test:safe -- scripts/check-owner-panel-published-paths.ts
 *
 * No outside request: fetch is a stand-in, and the key, settings and message ids are invented.
 */
import assert from "node:assert/strict";
import { isOwnerBelfastDublinOfferPath } from "../workers/addresses/src/belfast-dublin-offer";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const repo = process.cwd();
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const CENTRE = `${WORKER}/owner/whatsapp-centre/`;
const KEY = "test-owner-key";
const CHUNKS = "out/_next/static/chunks";

/** One script from TypeScript source, wrapped in a function the way the build wraps each module. */
async function bundle(source: string): Promise<string> {
  const result = await build({
    stdin: { contents: source, resolveDir: repo, loader: "ts", sourcefile: "owner-panels-entry.ts" },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "__ownerPanels",
    platform: "browser",
    target: "es2017",
    alias: { "@": join(repo, "src") },
    // The publish bakes the Worker's address in (deploy-pages.yml).
    define: { "process.env.NEXT_PUBLIC_BOOKINGS_API_URL": JSON.stringify(`${WORKER}/bookings`) },
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

/** The site's minifier with the options its build uses (next/dist/build/webpack/plugins/minify-webpack-plugin). */
async function minify(code: string): Promise<string> {
  const swc = createRequire(join(repo, "package.json"))("next/dist/build/swc") as {
    loadBindings: () => Promise<unknown>;
    minify: (code: string, options: object) => Promise<{ code: string }>;
  };
  await swc.loadBindings();
  const minified = await swc.minify(code, { compress: { inline: 2 }, mangle: { reserved: ["AbortSignal"] }, module: "unknown", output: { comments: false } });
  return minified.code;
}

/** Runs the real publishing step over built scripts, and returns them as published. */
function publish<Name extends string>(scripts: Record<Name, string>): Record<Name, string> {
  const work = mkdtempSync(join(tmpdir(), "owner-panel-paths-"));
  try {
    mkdirSync(join(work, CHUNKS), { recursive: true });
    mkdirSync(join(work, "src/lib"), { recursive: true });
    copyFileSync(join(repo, "src/lib/emerge-belfast-config.json"), join(work, "src/lib/emerge-belfast-config.json"));
    writeFileSync(join(work, "out/sitemap.xml"), "<urlset><url><loc>https://example.test/</loc></url></urlset>");
    // A page, so it is certain the step really went over this folder.
    writeFileSync(join(work, "out/index.html"), '<html><head></head><body><script src="/_next/static/chunks/owner-panels.js"></script></body></html>');
    for (const name of Object.keys(scripts) as Name[]) writeFileSync(join(work, CHUNKS, name), scripts[name]);
    execFileSync(process.execPath, [join(repo, "scripts/fix-github-pages-paths.mjs")], { cwd: work, stdio: "pipe" });
    assert.match(readFileSync(join(work, "out/index.html"), "utf8"), /src="\.\/_next\/static\/chunks\/owner-panels\.js"/, "the publishing step did not run over the test folder");
    const published = {} as Record<Name, string>;
    for (const name of Object.keys(scripts) as Name[]) published[name] = readFileSync(join(work, CHUNKS, name), "utf8");
    return published;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

type Asked = { method: string; url: string };
type Loaded = Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>;
const load = (script: string) => new Function(`${script}\n;return __ownerPanels;`)() as Loaded;

/** A stand-in for the Worker. It notes every address asked and answers as the real routes do. */
function standIn(): Asked[] {
  const asked: Asked[] = [];
  const saved: Record<string, unknown> = {
    "fare-explanation": { whatsapp: "off", email: "off", phone: "off", website: "off", whenAbove: "omit", dublin: "omit", irish: "off", updatedAt: null },
    "price-offer": { whatsapp: "off", quickReminder: "off", updatedAt: null },
    "belfast-dublin-offer": { website: "off", whatsapp: "off", percent: 10, updatedAt: null },
    "picture-cards": { mode: "off", kinds: {}, updatedAt: null },
    "save-details": { enabled: false, text: "Save our details for next time." },
  };
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    asked.push({ method, url });
    const route = url.startsWith(CENTRE) ? url.slice(CENTRE.length) : "";
    if (route === "picture-cards/preview") return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
    if (!(route in saved)) return json({ message: "Done", settings: {}, messages: [], rows: [] });
    if (method === "POST") saved[route] = { ...(JSON.parse(String(init?.body)) as { settings: object }).settings, updatedAt: "2026-12-30T00:00:00.000Z" };
    return json({ ok: true, settings: saved[route], change: "Changed", ownerReady: true, runnerReady: true, serverReady: true, kinds: [], audit: [], history: [], totals: { sent: 0, failed: 0 }, waiting: 0 });
  }) as typeof fetch;
  return asked;
}

/** Every request function of the Message Centre, once. Returns what the two reviewed panels got back. */
async function askEverything(panels: Loaded) {
  const fareOff = { whatsapp: "off", email: "off", phone: "off", website: "off", whenAbove: "omit", dublin: "omit", irish: "off" };
  const cardsOff = { mode: "off", kinds: {} };
  const quiet = (work: Promise<unknown>) => work.catch(() => undefined); // only the address matters for these
  const got = {
    fare: await panels.fare.fetchFareExplanation(KEY),
    fareSave: await panels.fare.saveFareExplanation(KEY, fareOff, { ...fareOff, whatsapp: "owner" }),
    offer: await panels.offer.fetchPriceOffer(KEY),
    offerSave: await panels.offer.savePriceOffer(KEY, { whatsapp: "off", quickReminder: "off" }, { whatsapp: "owner", quickReminder: "off" }),
    route: await panels.route.fetchBelfastDublinOffer(KEY),
    routeSave: await panels.route.saveBelfastDublinOffer(KEY, { website: "off", whatsapp: "off", percent: 10 }, { website: "on", whatsapp: "off", percent: 5 }),
    cards: await panels.cards.fetchPictureCards(KEY),
    cardsSave: await panels.cards.savePictureCards(KEY, cardsOff, { mode: "owner", kinds: {} }),
    preview: await panels.cards.fetchPictureCardPreview(KEY, "driver_arrived"),
    details: await panels.details.fetchSaveOurDetails(KEY),
  };
  await quiet(panels.details.saveSaveOurDetails(KEY, { enabled: true, text: "Save our details for next time." }));
  await quiet(panels.details.sendSaveOurDetailsTest(KEY));
  await quiet(panels.details.resendSaveOurDetails(KEY, "row-1"));
  await quiet(panels.centre.fetchCentreOverview(KEY));
  await quiet(panels.centre.saveCentreSwitches(KEY, {}, []));
  await quiet(panels.centre.saveCentreRates(KEY, {}));
  await quiet(panels.centre.setCentreEmergencyStop(KEY, true, "STOP", "check"));
  await quiet(panels.centre.fetchCentreHistory(KEY, { q: "", status: "failed", from: "", to: "" }));
  await quiet(panels.centre.fetchCentreUsage(KEY, "2026-12"));
  await quiet(panels.centre.sendCentreTest(KEY, "booking_confirmed"));
  await quiet(panels.centre.retryCentreMessage(KEY, "row-1"));
  await quiet(panels.centre.fetchPictureCardSwitches(KEY));
  await quiet(panels.centre.savePictureCardSwitch(KEY, "off", {}));
  return got;
}

const ALL_MODULES = `
  export * as fare from "@/lib/fare-explanation-api";
  export * as offer from "@/lib/price-offer-api";
  export * as route from "@/lib/belfast-dublin-offer-api";
  export * as cards from "@/lib/whatsapp-picture-cards-api";
  export * as details from "@/lib/whatsapp-centre-api";
  export * as centre from "@/lib/whatsapp-message-centre-api";
`;
/** The three modules that were broken, and the address helper they now share. */
const FIXED_MODULES = `
  export * as fare from "@/lib/fare-explanation-api";
  export * as offer from "@/lib/price-offer-api";
  export * as route from "@/lib/belfast-dublin-offer-api";
  export * as cards from "@/lib/whatsapp-picture-cards-api";
  export * as details from "@/lib/whatsapp-centre-api";
`;
/** The shape that was published on 29 Dec 2026: the path in a constant, joined to the Worker's address. */
const AS_IT_WAS = `
  import { resolveWorkerBaseUrl } from "@/lib/worker-api";
  const PATH = "/owner/whatsapp-centre/fare-explanation";
  export const was = {
    read: () => fetch(resolveWorkerBaseUrl() + PATH, { cache: "no-store" }),
    save: () => fetch(resolveWorkerBaseUrl() + PATH, { method: "POST" }),
  };
`;

async function main() {
  const built = { "owner-panels.js": await minify(await bundle(ALL_MODULES)), "as-it-was.js": await minify(await bundle(AS_IT_WAS)) };
  const published = publish(built);

  // --- The code as it is now ---
  // The publishing step finds nothing in it to rewrite.
  assert.equal(published["owner-panels.js"], built["owner-panels.js"], "the publishing step altered the Message Centre's request script");

  const asked = standIn();
  const got = await askEverything(load(published["owner-panels.js"]));

  // Every address is the Worker's, whole and exact: nothing relative, nothing the browser would refuse.
  for (const { method, url } of asked) {
    assert.ok(url.startsWith(CENTRE), `${method} ${url}`);
    assert.ok(!url.includes(".."), `${method} ${url}`);
    assert.equal(new URL(url).href, url, `${method} ${url}`);
    assert.equal(new URL(url).origin, WORKER, `${method} ${url}`);
  }
  assert.deepEqual(
    asked.map(({ method, url }) => `${method} ${url.slice(CENTRE.length)}`),
    [
      // Fare explanation: read; then a save reads first, sends once, and refreshes.
      "GET fare-explanation",
      "GET fare-explanation",
      "POST fare-explanation",
      "GET fare-explanation",
      // 10% price offer: the same.
      "GET price-offer",
      "GET price-offer",
      "POST price-offer",
      "GET price-offer",
      // Belfast and Dublin offer: the same.
      "GET belfast-dublin-offer",
      "GET belfast-dublin-offer",
      "POST belfast-dublin-offer",
      "GET belfast-dublin-offer",
      // Picture cards: the same, and a preview picture.
      "GET picture-cards",
      "GET picture-cards",
      "POST picture-cards",
      "GET picture-cards",
      "POST picture-cards/preview",
      // Save our details.
      "GET save-details",
      "POST save-details",
      "POST save-details/test",
      "POST save-details/resend",
      // The rest of the Message Centre, which was never affected and must stay that way.
      "GET messages",
      "POST messages",
      "POST messages",
      "POST emergency-stop",
      "GET history?status=failed",
      "GET usage?month=2026-12",
      "POST test",
      "POST retry",
      "GET picture-cards",
      "POST picture-cards",
    ],
  );
  // And the published panels work end to end against the stand-in: settings read, a save confirmed.
  assert.deepEqual((got.fare as { settings: { whatsapp: string } }).settings.whatsapp, "off");
  assert.deepEqual([(got.fareSave as { outcome: string }).outcome, (got.offerSave as { outcome: string }).outcome, (got.routeSave as { outcome: string }).outcome, (got.cardsSave as { outcome: string }).outcome], ["saved", "saved", "saved", "saved"]);
  assert.equal((got.cards as { settings: { mode: string } }).settings.mode, "off");
  assert.match(String(got.preview), /^blob:/);
  assert.equal((got.details as { settings: { enabled: boolean } }).settings.enabled, false);

  // Each of those addresses is a route the Worker answers.
  const worker = readFileSync("workers/addresses/src/index.ts", "utf8");
  for (const route of ["fare-explanation", "price-offer", "picture-cards", "picture-cards/preview", "save-details", "save-details/test", "save-details/resend"]) {
    assert.ok(worker.includes(`url.pathname === "/owner/whatsapp-centre/${route}"`), `the Worker has no route for ${route}`);
  }
  assert.ok(isOwnerBelfastDublinOfferPath("/owner/whatsapp-centre/belfast-dublin-offer") && worker.includes("isOwnerBelfastDublinOfferPath(url.pathname)"), "the Worker has no route for belfast-dublin-offer");

  // The three repaired modules hold no path the publishing step could rewrite, whatever a minifier does
  // with them: no text in them starts with one of the prefixes its rules look for.
  const rules = readFileSync("scripts/fix-github-pages-paths.mjs", "utf8");
  const prefixes = [...new Set([...rules.matchAll(/\[\/=?["']\\\/([a-z_]+)\\\//g)].map((m) => m[1]))];
  for (const expected of ["owner", "driver", "track", "terms", "contact", "tours", "_next", "images"]) assert.ok(prefixes.includes(expected), `rule for /${expected}/ not found in the publishing step`);
  const fixedSource = await bundle(FIXED_MODULES);
  const risky = fixedSource.match(new RegExp(`["'\`]/(${prefixes.join("|")})/[^"'\`]{0,40}`, "g"));
  assert.equal(risky, null, `text the publishing step could rewrite: ${risky?.join("  ")}`);

  // --- The code as it was ---
  const before = standIn();
  const { was } = load(published["as-it-was.js"]);
  await was.read();
  await was.save();
  const rewritten = published["as-it-was.js"] !== built["as-it-was.js"];
  const broken = `${WORKER}../../../owner/whatsapp-centre/fare-explanation`;
  if (rewritten) {
    // The fault, reproduced: exactly the address the owner's browser was given.
    assert.deepEqual(before.map((a) => a.url), [broken, broken], "the publishing step rewrote the old code, but this check did not see a broken address");
    assert.match(built["as-it-was.js"], /="\/owner\/whatsapp-centre\/fare-explanation"/);
    assert.match(published["as-it-was.js"], /="\.\.\/\.\.\/\.\.\/owner\/whatsapp-centre\/fare-explanation"/);
  } else {
    // The publishing step no longer rewrites scripts like this. Then the old code must simply work.
    assert.deepEqual(before.map((a) => a.url), [`${CENTRE}fare-explanation`, `${CENTRE}fare-explanation`]);
  }

  console.log(
    `Owner panel published-address checks passed: ${asked.length} requests, all to ${CENTRE}…; ` +
      (rewritten ? "the code as it was on 29 Dec comes out broken, as it did live." : "the publishing step no longer rewrites scripts."),
  );
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
