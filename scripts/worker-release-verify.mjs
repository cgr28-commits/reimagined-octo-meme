// Production release verification for the PR #1197 recovery (owner-approved, option A, 15 Dec 2026).
// READ-ONLY: list/status/view calls, GET requests, one instant-quote calculation and one availability
// check (no booking, payment or customer record is created). Never prints secret values.
//   node scripts/worker-release-verify.mjs <snapshot-out.json> [compare-with.json]
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const [out, compareWith] = process.argv.slice(2);
const W = "https://reimagined-octo-meme.cgr28.workers.dev";
const KEY = process.env.OWNER_ACCESS_KEY ?? "";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const problems = [];
const ok = (cond, msg) => { console.log(`${cond ? "OK  " : "FAIL"} ${msg}`); if (!cond) problems.push(msg); };
const wr = (args) => execSync(`npx --yes wrangler@3.114.17 ${args} --name reimagined-octo-meme`, { cwd: process.env.RUNNER_TEMP ?? "/tmp", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
async function get(path, opts = {}) {
  const r = await fetch(W + path, { ...opts, signal: AbortSignal.timeout(60_000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
const owner = { "X-Owner-Key": KEY };

// 1. Versions: the active deployment, and whether it is the newest version.
const deployments = JSON.parse(wr("deployments list --json")).sort((a, b) => String(a.created_on).localeCompare(String(b.created_on)));
const active = deployments.at(-1);
const vraw = JSON.parse(wr("versions list --json"));
const versions = (Array.isArray(vraw) ? vraw : vraw.items ?? []).sort((a, b) => String(a.metadata?.created_on).localeCompare(String(b.metadata?.created_on)));
const latest = versions.at(-1);
const activeVersions = (active.versions ?? []).map((v) => `${v.version_id}@${v.percentage}%`);
console.log(`active deployment ${active.created_on}: ${activeVersions.join(", ")}`);
console.log(`latest version     ${latest.metadata?.created_on}: ${latest.id}`);

// 2. Binding NAMES only (values never read).
const s = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/reimagined-octo-meme/settings`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
const bindings = (s.result?.bindings ?? []).map((b) => `${b.type}:${b.name}`).sort();
const plain = Object.fromEntries((s.result?.bindings ?? []).filter((b) => b.type === "plain_text").map((b) => [b.name, b.text]));
ok(!bindings.some((b) => /:(BOOKING_RESERVATIONS_MODE|SMART_JOURNEY_OFFERS)$/.test(b)), "no BOOKING_RESERVATIONS_MODE / SMART_JOURNEY_OFFERS binding (reservations off, offers off)");

// 3. Owner switches (read-only GETs).
const sj = await get("/owner/smart-journey/settings", { headers: owner });
const so = await get("/owner/smart-ops", { headers: owner });
const er = await get("/owner/smart-ops/empty-run", { headers: owner });
const flags = so.json?.state?.config?.flags ?? so.json?.config?.flags ?? {};
const emptyRun = er.json?.settings ?? {};
const switches = {
  smartJourneyActivated: sj.json?.activated ?? null,
  smartReturnPricing: flags.smartReturnPricing ?? null,
  smartAvailability: flags.smartAvailability ?? null,
  alternativeTimeSuggestions: flags.alternativeTimeSuggestions ?? null,
  shadowMode: flags.shadowMode ?? null,
  emptyRunEnabled: emptyRun.enabled ?? null,
};
console.log(`owner switches (HTTP ${sj.status}/${so.status}/${er.status}): ${JSON.stringify(switches)}`);
ok(sj.status === 200 && so.status === 200 && er.status === 200, "owner switch endpoints answer");
// "activated" is the owner-only planning tool (Stage 1b) and is the owner's own existing setting: it is
// recorded and must not change, but it cannot give a customer a discount. Customer discounts also need
// the server gate (SMART_JOURNEY_OFFERS=1 + reservations enforce, checked above) and the emergency switch.
console.log(`Smart Journey planning tool (owner-only) activated: ${switches.smartJourneyActivated} — recorded, not changed`);
const offSw = await get("/owner/smart-journey/offers", { headers: owner });
console.log(`discount (offers) switch route: HTTP ${offSw.status} ${JSON.stringify(offSw.json)}`);
ok(offSw.status === 404 || (offSw.status === 200 && offSw.json?.allowedOnThisServer === false), "Smart Journey discounts cannot run on this server");
switches.offersSwitchEnabled = offSw.status === 200 ? (offSw.json?.enabled ?? null) : "route-not-deployed";
ok(switches.smartReturnPricing !== true, "Smart Return pricing off");
ok(switches.emptyRunEnabled !== true, "Empty Run off");

// 4. Smart Journey offer route: must answer "no offer" (owner key shows the reason).
const sjq = await get("/quote/smart-journey", { method: "POST", headers: { ...owner, "content-type": "application/json" }, body: JSON.stringify({ quoteReceipt: "verify-no-offer" }) });
console.log(`smart-journey offer route: HTTP ${sjq.status} ${JSON.stringify(sjq.json)}`);
ok(sjq.status === 404 || (sjq.status === 200 && !sjq.json?.offer), "no Smart Journey offer is made");

// 5. Stripe configuration (public, prefixes and modes only).
const pay = await get("/payments/provider-status");
console.log(`payments: ${JSON.stringify(pay.json)}`);
ok(pay.status === 200 && pay.json?.paymentProvider && pay.json?.webhookSecret === "set", "payment provider configured, webhook secret set");

// 6. Owner dashboard and booking list (read-only).
const st = await get("/driver/status", { headers: owner });
ok(st.status === 200 && st.json?.role === "owner", `owner sign-in works (HTTP ${st.status})`);
const pb = await get("/paid-bookings?mode=upcoming&pastDays=1&futureDays=120&limit=250", { headers: owner });
ok(pb.status === 200 && Array.isArray(pb.json?.bookings), `owner dashboard bookings list answers (HTTP ${pb.status}, ${pb.json?.count ?? "?"} bookings)`);

// 7. Instant quote and booking availability (one test calculation, nothing booked).
const d = new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10);
const quoteBody = { pickupAddress: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS", dropoffAddress: "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB", airportCode: "BFS", fromAirport: false, outboundDate: d, outboundTime: "10:00", passengers: 2, suitcases: 2, returnJourney: false };
const q = await get("/quote/calculate", { method: "POST", headers: { "content-type": "application/json", Origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(quoteBody) });
const amount = q.json?.amount ?? q.json?.quote?.amount ?? q.json?.price ?? null;
console.log(`instant quote: HTTP ${q.status}, amount ${amount}`);
ok(q.status === 200 && amount != null, "instant quote calculates");
const av = await get("/quote/availability", { method: "POST", headers: { "content-type": "application/json", Origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify({ pickupLabel: quoteBody.pickupAddress, dropoffLabel: quoteBody.dropoffAddress, tripDate: d, tripTime: "10:00", airportCode: "BFS", isFromAirport: false, durationMinutes: 30 }) });
console.log(`availability: HTTP ${av.status} ${JSON.stringify(av.json)?.slice(0, 200)}`);
ok(av.status === 200, "booking availability answers");

const snap = { active: activeVersions, latest: latest.id, bindings, plain, switches, payments: pay.json, quoteAmount: amount, quoteStatus: q.status, availability: av.json };
writeFileSync(out, JSON.stringify(snap, null, 1));
if (compareWith) {
  const before = JSON.parse(readFileSync(compareWith, "utf8"));
  const added = bindings.filter((b) => !before.bindings.includes(b));
  const removed = before.bindings.filter((b) => !bindings.includes(b));
  ok(!removed.length, `no binding removed${removed.length ? `: ${removed.join(", ")}` : ""}`);
  console.log(`bindings added: ${added.join(", ") || "none"}`);
  const changedVars = [...new Set([...Object.keys(before.plain), ...Object.keys(plain)])].filter((k) => before.plain[k] !== plain[k]);
  console.log(`plain variables changed: ${changedVars.map((k) => `${k}: ${JSON.stringify(before.plain[k])} -> ${JSON.stringify(plain[k])}`).join("; ") || "none"}`);
  const strip = (o) => { const { offersSwitchEnabled, ...rest } = o ?? {}; return rest; }; // that route is new in this release
  ok(JSON.stringify(strip(before.switches)) === JSON.stringify(strip(switches)), "owner switches unchanged");
  ok(JSON.stringify(before.payments) === JSON.stringify(pay.json), "payment configuration unchanged");
  ok(before.quoteAmount === amount, `same instant quote before and after (${before.quoteAmount} -> ${amount})`);
}
if (process.env.EXPECT_LATEST_ACTIVE === "1") ok(activeVersions.length === 1 && activeVersions[0] === `${latest.id}@100%`, "the latest version serves 100% of traffic");
if (problems.length) { console.log(`\n${problems.length} problem(s) — STOP`); process.exit(1); }
console.log("\nAll checks passed.");
