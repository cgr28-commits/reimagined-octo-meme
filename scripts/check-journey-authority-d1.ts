/**
 * The journey lock on Cloudflare's own D1 engine, run locally (#1411): D1's batch must undo everything when a claim is
 * lost. No network, no account. Skips when Miniflare isn't installed, unless AUTHORITY_REQUIRE_D1=1.
 * Run: npm run test:safe -- scripts/check-journey-authority-d1.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { D1Like } from "../workers/addresses/src/driver-accounts";
import { claimJourney, NOBODY, readHolder, type Holder } from "../workers/addresses/src/journey-authority";

/** One statement per entry, keeping trigger bodies whole. */
function statements(sql: string): string[] {
  const out: string[] = [];
  let now = "";
  for (const line of sql.replace(/--.*$/gm, "").split("\n")) {
    now += ` ${line.trim()}`;
    const trigger = /CREATE TRIGGER/i.test(now);
    if (/;\s*$/.test(line) && (!trigger || /\bEND;\s*$/i.test(line))) { out.push(now.trim()); now = ""; }
  }
  return out.filter(Boolean);
}

async function main() {
  let Miniflare: new (o: object) => { getD1Database(name: string): Promise<D1Like>; dispose(): Promise<void> };
  try {
    ({ Miniflare } = createRequire(join(process.cwd(), "workers/addresses/package.json"))("miniflare"));
  } catch (error) {
    if (process.env.AUTHORITY_REQUIRE_D1 === "1") throw error;
    console.log("SKIP check-journey-authority-d1: Miniflare is not installed.");
    return;
  }
  const mf = new Miniflare({ cf: false, modules: true, script: "export default { fetch() { return new Response('ok') } }", d1Databases: { DB: "lock-test" } });
  try {
    const db = await mf.getD1Database("DB");
    const dir = "workers/addresses/migrations/driver-db";
    for (const file of readdirSync(dir).sort()) for (const sql of statements(readFileSync(`${dir}/${file}`, "utf8"))) await db.prepare(sql).run();

    const marks = new Map<string, string>();
    const TRACKING_STORE = { get: async (k: string) => marks.get(k) ?? null, put: async (k: string, v: string) => void marks.set(k, v) } as unknown as KVNamespace;
    const env = { DRIVER_DB: db, TRACKING_STORE, JOURNEY_AUTHORITY: "enforce", JOURNEY_AUTHORITY_PERMANENT: "1", PROMO_HASH_SECRET: "an-invented-test-secret" };
    const driver = (name: string): Holder => ({ kind: "driver", id: "", name, email: `${name}@example.com`, state: "offered" });
    const audit = (id: string) => db.prepare("INSERT INTO owner_settings (key, value, updated_at) VALUES (?, 'linked', 'now')").bind(id);
    const take = (reference: string, name: string, over: object = {}) =>
      claimJourney(env, { reference, legs: ["outbound"], to: driver(name), actor: "owner", route: "test", decide: (c) => (c.kind === "none" ? null : { code: "taken", message: `${c.name} has it` }), recorded: async () => NOBODY, linked: [audit(`${reference}:${name}`)], ...over });
    const linked = async (reference: string) => Number((await db.prepare("SELECT COUNT(*) AS n FROM owner_settings WHERE key LIKE ?").bind(`${reference}:%`).first<{ n: number }>())?.n);

    const names = Array.from({ length: 12 }, (_, i) => `driver${i}`);
    for (let round = 0; round < 5; round++) {
      const reference = `D1TEST${round}`;
      const results = await Promise.all(names.map((name) => take(reference, name)));
      assert.equal(results.filter((r) => r.ok).length, 1, "one winner");
      assert.equal(await linked(reference), 1, "only the winner's linked change was kept");
      assert.equal((await readHolder(db, reference, "outbound"))!.version, 2);
    }
    console.log("OK  12 drivers at once, 5 times: one winner each time, and nothing left from the others");

    const unproved = await take("D1PROOF", "sam", { proof: { sql: "SELECT 1 FROM driver_jobs WHERE id = ?", id: "missing" } });
    assert.equal(unproved.ok, false);
    assert.deepEqual([(await readHolder(db, "D1PROOF", "outbound"))!.kind, await linked("D1PROOF")], ["none", 0]);
    console.log("OK  a claim whose portal job wasn't written is undone whole");
    console.log("\ncheck-journey-authority-d1: all checks passed.");
  } finally {
    await mf.dispose();
  }
}
main().catch((error) => { console.error(error); process.exit(1); });
