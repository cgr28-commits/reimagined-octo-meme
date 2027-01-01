/**
 * Rehearsal of D1 migration 0009 (driver_app_sessions + driver_sessions.remember), PR #1300.
 *
 * Fictional data only. Uses an in-memory SQLite copy of the driver database, never a remote one.
 *
 *   OLD_WORKER_SRC=<checkout of main>/workers/addresses/src npx tsx scripts/check-driver-db-migration-0009.ts
 *
 * With OLD_WORKER_SRC set, the code on main (the "old production code") is loaded beside this branch's code:
 *   1. Old code fills a pre-0009 database (0001-0008) with drivers and sessions in every state.
 *   2. 0009 is applied; every existing row and value must be unchanged, and old sessions get remember = 0.
 *   3. Old code still works after the migration (rollback of the Worker with the schema left in place).
 *   4. New code reads the old sessions to their original deadline, unrenewed (no silent extension).
 *   5. Rollback after new sessions exist: old code ignores the new table and column safely.
 *   6. Wrong order (new Worker before the migration) is shown to fail closed, which is why the runbook
 *      applies the migration first.
 *   7. The live state as found read-only on 1 Jan 2027: wrangler's d1_migrations ledger records
 *      0001-0008, and 0010's tables and indexes already exist but are NOT recorded. With fictional
 *      drivers, sessions and offers (issued/checkout/redeemed/withdrawn) and a settings row (on, 24 hours),
 *      a runner that works like `wrangler d1 migrations apply` finds exactly 0009 and 0010 pending,
 *      applies them in name order and records both. Everything but 0009's additions and the two ledger
 *      rows is unchanged; a second run finds nothing pending and changes nothing; rolling back means the
 *      Worker only (0010 is kept, no DROP), and main's code still works on the result.
 * Without OLD_WORKER_SRC the script prints SKIP and runs nothing (it can't rehearse without main's code).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import * as NewAccounts from "../workers/addresses/src/driver-accounts";
import * as NewSession from "../workers/addresses/src/driver-portal-session";

const DAY = 24 * 60 * 60 * 1000;
const MIGRATIONS = [
  "0001_stage1_driver_accounts.sql",
  "0002_stage1_alerts_priority.sql",
  "0003_stage1_booking_review_items.sql",
  "0004_stage2_offers_jobs.sql",
  "0005_promo_codes.sql",
  "0006_christmas_video_stats.sql",
  "0007_unsuccessful_pickups.sql",
  "0008_unsuccessful_pickup_refund_status.sql",
];
const MIGRATION_0009 = "0009_driver_app_sessions.sql";
const MIGRATION_0010 = "0010_promotional_offers.sql";
const MIGRATIONS_DIR = "workers/addresses/migrations/driver-db";

/** wrangler's own ledger table, as `wrangler d1 migrations apply` creates it. */
const LEDGER_DDL =
  "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";

/**
 * Works like `wrangler d1 migrations apply`: every .sql file in the folder whose name isn't in the
 * ledger is pending; pending files run in name order, each followed by its ledger row. Returns the
 * names it applied.
 */
