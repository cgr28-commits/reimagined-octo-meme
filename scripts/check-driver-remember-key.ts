/**
 * Remembering a device with the company access key (#1471): the server's side, on the real handlers and schema.
 * Fictional keys only. Run: npm run test:safe -- scripts/check-driver-remember-key.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ownerAuthorized } from "../workers/addresses/src/driver-auth";
import { handleDriverPortalRememberKeyRequest, handleDriverPortalSignOutRequest, handleOwnerRevokeDriverAppSessionsRequest } from "../workers/addresses/src/driver-portal-handlers";
import { createDriverPortalLink, exchangeDriverPortalLink, rememberCompanyDriver, resolveAccessKeySession, resolveAuthorizedSession, type SessionDb } from "../workers/addresses/src/driver-portal-session";
import { handleDriverVehicleGetRequest, handleDriverVehicleSaveRequest } from "../workers/addresses/src/driver-vehicle-handlers";
import { handlePaidBookingCashCollectedRequest } from "../workers/addresses/src/paid-booking-handlers";

const sqlite = new DatabaseSync(":memory:");
for (const f of ["0001_stage1_driver_accounts.sql", "0009_driver_app_sessions.sql"]) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${f}`, "utf8"));
let down = false;
const db = {
  prepare: (sql: string) => ({
    bind: (...v: unknown[]) => ({
      first: async () => { if (down) throw new Error("down"); return sqlite.prepare(sql).get(...(v as never[])) ?? null; },
      run: async () => { if (down) throw new Error("down"); return sqlite.prepare(sql).run(...(v as never[])); },
    }),
  }),
} as unknown as SessionDb;
const rows = new Map<string, string>();
const kv = {
  get: async (k: string, t?: string) => { const v = rows.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v; },
  put: async (k: string, v: string) => void rows.set(k, v),
  delete: async (k: string) => void rows.delete(k),
  list: async () => ({ keys: [], list_complete: true }),
} as unknown as KVNamespace;
const DRIVER = "invented-company-driver-key";
const OWNER = "invented-owner-key";
const env = { TRACKING_STORE: kv, DRIVER_DB: db, DRIVER_ACCESS_KEY: DRIVER, OWNER_ACCESS_KEY: OWNER, DRIVER_NAME: "Sam Sample" };
type Env = Partial<Record<keyof typeof env, unknown>>;
const url = "https://worker.example/driver/portal/remember-key";
const ask = async (headers: Record<string, string>, e: Env = env, to = url) => {
  const r = await handleDriverPortalRememberKeyRequest(new Request(to, { method: "POST", headers }), e as never, null);
  return { status: r.status, body: (await r.json()) as { sessionToken?: string; reason?: string; error?: string } };
};
const withToken = (token: string, extra: Record<string, string> = {}) => new Request("https://worker.example/x", { headers: { "X-Driver-Session": token, ...extra } });
const who = (token: string, e: Env = env) => resolveAuthorizedSession(withToken(token), e as never);
const count = () => sqlite.prepare("SELECT COUNT(*) AS n FROM driver_app_sessions").get()!.n as number;
const logged: string[] = [];
for (const k of ["log", "warn", "error"] as const) { const real = console[k]; console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); if (k === "log") real(...a); }; }

async function main() {
  // Who may be remembered
  for (const [headers, status] of [[{}, 401], [{ "X-Driver-Key": "wrong" }, 401], [{ "X-Owner-Key": DRIVER }, 401], [{ "X-Driver-Key": OWNER }, 409]] as Array<[Record<string, string>, number]>)
    assert.equal((await ask(headers)).status, status, JSON.stringify(Object.keys(headers)));
  assert.equal((await ask({}, env, `${url}?key=${DRIVER}`)).status, 401, "never from a key in the address");
  assert.equal((await ask({ "X-Driver-Key": OWNER })).body.reason, "owner-key");
  for (const e of [{ ...env, OWNER_ACCESS_KEY: undefined }, { ...env, DRIVER_DB: undefined }]) assert.equal((await ask({ "X-Driver-Key": DRIVER }, e)).status, 503);
  assert.equal((await ask({ "X-Driver-Key": DRIVER }, { ...env, OWNER_ACCESS_KEY: DRIVER })).status, 409, "one key for both is an owner key");
  down = true;
  assert.equal((await ask({ "X-Driver-Key": DRIVER })).status, 503);
  down = false;
  assert.equal(count(), 0, "no refusal leaves a session");
  console.log("OK  only the company driver key can be remembered: not a wrong key, an owner key, a key in the address or an unconfigured site");

  // What is stored, and what it can do
  const token = (await ask({ "X-Driver-Key": DRIVER })).body.sessionToken!;
  assert.match(token, /^dps_k[0-9a-f]{48}$/);
  const stored = JSON.stringify([sqlite.prepare("SELECT * FROM driver_app_sessions").all(), [...rows]]);
  for (const secret of [token, DRIVER, OWNER]) assert.ok(!stored.includes(secret), "no token or key is stored");
  const keySession = await resolveAuthorizedSession(new Request("https://worker.example/x", { headers: { "X-Driver-Key": DRIVER } }), env as never);
  assert.deepEqual(await who(token), keySession, "the same person the key is, no more and no less");
  assert.deepEqual(keySession, { authorized: true, role: "driver", driverName: "Sam Sample" });
  assert.equal(ownerAuthorized(withToken(token), env), false);
  assert.equal(ownerAuthorized(withToken(token, { "X-Owner-Key": OWNER }), env), false, "not even beside an owner key");
  const revokeAs = async (headers: Record<string, string>, body: object) => handleOwnerRevokeDriverAppSessionsRequest(new Request(url, { method: "POST", headers, body: JSON.stringify(body) }), env as never, null);
  assert.equal((await revokeAs({ "X-Driver-Session": token }, { companyKey: true })).status, 401);
  const link = (await exchangeDriverPortalLink(kv, await createDriverPortalLink(kv, { profileKey: "sam-sample", driverName: "Sam Sample" }), { db, remember: true }))!;
  assert.equal((await resolveAccessKeySession(withToken(token), env as never)).authorized, true);
  assert.equal((await resolveAccessKeySession(withToken(link.sessionToken), env as never)).authorized, false, "a My Jobs session gains nothing");
  const vehicle = (t: string) => handleDriverVehicleGetRequest(withToken(t), env as never, null);
  assert.deepEqual([(await vehicle(token)).status, (await vehicle(link.sessionToken)).status], [200, 401]);
  const create = await handleDriverVehicleSaveRequest(new Request(url, { method: "POST", headers: { "X-Driver-Session": token }, body: JSON.stringify({ createNew: true, displayName: "New Person" }) }), env as never, null);
  assert.equal(create.status, 401, "adding drivers stays the owner's");
  const cash = (t: string) => handlePaidBookingCashCollectedRequest(new Request(url, { method: "POST", headers: { "X-Driver-Session": t }, body: "{}" }), env as never, null);
  assert.deepEqual([(await cash(token)).status, (await cash(link.sessionToken)).status], [400, 401], "past sign-in, and refused at it");
  console.log("OK  the session is exactly the company driver: never the owner, never a saved driver, and only hashes are stored");

  // Ends
  const day = 86_400_000;
  const start = new Date("2027-02-01T10:00:00Z");
  const row = () => sqlite.prepare("SELECT remember, created_at, expires_at, absolute_expires_at FROM driver_app_sessions ORDER BY rowid DESC LIMIT 1").get()!;
  await rememberCompanyDriver(new Request(url, { headers: { "X-Driver-Key": DRIVER } }), env, { db, now: () => start });
  assert.deepEqual([row().remember, Date.parse(String(row().expires_at)) - start.getTime(), Date.parse(String(row().absolute_expires_at)) - start.getTime()], [1, 30 * day, 90 * day]);
  for (const changed of [{ ...env, DRIVER_ACCESS_KEY: "another-invented-key" }, { ...env, DRIVER_ACCESS_KEY: undefined }, { ...env, OWNER_ACCESS_KEY: "another-owner-key" }])
    assert.equal((await who(token, changed)).authorized, false, "changing or removing a key ends it");
  assert.equal((await who(token)).authorized, true);
  down = true;
  assert.equal((await resolveAuthorizedSession(withToken(token, { "X-Driver-Key": DRIVER }), env as never)).authorized, false, "database down: refused, with no fallback to a key");
  down = false;
  assert.equal((await handleDriverPortalSignOutRequest(new Request(url, { method: "POST", headers: { "X-Driver-Session": token } }), env as never, null)).status, 200);
  assert.equal((await who(token)).authorized, false, "signed out, and a replay is refused");
  const two = [(await ask({ "X-Driver-Key": DRIVER })).body.sessionToken!, (await ask({ "X-Driver-Key": DRIVER })).body.sessionToken!];
  assert.equal((await revokeAs({ "X-Owner-Key": OWNER }, { companyKey: true })).status, 200);
  for (const t of two) assert.equal((await who(t)).authorized, false);
  assert.equal((await who(link.sessionToken)).authorized, true, "a driver's own phone is untouched");
  assert.equal(await exchangeDriverPortalLink(kv, await createDriverPortalLink(kv, { profileKey: "key:driver:invented", driverName: "X" }), { db }), null, "no link can pose as the key");
  assert.ok(!logged.some((l) => l.includes(DRIVER) || l.includes(OWNER) || l.includes("dps_")), "nothing secret is logged");
  console.log("OK  30 days, 90 at most; ends on sign-out, on the owner's say, and when either key changes; refused while the database is down");
  console.log("\ncheck-driver-remember-key: all checks passed.");
}
main().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1; });
