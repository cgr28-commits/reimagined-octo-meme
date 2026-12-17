/**
 * Social Media Centre, Stage 3 Step 1 — read-only Facebook connection.
 * Run: npx tsx scripts/check-social-facebook-read.ts   (no network: Meta is a stand-in)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CONNECTION_LABEL, SOCIAL_CHANNELS, SYSTEM_USER_EXTRA_SCOPE, cleanInstagramHandle, daysLeft, isWriteScope } from "../shared/social-channels";
import { readFacebookPosts, socialConnectionStatus, verifyFacebookKey } from "../workers/addresses/src/social-facebook-read";
import { handleSocialCentreRoute } from "../workers/addresses/src/social-centre";

let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    console.log(`OK   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e as Error).stack}`);
  }
}

const NOW = new Date("2026-12-17T17:00:00Z");
const PAGE = "123456789012";
const TOKEN = "EAAB-page-key-that-must-never-leak-0123456789";
const APP = "987654321098";
const SECRET = "app-secret-that-must-never-leak-abcdef";
const DERIVED = "EAAB-derived-page-key-never-shown-9876543210";
const env = (o: Record<string, string> = {}) => ({ SOCIAL_FACEBOOK_READ: "1", SOCIAL_FACEBOOK_PAGE_ID: PAGE, SOCIAL_FACEBOOK_PAGE_TOKEN: TOKEN, SOCIAL_FACEBOOK_APP_ID: APP, SOCIAL_FACEBOOK_APP_SECRET: SECRET, ...o });

type Call = { url: URL; method: string; auth: string };
function meta(o: { debug?: Record<string, unknown>; scheduled?: "refuse" | "ok"; igLinked?: boolean; igUsername?: string; igNone?: boolean; pageId?: string; pageError?: boolean; noPageAccess?: boolean } = {}) {
  const calls: Call[] = [];
  const fetchImpl = async (input: string, init: { method: string; headers: Record<string, string> }) => {
    const url = new URL(input);
    calls.push({ url, method: init.method, auth: init.headers.Authorization ?? "" });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const path = url.pathname.replace(/^\/v25\.0/, "");
    if (path === "/debug_token") return json(200, { data: { app_id: APP, type: "PAGE", profile_id: PAGE, is_valid: true, expires_at: 0, data_access_expires_at: 1781000000, scopes: ["pages_show_list", "pages_read_engagement"], ...o.debug } });
    if (path === `/${PAGE}` && url.searchParams.get("fields") === "access_token") return init.headers.Authorization === `Bearer ${TOKEN}` && !o.noPageAccess ? json(200, { id: PAGE, access_token: DERIVED }) : json(403, { error: { code: 10, message: "no access" } });
    if (path === `/${PAGE}` && url.searchParams.get("fields")?.startsWith("instagram")) return o.igNone ? json(200, { id: PAGE }) : o.igLinked ? json(200, { id: PAGE, instagram_business_account: { id: "1784", username: o.igUsername ?? "myairporttaxini" } }) : json(400, { error: { code: 10, message: "needs instagram_basic" } });
    if (path === `/${PAGE}`) return o.pageError ? json(500, { error: { code: 2, message: "temporary" } }) : json(200, { id: o.pageId ?? PAGE, name: "My Airport Taxi NI", link: "https://facebook.com/x", followers_count: 321 });
    if (path === `/${PAGE}/published_posts`) return json(200, { data: [{ id: `${PAGE}_1`, message: "Fixed-price airport transfers.", created_time: "2026-12-15T18:00:00+0000", permalink_url: "https://facebook.com/p/1" }] });
    if (path === `/${PAGE}/scheduled_posts`) return o.scheduled === "ok" ? json(200, { data: [{ id: `${PAGE}_2`, message: "Coming up", scheduled_publish_time: 1766253600 }] }) : json(403, { error: { code: 200, message: "Requires pages_manage_posts" } });
    return json(404, { error: { code: 803, message: "unknown" } });
  };
  return { calls, fetchImpl };
}

async function main() {
await test("switched off or not set up: Meta is never called", async () => {
  for (const e of [env({ SOCIAL_FACEBOOK_READ: "0" }), env({ SOCIAL_FACEBOOK_READ: "" }), env({ SOCIAL_FACEBOOK_PAGE_TOKEN: "" }), env({ SOCIAL_FACEBOOK_APP_SECRET: "" }), env({ SOCIAL_FACEBOOK_PAGE_ID: "" })]) {
    const m = meta();
    const r = await verifyFacebookKey(e, NOW, m.fetchImpl as never);
    assert.equal(r.ok, false);
    assert.ok(["switched-off", "not-set-up"].includes(r.status.state));
    assert.equal(m.calls.length, 0);
  }
});

await test("a key that can publish, advertise or message is refused and never used", async () => {
  for (const extra of ["pages_manage_posts", "pages_manage_engagement", "publish_video", "instagram_content_publish", "ads_management", "pages_messaging", "whatsapp_business_messaging"]) {
    const m = meta({ debug: { scopes: ["pages_show_list", "pages_read_engagement", extra] } });
    const [fb] = await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
    assert.equal(fb.state, "too-broad", extra);
    assert.deepEqual(fb.key?.refusedScopes, [extra]);
    assert.deepEqual(m.calls.map((c) => c.url.pathname), ["/v25.0/debug_token"], "only the key check, nothing read from the Page");
    const posts = await readFacebookPosts(env(), NOW, meta({ debug: { scopes: [extra] } }).fetchImpl as never);
    assert.deepEqual([posts.published, posts.scheduled], [[], null]);
  }
});

await test("invalid, other-app, user, other-Page and under-permissioned keys are not used", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ is_valid: false }, "invalid"],
    [{ app_id: "111111111111" }, "invalid"],
    [{ type: "USER" }, "invalid"],
    [{ profile_id: "555555555555" }, "wrong-page"],
    [{ scopes: ["pages_show_list"] }, "missing-permission"],
  ];
  for (const [debug, state] of cases) {
    const m = meta({ debug });
    const [fb] = await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
    assert.equal(fb.state, state, JSON.stringify(debug));
    assert.equal(m.calls.length, 1);
  }
  const [fb] = await socialConnectionStatus(env(), NOW, meta({ pageId: "555555555555" }).fetchImpl as never);
  assert.equal(fb.state, "wrong-page");
});

await test("a read-only key connects: Page shown, key lifetime and data-access date reported, Instagram reported only", async () => {
  const m = meta({ igLinked: true });
  const [fb, ig] = await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
  assert.equal(fb.state, "connected");
  assert.deepEqual(fb.page, { id: PAGE, name: "My Airport Taxi NI", link: "https://facebook.com/x", followers: 321 });
  assert.equal(fb.key?.expiresAt, null, "expires_at 0 means it never expires");
  assert.equal(fb.key?.dataAccessExpiresAt, new Date(1781000000 * 1000).toISOString());
  assert.equal(ig.state, "not-set-up");
  assert.deepEqual(ig.linked, { known: true, id: "1784", username: "myairporttaxini" });
  const [, igUnknown] = await socialConnectionStatus(env(), NOW, meta().fetchImpl as never);
  assert.deepEqual(igUnknown.linked, { known: false });
  assert.equal(SOCIAL_CHANNELS.instagram.connectable, false);
});

await test("every request is a GET to graph.facebook.com with appsecret_proof; the Page key is only in the header", async () => {
  const m = meta({ igLinked: true, scheduled: "ok" });
  await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
  await readFacebookPosts(env(), NOW, m.fetchImpl as never);
  assert.ok(m.calls.length >= 6);
  for (const c of m.calls) {
    assert.equal(c.method, "GET");
    assert.equal(c.url.origin, "https://graph.facebook.com");
    assert.match(c.url.searchParams.get("appsecret_proof") ?? "", /^[a-f0-9]{64}$/);
    assert.ok(!c.url.search.includes(SECRET));
    if (c.url.pathname.endsWith("/debug_token")) {
      assert.equal(c.auth, `Bearer ${APP}|${SECRET}`); // Meta's documented app key for checking a key
      assert.equal(c.url.searchParams.get("input_token"), TOKEN);
    } else {
      assert.equal(c.auth, `Bearer ${TOKEN}`);
      assert.ok(!c.url.search.includes(TOKEN), c.url.pathname);
      assert.ok(c.url.pathname.startsWith(`/v25.0/${PAGE}`), "only this Page is read");
    }
  }
});

await test("a business system-user key reads through the Page's own key, kept in memory only", async () => {
  const m = meta({ debug: { type: "SYSTEM_USER", profile_id: undefined } });
  const posts = await readFacebookPosts(env(), NOW, m.fetchImpl as never);
  assert.equal(posts.status.state, "connected");
  assert.equal(posts.published.length, 1);
  const reads = m.calls.filter((c) => !c.url.pathname.endsWith("/debug_token") && c.url.searchParams.get("fields") !== "access_token");
  assert.ok(reads.length >= 2 && reads.every((c) => c.auth === `Bearer ${DERIVED}`), "Page reads use the Page's own key");
  assert.ok(m.calls.every((c) => c.method === "GET"));
  assert.ok(!JSON.stringify(posts).includes(DERIVED) && !JSON.stringify(posts).includes(TOKEN));
  const none = await socialConnectionStatus(env(), NOW, meta({ debug: { type: "SYSTEM_USER", profile_id: undefined }, noPageAccess: true }).fetchImpl as never);
  assert.equal(none[0].state, "wrong-page");
});

await test("Instagram: the named account is recorded and compared, never connected", async () => {
  assert.equal(cleanInstagramHandle(" @MyAirportTaxiNI "), "myairporttaxini");
  for (const bad of ["", "two words", "https://instagram.com/x", "a".repeat(31), "semi;colon"]) assert.equal(cleanInstagramHandle(bad), "", bad);
  const named = { SOCIAL_INSTAGRAM_USERNAME: "@MyAirportTaxiNI" };
  // Facebook switched off: the handle is still shown as noted, and Meta is never called.
  let m = meta();
  let [, ig] = await socialConnectionStatus(env({ ...named, SOCIAL_FACEBOOK_READ: "0" }), NOW, m.fetchImpl as never);
  assert.deepEqual([ig.state, ig.account, ig.linked], ["not-set-up", "myairporttaxini", { known: false }]);
  assert.match(ig.message, /@myairporttaxini is noted.*isn’t connected yet/);
  assert.equal(m.calls.length, 0);
  // Connected: what Meta says about the Page's linked account is compared with the named one.
  [, ig] = await socialConnectionStatus(env(named), NOW, meta({ igLinked: true }).fetchImpl as never);
  assert.match(ig.message, /@myairporttaxini is linked to your Facebook Page/);
  [, ig] = await socialConnectionStatus(env(named), NOW, meta({ igLinked: true, igUsername: "Some_Other.Account" }).fetchImpl as never);
  assert.match(ig.message, /different Instagram account \(@some_other\.account\), not @myairporttaxini/);
  [, ig] = await socialConnectionStatus(env(named), NOW, meta({ igNone: true }).fetchImpl as never);
  assert.match(ig.message, /@myairporttaxini isn’t linked to your Facebook Page yet/);
  assert.deepEqual(ig.linked, { known: true });
  m = meta();
  [, ig] = await socialConnectionStatus(env(named), NOW, m.fetchImpl as never);
  assert.match(ig.message, /will show once Instagram is connected/);
  // Whatever Meta says, Instagram stays unconnected, and nothing is asked of Instagram's own address.
  assert.equal(ig.state, "not-set-up");
  assert.ok(m.calls.every((c) => c.url.origin === "https://graph.facebook.com" && c.method === "GET"));
  // No handle, or a malformed one, falls back to the plain wording.
  [, ig] = await socialConnectionStatus(env({ SOCIAL_INSTAGRAM_USERNAME: "not a handle!" }), NOW, meta().fetchImpl as never);
  assert.equal(ig.account, undefined);
  assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^SOCIAL_INSTAGRAM_USERNAME = "myairporttaxini"$/m);
  for (const s of SOCIAL_CHANNELS.instagram.readScopes) assert.ok(!SOCIAL_CHANNELS.facebook.readScopes.includes(s), "no Instagram permission is part of the Facebook key");
});

await test("business_management: refused by default; accepted only on a system-user key with the owner's approval; never unlocks anything else", async () => {
  const sys = { type: "SYSTEM_USER", profile_id: undefined, scopes: ["business_management", "pages_show_list", "pages_read_engagement"] };
  const approved = env({ SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE: "1" });
  // Default: refused with a plain reason, and nothing is read from the Page.
  let m = meta({ debug: sys });
  let [fb] = await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
  assert.equal(fb.state, "too-broad");
  assert.match(fb.message, /business_management.*hasn’t been approved/);
  assert.deepEqual([fb.key?.refusedScopes, fb.key?.approvedScopes], [["business_management"], []]);
  assert.equal(m.calls.length, 1);
  for (const v of ["0", "", "true", "yes"]) assert.equal((await socialConnectionStatus(env({ SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE: v }), NOW, meta({ debug: sys }).fetchImpl as never))[0].state, "too-broad", v);
  // Approved: connected, the extra permission is disclosed, and every request is still a read.
  m = meta({ debug: sys });
  [fb] = await socialConnectionStatus(approved, NOW, m.fetchImpl as never);
  assert.equal(fb.state, "connected");
  assert.deepEqual([fb.key?.refusedScopes, fb.key?.approvedScopes], [[], ["business_management"]]);
  assert.match(fb.message, /only reads.*business_management/);
  assert.ok(m.calls.length >= 3 && m.calls.every((c) => c.method === "GET"));
  // Approval never covers a publishing, advertising or messaging permission.
  for (const extra of ["pages_manage_posts", "ads_management", "pages_messaging", "instagram_content_publish"]) {
    m = meta({ debug: { ...sys, scopes: [...sys.scopes, extra] } });
    [fb] = await socialConnectionStatus(approved, NOW, m.fetchImpl as never);
    assert.equal(fb.state, "too-broad", extra);
    assert.deepEqual(fb.key?.refusedScopes, [extra]);
    assert.equal(m.calls.length, 1);
  }
  // Approval applies to system-user keys only: a personal Page key carrying it is still refused.
  [fb] = await socialConnectionStatus(approved, NOW, meta({ debug: { scopes: sys.scopes } }).fetchImpl as never);
  assert.equal(fb.state, "too-broad");
  assert.deepEqual(fb.key?.refusedScopes, ["business_management"]);
  // A system-user key Meta won't let near the Page says what to check.
  const none = await socialConnectionStatus(env(), NOW, meta({ debug: { type: "SYSTEM_USER", profile_id: undefined }, noPageAccess: true }).fetchImpl as never);
  assert.match(none[0].message, /assigned to the system user.*business_management/);
});

await test("posts: published listed; scheduled shown when Meta allows, otherwise a plain note (no failure)", async () => {
  const a = await readFacebookPosts(env(), NOW, meta().fetchImpl as never);
  assert.equal(a.status.state, "connected");
  assert.deepEqual(a.published, [{ id: `${PAGE}_1`, message: "Fixed-price airport transfers.", at: "2026-12-15T18:00:00+0000", url: "https://facebook.com/p/1", state: "published" }]);
  assert.equal(a.scheduled, null);
  assert.match(a.scheduledNote ?? "", /read-only/);
  const b = await readFacebookPosts(env(), NOW, meta({ scheduled: "ok" }).fetchImpl as never);
  assert.equal(b.scheduled?.[0].at, new Date(1766253600 * 1000).toISOString());
  const c = await socialConnectionStatus(env(), NOW, meta({ pageError: true }).fetchImpl as never);
  assert.equal(c[0].state, "error");
});

await test("nothing returned ever contains the Page key or the app secret", async () => {
  for (const m of [meta(), meta({ igLinked: true, scheduled: "ok" }), meta({ debug: { scopes: ["pages_manage_posts"] } }), meta({ debug: { is_valid: false } })]) {
    const out = JSON.stringify([await socialConnectionStatus(env(), NOW, m.fetchImpl as never), await readFacebookPosts(env(), NOW, m.fetchImpl as never)]);
    assert.ok(!out.includes(TOKEN) && !out.includes(SECRET), "leak");
  }
  const down = async () => {
    throw new Error(`socket closed ${TOKEN}`);
  };
  const out = JSON.stringify(await socialConnectionStatus(env(), NOW, down as never));
  assert.ok(!out.includes(TOKEN) && out.includes("could not be reached"));
});

await test("routes are owner-only and only read", async () => {
  const realFetch = globalThis.fetch;
  const m = meta();
  globalThis.fetch = m.fetchImpl as never;
  try {
    const e = { ...env(), SOCIAL_CENTRE_ENABLED: "1", OWNER_ACCESS_KEY: "owner-key-0123456789abcdef", SOCIAL_CENTRE: { idFromName: () => ({}), get: () => ({ fetch: async () => Response.json({ posts: [] }) }) } as never };
    const deps = { price: async () => ({}) as never, listed: async () => ({ meetGreetGbp: [] }), now: () => NOW };
    const call = (path: string, key?: string) => handleSocialCentreRoute(new Request(`https://w.example/owner/social${path}`, { headers: key ? { "X-Owner-Key": key } : {} }), e as never, null, deps);
    assert.equal((await call("/connections")).status, 401);
    assert.equal((await call("/facebook/posts", "wrong-key-wrong-key-wrong")).status, 401);
    assert.equal(m.calls.length, 0, "refused callers never reach Meta");
    const ok = await call("/connections", "owner-key-0123456789abcdef");
    assert.equal(ok.status, 200);
    const body = await ok.text();
    assert.ok(body.includes('"state":"connected"') && !body.includes(TOKEN) && !body.includes(SECRET));
    assert.equal((await call("/facebook/posts", "owner-key-0123456789abcdef")).status, 200);
    const off = await handleSocialCentreRoute(new Request("https://w.example/owner/social/connections", { headers: { "X-Owner-Key": "owner-key-0123456789abcdef" } }), { ...e, SOCIAL_CENTRE_ENABLED: "0" } as never, null, deps);
    assert.equal(off.status, 404);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("code and configuration: read-only by construction, separate from WhatsApp, off in production, no key in the repository", () => {
  const code = readFileSync("workers/addresses/src/social-facebook-read.ts", "utf8");
  assert.ok(!/method:\s*"(POST|PUT|PATCH|DELETE)"|"POST"|"DELETE"/.test(code), "no write methods");
  assert.equal((code.match(/fetchImpl\(/g) ?? []).length, 1, "a single call site");
  assert.ok(!/WHATSAPP_|D360|whatsapp-cloud|from "\.\/whatsapp/.test(code), "nothing shared with WhatsApp");
  assert.ok(!/console\.(log|error|warn)/.test(code), "nothing is logged");
  const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
  assert.match(toml, /^SOCIAL_FACEBOOK_READ = "0"$/m);
  assert.match(toml, /^SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE = "0"$/m);
  assert.ok(isWriteScope(SYSTEM_USER_EXTRA_SCOPE), "business_management counts as more than read");
  assert.ok(!/^SOCIAL_FACEBOOK_(PAGE_TOKEN|APP_SECRET|APP_ID)\s*=/m.test(toml), "keys are Cloudflare secrets, not settings");
  for (const f of [".github/workflows/deploy-worker.yml", ".github/workflows/deploy-pages.yml"]) assert.ok(!/SOCIAL_FACEBOOK/.test(readFileSync(f, "utf8")), f);
  for (const s of ["pages_manage_posts", "publish_video", "instagram_content_publish", "ads_management", "pages_messaging"]) assert.ok(isWriteScope(s), s);
  for (const s of [...SOCIAL_CHANNELS.facebook.readScopes, ...SOCIAL_CHANNELS.facebook.optionalReadScopes, ...SOCIAL_CHANNELS.instagram.readScopes]) assert.ok(!isWriteScope(s), s);
  assert.equal(CONNECTION_LABEL.connected, "Connected, read-only");
  assert.equal(daysLeft(null, NOW), null);
  assert.equal(daysLeft("2026-12-27T17:00:00Z", NOW), 10);
});

console.log(failed ? `\n${failed} read-only connection checks FAILED` : "\nAll read-only Facebook connection checks passed");
process.exit(failed ? 1 : 0);
}
void main();
