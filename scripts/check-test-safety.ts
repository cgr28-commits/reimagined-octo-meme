/**
 * Proves the safeguards that keep tests and previews away from production, and holds every future pull request
 * to them (owner, 22 Dec 2026). No network. Rules: docs/testing-safety.md
 *
 * Run: npm run check:test-safety
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { LIVE_WORKER_HOST, previewWriteBlocked, previewWriteReachedLive } from "../shared/preview-write-guard";
import { installPreviewWriteGuard } from "../src/lib/preview-write-guard";
import worker from "../workers/addresses/src/index";
import { isolate, readOnlyStore } from "../workers/addresses/src/site-preview-entry";

const ROOT = path.resolve(import.meta.dirname, "..");
const GUARD = path.join(ROOT, "scripts/test-safety/guard.cjs");
const LIVE = JSON.parse(readFileSync(path.join(ROOT, "scripts/test-safety/live-systems.json"), "utf8")) as {
  hosts: string[];
  credentials: string[];
  buildStepsWithFallback: string[];
  liveReadOnly: { hosts: string[]; posts: string[] };
};
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

const temp = mkdtempSync(path.join(os.tmpdir(), "test-safety-"));
mkdirSync(path.join(temp, "scripts"));
/** Runs a small invented test behind the guard. */
function guarded(code: string, env: Record<string, string> = {}, folder = "scripts") {
  mkdirSync(path.join(temp, folder), { recursive: true });
  const file = path.join(temp, folder, "check-invented.mjs");
  writeFileSync(file, code);
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => ["PATH", "HOME"].includes(k)));
  const r = spawnSync(process.execPath, [`--require=${GUARD}`, file], { encoding: "utf8", env: { ...base, ...env } as never, timeout: 30_000 });
  return { code: r.status, out: r.stdout + r.stderr };
}

