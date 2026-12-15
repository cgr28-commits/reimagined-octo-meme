/**
 * Fingerprints every table of the driver database, to prove an update left existing records alone.
 * Reads only. Prints table names, row counts and hashes, never the rows themselves.
 *   node scripts/d1-snapshot.mjs take <file> <database> [wrangler config]
 *   node scripts/d1-snapshot.mjs compare <before> <after>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [mode, a, b, config] = process.argv.slice(2);
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const OURS = /^unsuccessful_pickup/;
const STAGING = /^incident_staging_/; // the rehearsal's own stand-ins

if (mode === "take") {
  const query = (sql) =>
    JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", b, "--remote", "--json", "--command", sql, ...(config ? ["-c", config] : [])], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }))[0].results;
  const schema = query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name");
  const tables = {};
  for (const { name } of schema.filter((s) => s.type === "table" && s.name !== "d1_migrations" && !STAGING.test(s.name) && !OURS.test(s.name))) {
    const rows = query(`SELECT * FROM "${name}"`).map((r) => {
      const { closed_as, ...rest } = r; // the one new column; checked separately below
      if (closed_as) throw new Error(`${name}: closed_as is not empty`);
      return rest;
    });
    tables[name] = { rows: rows.length, hash: hash(rows.map((r) => JSON.stringify(r)).sort()) };
  }
  const objects = Object.fromEntries(schema.filter((s) => !OURS.test(s.tbl_name) && s.name !== "driver_jobs" && !STAGING.test(s.tbl_name)).map((s) => [`${s.type} ${s.name}`, hash(s.sql)]));
  writeFileSync(a, JSON.stringify({ tables, objects }, null, 1));
  for (const [n, t] of Object.entries(tables)) console.log(`${n.padEnd(26)} ${String(t.rows).padStart(5)} rows  ${t.hash}`);
} else if (mode === "compare") {
  const [x, y] = [a, b].map((f) => JSON.parse(readFileSync(f, "utf8")));
  const bad = [];
  for (const part of ["tables", "objects"]) for (const k of new Set([...Object.keys(x[part]), ...Object.keys(y[part])])) if (JSON.stringify(x[part][k]) !== JSON.stringify(y[part][k])) bad.push(k);
  console.log(bad.length ? `CHANGED: ${bad.join(", ")}` : `UNCHANGED: ${Object.keys(x.tables).length} tables, ${Object.values(x.tables).reduce((n, t) => n + t.rows, 0)} rows, ${Object.keys(x.objects).length} table, index and trigger definitions`);
  process.exit(bad.length ? 1 : 0);
} else {
  console.error("Use: take | compare");
  process.exit(2);
}
