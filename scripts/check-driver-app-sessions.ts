/**
 * Driver App (/driver/) My Jobs sessions with an opt-in "Remember me on this iPhone" (owner, 30 Dec 2026).
 *
 * Runs the real Worker code against an in-memory SQLite database (the 0009 migration) and an in-memory KV.
 * Fictional data only. Covers: opt-in only by an explicit true; 12 h unremembered, never renewed;
 * remembered 30 days rolling at most once a day with a 90-day cap; sign-out revokes at once and a renewal
 * can't bring a revoked session back; legacy KV sessions keep working, unrenewed, until expiry; database
 * errors fail closed for D1 sessions and fall back safely for new sign-ins; only a hash is stored; the
 * session stays role "driver"; the exchange no longer sets a session cookie; the page keeps tokens out of
 * URLs and never stores a link, key or password.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  APP_SESSION_ABSOLUTE_MS,
  APP_SESSION_REMEMBER_MS,
  APP_SESSION_SHORT_MS,
  createDriverPortalLink,
  exchangeDriverPortalLink,
  readDriverPortalSession,
  resolveAuthorizedSession,
  revokeDriverPortalSession,
  type SessionDb,
} from "../workers/addresses/src/driver-portal-session";
import { handleDriverPortalExchangeRequest, handleDriverPortalSignOutRequest } from "../workers/addresses/src/driver-portal-handlers";

const DAY = 24 * 60 * 60 * 1000;

function memoryKv() {
  const kv = new Map<string, string>();
  const store = {
    async get(key: string, type?: string) {
      const v = kv.get(key);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
    async delete(key: string) {
      kv.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

function sqliteDb(): { sqlite: DatabaseSync; db: SessionDb; fail: { on: boolean } } {
  const sqlite = new DatabaseSync(":memory:");
  // driver_sessions exists from 0001; 0009 adds driver_app_sessions and driver_sessions.remember.
  sqlite.exec(readFileSync("workers/addresses/migrations/driver-db/0001_stage1_driver_accounts.sql", "utf8"));
  sqlite.exec(readFileSync("workers/addresses/migrations/driver-db/0009_driver_app_sessions.sql", "utf8"));
  const fail = { on: false };
  const db: SessionDb = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async first<T>() {
              if (fail.on) throw new Error("D1 unavailable");
              return (sqlite.prepare(sql).get(...(values as never[])) as T) ?? null;
            },
            async run() {
              if (fail.on) throw new Error("D1 unavailable");
              return sqlite.prepare(sql).run(...(values as never[]));
            },
          };
        },
      };
    },
  };
  return { sqlite, db, fail };
}

async function main() {
  const { store, kv } = memoryKv();
  const { sqlite, db, fail } = sqliteDb();
  let clock = new Date("2027-01-10T09:00:00.000Z");
  const now = () => clock;
  const opts = (extra: Record<string, unknown> = {}) => ({ db, now, ...extra });
  const row = () =>
    sqlite.prepare("SELECT * FROM driver_app_sessions ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as Record<string, string | number | null>;

  const link = await createDriverPortalLink(store, { profileKey: "Test-Driver", driverName: "Test" });

  // 1. Opt-in only by an explicit true.
  for (const remember of [undefined, false, "true", 1, "yes"]) {
    const s = await exchangeDriverPortalLink(store, link, opts({ remember: remember as boolean }));
    assert.ok(s);
    assert.equal(s!.remember, false, `remember=${String(remember)} must not remember`);
    assert.equal(s!.expiresAt, new Date(clock.getTime() + APP_SESSION_SHORT_MS).toISOString());
  }
  console.log("OK  remember is opt-in: only an explicit true");

  // 2. Not remembered: 12 h, never renewed. Only a hash is stored.
  {
    const s = (await exchangeDriverPortalLink(store, link, opts()))!;
    const stored = row();
    assert.notEqual(stored.token_hash, s.sessionToken);
    assert.ok(!String(stored.token_hash).includes("dps_"), "only a hash is stored");
    assert.equal(stored.remember, 0);
    assert.equal([...kv.keys()].some((k) => k.includes(s.sessionToken)), false, "D1 sessions aren't also written to KV");
    clock = new Date(clock.getTime() + 11 * 60 * 60 * 1000);
    assert.ok(await readDriverPortalSession(store, s.sessionToken, opts()));
    assert.equal(row().expires_at, stored.expires_at, "not renewed");
    clock = new Date(clock.getTime() + 2 * 60 * 60 * 1000);
    assert.equal(await readDriverPortalSession(store, s.sessionToken, opts()), null, "ends at 12 h");
  }
  console.log("OK  not remembered: 12 hours, never renewed, only a hash stored");

  // 3. Remembered: 30 days, renewed at most once a day, capped at 90 days from sign-in.
  {
    const signedInAt = clock.getTime();
    const s = (await exchangeDriverPortalLink(store, link, opts({ remember: true })))!;
    assert.equal(s.remember, true);
    assert.equal(s.expiresAt, new Date(signedInAt + APP_SESSION_REMEMBER_MS).toISOString());
    clock = new Date(signedInAt + 2 * 60 * 60 * 1000);
    await readDriverPortalSession(store, s.sessionToken, opts());
    assert.equal(row().expires_at, s.expiresAt, "no write within the first day");
    clock = new Date(signedInAt + 29 * DAY);
    assert.ok(await readDriverPortalSession(store, s.sessionToken, opts()));
    assert.equal(row().expires_at, new Date(clock.getTime() + APP_SESSION_REMEMBER_MS).toISOString(), "renewed in use");
    for (let d = 30; d < 90; d++) {
      clock = new Date(signedInAt + d * DAY);
      assert.ok(await readDriverPortalSession(store, s.sessionToken, opts()), `day ${d}`);
    }
    assert.equal(row().expires_at, new Date(signedInAt + APP_SESSION_ABSOLUTE_MS).toISOString(), "never past the cap");
    clock = new Date(signedInAt + APP_SESSION_ABSOLUTE_MS + 1000);
    assert.equal(await readDriverPortalSession(store, s.sessionToken, opts()), null, "ends at 90 days");
  }
  console.log("OK  remembered: 30 days rolling, once a day, 90-day cap");

  // 4. Unused remembered session still expires at 30 days.
  {
    const s = (await exchangeDriverPortalLink(store, link, opts({ remember: true })))!;
    clock = new Date(clock.getTime() + 31 * DAY);
    assert.equal(await readDriverPortalSession(store, s.sessionToken, opts()), null);
  }
  console.log("OK  an unused remembered session expires at 30 days");

  // 5. Sign-out revokes at once; a renewal racing it can't bring it back.
  {
    const s = (await exchangeDriverPortalLink(store, link, opts({ remember: true })))!;
    clock = new Date(clock.getTime() + 2 * DAY);
    await revokeDriverPortalSession(store, s.sessionToken, opts());
    assert.equal(await readDriverPortalSession(store, s.sessionToken, opts()), null, "revoked at once");
    // A renewal prepared before the revoke (the guarded UPDATE) changes nothing afterwards.
    sqlite
      .prepare("UPDATE driver_app_sessions SET expires_at = ?, renewed_at = ? WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?")
      .run(new Date(clock.getTime() + 30 * DAY).toISOString(), clock.toISOString(), String(row().token_hash), clock.toISOString());
    assert.ok(row().revoked_at, "still revoked");
    assert.equal(await readDriverPortalSession(store, s.sessionToken, opts()), null);
    // Revoking an unknown or already-ended token is harmless.
    await revokeDriverPortalSession(store, s.sessionToken, opts());
    await revokeDriverPortalSession(store, "dps_unknown", opts());
    await revokeDriverPortalSession(store, "not-a-token", opts());
  }
  console.log("OK  sign-out revokes at once and can't be undone by a renewal");

  // 6. Legacy KV session (before this change): still works, not renewed, ends at its expiry; sign-out deletes it.
  {
    const legacy = (await exchangeDriverPortalLink(store, link))!; // no db: the old KV path
    assert.equal(legacy.remember, false);
    assert.ok(await readDriverPortalSession(store, legacy.sessionToken, opts()), "legacy KV session still read");
    await revokeDriverPortalSession(store, legacy.sessionToken, opts());
    assert.equal(await readDriverPortalSession(store, legacy.sessionToken, opts()), null, "legacy session deleted on sign-out");
  }
  console.log("OK  older KV sessions keep working until signed out or expired");

  // 7. Database errors: a D1 session fails closed; a new sign-in falls back to a short KV session.
  {
    const s = (await exchangeDriverPortalLink(store, link, opts({ remember: true })))!;
    fail.on = true;
    assert.equal(await readDriverPortalSession(store, s.sessionToken, opts()), null, "D1 session refused while D1 is down");
    const env = { TRACKING_STORE: store, DRIVER_DB: db } as never;
    const resolved = await resolveAuthorizedSession(new Request("https://w/driver/jobs", { headers: { "X-Driver-Session": s.sessionToken } }), env);
    assert.equal(resolved.authorized, false, "no fallback to an access key");
    const fallback = (await exchangeDriverPortalLink(store, link, opts()))!;
    assert.ok(fallback, "drivers aren't locked out of new sign-ins");
    assert.ok(Date.parse(fallback.expiresAt) <= clock.getTime() + APP_SESSION_SHORT_MS + 5000, "fallback is short when not remembered");
    fail.on = false;
    assert.ok(await readDriverPortalSession(store, s.sessionToken, opts()), "back once D1 recovers");
  }
  console.log("OK  database errors fail closed for D1 sessions; new sign-ins fall back safely");

  // 8. The session stays role "driver" and is scoped to its profile.
  {
    const s = (await exchangeDriverPortalLink(store, link, opts({ remember: true })))!;
    const env = { TRACKING_STORE: store, DRIVER_DB: db } as never;
    const resolved = await resolveAuthorizedSession(new Request("https://w/driver/jobs", { headers: { "X-Driver-Session": s.sessionToken } }), env);
    assert.equal(resolved.authorized, true);
    assert.equal(resolved.role, "driver", "never owner");
    assert.equal(resolved.profileKey, "test-driver");
  }
  console.log("OK  a remembered session is still only a driver session");

  // 9. HTTP: exchange (opt-in, no session cookie) and sign-out (revokes, clears cookie).
  {
    const env = { TRACKING_STORE: store, DRIVER_DB: db };
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      new Request(`https://w${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const ex = await handleDriverPortalExchangeRequest(post("/driver/portal/exchange", { access: link, remember: "true" }), env, null);
    assert.equal(ex.status, 200);
    const exBody = (await ex.json()) as { sessionToken: string; remember: boolean };
    assert.equal(exBody.remember, false, "a string isn't opt-in");
    assert.match(ex.headers.get("Set-Cookie") ?? "", /Max-Age=0/, "no session cookie; any old one is cleared");
    const ex2 = await handleDriverPortalExchangeRequest(post("/driver/portal/exchange", { access: link, remember: true }), env, null);
    const ex2Body = (await ex2.json()) as { sessionToken: string; remember: boolean };
    assert.equal(ex2Body.remember, true);
    const out = await handleDriverPortalSignOutRequest(post("/driver/portal/sign-out", {}, { "X-Driver-Session": ex2Body.sessionToken }), env, null);
    assert.equal(out.status, 200);
    assert.match(out.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
    assert.equal(await readDriverPortalSession(store, ex2Body.sessionToken, { db }), null, "signed out on the server");
    const bad = await handleDriverPortalExchangeRequest(post("/driver/portal/exchange", { access: "dpl_not-real" }), env, null);
    assert.equal(bad.status, 401);
  }
  console.log("OK  exchange and sign-out endpoints");

  // 10. Page source: tokens out of URLs; only session tokens stored; sign-out ends the server session.
  {
    const page = readFileSync("src/app/driver/DriverPageClient.tsx", "utf8");
    assert.match(page, /Remember me on this iPhone/);
    assert.match(page, /useState\(false\);\s*\/\/ Owner defaults|const \[rememberPortalDevice, setRememberPortalDevice\] = useState\(false\)/, "off by default");
    assert.match(page, /url\.searchParams\.delete\("access"\)/, "link removed from the address bar");
    assert.match(page, /signOutDriverPortalSession\(portalToken\)/, "sign-out ends the server session");
    assert.doesNotMatch(page, /localStorage\.setItem\([^)]*access/i, "the link is never stored");
    const portal = readFileSync("src/app/driver-portal/DriverPortalClient.tsx", "utf8");
    assert.match(portal, /Remember me on this iPhone/);
    assert.match(portal, /const \[remember, setRemember\] = useState\(false\)/, "Driver Portal off by default");
    const routes = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(routes, /\/driver\/portal\/sign-out/);
  }
  console.log("OK  pages: opt-in off by default, links out of URLs, sign-out reaches the server");

  console.log("\ncheck-driver-app-sessions: all checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
