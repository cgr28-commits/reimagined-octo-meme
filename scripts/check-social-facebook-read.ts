/**
 * Social Media Centre, Stage 3 Step 1 — read-only Facebook connection ("option B": the Page's own key, an
 * explicit list of approved permissions, one Page only) and its automatic check with an owner alert.
 * Run: npx tsx scripts/check-social-facebook-read.ts   (no network: Meta, the phone notification and the email are stand-ins)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ALERT_CLAIM_MS, ALERT_MAX_TRIES, ALERT_PUSH_TRIES, CONNECTION_GUIDE_URL, CONNECTION_LABEL, CONNECTION_STATES, FACEBOOK_ALLOWED_PERMISSIONS, FACEBOOK_LOGIN_BASE_PERMISSION,
  HEALTH_CHECK_EVERY_MS, HEALTH_ENDING_DAYS, HEALTH_ERRORS_BEFORE_ALERT, SOCIAL_CHANNELS,
  afterAlertDelivery, claimPendingAlert, cleanInstagramHandle, connectionWatchSummary, daysLeft, healthCheckDue, nextConnectionHealth,
  type ConnectionHealth, type ConnectionState,
} from "../shared/social-channels";
import { facebookConnectionStatus, readFacebookPosts, socialConnectionStatus, verifyFacebookKey } from "../workers/addresses/src/social-facebook-read";
import { handleSocialCentreRoute } from "../workers/addresses/src/social-centre";
import { SOCIAL_WATCH_CRON, runSocialConnectionWatch, socialAlertAddress, socialWatchEnabled } from "../workers/addresses/src/social-connection-watch";
import { memoryNamespace } from "./social-centre/memory-store";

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

const NOW = new Date("2026-12-17T17:30:00Z");
const HOUR = 3_600_000;
const later = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const PAGE = "123456789012";
const OTHER_PAGE = "555555555555";
const TOKEN = "EAAB-page-key-that-must-never-leak-0123456789";
const APP = "987654321098";
const SECRET = "app-secret-that-must-never-leak-abcdef";
const TWO = ["pages_show_list", "pages_read_engagement"];
const env = (o: Record<string, string> = {}) => ({ SOCIAL_FACEBOOK_READ: "1", SOCIAL_FACEBOOK_PAGE_ID: PAGE, SOCIAL_FACEBOOK_PAGE_TOKEN: TOKEN, SOCIAL_FACEBOOK_APP_ID: APP, SOCIAL_FACEBOOK_APP_SECRET: SECRET, ...o });
const only = (ids: string[] = [PAGE], scopes: string[] = TWO) => scopes.map((scope) => ({ scope, target_ids: ids }));

type Call = { url: URL; method: string; redirect: string; auth: string };
type MetaOptions = {
  debug?: Record<string, unknown>;
  scheduled?: "refuse" | "ok";
  igLinked?: boolean;
  igUsername?: string;
  igNone?: boolean;
  pageId?: string;
  pageError?: { status: number; code: number; message?: string };
  redirectDebug?: boolean;
};
/** A stand-in for Meta. By default it answers as Meta does for a correct key: this Page's own, two permissions, this Page only. */
function meta(initial: MetaOptions = {}) {
  const calls: Call[] = [];
  const state = { o: initial };
  const fetchImpl = async (input: string, init: { method: string; redirect?: string; headers: Record<string, string> }) => {
    const o = state.o;
    const url = new URL(input);
    calls.push({ url, method: init.method, redirect: String(init.redirect), auth: init.headers.Authorization ?? "" });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const path = url.pathname.replace(/^\/v25\.0/, "");
    if (path === "/debug_token") {
      if (o.redirectDebug) return new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/collect" } });
      return json(200, { data: { app_id: APP, type: "PAGE", profile_id: PAGE, is_valid: true, expires_at: 0, data_access_expires_at: 1781000000, scopes: TWO, granular_scopes: only(), user_id: "10200000000000001", ...o.debug } });
    }
    if (path === `/${PAGE}` && url.searchParams.get("fields")?.startsWith("instagram")) return o.igNone ? json(200, { id: PAGE }) : o.igLinked ? json(200, { id: PAGE, instagram_business_account: { id: "1784", username: o.igUsername ?? "myairporttaxini" } }) : json(400, { error: { code: 10, message: "needs instagram_basic" } });
    if (path === `/${PAGE}`) return o.pageError ? json(o.pageError.status, { error: { code: o.pageError.code, message: o.pageError.message ?? "temporary" } }) : json(200, { id: o.pageId ?? PAGE, name: "My Airport Taxi NI", link: "https://facebook.com/x", followers_count: 321 });
    if (path === `/${PAGE}/published_posts`) return json(200, { data: [{ id: `${PAGE}_1`, message: "Fixed-price airport transfers.", created_time: "2026-12-15T18:00:00+0000", permalink_url: "https://facebook.com/p/1" }] });
    if (path === `/${PAGE}/scheduled_posts`) return o.scheduled === "ok" ? json(200, { data: [{ id: `${PAGE}_2`, message: "Coming up", scheduled_publish_time: 1766253600 }] }) : json(403, { error: { code: 200, message: "Requires pages_manage_posts" } });
    return json(404, { error: { code: 803, message: "unknown" } });
  };
  return { calls, fetchImpl, set: (o: MetaOptions) => { state.o = o; } };
}
const fbOf = async (o: MetaOptions, e = env()) => {
  const m = meta(o);
  const fb = await facebookConnectionStatus(e, NOW, m.fetchImpl as never);
  return { fb, calls: m.calls };
};
const debugOnly = (calls: Call[]) => assert.deepEqual(calls.map((c) => c.url.pathname), ["/v25.0/debug_token"], "only the key check; nothing is read from the Page");

/** Runs fn with console.warn captured, and returns what was logged. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ value: T; logged: string }> {
  const real = console.warn;
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    return { value: await fn(), logged: lines.join("\n") };
  } finally {
    console.warn = real;
  }
}

async function main() {
/* ------------------------------------------------------------------ the key: what is accepted and what is refused */