function runLikeWrangler(sqlite: DatabaseSync, dryRun = false): string[] {
  sqlite.exec(LEDGER_DDL);
  const done = new Set((sqlite.prepare("SELECT name FROM d1_migrations").all() as { name: string }[]).map((r) => r.name));
  const pending = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql") && !done.has(f))
    .sort();
  if (dryRun) return pending;
  for (const file of pending) {
    sqlite.exec("BEGIN");
    try {
      sqlite.exec(readFileSync(`${MIGRATIONS_DIR}/${file}`, "utf8"));
      sqlite.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(file);
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  return pending;
}

function schema(sqlite: DatabaseSync): Record<string, string | null> {
  const rows = sqlite.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as {
    type: string;
    name: string;
    sql: string | null;
  }[];
  return Object.fromEntries(rows.map((r) => [`${r.type}:${r.name}`, r.sql]));
}

type Accounts = typeof NewAccounts;
type Session = typeof NewSession;

function d1(db: DatabaseSync) {
  const make = (sql: string, values: unknown[] = []): Record<string, unknown> => ({
    bind: (...v: unknown[]) => make(sql, v),
    first: async <T>() => (db.prepare(sql).get(...(values as never[])) as T) ?? null,
    all: async <T>() => ({ results: db.prepare(sql).all(...(values as never[])) as T[] }),
    run: async () => db.prepare(sql).run(...(values as never[])),
    _run: () => db.prepare(sql).run(...(values as never[])),
  });
  return {
    prepare: (sql: string) => make(sql),
    batch: async (statements: Array<{ _run(): unknown }>) => {
      db.exec("BEGIN");
      try {
        const out = statements.map((s) => s._run());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function memoryKv() {
  const kv = new Map<string, string>();
  return {
    kv,
    store: {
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
    } as unknown as KVNamespace,
  };
}

function snapshot(sqlite: DatabaseSync): Record<string, unknown[]> {
  const tables = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const out: Record<string, unknown[]> = {};
  for (const t of tables) out[t] = sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...(r as object) }));
  return out;
}

async function main() {
  const oldSrc = process.env.OLD_WORKER_SRC;
  if (!oldSrc) {
    // The rehearsal needs main's code beside this branch's; it never pretends to pass without it.
    console.log("SKIP check-driver-db-migration-0009: set OLD_WORKER_SRC to a checkout of main's workers/addresses/src to run the rehearsal.");
    return;
  }
  const OldAccounts: Accounts = await import(path.resolve(oldSrc, "driver-accounts.ts"));
  const OldSession: Session = await import(path.resolve(oldSrc, "driver-portal-session.ts"));
  console.log(`Old code loaded from ${oldSrc}`);

  const sqlite = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}`, "utf8"));
  const env = { DRIVER_DB: d1(sqlite) };
  let clock = new Date("2026-12-20T09:00:00Z");
  let n = 0;
  const deps = {
    checkBookingAssignment: async () => ({ found: false, cancelled: false, assignedToThisDriver: false, otherDriver: "" }),
    findUpcomingBookingsForDriver: async () => [],
    ownerAuthorized: (r: Request) => r.headers.get("X-Owner-Key") === "rehearsal-owner",
    corsHeaders: () => ({}),
    now: () => clock,
    randomToken: (prefix: string) => `${prefix}rehearsal${++n}`,
  };
  const call = async (mod: Accounts, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await mod.handleDriverAccountsRequest(
      new Request(`https://w.test${p}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
      env as never,
      deps as never,
    );
    assert.ok(res, `no response for ${p}`);
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  const owner = { "X-Owner-Key": "rehearsal-owner" };
  const asDriver = (t: string) => ({ [NewAccounts.DRIVER_ACCOUNT_SESSION_HEADER]: t });

  // 1. Old code fills a pre-0009 database: invited, signed-in, signed-out and expired sessions.
  const invite = async (mod: Accounts, name: string, email: string) => {
    const inv = await call(mod, "POST", "/owner/driver-accounts/invite", { name, email, mobile: "+44 7700 900111" }, owner);
    assert.equal(inv.status, 201);
    return inv.body as { driverId: string; inviteToken: string };
  };
  const accept = async (mod: Accounts, token: string, extra: Record<string, unknown> = {}) => {
    const res = await call(mod, "POST", "/driver-portal/account/accept-invite", {
      token,
      operatorName: "Rehearsal Cars",
      operatorLicenceNumber: "OP-REHEARSAL",
      confirmOwnOperatorLicence: true,
      vehicleSummary: "Test saloon",
      ...extra,
    });
    return res;
  };
  const approve = async (mod: Accounts, driverId: string, session: string) => {
    for (const kind of ["operator_licence", "phv_driver_licence", "vehicle_licence", "insurance"]) {
      const doc = await call(mod, "POST", "/driver-portal/account/documents", { kind, expiresOn: "2028-06-30", reference: "REF" }, asDriver(session));
      assert.equal(doc.status, 201);
      assert.equal((await call(mod, "POST", "/owner/driver-accounts/document-review", { documentId: doc.body.documentId, decision: "accept" }, owner)).status, 200);
    }
    assert.equal((await call(mod, "POST", "/owner/driver-accounts/status", { driverId, action: "approve" }, owner)).status, 200);
  };
  const a = await invite(OldAccounts, "Ada Rehearsal", "ada@example.test");
  const aIn = await accept(OldAccounts, a.inviteToken);
  assert.equal(aIn.status, 200, `old accept-invite: ${JSON.stringify(aIn.body)}`);
  const activeOld = aIn.body.sessionToken as string;
  await approve(OldAccounts, a.driverId, activeOld);
  const b = await invite(OldAccounts, "Ben Rehearsal", "ben@example.test");
  const bIn = await accept(OldAccounts, b.inviteToken);
  const signedOutOld = bIn.body.sessionToken as string;
  await approve(OldAccounts, b.driverId, signedOutOld);
  assert.equal((await call(OldAccounts, "POST", "/driver-portal/account/sign-out", {}, asDriver(signedOutOld))).status, 200);
  await invite(OldAccounts, "Cal Invited", "cal@example.test"); // invited only
  const activeDeadline = (sqlite.prepare("SELECT expires_at FROM driver_sessions WHERE revoked_at IS NULL ORDER BY created_at LIMIT 1").get() as { expires_at: string }).expires_at;

  // An older Driver App session (KV only).
  const { store } = memoryKv();
  const link = await OldSession.createDriverPortalLink(store, { profileKey: "rehearsal-driver", driverName: "Rehearsal" });
  const kvSession = (await OldSession.exchangeDriverPortalLink(store, link))!;
  assert.ok(kvSession, "old Driver App sign-in");

  const before = snapshot(sqlite);
  const sessionCount = before.driver_sessions.length;
  assert.ok(sessionCount >= 2);
  console.log(`OK  pre-0009 database filled by old code: ${Object.keys(before).length} tables, ${sessionCount} driver sessions`);

  // 2. Apply 0009: additive only.
  sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${MIGRATION_0009}`, "utf8"));
  const after = snapshot(sqlite);
  for (const [table, rows] of Object.entries(before)) {
    const now = after[table];
    assert.equal(now.length, rows.length, `${table}: row count unchanged`);
    if (table === "driver_sessions") {
      rows.forEach((r, i) => {
        const { remember, ...rest } = now[i] as Record<string, unknown>;
        assert.deepEqual(rest, r, "existing session values unchanged");
        assert.equal(remember, 0, "existing sessions are not remembered");
      });
    } else {
      assert.deepEqual(now, rows, `${table}: unchanged`);
    }
  }
  assert.deepEqual(after.driver_app_sessions, [], "new table starts empty");
  assert.throws(() => sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${MIGRATION_0009}`, "utf8")), /duplicate column/, "not re-runnable by hand (wrangler records it once)");
  console.log("OK  0009 is additive: every existing row and value unchanged, remember = 0 on old sessions");

  // 3. Old code after the migration (Worker rolled back, schema kept).
  assert.equal((await call(OldAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(activeOld))).status, 200, "old code reads its session");
  assert.equal((await call(OldAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(signedOutOld))).status, 401, "signed-out stays out");
  const link1 = await call(OldAccounts, "POST", "/owner/driver-accounts/sign-in-link", { driverId: a.driverId }, owner);
  assert.equal(link1.status, 201);
  {
    const oldSignIn = await call(OldAccounts, "POST", "/driver-portal/account/sign-in", { token: link1.body.signInToken });
    assert.equal(oldSignIn.status, 200, "old code can still sign drivers in");
    assert.equal(
      (sqlite.prepare("SELECT remember FROM driver_sessions ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { remember: number }).remember,
      0,
      "old code's new sessions default to not remembered",
    );
    assert.equal((await call(OldAccounts, "POST", "/driver-portal/account/sign-out", {}, asDriver(oldSignIn.body.sessionToken))).status, 200);
  }
  assert.ok(await OldSession.readDriverPortalSession(store, kvSession.sessionToken), "old Driver App session still read by old code");
  console.log("OK  old code works unchanged on the migrated database");

  // 4. New code reads old sessions to their original deadline, never extends them.
  clock = new Date(clock.getTime() + 5 * DAY);
  assert.equal((await call(NewAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(activeOld))).status, 200);
  assert.equal(
    (sqlite.prepare("SELECT expires_at FROM driver_sessions WHERE expires_at = ?").get(activeDeadline) as { expires_at: string } | undefined)?.expires_at,
    activeDeadline,
    "old session not renewed by new code",
  );
  assert.equal((await call(NewAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(signedOutOld))).status, 401);
  const db = env.DRIVER_DB as unknown as NewSession.SessionDb;
  assert.ok(await NewSession.readDriverPortalSession(store, kvSession.sessionToken, { db, now: () => clock }), "older KV Driver App session honoured");
  clock = new Date(Date.parse(activeDeadline) + 1000);
  assert.equal((await call(NewAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(activeOld))).status, 401, "ends at its own deadline");
  console.log("OK  new code honours old sessions to their original deadline, unrenewed");

  // 5. Rollback after new sessions exist.
  clock = new Date(clock.getTime() + DAY);
  const link2 = await OldSession.createDriverPortalLink(store, { profileKey: "rehearsal-driver", driverName: "Rehearsal" });
  const newApp = (await NewSession.exchangeDriverPortalLink(store, link2, { db, remember: true, now: () => clock }))!;
  assert.equal(await OldSession.readDriverPortalSession(store, newApp.sessionToken), null, "old code doesn't know D1 Driver App sessions: driver reopens the link (safe: signed out, not let in)");
  const bLink = await call(NewAccounts, "POST", "/owner/driver-accounts/sign-in-link", { driverId: b.driverId }, owner);
  assert.equal(bLink.status, 201);
  {
    const remembered = await call(NewAccounts, "POST", "/driver-portal/account/sign-in", { token: bLink.body.signInToken, remember: true });
    assert.equal(remembered.status, 200);
    const oldMe = await call(OldAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(remembered.body.sessionToken));
    assert.equal(oldMe.status, 200, "old code accepts a remembered Driver Portal session up to its stored expiry");
    const exp = (sqlite.prepare("SELECT expires_at FROM driver_sessions ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { expires_at: string }).expires_at;
    assert.ok(Date.parse(exp) <= clock.getTime() + 30 * DAY + 1000, "never beyond 30 days from the last renewal");
  }
  console.log("OK  rollback: old code ignores the new table; remembered sessions are never extended by it");

  // 6. Wrong order: this branch's Worker on a database WITHOUT 0009 fails closed.
  {
    const bare = new DatabaseSync(":memory:");
    for (const file of MIGRATIONS) bare.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}`, "utf8"));
    const bareDb = d1(bare) as unknown as NewSession.SessionDb;
    const link3 = await NewSession.createDriverPortalLink(store, { profileKey: "rehearsal-driver", driverName: "Rehearsal" });
    await assert.rejects(NewSession.exchangeDriverPortalLink(store, link3, { db: bareDb, remember: true }), NewSession.SessionStoreUnavailableError);
    // Driver Portal: an existing session is still read (fallback SELECT), but a new sign-in can't be stored.
    const bareEnv = { DRIVER_DB: d1(bare) };
    const bareCall = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await NewAccounts.handleDriverAccountsRequest(
        new Request(`https://w.test${p}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
        bareEnv as never,
        deps as never,
      ).catch(() => new Response("{}", { status: 500 }));
      return res!.status;
    };
    const inv = await OldAccounts.handleDriverAccountsRequest(
      new Request("https://w.test/owner/driver-accounts/invite", { method: "POST", headers: { "content-type": "application/json", ...owner }, body: JSON.stringify({ name: "Dee Order", email: "dee@example.test", mobile: "+44 7700 900111" }) }),
      bareEnv as never,
      deps as never,
    );
    const invBody = (await inv!.json()) as { inviteToken: string };
    const status = await bareCall("POST", "/driver-portal/account/accept-invite", {
      token: invBody.inviteToken,
      operatorName: "Rehearsal Cars",
      operatorLicenceNumber: "OP-REHEARSAL",
      confirmOwnOperatorLicence: true,
      vehicleSummary: "Test saloon",
    });
    assert.ok(status >= 500, `new Portal sign-ins fail before the migration (got ${status})`);
  }
  console.log("OK  wrong order (Worker before migration) refuses new Driver App and Driver Portal sign-ins: apply 0009 first");

  // 7. The live state found on 1 Jan 2027: 0001-0008 recorded, 0010 present but unrecorded.
  {
    const live = new DatabaseSync(":memory:");
    live.exec(LEDGER_DDL);
    for (const file of MIGRATIONS) {
      live.exec(readFileSync(`${MIGRATIONS_DIR}/${file}`, "utf8"));
      live.prepare("INSERT INTO d1_migrations (name, applied_at) VALUES (?, '2026-12-16 05:42:15')").run(file);
    }
    // 0010 applied outside the migration runner (as live), so not in the ledger.
    live.exec(readFileSync(`${MIGRATIONS_DIR}/${MIGRATION_0010}`, "utf8"));
    const liveEnv = { DRIVER_DB: d1(live) };
    const liveCall = async (mod: Accounts, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await mod.handleDriverAccountsRequest(
        new Request(`https://w.test${p}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
        liveEnv as never,
        deps as never,
      );
      return { status: res!.status, body: (await res!.json().catch(() => ({}))) as Record<string, any> };
    };
    // Fictional drivers and sessions made by main's code.
    clock = new Date("2026-12-31T10:00:00Z");
    const inv = await liveCall(OldAccounts, "POST", "/owner/driver-accounts/invite", { name: "Eve Fictional", email: "eve@example.test", mobile: "+44 7700 900222" }, owner);
    const inSession = await liveCall(OldAccounts, "POST", "/driver-portal/account/accept-invite", {
      token: inv.body.inviteToken,
      operatorName: "Rehearsal Cars",
      operatorLicenceNumber: "OP-REHEARSAL",
      confirmOwnOperatorLicence: true,
      vehicleSummary: "Test saloon",
    });
    assert.equal(inSession.status, 200);
    // Fictional offers in every state, and a settings row: on, 24 hours (1440 minutes).
    const offer = live.prepare(
      `INSERT INTO promotional_offers (id, source, channel, journey_key, place_key, pickup_date, contact_hash, percent, original_pence, saving_pence, total_pence, issued_at, expires_at, status, delivery, checkout_key, checkout_until, redeemed_at, booking_reference)
       VALUES (?, ?, ?, ?, ?, '2027-01-10', ?, 10, 8000, 800, 7200, '2026-12-31T09:00:00Z', '2027-01-01T09:00:00Z', ?, 'accepted', ?, ?, ?, ?)`,
    );
    offer.run("po_fictional_issued", "website", "email", "jk_fictional_1", "pk_fictional_1", "ch_fictional_1", "issued", null, null, null, null);
    offer.run("po_fictional_checkout", "website", "email", "jk_fictional_2", "pk_fictional_2", "ch_fictional_2", "checkout", "ck_fictional", "2026-12-31T09:30:00Z", null, null);
    offer.run("po_fictional_redeemed", "whatsapp", "whatsapp", "jk_fictional_3", null, "ch_fictional_3", "redeemed", "ck_fictional_3", null, "2026-12-31T09:40:00Z", "TEST-REF-0001");
    offer.run("po_fictional_withdrawn", "whatsapp", "whatsapp", "jk_fictional_1", "pk_fictional_1", "ch_fictional_1", "withdrawn", null, null, null, null);
    const settings = JSON.stringify({ website: "on", minutes: 1440, minimumVehicleFareGbp: 0, updatedAt: "2026-12-31T08:00:00Z" });
    live.prepare("INSERT INTO promotional_offer_settings (id, json, updated_at) VALUES (1, ?, '2026-12-31T08:00:00Z')").run(settings);

    const beforeSchema = schema(live);
    const beforeData = snapshot(live);

    // Preflight: exactly 0009 and 0010 pending, and the present 0010 matches the file (as checked live).
    assert.deepEqual(runLikeWrangler(live, true), [MIGRATION_0009, MIGRATION_0010], "exactly 0009 and 0010 pending");
    const fresh0010 = new DatabaseSync(":memory:");
    fresh0010.exec(readFileSync(`${MIGRATIONS_DIR}/${MIGRATION_0010}`, "utf8"));
    const live0010 = Object.fromEntries(Object.entries(beforeSchema).filter(([k]) => /promotional_offer/.test(k)));
    assert.deepEqual(live0010, schema(fresh0010), "present 0010 schema matches the file exactly");

    // Apply like wrangler.
    assert.deepEqual(runLikeWrangler(live), [MIGRATION_0009, MIGRATION_0010]);
    const afterSchema = schema(live);
    const afterData = snapshot(live);

    // Schema: only 0009's additions.
    const added = Object.keys(afterSchema).filter((k) => !(k in beforeSchema)).sort();
    assert.deepEqual(added, ["index:idx_driver_app_sessions_profile", "table:driver_app_sessions"], "only 0009's new table and index");
    for (const [k, sqlText] of Object.entries(beforeSchema)) {
      if (k === "table:driver_sessions") {
        assert.match(String(afterSchema[k]), /remember INTEGER NOT NULL DEFAULT 0/, "driver_sessions gains remember");
        assert.equal(String(afterSchema[k]).replace(/,\s*remember INTEGER NOT NULL DEFAULT 0/, ""), sqlText, "driver_sessions otherwise unchanged");
      } else {
        assert.equal(afterSchema[k], sqlText, `${k} unchanged`);
      }
    }
    // Data: every table unchanged except the new remember column (0) and two ledger rows.
    for (const [table, rows] of Object.entries(beforeData)) {
      const now = afterData[table];
      if (table === "d1_migrations") {
        assert.deepEqual(now.slice(0, rows.length), rows, "existing ledger rows unchanged");
        assert.deepEqual(now.slice(rows.length).map((r) => (r as { name: string }).name), [MIGRATION_0009, MIGRATION_0010], "two ledger rows added");
      } else if (table === "driver_sessions") {
        assert.deepEqual(now.map(({ remember, ...r }: any) => (assert.equal(remember, 0), r)), rows);
      } else {
        assert.deepEqual(now, rows, `${table} data unchanged`);
      }
    }
    assert.equal((afterData.promotional_offers as unknown[]).length, 4, "all four fictional offers kept");
    assert.equal((afterData.promotional_offer_settings[0] as { json: string }).json, settings, "settings kept: on, 24 hours");
    assert.deepEqual(afterData.driver_app_sessions, []);

    // Second run: nothing pending, nothing changes.
    assert.deepEqual(runLikeWrangler(live), [], "second run: nothing pending");
    assert.deepEqual(snapshot(live), afterData);
    assert.deepEqual(schema(live), afterSchema);

    // Rollback = Worker only: main's code keeps working on the migrated database; 0010 stays (no DROP).
    assert.equal((await liveCall(OldAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(inSession.body.sessionToken))).status, 200);
    assert.equal((await liveCall(NewAccounts, "GET", "/driver-portal/account/me", undefined, asDriver(inSession.body.sessionToken))).status, 200);
    assert.ok(!/DROP\s+TABLE/i.test(readFileSync(`${MIGRATIONS_DIR}/${MIGRATION_0009}`, "utf8")), "0009 drops nothing");
    assert.ok("table:promotional_offers" in schema(live) && "table:promotional_offer_settings" in schema(live), "0010 kept");
  }
  console.log("OK  live state (0001-0008 recorded, 0010 present unrecorded): exactly 0009+0010 pending, only 0009's additions + 2 ledger rows, offers/settings (on, 24 h) unchanged, rerun no-op, Worker-only rollback");

  console.log("\ncheck-driver-db-migration-0009: all steps passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
