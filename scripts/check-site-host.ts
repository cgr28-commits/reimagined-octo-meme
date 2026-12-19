/**
 * The Cloudflare website host (workers/site): owner-only staging, noindex, and GitHub Pages'
 * 301 for "/page" → "/page/". Stand-in asset handler; no network.
 */
import assert from "node:assert/strict";
import { serveSite, stagingAllowed } from "../workers/site/src/index";

const KEY = "fictional-staging-key-TEST";
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const assets = {
  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/transfers/belfast-to-dublin-airport") return new Response(null, { status: 307, headers: { Location: "/transfers/belfast-to-dublin-airport/" } });
    if (path === "/elsewhere") return new Response(null, { status: 307, headers: { Location: "https://example.com/x" } });
    if (path === "/") return new Response("<html>home</html>", { status: 200, headers: { "content-type": "text/html" } });
    return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
  },
};
const req = (path: string, auth?: string) => new Request(`https://site.example.com${path}`, auth ? { headers: { Authorization: auth } } : {});
let n = 0;
const ok = (name: string) => console.log(`OK  ${++n}. ${name}`);

(async () => {
  const staging = { ASSETS: assets, SITE_STAGING: "1", SITE_STAGING_PASSWORD: KEY };
  assert.equal((await serveSite(req("/"), staging)).status, 401);
  assert.equal((await serveSite(req("/", basic("owner", "wrong")), staging)).status, 401);
  assert.equal((await serveSite(req("/", basic("someone", KEY)), staging)).status, 401);
  assert.equal((await serveSite(req("/"), { ASSETS: assets, SITE_STAGING: "1" })).status, 401, "no password set: locked, never open");
  ok("staging is owner-only: no sign-in, a wrong key or a wrong user are refused, and it stays locked without a key");

  const home = await serveSite(req("/", basic("owner", KEY)), staging);
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal((await serveSite(req("/nope/", basic("owner", KEY)), staging)).headers.get("X-Robots-Tag"), "noindex, nofollow");
  ok("staging pages, the 404 page included, are noindex");

  const live = { ASSETS: assets };
  const pub = await serveSite(req("/"), live);
  assert.equal(pub.status, 200);
  assert.equal(pub.headers.get("X-Robots-Tag"), null);
  ok("production mode is public with no noindex on the real domain");

  const wd = (path: string, auth?: string) => new Request(`https://matni-site.example.workers.dev${path}`, auth ? { headers: { Authorization: auth } } : {});
  const prodKey = { ASSETS: assets, SITE_STAGING_PASSWORD: KEY };
  assert.equal((await serveSite(wd("/"), prodKey)).status, 401, "production copy on workers.dev: owner-only before the switch");
  const wdOk = await serveSite(wd("/", basic("owner", KEY)), prodKey);
  assert.equal(wdOk.status, 200);
  assert.equal(wdOk.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal((await serveSite(wd("/"), live)).status, 401, "no key: workers.dev stays locked");
  ok("the production copy's workers.dev address stays owner-only and noindex, never a public duplicate");

  const marked = await serveSite(req("/"), { ASSETS: assets, SITE_BUILD: "rehearsal-b" });
  assert.equal(marked.headers.get("X-Site-Build"), "rehearsal-b");
  ok("an optional build marker is returned for the rollback rehearsal");

  const slash = await serveSite(req("/transfers/belfast-to-dublin-airport"), live);
  assert.equal(slash.status, 301, "GitHub Pages uses 301 for the trailing slash");
  assert.equal(slash.headers.get("Location"), "/transfers/belfast-to-dublin-airport/");
  assert.equal((await serveSite(req("/elsewhere"), live)).status, 307, "other redirects are left alone");
  ok("'/page' → '/page/' is a permanent 301, as on GitHub Pages; other redirects untouched");

  assert.equal(stagingAllowed(req("/", "Basic !!!not-base64"), KEY), false);
  ok("a malformed sign-in header is refused");
  console.log(`\nsite host checks passed (${n}).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