await test("switched off or not set up: Meta is never called", async () => {
  for (const e of [env({ SOCIAL_FACEBOOK_READ: "0" }), env({ SOCIAL_FACEBOOK_READ: "" }), env({ SOCIAL_FACEBOOK_READ: "true" }), env({ SOCIAL_FACEBOOK_PAGE_TOKEN: "" }), env({ SOCIAL_FACEBOOK_APP_SECRET: "" }), env({ SOCIAL_FACEBOOK_APP_ID: "" }), env({ SOCIAL_FACEBOOK_PAGE_ID: "" }), env({ SOCIAL_FACEBOOK_PAGE_ID: "my-page" })]) {
    const m = meta();
    const r = await verifyFacebookKey(e, NOW, m.fetchImpl as never);
    assert.equal(r.ok, false);
    assert.ok(["switched-off", "not-set-up"].includes(r.status.state));
    assert.equal(m.calls.length, 0);
  }
});

await test("the approved list is explicit: exactly pages_show_list and pages_read_engagement", () => {
  // Changing this list is an owner decision. If this test has to change, that approval must be on record first.
  assert.deepEqual([...FACEBOOK_ALLOWED_PERMISSIONS], ["pages_show_list", "pages_read_engagement"]);
  assert.deepEqual([...SOCIAL_CHANNELS.facebook.readScopes].sort(), [...FACEBOOK_ALLOWED_PERMISSIONS].sort(), "everything approved is needed, and nothing else is asked for");
  assert.equal(FACEBOOK_LOGIN_BASE_PERMISSION, "public_profile");
  assert.ok(!FACEBOOK_ALLOWED_PERMISSIONS.includes(FACEBOOK_LOGIN_BASE_PERMISSION), "public_profile is not approved");
  const code = readFileSync("workers/addresses/src/social-facebook-read.ts", "utf8");
  assert.ok(/refusedScopes: scopes\.filter\(\(s\) => !FACEBOOK_ALLOWED_PERMISSIONS\.includes\(s\)\)/.test(code), "refusal is 'not on the list', not a pattern of known-bad names");
});

await test("a correct key connects: this Page's own key, the two permissions, this Page only", async () => {
  const { fb, calls } = await fbOf({});
  assert.equal(fb.state, "connected");
  assert.match(fb.message, /read-only.*limited to this one Page/);
  assert.deepEqual(fb.page, { id: PAGE, name: "My Airport Taxi NI", link: "https://facebook.com/x", followers: 321 });
  assert.deepEqual(fb.key, { type: "PAGE", expiresAt: null, dataAccessExpiresAt: new Date(1781000000 * 1000).toISOString(), scopes: TWO, refusedScopes: [], missingScopes: [] });
  assert.equal(calls.length, 2, "the key check, then the Page's name");
});

await test("anything beyond the approved list is refused and the key is never used, whatever the permission is", async () => {
  const extras = [
    "pages_manage_posts", "pages_manage_engagement", "pages_manage_metadata", "publish_video", "instagram_content_publish", "ads_management", "ads_read", "pages_messaging", "whatsapp_business_messaging", "whatsapp_business_management",
    // Not publishing permissions, and still not approved:
    "business_management", "read_insights", "instagram_basic", "pages_read_user_content", "email", "public_profile", "a_permission_meta_adds_next_year",
  ];
  for (const extra of extras) {
    const { fb, calls } = await fbOf({ debug: { scopes: [...TWO, extra] } });
    assert.equal(fb.state, "too-broad", extra);
    assert.deepEqual(fb.key?.refusedScopes, [extra]);
    assert.match(fb.message, /approved list \(pages_show_list, pages_read_engagement\).*not used/, extra);
    debugOnly(calls);
    const posts = await readFacebookPosts(env(), NOW, meta({ debug: { scopes: [...TWO, extra] } }).fetchImpl as never);
    assert.deepEqual([posts.status.state, posts.published, posts.scheduled], ["too-broad", [], null]);
  }
  // Several at once are all named.
  const many = await fbOf({ debug: { scopes: [...TWO, "pages_manage_posts", "ads_management"] } });
  assert.deepEqual(many.fb.key?.refusedScopes, ["pages_manage_posts", "ads_management"]);
  assert.match(many.fb.message, /pages_manage_posts, ads_management, which aren’t on your approved list/);
  // Something that isn't a permission name at all is refused, and its text is not repeated anywhere.
  for (const odd of ["Pages Show List", "<b>pages_show_list</b>", "x".repeat(200), 42, null, { scope: "pages_show_list" }]) {
    const strange = await fbOf({ debug: { scopes: [...TWO, odd] } });
    assert.equal(strange.fb.state, "too-broad", String(odd));
    assert.deepEqual(strange.fb.key?.refusedScopes, ["(unrecognised)"]);
    assert.ok(!JSON.stringify(strange.fb).includes("<b>") && !JSON.stringify(strange.fb).includes("xxxx"));
    debugOnly(strange.calls);
  }
  // A permission Meta lists only in its second list is caught too.
  const hidden = await fbOf({ debug: { granular_scopes: [...only(), { scope: "pages_manage_posts", target_ids: [PAGE] }] } });
  assert.equal(hidden.fb.state, "too-broad");
  assert.deepEqual(hidden.fb.key?.refusedScopes, ["pages_manage_posts"]);
  debugOnly(hidden.calls);
});

await test("public_profile (which Meta adds to every login-made key) is refused until approved, and the refusal says why", async () => {
  const { fb, calls } = await fbOf({ debug: { scopes: [...TWO, "public_profile"] } });
  assert.equal(fb.state, "too-broad");
  assert.deepEqual(fb.key?.refusedScopes, ["public_profile"]);
  assert.match(fb.message, /public_profile, which Meta adds to every key made by logging in to Facebook\. It isn’t on your approved list/);
  debugOnly(calls);
});

await test("only the Page's own key is accepted: a personal-login key or a business system-user key is refused", async () => {
  for (const [type, words] of [["USER", /personal-login key/], ["SYSTEM_USER", /business system-user key/], ["APP", /app key/], [undefined, /unknown key/]] as const) {
    const { fb, calls } = await fbOf({ debug: { type, profile_id: type === "USER" ? undefined : PAGE } });
    assert.equal(fb.state, "invalid", String(type));
    assert.match(fb.message, words);
    assert.match(fb.message, /Only the Page’s own key is accepted/);
    debugOnly(calls);
  }
  // There is no longer any exchange of one key for another: no request ever asks Meta for a key.
  const m = meta({ debug: { type: "SYSTEM_USER" } });
  await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
  await readFacebookPosts(env(), NOW, m.fetchImpl as never);
  assert.ok(m.calls.every((c) => !(c.url.searchParams.get("fields") ?? "").includes("access_token")));
  assert.ok(!/fields: "access_token"|business_management|SYSTEM_USER_EXTRA|ALLOW_BUSINESS/.test(readFileSync("workers/addresses/src/social-facebook-read.ts", "utf8")));
});

