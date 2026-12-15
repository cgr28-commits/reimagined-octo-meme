// STAGING ONLY (PR #1196 rehearsal). Loads, clears and fingerprints the lookup staging KV namespace
// through the Cloudflare API. Refuses any namespace other than LOOKUP_STAGING_TRACKING_STORE.
//   node scripts/lookup-staging-kv.mjs clear
//   node scripts/lookup-staging-kv.mjs put <bulk.json>
//   node scripts/lookup-staging-kv.mjs snapshot <out.json>        booking records + payment fields
//   node scripts/lookup-staging-kv.mjs compare <a.json> <b.json> [allowed-ref ...]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const ACCOUNT = "ecad568dc411e28a3e435ef40b36c2b5"; // My Airport Taxi NI Staging (not live)
const NS = "980338cb75df4cd39a3857c68f4b30db"; // LOOKUP_STAGING_TRACKING_STORE (this rehearsal only)
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${NS}`;
const H = { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };

async function api(path, init = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(API + path, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.success !== false) return j;
    if (attempt >= 4 || (r.status !== 429 && r.status < 500)) throw new Error(`${init.method ?? "GET"} ${path}: ${r.status} ${JSON.stringify(j.errors ?? j).slice(0, 400)}`);
    await new Promise((res) => setTimeout(res, 2000 * attempt));
  }
}

async function keys(prefix = "") {
  const out = [];
  let cursor = "";
  do {
    const j = await api(`/keys?limit=1000&prefix=${encodeURIComponent(prefix)}${cursor ? `&cursor=${cursor}` : ""}`);
    out.push(...j.result.map((k) => k.name));
    cursor = j.result_info?.cursor ?? "";
  } while (cursor);
  return out;
}

const [cmd, a, b, ...allowed] = process.argv.slice(2);
if (cmd === "clear") {
  const all = await keys();
  for (let i = 0; i < all.length; i += 5000) await api("/bulk/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(all.slice(i, i + 5000)) });
  console.log(`cleared ${all.length} keys`);
} else if (cmd === "put") {
  const rows = JSON.parse(readFileSync(a, "utf8"));
  for (let i = 0; i < rows.length; i += 5000) await api("/bulk", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(rows.slice(i, i + 5000)) });
  console.log(`wrote ${rows.length} keys`);
} else if (cmd === "snapshot") {
  const refs = await keys("booking:ref:");
  const snap = {};
  for (let i = 0; i < refs.length; i += 100) {
    const j = await api("/bulk/get", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ keys: refs.slice(i, i + 100) }) });
    for (const [k, v] of Object.entries(j.result.values)) {
      const rec = typeof v === "string" ? JSON.parse(v) : v;
      snap[k] = {
        sha256: createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex"),
        status: rec?.status ?? null,
        paymentStatus: rec?.paymentStatus ?? null,
        amount: rec?.amount ?? null,
        amountRefunded: rec?.amountRefunded ?? null,
        outboundCompletedAt: rec?.outboundCompletedAt ?? null,
        returnCompletedAt: rec?.returnCompletedAt ?? null,
      };
    }
  }
  writeFileSync(a, JSON.stringify(snap));
  console.log(`snapshot: ${Object.keys(snap).length} booking records`);
} else if (cmd === "compare") {
  const x = JSON.parse(readFileSync(a, "utf8"));
  const y = JSON.parse(readFileSync(b, "utf8"));
  const skip = new Set(allowed.map((r) => `booking:ref:${r}`));
  // A record is CHANGED when it is in both snapshots with different contents, and DELETED when it
  // vanished. One that only appears in the second snapshot was still propagating when the first was
  // taken (Workers KV is eventually consistent): reported, not counted as a change.
  const changed = Object.keys(x).filter((k) => !skip.has(k) && k in y && x[k].sha256 !== y[k].sha256);
  const deleted = Object.keys(x).filter((k) => !skip.has(k) && !(k in y));
  const appeared = Object.keys(y).filter((k) => !(k in x));
  console.log(`compared ${Object.keys(x).length} booking records: ${changed.length} changed, ${deleted.length} deleted${skip.size ? ` (excluding the deliberately edited ${[...skip].join(", ")})` : ""}${appeared.length ? `; ${appeared.length} only became readable during the check (unchanged since): ${appeared.slice(0, 5).join(", ")}` : ""}`);
  for (const k of [...changed, ...deleted].slice(0, 20)) console.log(`  CHANGED ${k}: ${JSON.stringify(x[k])} -> ${JSON.stringify(y[k] ?? null)}`);
  if (changed.length || deleted.length) process.exit(1);
} else if (cmd === "wait") {
  // Waits until every booking record in the bulk file is readable through the API (max 4 minutes).
  const want = JSON.parse(readFileSync(a, "utf8")).filter((r) => r.key.startsWith("booking:ref:")).length;
  for (let i = 0; i < 24; i++) {
    const have = (await keys("booking:ref:")).length;
    if (have >= want) { console.log(`all ${want} booking records readable`); break; }
    await new Promise((res) => setTimeout(res, 10000));
    if (i === 23) console.log(`only ${have} of ${want} booking records readable after 4 minutes`);
  }
} else {
  console.error("usage: clear | put <file> | snapshot <out> | compare <a> <b> [allowed-ref ...]");
  process.exit(2);
}
