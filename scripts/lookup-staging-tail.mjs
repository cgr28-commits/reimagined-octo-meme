// STAGING ONLY (PR #1196 rehearsal). Summarises `wrangler tail --format json` output: every
// /paid-bookings request with Cloudflare's own outcome (ok, exceededResources, exception...) and any
// exception message, so a 500 on staging has a stated cause.
//   node scripts/lookup-staging-tail.mjs <tail.jsonl> <label>
import { readFileSync } from "node:fs";

const [file, label = ""] = process.argv.slice(2);
let text = "";
try { text = readFileSync(file, "utf8"); } catch { console.log(`${label}: no tail output`); process.exit(0); }
// wrangler prints pretty JSON objects one after another; split on top-level boundaries.
const events = [];
let depth = 0, start = -1, inStr = false, esc = false;
for (let i = 0; i < text.length; i++) {
  const c = text[i];
  if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
  if (c === '"') inStr = true;
  else if (c === "{") { if (depth++ === 0) start = i; }
  else if (c === "}" && --depth === 0 && start >= 0) { try { events.push(JSON.parse(text.slice(start, i + 1))); } catch { /* partial */ } start = -1; }
}
const rows = events
  .filter((e) => e?.event?.request?.url?.includes("/paid-bookings"))
  .map((e) => {
    const u = new URL(e.event.request.url);
    const q = u.searchParams.get("paymentReference") ? `paymentReference=${u.searchParams.get("paymentReference")}` : [...u.searchParams].map(([k, v]) => `${k}=${v}`).join("&");
    const ex = (e.exceptions ?? []).map((x) => `${x.name}: ${x.message}`).join("; ");
    return `${label} ${e.outcome.padEnd(18)} ${u.pathname}?${q}${ex ? `  |  ${ex.slice(0, 200)}` : ""}`;
  });
console.log(rows.length ? rows.join("\n") : `${label}: no /paid-bookings events captured`);