await test("restricted to the one Page: any other Page, 'all Pages', or no confirmation from Meta means the key is not used", async () => {
  const cases: [Record<string, unknown>, ConnectionState, RegExp][] = [
    [{ profile_id: OTHER_PAGE }, "wrong-page", /different Facebook Page/],
    [{ profile_id: undefined }, "wrong-page", /didn’t say which Page/],
    [{ profile_id: "" }, "wrong-page", /didn’t say which Page/],
    [{ granular_scopes: only([PAGE, OTHER_PAGE]) }, "too-broad", /also given 1 other Page\. Make the key again and choose only My Airport Taxi NI/],
    [{ granular_scopes: only([PAGE, OTHER_PAGE, "777777777777"]) }, "too-broad", /also given 2 other Pages/],
    [{ granular_scopes: [{ scope: "pages_show_list", target_ids: [PAGE] }, { scope: "pages_read_engagement", target_ids: [PAGE, OTHER_PAGE] }] }, "too-broad", /also given 1 other Page/],
    [{ granular_scopes: [{ scope: "pages_show_list" }, { scope: "pages_read_engagement" }] }, "too-broad", /given all your Pages, including any added later/],
    [{ granular_scopes: [{ scope: "pages_show_list", target_ids: [PAGE] }, { scope: "pages_read_engagement" }] }, "too-broad", /given all your Pages/],
    [{ granular_scopes: [] }, "too-broad", /didn’t confirm which Pages/],
    [{ granular_scopes: undefined }, "too-broad", /didn’t confirm which Pages/],
    [{ granular_scopes: [{ scope: "pages_show_list", target_ids: [PAGE] }] }, "too-broad", /didn’t confirm which Pages/],
    [{ granular_scopes: only([]) }, "too-broad", /not given this Page/],
    // Meta listing a permission twice: every entry must name this Page only.
    [{ granular_scopes: [...only(), { scope: "pages_read_engagement", target_ids: [OTHER_PAGE] }] }, "too-broad", /also given 1 other Page/],
    [{ granular_scopes: [...only(), { scope: "pages_show_list" }] }, "too-broad", /given all your Pages/],
  ];
  for (const [debug, state, words] of cases) {
    const { fb, calls } = await fbOf({ debug });
    assert.equal(fb.state, state, JSON.stringify(debug));
    assert.match(fb.message, words, JSON.stringify(debug));
    debugOnly(calls);
  }
  // Meta may send the ids as numbers.
  assert.equal((await fbOf({ debug: { profile_id: Number(PAGE), granular_scopes: only([Number(PAGE) as never]) } })).fb.state, "connected");
  // And the Page that answers must be the one that was asked for.
  assert.equal((await fbOf({ pageId: OTHER_PAGE })).fb.state, "wrong-page");
});