async function main() {
  // ── Tests: connections ───────────────────────────────────────────────────────────────────────────
  for (const host of LIVE.hosts) {
    const r = guarded(`await fetch("https://${host}/x", { method: "POST", body: "{}" }).catch(() => {}); console.log("carried on");`);
    assert.equal(r.code, 1, `${host}: ${r.out}`);
    assert.match(r.out, /carried on/);
    assert.ok(r.out.includes(`POST https://${host}/x`), r.out);
  }
  ok(`a test that calls any of the ${LIVE.hosts.length} live services is blocked and fails, even if it hides the error`);

  for (const [name, code] of [
    ["https", `import https from "node:https"; await new Promise((r) => https.request("https://api.stripe.com/v1/refunds", { method: "POST" }).on("error", r).end());`],
    ["tls", `import tls from "node:tls"; await new Promise((r) => tls.connect({ host: "api.resend.com", port: 443 }).on("error", r));`],
    ["net", `import net from "node:net"; await new Promise((r) => net.connect(443, "graph.facebook.com").on("error", r));`],
    ["an unlisted service", `await fetch("https://something-new.co.uk/").catch(() => {});`],
    ["process.exit(0)", `await fetch("https://api.stripe.com/v1/refunds").catch(() => {}); process.exit(0);`],
  ]) {
    const r = guarded(code!);
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.out, /TEST SAFETY/);
  }
  ok("lower-level connections, services nobody has listed yet, and a forced success are all caught");

  // The site build asks the live site two questions and has its own fallback for both. It stays blocked, but builds.
  {
    const target = path.join(ROOT, "src/generated/quote-schedule-default.ts");
    const before = readFileSync(target, "utf8");
    const base = { PATH: process.env.PATH, HOME: process.env.HOME } as never;
    const r = spawnSync(process.execPath, [`--require=${GUARD}`, path.join(ROOT, "scripts/snapshot-quote-schedule-default.mjs")], { cwd: ROOT, encoding: "utf8", env: base, timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /blocked GET .*pricing\/public/);
    assert.equal(readFileSync(target, "utf8"), before);
    assert.deepEqual(LIVE.buildStepsWithFallback, ["scripts/generate-sitemap.mjs", "scripts/snapshot-quote-schedule-default.mjs"], "only build steps with a fallback, never a check");
  }
  ok("building the site for a test never contacts the live site, and still builds");

  const server = http.createServer((_q, s) => s.end("hello")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  // spawnSync blocks this process, so the local server lives in the invented test instead.
  server.close();
  const local = guarded(`import http from "node:http"; const s = http.createServer((q, r) => r.end("hello")).listen(${port}, "127.0.0.1"); await new Promise((r) => s.once("listening", r)); console.log(await (await fetch("http://127.0.0.1:${port}/")).text()); globalThis.fetch = async () => new Response("mocked"); console.log(await (await fetch("https://api.stripe.com/")).text()); s.close();`);
  assert.equal(local.code, 0, local.out);
  assert.match(local.out, /hello\nmocked/);
  ok("servers on this machine and properly mocked services work as before");

  // ── Tests: credentials ───────────────────────────────────────────────────────────────────────────
  for (const name of LIVE.credentials) {
    const r = guarded(`console.log("ran");`, { [name]: "9f8e7d6c5b4a39281706" });
    assert.equal(r.code, 78, name);
    assert.ok(!/ran/.test(r.out) && r.out.includes(name) && !r.out.includes("9f8e7d6c"), r.out);
  }
  assert.equal(guarded(``, { ANYTHING: ["sk", "live", "a1b2c3d4e5f6g7h8"].join("_") }).code, 78);
  assert.equal(guarded(`console.log("ran");`, { STRIPE_SECRET_KEY: "sk_test_abc", RESEND_API_KEY: "mock-email" }).code, 0);
  ok("a test refuses to start with a production credential present, names it without printing it, and accepts test ones");
  assert.equal(guarded(``, { CLOUDFLARE_API_TOKEN: "9f8e7d6c5b4a39281706" }, "node_modules/x/scripts").code, 0);
  ok("installs and builds are left alone");

  // ── Live report, started by hand ─────────────────────────────────────────────────────────────────
  const liveRead = guarded(`await fetch("https://${LIVE_WORKER_HOST}/payments", { method: "POST" }).catch(() => {}); await fetch("https://api.stripe.com/").catch(() => {});`, { TEST_SAFETY_LIVE_READ: "1" });
  assert.equal(liveRead.code, 1);
  assert.match(liveRead.out, /POST .*\/payments/);
  assert.match(liveRead.out, /GET https:\/\/api\.stripe\.com/);
  assert.deepEqual(LIVE.liveReadOnly.posts.filter((p) => p.startsWith(LIVE_WORKER_HOST)), [`${LIVE_WORKER_HOST}/quote/calculate`]);
  ok("the live report can read prices but still cannot send anything else");

  // ── Preview pages ────────────────────────────────────────────────────────────────────────────────
  const live = `https://${LIVE_WORKER_HOST}`;
  const changes = ["/payments", "/payments/confirm", "/bookings", "/quote-leads", "/paid-bookings/amend", "/paid-bookings/refund", "/owner/booking-settings", "/owner/pricing", "/paid-bookings/return-offer/send", "/driver/assign"];
  for (const host of ["my-site-git-branch.vercel.app", "abc.my-site.pages.dev"]) {
    for (const p of changes) for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(previewWriteBlocked(host, method, live + p), true, `${host} ${method} ${p}`);
    for (const p of ["/quote/calculate", "/api/quote/availability"]) assert.equal(previewWriteBlocked(host, "POST", live + p), false);
    assert.equal(previewWriteBlocked(host, "GET", `${live}/owner/pricing`), false);
    assert.equal(previewWriteBlocked(host, "POST", "https://formsubmit.co/ajax/x"), true);
    assert.equal(previewWriteBlocked(host, "POST", "https://matni-dashboard-staging.example.workers.dev/payments"), false, "its own staging Worker");
  }
  for (const host of ["www.myairporttaxini.co.uk", "myairporttaxini.co.uk"]) for (const p of changes) assert.equal(previewWriteBlocked(host, "POST", live + p), false);
  ok("previews can look and get prices, but not book, pay, refund, change or send; the live website is never affected");

  const page = (hostname: string) => {
    const sent: string[] = [];
    const window = {
      location: { hostname, href: `https://${hostname}/` },
      navigator: { sendBeacon: (u: string) => (sent.push(`beacon ${u}`), true) },
      fetch: async (u: unknown) => (sent.push(String((u as Request).url ?? u)), new Response("{}")),
      XMLHttpRequest: class { open(_m: string, u: string) { sent.push(`xhr ${u}`); } },
    };
    return { sent, window };
  };
  const preview = page("x.vercel.app");
  assert.equal(installPreviewWriteGuard(preview.window as never, false), true);
  const refused = await preview.window.fetch(new Request(`${live}/payments`, { method: "POST", body: "{}" }));
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /preview site, so nothing can be changed/);
  preview.window.navigator.sendBeacon(`${live}/ads/events`);
  assert.throws(() => new preview.window.XMLHttpRequest().open("POST", `${live}/bookings`), /preview site/);
  assert.deepEqual(preview.sent, []);
  await preview.window.fetch(`${live}/pricing/public`);
  assert.equal(preview.sent.length, 1);
  const real = page("www.myairporttaxini.co.uk");
  const untouched = real.window.fetch;
  assert.equal(installPreviewWriteGuard(real.window as never, false), false);
  assert.equal(real.window.fetch, untouched, "on the live website nothing is wrapped");
  assert.equal(installPreviewWriteGuard(page("localhost").window as never, true), true, "while developing on a laptop");
  assert.equal(installPreviewWriteGuard(page("localhost").window as never, false), false, "browser tests mock their own requests");
  ok("in the page itself: fetch, beacons and older requests are stopped before leaving; the live website isn't wrapped at all");

  // ── The live Worker's own refusal ────────────────────────────────────────────────────────────────
  const touched: string[] = [];
  const store = new Proxy({}, { get: (_t, p) => async (...a: unknown[]) => { if (p === "put" || p === "delete") touched.push(`${String(p)} ${a[0]}`); return p === "list" ? { keys: [], list_complete: true } : null; } });
  const send = (origin: string | null, p: string, method = "POST", host = LIVE_WORKER_HOST) =>
    worker.fetch(new Request(`https://${host}${p}`, { method, headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) }, ...(method === "GET" ? {} : { body: "{}" }) }), { TRACKING_STORE: store } as never, { waitUntil: () => undefined } as never);
  for (const p of changes) {
    const r = await send("https://my-airport-taxi-ni-quote-git-x.vercel.app", p);
    assert.equal(r.status, 403, p);
    assert.equal((await r.json() as { code: string }).code, "preview_read_only", p);
  }
  assert.deepEqual(touched, []);
  const site = new Request(`${live}/payments`, { method: "POST", headers: { Origin: "https://www.myairporttaxini.co.uk" } });
  assert.equal(previewWriteReachedLive(site), false);
  assert.equal(previewWriteReachedLive(new Request(`${live}/stripe/webhook`, { method: "POST" })), false, "webhooks send no Origin");
  assert.equal(previewWriteReachedLive(new Request("https://matni-dashboard-staging.example.workers.dev/payments", { method: "POST", headers: { Origin: "https://matni-dashboard-staging.pages.dev" } })), false);
  const normal = await send("https://www.myairporttaxini.co.uk", "/quote/availability");
  assert.notEqual((await normal.json() as { code?: string }).code, "preview_read_only");
  ok("the live Worker refuses changes from preview pages too; the live website, webhooks and staging pass as before");

  // ── The older preview Worker ─────────────────────────────────────────────────────────────────────
  const data = new Map([["booking:ref:MAT-0101", JSON.stringify({ amount: 53 })], ["booking:settings", "{}"]]);
  const before = JSON.stringify([...data]);
  const kv = {
    get: async (k: string, t?: string) => (data.has(k) ? (t === "json" ? JSON.parse(data.get(k)!) : data.get(k)) : null),
    getWithMetadata: async (k: string) => ({ value: data.get(k) ?? null, metadata: null }),
    put: async (k: string, v: string) => void data.set(k, v),
    delete: async (k: string) => void data.delete(k),
    list: async (o?: { prefix?: string }) => ({ keys: [...data.keys()].filter((k) => k.startsWith(o?.prefix ?? "")).map((name) => ({ name })), list_complete: true }),
  } as unknown as KVNamespace;
  const safe = readOnlyStore(kv);
  assert.deepEqual(await safe.get("booking:ref:MAT-0101", "json"), { amount: 53 });
  await safe.put("booking:ref:MAT-0101", JSON.stringify({ amount: 1 }));
  await safe.put("booking:ref:MAT-0999", "{}", { metadata: { a: 1 } });
  await safe.delete("booking:settings");
  assert.deepEqual(await safe.get("booking:ref:MAT-0101", "json"), { amount: 1 }, "the preview sees its own change");
  assert.equal(await safe.get("booking:settings"), null);
  assert.deepEqual((await safe.list({ prefix: "booking:" })).keys.map((k) => k.name).sort(), ["booking:ref:MAT-0101", "booking:ref:MAT-0999"]);
  assert.equal(JSON.stringify([...data]), before, "the live store is exactly as it was");
  const env = isolate({ TRACKING_STORE: kv, BOOKING_COUNTER: kv, SUMUP_API_KEY: "x", STRIPE_SECRET_KEY: "x", RESEND_API_KEY: "x", D360_API_KEY: "x", WHATSAPP_ACCESS_TOKEN: "x", GOOGLE_ADS_REFRESH_TOKEN: "x", GOOGLE_CALENDAR_ID: "x", EMAIL: {}, GOOGLE_PLACES_API_KEY: "lookup" });
  assert.deepEqual(Object.keys(env).sort(), ["BOOKING_COUNTER", "GOOGLE_PLACES_API_KEY", "TRACKING_STORE"]);
  await (env.BOOKING_COUNTER as KVNamespace).put("n", "2");
  assert.equal(JSON.stringify([...data]), before);
  ok("the preview Worker that shares the live booking store can read it but never change it, and holds no way to charge or message");

  // ── Rules every future change is held to ─────────────────────────────────────────────────────────
  const toml = read("workers/addresses/wrangler.toml");
  const [liveToml, previewToml] = [toml.slice(0, toml.indexOf("[env.preview]")), toml.slice(toml.indexOf("[env.preview]"))];
  assert.match(previewToml, /^main = "src\/site-preview-entry\.ts"$/m);
  assert.match(liveToml, /^main = "src\/index\.ts"$/m, "the live Worker keeps its own entry");
  const liveIds = [...liveToml.matchAll(/^(?:id|database_id) = "([^"]+)"/gm)].map((m) => m[1]!);
  assert.ok(liveIds.length >= 3);
  for (const file of readdirSync(path.join(ROOT, "workers/addresses")).filter((f) => /^wrangler\..+\.toml$/.test(f))) {
    for (const id of liveIds) assert.ok(!read(`workers/addresses/${file}`).includes(id), `${file} must not use live storage`);
  }
  assert.ok(!previewToml.includes(/database_id = "([^"]+)"/.exec(liveToml)![1]!), "the preview keeps its own database");
  ok("no staging or preview Worker is set up with live storage it could change");

  const workflows = readdirSync(path.join(ROOT, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f));
  let tested = 0;
  for (const file of workflows) {
    const text = read(`.github/workflows/${file}`);
    const at = text.search(/^jobs:/m);
    const head = text.slice(0, at).replace(/#.*$/gm, "");
    if (!/\bpull_request(_target)?\b/.test(head)) continue;
    assert.ok(!/pull_request_target/.test(head), `${file}: pull_request_target would hand secrets to unreviewed code`);
    const secrets = [...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]).filter((n) => n !== "GITHUB_TOKEN");
    assert.deepEqual(secrets, [], `${file} runs for pull requests, so it must hold no secrets`);
    for (const job of text.slice(at).split(/^ {2}(?=[\w-]+:\s*$)/m).slice(1)) {
      if (!/scripts\/check-|run-checks|playwright/.test(job)) continue;
      tested++;
      const name = `${file} › ${job.split(":")[0]}`;
      if (/run-checks\.mjs --live/.test(job)) {
        assert.match(job, /if: github\.event_name == 'workflow_dispatch' && inputs\.live_report$/m, `${name}: live reports are started by hand only`);
        continue;
      }
      // In a container github.workspace is the folder outside it, so the script would not be found.
      const shell = /^ {4}container:/m.test(job)
        ? /^ {8}shell: bash scripts\/ci\/test-shell\.sh \{0\}$/m
        : /^ {8}shell: bash \$\{\{ github\.workspace \}\}\/(?:\w+\/)?scripts\/ci\/test-shell\.sh \{0\}$/m;
      assert.match(job, shell, `${name} must use the test safety shell (docs/testing-safety.md)`);
      if (/^ {4}container:/m.test(job)) assert.ok(!/working-directory:/.test(job), `${name}: the shell's path is relative, so steps must run from the project folder`);
      assert.ok(!/^ {8}shell:/m.test(job.slice(job.indexOf("steps:"))), `${name}: a step must not choose another shell`);
    }
  }
  assert.ok(tested >= 30);
  ok(`all ${tested} pull request test jobs use the safety shell and none holds a secret`);

  const pages = read(".github/workflows/deploy-pages-preview.yml");
  assert.doesNotMatch(pages, /secrets\.(SUMUP|STRIPE|RESEND|WEB3FORMS|GOOGLE_ADS|WHATSAPP|D360|BOOKINGS_API_URL)/);
  assert.doesNotMatch(pages.replace(/^\s*#.*$/gm, ""), new RegExp(`${LIVE_WORKER_HOST}`));
  assert.match(pages, /ensure-no-preview-live-keys\.sh" --env preview/);
  assert.match(read("scripts/run-checks.mjs"), /test-safety\/guard\.cjs/);
  assert.match(read("AGENTS.md"), /docs\/testing-safety\.md/);
  ok("the preview deployment gets no payment, email, messaging or advertising key and never falls back to the live Worker");

  // A service the site starts using must be listed.
  const known = new Set(LIVE.hosts);
  for (const host of ["api.stripe.com", "api.resend.com", "api.sumup.com", "graph.facebook.com", "waba-v2.360dialog.io", "googleads.googleapis.com", LIVE_WORKER_HOST]) assert.ok(known.has(host), host);
  console.log(`check-test-safety: OK (${passed} groups)`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => rmSync(temp, { recursive: true, force: true }));