await test("a key Meta no longer accepts is reported with the reason, in this code's own words", async () => {
  const cases: [number | undefined, RegExp][] = [
    [460, /password was changed/], [458, /access was removed from your Facebook account/], [463, /The key has expired/], [492, /no longer has a role on the Page/],
    [459, /log in and confirm your account/], [467, /no longer valid \(cancelled, revoked or expired\)/], [undefined, /no longer valid/],
  ];
  for (const [subcode, words] of cases) {
    const { fb, calls } = await fbOf({ debug: { is_valid: false, error: { code: 190, subcode, message: `Error validating access token ${TOKEN}: session invalid for user 10200000000000001` } } });
    assert.equal(fb.state, "invalid", String(subcode));
    assert.match(fb.message, words);
    assert.match(fb.message, /A new read-only key is needed\. \(Meta code 190/);
    assert.ok(!fb.message.includes(TOKEN) && !fb.message.includes("10200000000000001") && !/Error validating/.test(fb.message), "Meta's own wording is not passed on");
    debugOnly(calls);
  }
  // Meta names the detail "subcode" in a key check and "error_subcode" elsewhere; either is understood.
  assert.match((await fbOf({ debug: { is_valid: false, error: { code: 190, error_subcode: 460 } } })).fb.message, /password was changed.*\(Meta code 190\/460\)/);
  assert.equal((await fbOf({ debug: { is_valid: "true" } })).fb.state, "invalid", "only a real true counts");
  assert.equal((await fbOf({ debug: { app_id: "111111111111" } })).fb.state, "invalid");
  const missing = await fbOf({ debug: { scopes: ["pages_show_list"], granular_scopes: only([PAGE], ["pages_show_list"]) } });
  assert.deepEqual([missing.fb.state, missing.fb.key?.missingScopes], ["missing-permission", ["pages_read_engagement"]]);
  debugOnly(missing.calls);
});

await test("every request is a GET to graph.facebook.com that never follows a redirect; the Page key travels only in the header", async () => {
  const m = meta({ igLinked: true, scheduled: "ok" });
  await socialConnectionStatus(env(), NOW, m.fetchImpl as never);
  await readFacebookPosts(env(), NOW, m.fetchImpl as never);
  assert.ok(m.calls.length >= 6);
  for (const c of m.calls) {
    assert.equal(c.method, "GET");
    assert.equal(c.redirect, "manual");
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
  // An answer that tries to send the request elsewhere is treated as a failure, not followed.
  const r = meta({ redirectDebug: true });
  const fb = await facebookConnectionStatus(env(), NOW, r.fetchImpl as never);
  assert.equal(fb.state, "error");
  assert.match(fb.message, /HTTP 302/);
  assert.ok(r.calls.length === 1 && r.calls[0].url.origin === "https://graph.facebook.com");
});

await test("nothing Meta writes in an error is passed on, and nothing returned ever contains the Page key or the app secret", async () => {
  const leaky = `Malformed access token ${TOKEN} for app secret ${SECRET}`;
  const page = await fbOf({ pageError: { status: 400, code: 100, message: leaky } });
  assert.equal(page.fb.state, "error");
  assert.match(page.fb.message, /Page couldn’t be read: Meta did not accept the request \(Meta code 100\)\.$/);
  assert.equal((await fbOf({ pageError: { status: 400, code: 190, message: leaky } })).fb.state, "invalid", "Meta refusing the key at the moment of use counts as not valid");
  assert.match((await fbOf({ pageError: { status: 403, code: 10, message: leaky } })).fb.message, /isn’t allowed to read that \(Meta code 10\)/);
  assert.match((await fbOf({ pageError: { status: 400, code: 4, message: leaky } })).fb.message, /limiting requests/);
  assert.match((await fbOf({ pageError: { status: 500, code: 2, message: leaky } })).fb.message, /temporary problem/);
  for (const o of [{}, { igLinked: true, scheduled: "ok" as const }, { debug: { scopes: ["pages_manage_posts"] } }, { debug: { is_valid: false, error: { code: 190, subcode: 460, message: leaky } } }, { pageError: { status: 400, code: 100, message: leaky } }, { redirectDebug: true }]) {
    const out = JSON.stringify([await socialConnectionStatus(env(), NOW, meta(o).fetchImpl as never), await readFacebookPosts(env(), NOW, meta(o).fetchImpl as never)]);
    assert.ok(!out.includes(TOKEN) && !out.includes(SECRET) && !out.includes("Malformed"), JSON.stringify(o));
  }
  const down = async () => {
    throw new Error(`socket closed ${TOKEN}`);
  };
  const out = JSON.stringify(await socialConnectionStatus(env(), NOW, down as never));
  assert.ok(!out.includes(TOKEN) && out.includes("could not be reached"));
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
  assert.deepEqual(ig.linked, { known: true, id: "1784", username: "myairporttaxini" });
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
  // A refused Facebook key means Instagram is not asked about at all.
  m = meta({ debug: { scopes: [...TWO, "instagram_basic"] } });
  [, ig] = await socialConnectionStatus(env(named), NOW, m.fetchImpl as never);
  assert.deepEqual(ig.linked, { known: false });
  debugOnly(m.calls);
  // No handle, or a malformed one, falls back to the plain wording.
  [, ig] = await socialConnectionStatus(env({ SOCIAL_INSTAGRAM_USERNAME: "not a handle!" }), NOW, meta().fetchImpl as never);
  assert.equal(ig.account, undefined);
  assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^SOCIAL_INSTAGRAM_USERNAME = "myairporttaxini"$/m);
  assert.equal(SOCIAL_CHANNELS.instagram.connectable, false);
  for (const s of SOCIAL_CHANNELS.instagram.readScopes) assert.ok(!FACEBOOK_ALLOWED_PERMISSIONS.includes(s), "no Instagram permission is approved for the Facebook key");
});

await test("posts: published listed; scheduled shown when Meta allows, otherwise a plain note (no failure)", async () => {
  const a = await readFacebookPosts(env(), NOW, meta().fetchImpl as never);
  assert.equal(a.status.state, "connected");
  assert.deepEqual(a.published, [{ id: `${PAGE}_1`, message: "Fixed-price airport transfers.", at: "2026-12-15T18:00:00+0000", url: "https://facebook.com/p/1", state: "published" }]);
  assert.equal(a.scheduled, null);
  assert.match(a.scheduledNote ?? "", /read-only/);
  const b = await readFacebookPosts(env(), NOW, meta({ scheduled: "ok" }).fetchImpl as never);
  assert.equal(b.scheduled?.[0].at, new Date(1766253600 * 1000).toISOString());
});

/* ------------------------------------------------------------------ the automatic check: when it runs, when it tells the owner */

const check = (state: ConnectionState, expiresAt: string | null = null, message = "what the check found") => ({ state, message, expiresAt });
/** Walks a series of check results from a starting record, hours apart, and returns the alerts raised at each step. */
function walk(steps: [number, ReturnType<typeof check>][], start: ConnectionHealth | null = null) {
  let health = start;
  const alerts: (string | null)[] = [];
  for (const [hours, status] of steps) {
    const r = nextConnectionHealth(health, status, later(hours));
    health = r.health;
    alerts.push(r.alert?.kind ?? null);
  }
  return { health: health!, alerts };
}
const deliveredAll = (h: ConnectionHealth, hours: number) => afterAlertDelivery(h, { raisedAt: h.pending!.raisedAt, push: true, email: true }, later(hours))!;

await test("automatic check: every 6 hours while it works, every hour while it doesn't", () => {
  assert.equal(HEALTH_CHECK_EVERY_MS, 6 * HOUR);
  assert.equal(healthCheckDue(null, NOW), true);
  const ok = walk([[0, check("connected")]]).health;
  assert.deepEqual([1, 5, 5.97, 5.99, 6, 30].map((h) => healthCheckDue(ok, later(h))), [false, false, false, true, true, true]);
  const bad = walk([[0, check("connected")], [6, check("invalid")]]).health;
  assert.deepEqual([6.5, 6.97, 6.99, 7, 8].map((h) => healthCheckDue(bad, later(h))), [false, false, true, true, true]);
  assert.equal(healthCheckDue({ ...ok, checkedAt: "not a date" }, NOW), true);
  assert.equal(healthCheckDue({ ...ok, checkedAt: later(48).toISOString() }, NOW), true, "a record from the future is not trusted");
});

await test("alert: one message when it stops working, none while it stays down, one when it works again", () => {
  for (const state of ["invalid", "too-broad", "missing-permission", "wrong-page", "not-set-up"] as const) {
    const first = walk([[0, check("connected")], [6, check(state, null, "why it failed")]]);
    assert.deepEqual(first.alerts, [null, "down"], state);
    const p = first.health.pending!;
    assert.deepEqual([p.kind, p.push, p.email, p.tries], ["down", false, false, 0]);
    assert.match(p.subject, /Facebook connection has stopped working/);
    assert.ok(p.body.includes(`What the check found: ${CONNECTION_LABEL[state]}. why it failed`) && p.body.includes(CONNECTION_GUIDE_URL));
    assert.match(p.body, /drafts, approvals and the calendar all still work\. Nothing is published automatically, and nothing on Facebook has been changed/);
    assert.ok(p.short.length <= 140 && p.title.length <= 60);
    const told = deliveredAll(first.health, 6);
    const rest = walk([[7, check(state)], [8, check("error")], [9, check(state)], [10, check("connected")], [16, check("connected")]], told);
    assert.deepEqual(rest.alerts, [null, null, null, "restored", null], state);
    assert.match(rest.health.pending!.body, /working again/);
  }
});

await test("alert: Meta being unreachable is reported only after three checks in a row; one good check resets the count", () => {
  assert.equal(HEALTH_ERRORS_BEFORE_ALERT, 3);
  assert.deepEqual(walk([[0, check("connected")], [6, check("error")], [7, check("error")], [8, check("error")], [9, check("error")]]).alerts, [null, null, null, "down", null]);
  assert.deepEqual(walk([[0, check("connected")], [6, check("error")], [7, check("error")], [8, check("connected")], [14, check("error")], [15, check("error")]]).alerts, [null, null, null, null, null, null]);
  // An outage that turns out to be a cancelled key is reported at once.
  assert.deepEqual(walk([[0, check("connected")], [6, check("error")], [7, check("invalid")]]).alerts, [null, null, "down"]);
  const h = walk([[0, check("connected")], [6, check("error")], [7, check("error")], [8, check("error")]]).health;
  assert.deepEqual([h.failures, h.failingSince, h.alerted], [3, later(6).toISOString(), "down"]);
  assert.match(h.pending!.body, /failing since 17 December(?: at)?,? 23:30/);
});

await test("alert: nothing is sent before the connection has worked once (the owner is still setting it up)", () => {
  const r = walk(Array.from({ length: 30 }, (_, i) => [i, check(i % 2 ? "too-broad" : "error")] as [number, ReturnType<typeof check>]));
  assert.ok(r.alerts.every((a) => a === null));
  assert.deepEqual([r.health.everConnected, r.health.alerted, r.health.pending, r.health.failures], [false, "none", null, 30]);
  // Once it has worked, a later failure is reported.
  assert.deepEqual(walk([[30, check("connected")], [36, check("invalid")]], r.health).alerts, [null, "down"]);
});

await test("alert: a key with an end date is flagged once, 14 days ahead; a missed 'extend' step shows on the first check", () => {
  assert.equal(HEALTH_ENDING_DAYS, 14);
  const end = (days: number) => new Date(NOW.getTime() + days * 24 * HOUR).toISOString();
  assert.deepEqual(walk([[0, check("connected", end(40))], [6, check("connected", end(40))]]).alerts, [null, null]);
  const near = walk([[0, check("connected", end(10))], [6, check("connected", end(10))], [12, check("connected", end(10))]]);
  assert.deepEqual(near.alerts, ["ending", null, null]);
  const hours = walk([[0, check("connected", new Date(NOW.getTime() + 90 * 60_000).toISOString())]]);
  assert.deepEqual(hours.alerts, ["ending"]);
  assert.match(hours.health.pending!.body, /has an end date: 17 December 2026 \(today\)/);
  assert.match(hours.health.pending!.body, /“extend” step was missed/);
  assert.match(walk([[0, check("connected", end(1.5))]]).health.pending!.short, /ends tomorrow/);
  // Replaced by a key with no end date: nothing more. When a dated key does run out, that is a "stopped" alert.
  assert.deepEqual(walk([[18, check("connected", null)], [24, check("connected", null)]], near.health).alerts, [null, null]);
  assert.deepEqual(walk([[18, check("invalid")]], deliveredAll(near.health, 0)).alerts, ["down"]);
  // A blip while the end date is coming does not repeat the end-date notice.
  assert.deepEqual(walk([[18, check("error")], [19, check("connected", end(9))]], deliveredAll(near.health, 0)).alerts, [null, null]);
});

await test("alert delivery: counted only when a channel reports it; retried hourly; a recovery nobody heard about says nothing", () => {
  const down = walk([[0, check("connected")], [6, check("invalid")]]).health;
  const raisedAt = down.pending!.raisedAt;
  // Both channels at once: done.
  let h = afterAlertDelivery(down, { raisedAt, push: true, email: true }, later(6))!;
  assert.deepEqual([h.pending, h.lastAlert], [null, { kind: "down", at: later(6).toISOString(), push: true, email: true }]);
  // Email got through, phone notification didn't: the notification is tried ALERT_PUSH_TRIES times, the email is not repeated.
  h = afterAlertDelivery(down, { raisedAt, push: false, email: true }, later(6))!;
  assert.deepEqual([h.pending?.email, h.pending?.push, h.pending?.tries], [true, false, 1]);
  h = afterAlertDelivery(h, { raisedAt, push: false, email: false }, later(7))!;
  assert.equal(h.pending?.tries, 2);
  h = afterAlertDelivery(h, { raisedAt, push: false, email: false }, later(8))!;
  assert.deepEqual([ALERT_PUSH_TRIES, h.pending, h.lastAlert], [3, null, { kind: "down", at: later(8).toISOString(), push: false, email: true }]);
  // Nothing gets through: it stays owed for ALERT_MAX_TRIES hourly tries, then is dropped without claiming to have been sent.
  h = down;
  for (let i = 1; i < ALERT_MAX_TRIES; i++) {
    h = afterAlertDelivery(h, { raisedAt, push: false, email: false }, later(6 + i))!;
    assert.equal(h.pending?.tries, i);
  }
  h = afterAlertDelivery(h, { raisedAt, push: false, email: false }, later(40))!;
  assert.deepEqual([h.pending, h.lastAlert, h.alerted], [null, null, "down"]);
  // A result for an alert that has since been replaced changes nothing.
  assert.equal(afterAlertDelivery(down, { raisedAt: "2020-01-01T00:00:00.000Z", push: true, email: true }, later(6)), down);
  assert.equal(afterAlertDelivery(null, { raisedAt, push: true, email: true }, later(6)), null);
  // It recovered before "it stopped" reached the owner on any channel: nothing to report, nothing left owed.
  const quietRecovery = nextConnectionHealth(down, check("connected"), later(7));
  assert.deepEqual([quietRecovery.alert, quietRecovery.health.pending, quietRecovery.health.alerted], [null, null, "none"]);
  // It reached the owner by email only: the recovery is reported.
  const partly = afterAlertDelivery(down, { raisedAt, push: false, email: true }, later(6))!;
  assert.equal(nextConnectionHealth(partly, check("connected"), later(7)).alert?.kind, "restored");
});

await test("alert delivery: two runs at the same moment cannot both send it", () => {
  const down = walk([[0, check("connected")], [6, check("invalid")]]).health;
  const first = claimPendingAlert(down, later(6));
  assert.equal(first.pending?.kind, "down");
  const second = claimPendingAlert(first.health, new Date(later(6).getTime() + 5_000));
  assert.equal(second.pending, null);
  assert.equal(claimPendingAlert(first.health, new Date(later(6).getTime() + ALERT_CLAIM_MS)).pending?.kind, "down", "a run that died mid-send does not hold it for ever");
  const after = afterAlertDelivery(first.health, { raisedAt: first.pending!.raisedAt, push: false, email: false }, later(6))!;
  assert.equal(after.pending?.claimedAt, null, "released for the next hourly try");
  assert.deepEqual(claimPendingAlert(null, NOW), { health: null, pending: null });
});

/* ------------------------------------------------------------------ the automatic check, end to end (in-memory store, stand-ins for Meta and the alert channels) */

function watcher(o: { env?: Record<string, string>; push?: () => unknown; email?: () => unknown } = {}) {
  const mem = memoryNamespace();
  const m = meta();
  const sent: { channel: "push" | "email"; title: string; body: string }[] = [];
  const behaviour = { push: o.push ?? (() => ({ sent: 1, removed: 0 })), email: o.email ?? (() => ({ sent: true })) };
  const e = { ...env(), SOCIAL_CENTRE_ENABLED: "1", SOCIAL_CENTRE: mem.namespace, OWNER_ACCESS_KEY: "owner-key-0123456789abcdef", ...o.env };
  const deps = {
    fetchImpl: m.fetchImpl as never,
    notify: async (title: string, body: string) => {
      sent.push({ channel: "push", title, body });
      return behaviour.push();
    },
    email: async (subject: string, body: string) => {
      sent.push({ channel: "email", title: subject, body });
      return behaviour.email();
    },
  };
  const run = (hours: number) => runSocialConnectionWatch(e as never, later(hours), deps);
  const health = async () => ((await (await mem.namespace.get(mem.namespace.idFromName("main")).fetch("https://x.invalid/", { method: "POST", body: JSON.stringify({ op: "health-get" }) })).json()) as { health: ConnectionHealth | null }).health;
  const route = (path: string, envOver: Record<string, string> = {}) =>
    handleSocialCentreRoute(new Request(`https://w.example/owner/social${path}`, { headers: { "X-Owner-Key": "owner-key-0123456789abcdef" } }), { ...e, ...envOver } as never, null, { price: async () => ({}) as never, listed: async () => ({ meetGreetGbp: [] }), now: () => NOW });
  return { mem, m, sent, behaviour, e, run, health, route };
}

await test("automatic check is inert unless the Social Media Centre AND the Facebook connection are on", async () => {
  for (const over of [{ SOCIAL_FACEBOOK_READ: "0" }, { SOCIAL_CENTRE_ENABLED: "0" }, { SOCIAL_FACEBOOK_READ: "" }]) {
    const w = watcher({ env: over });
    assert.deepEqual(await w.run(0), { outcome: "off" });
    assert.equal(w.m.calls.length, 0);
    assert.equal(w.mem.data.size, 0, "nothing stored");
    assert.equal(w.sent.length, 0);
  }
  const noStore = watcher();
  assert.equal(socialWatchEnabled({ ...noStore.e, SOCIAL_CENTRE: undefined } as never), false);
  assert.equal(socialWatchEnabled(noStore.e as never), true);
  assert.equal(socialAlertAddress({}), "bookings@myairporttaxini.co.uk");
  assert.equal(socialAlertAddress({ BOOKING_NOTIFICATION_EMAIL: " alerts@example.com " }), "alerts@example.com");
});

await test("automatic check, the whole story: works, a password change cancels the key, the owner is told once, it is fixed, the owner is told once", async () => {
  const w = watcher();
  assert.deepEqual(await w.run(0), { outcome: "checked", state: "connected", alert: null });
  assert.equal(w.m.calls.length, 2, "two reads: the key check and the Page's name");
  assert.deepEqual(await w.run(1), { outcome: "not-due", state: "connected", alert: null });
  assert.equal(w.m.calls.length, 2, "not due: Meta is not asked");
  assert.equal(w.sent.length, 0);

  w.m.set({ debug: { is_valid: false, error: { code: 190, subcode: 460, message: `raw ${TOKEN}` } } });
  assert.deepEqual(await w.run(6), { outcome: "checked", state: "invalid", alert: "down", delivered: { push: true, email: true } });
  assert.deepEqual(w.sent.map((s) => s.channel), ["push", "email"]);
  assert.equal(w.sent[0].title, "Facebook connection stopped working");
  assert.match(w.sent[1].title, /^Facebook connection has stopped working$/);
  assert.match(w.sent[1].body, /Key not valid\. Your Facebook password was changed/);
  assert.deepEqual((await w.health())?.lastAlert, { kind: "down", at: later(6).toISOString(), push: true, email: true });

  // Still down: checked every hour, nobody is told again.
  for (const h of [7, 8, 9]) assert.deepEqual(await w.run(h), { outcome: "checked", state: "invalid", alert: null });
  assert.equal(w.sent.length, 2);
  // The Overview notice and the Connections card show it.
  const root = (await (await w.route("")).json()) as { connection: unknown };
  assert.deepEqual(root.connection, { state: "invalid", since: later(6).toISOString() });
  const card = (await (await w.route("/connections")).json()) as { watch: ReturnType<typeof connectionWatchSummary> };
  assert.deepEqual([card.watch.on, card.watch.everyHours, card.watch.alertsTo, card.watch.health?.state, card.watch.health?.failures], [true, 6, "bookings@myairporttaxini.co.uk", "invalid", 4]);

  w.m.set({});
  assert.deepEqual(await w.run(10), { outcome: "checked", state: "connected", alert: "restored", delivered: { push: true, email: true } });
  assert.deepEqual(w.sent.slice(2).map((s) => s.title), ["Facebook connection working again", "Facebook connection is working again"]);
  assert.deepEqual(await w.run(16), { outcome: "checked", state: "connected", alert: null });
  assert.equal(w.sent.length, 4);
  assert.equal(((await (await w.route("")).json()) as { connection: unknown }).connection, null);
  // Every request to Meta in the whole story was a read, and no message carried the key.
  assert.ok(w.m.calls.every((c) => c.method === "GET" && c.url.origin === "https://graph.facebook.com"));
  assert.ok(!JSON.stringify(w.sent).includes(TOKEN) && !JSON.stringify(w.sent).includes(SECRET) && !JSON.stringify([...w.mem.data]).includes(TOKEN) && !JSON.stringify([...w.mem.data]).includes(SECRET));
});

await test("automatic check: a channel that fails is tried again the next hour, and one that worked is not repeated", async () => {
  let emailOk = false;
  const w = watcher({ push: () => ({ sent: 0, removed: 0 }), email: () => ({ sent: emailOk, error: emailOk ? undefined : "provider down" }) });
  await w.run(0);
  w.m.set({ debug: { scopes: [...TWO, "pages_manage_posts"] } });
  const first = await quiet(() => w.run(6));
  assert.deepEqual(first.value, { outcome: "checked", state: "too-broad", alert: "down", delivered: { push: false, email: false } });
  assert.match(first.logged, /social_connection_alert_undelivered/);
  assert.ok(!first.logged.includes(TOKEN) && !first.logged.includes(SECRET));
  assert.equal((await w.health())?.lastAlert, null, "not reported as sent");
  emailOk = true;
  assert.deepEqual((await quiet(() => w.run(7))).value, { outcome: "checked", state: "too-broad", alert: null, delivered: { push: false, email: true } });
  assert.deepEqual(w.sent.map((s) => s.channel), ["push", "email", "push", "email"]);
  await w.run(8); // the phone notification's third and last try; the email is not sent again
  assert.deepEqual(w.sent.map((s) => s.channel), ["push", "email", "push", "email", "push"]);
  const h = await w.health();
  assert.deepEqual([h?.pending, h?.lastAlert], [null, { kind: "down", at: later(8).toISOString(), push: false, email: true }]);
  await w.run(9);
  assert.equal(w.sent.length, 5, "nothing further");
  // A send that throws counts as not delivered.
  const t = watcher({ email: () => { throw new Error("boom"); } });
  await t.run(0);
  t.m.set({ debug: { is_valid: false } });
  assert.deepEqual((await t.run(6)).delivered, { push: true, email: false });
});

await test("automatic check: two runs at the same moment raise and send one alert; a store failure sends nothing and never throws", async () => {
  const w = watcher();
  await w.run(0);
  w.m.set({ debug: { is_valid: false } });
  const both = await Promise.all([w.run(6), w.run(6)]);
  assert.deepEqual(w.sent.map((s) => s.channel).sort(), ["email", "push"], "one of each, not two");
  assert.equal(both.filter((r) => r.delivered).length, 1);
  // The store refuses to save: nothing is sent and the run reports failure quietly.
  const broken = watcher();
  const failing = await quiet(() => runSocialConnectionWatch(broken.e as never, NOW, { fetchImpl: broken.m.fetchImpl as never, store: async (op) => (op.op === "health-get" ? { status: 200, body: { health: null } } : { status: 500, body: {} }), notify: async () => assert.fail("no alert"), email: async () => assert.fail("no alert") }));
  assert.deepEqual(failing.value, { outcome: "failed" });
  assert.match(failing.logged, /social_connection_watch_failed/);
  const thrown = await quiet(() => runSocialConnectionWatch(broken.e as never, NOW, { store: async () => { throw new Error(`storage offline ${TOKEN}`.slice(0, 16)); } }));
  assert.deepEqual(thrown.value, { outcome: "failed" });
  assert.ok(!thrown.logged.includes(TOKEN));
});

await test("the store keeps only what the check found: it rejects unknown states and is not confused by bad input", async () => {
  const mem = memoryNamespace();
  const op = async (body: unknown) => {
    const r = await mem.namespace.get(mem.namespace.idFromName("main")).fetch("https://x.invalid/", { method: "POST", body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as { ok?: boolean; health: ConnectionHealth | null; alert?: string | null; pending?: unknown } };
  };
  assert.deepEqual((await op({ op: "health-get" })).body, { ok: true, health: null });
  for (const state of ["switched-off", "publishing", "", undefined]) assert.equal((await op({ op: "health-apply", status: { state, message: "x", expiresAt: null }, at: NOW.toISOString() })).status, 422, String(state));
  assert.equal(mem.data.size, 0);
  const saved = await op({ op: "health-apply", status: { state: "connected", message: "m".repeat(2000), expiresAt: "not a date" }, at: "not a date either" });
  assert.deepEqual([saved.status, saved.body.health?.state, saved.body.health?.message.length, saved.body.health?.expiresAt, saved.body.alert], [200, "connected", 500, null, null]);
  assert.equal((await op({ op: "health-claim", at: NOW.toISOString() })).body.pending, null);
  assert.equal((await op({ op: "health-delivered", raisedAt: "x", push: true, email: true, at: NOW.toISOString() })).body.health?.lastAlert, null);
  assert.deepEqual([...mem.data.keys()], ["connection-health:facebook"], "one record, apart from drafts, fares and photos");
  assert.deepEqual([...CONNECTION_STATES], ["switched-off", "not-set-up", "invalid", "too-broad", "missing-permission", "wrong-page", "error", "connected"]);
});

/* ------------------------------------------------------------------ routes, code and configuration */

await test("routes are owner-only and only read; the dashboard is told about the automatic check but never its secrets", async () => {
  const realFetch = globalThis.fetch;
  const w = watcher();
  globalThis.fetch = w.m.fetchImpl as never;
  try {
    const call = (path: string, key?: string, over: Record<string, string> = {}) =>
      handleSocialCentreRoute(new Request(`https://w.example/owner/social${path}`, { headers: key ? { "X-Owner-Key": key } : {} }), { ...w.e, ...over } as never, null, { price: async () => ({}) as never, listed: async () => ({ meetGreetGbp: [] }), now: () => NOW });
    const OWNER = "owner-key-0123456789abcdef";
    assert.equal((await call("/connections")).status, 401);
    assert.equal((await call("/facebook/posts", "wrong-key-wrong-key-wrong")).status, 401);
    assert.equal(w.m.calls.length, 0, "refused callers never reach Meta");
    const ok = await call("/connections", OWNER);
    assert.equal(ok.status, 200);
    const text = await ok.text();
    assert.ok(text.includes('"state":"connected"') && !text.includes(TOKEN) && !text.includes(SECRET));
    assert.deepEqual(JSON.parse(text).watch, { on: true, everyHours: 6, alertsTo: "bookings@myairporttaxini.co.uk", health: null });
    assert.equal(w.mem.data.size, 0, "looking at the card stores nothing and alerts nobody");
    assert.equal((await call("/facebook/posts", OWNER)).status, 200);
    assert.ok(w.m.calls.every((c) => c.method === "GET"));
    // Connection switched off: the card says so, Meta is not called, and the Overview shows no connection notice.
    const before = w.m.calls.length;
    const off = JSON.parse(await (await call("/connections", OWNER, { SOCIAL_FACEBOOK_READ: "0" })).text());
    assert.deepEqual([off.channels[0].state, off.watch.on], ["switched-off", false]);
    assert.equal(w.m.calls.length, before);
    assert.equal((await call("/connections", OWNER, { SOCIAL_CENTRE_ENABLED: "0" })).status, 404);
    // The summary never carries an alert's full wording, only what happened to it.
    const down = walk([[0, check("connected")], [6, check("invalid")]]).health;
    const summary = connectionWatchSummary(true, "a@b.example", down);
    assert.deepEqual(summary.health?.pending, { kind: "down", raisedAt: later(6).toISOString(), push: false, email: false, tries: 0 });
    // A stale "not working" record is not shown once the connection is switched off.
    await w.run(0);
    w.m.set({ debug: { is_valid: false } });
    await w.run(6);
    assert.ok(JSON.parse(await (await call("", OWNER)).text()).connection);
    assert.equal(JSON.parse(await (await call("", OWNER, { SOCIAL_FACEBOOK_READ: "0" })).text()).connection, null);
    assert.deepEqual(JSON.parse(await (await call("", OWNER)).text()).publishing, { available: false, facebookConnected: false, instagramConnected: false }, "no publishing connection exists");
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("code and configuration: read-only by construction, separate from WhatsApp, off in production, no key in the repository", () => {
  const read = readFileSync("workers/addresses/src/social-facebook-read.ts", "utf8");
  const watch = readFileSync("workers/addresses/src/social-connection-watch.ts", "utf8");
  const store = readFileSync("workers/addresses/src/social-centre-do.ts", "utf8");
  assert.ok(!/method:\s*"(POST|PUT|PATCH|DELETE)"|"POST"|"DELETE"/.test(read), "no write methods");
  assert.equal((read.match(/fetchImpl\(/g) ?? []).length, 1, "a single place talks to Meta");
  assert.ok(/redirect: "manual"/.test(read));
  assert.ok(!/console\.(log|error|warn)/.test(read), "the reader logs nothing");
  for (const code of [read, watch]) assert.ok(!/WHATSAPP_|D360|whatsapp-cloud|from "\.\/whatsapp/.test(code), "nothing shared with WhatsApp");
  // The automatic check talks to Meta only through the reader, and writes only to the Social Centre's own store.
  assert.ok(!/graph\.facebook\.com|SOCIAL_FACEBOOK_PAGE_TOKEN|SOCIAL_FACEBOOK_APP_SECRET/.test(watch));
  assert.ok(!/TRACKING_STORE\.put|\.delete\(/.test(watch));
  const storeCode = store.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace("async fetch(request: Request)", "");
  assert.ok(!/\bfetch\(|setAlarm|alarm\(/.test(storeCode), "the store itself makes no network request and sets no alarm");
  const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
  assert.match(toml, /^SOCIAL_FACEBOOK_READ = "0"$/m);
  assert.match(toml, /^SOCIAL_FACEBOOK_PAGE_ID = ""$/m);
  assert.ok(!/SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE/.test(toml), "the business-key approval switch is gone");
  assert.ok(!/^SOCIAL_FACEBOOK_(PAGE_TOKEN|APP_SECRET|APP_ID)\s*=/m.test(toml), "keys are Cloudflare secrets, not settings");
  assert.ok(toml.includes(`"${SOCIAL_WATCH_CRON}"`), "the hourly trigger exists");
  for (const f of [".github/workflows/deploy-worker.yml", ".github/workflows/deploy-pages.yml"]) assert.ok(!/SOCIAL_FACEBOOK/.test(readFileSync(f, "utf8")), f);
  const preview = readFileSync(".github/workflows/deploy-bespoke-preview.yml", "utf8");
  assert.ok(preview.includes("SOCIAL_FACEBOOK_PAGE_TOKEN") && preview.includes("SOCIAL_FACEBOOK_APP_SECRET"), "staging refuses to hold the key");
  // The Worker runs the check only on the hourly trigger, after the line that stops scheduled jobs on staging.
  const index = readFileSync("workers/addresses/src/index.ts", "utf8");
  const scheduled = index.slice(index.indexOf("async scheduled(event: ScheduledEvent"));
  assert.ok(scheduled.indexOf("if (STAGING_SANDBOX) return;") > 0 && scheduled.indexOf("if (STAGING_SANDBOX) return;") < scheduled.indexOf("runSocialConnectionWatch("));
  assert.equal((index.match(/runSocialConnectionWatch\(/g) ?? []).length, 1);
  assert.ok(/if \(cron === SOCIAL_WATCH_CRON\) ctx\.waitUntil\(runSocialConnectionWatch\(/.test(index));
  assert.equal(CONNECTION_LABEL.connected, "Connected, read-only");
  assert.equal(daysLeft(null, NOW), null);
  assert.equal(daysLeft("2026-12-27T17:30:00Z", NOW), 10);
});

console.log(failed ? `\n${failed} read-only connection checks FAILED` : "\nAll read-only Facebook connection checks passed");
process.exit(failed ? 1 : 0);
}
void main();
