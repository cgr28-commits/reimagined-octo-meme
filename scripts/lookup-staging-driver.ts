/**
 * STAGING ONLY (PR #1196 rehearsal). Driver portal check on both staging Workers (they share one
 * staging driver database): makes a staging test driver and a staging test booking (main's
 * /staging/test-booking route, staging only), offers the job, the driver accepts, then compares
 * what the driver portal shows on the live code and on the fix. Writes the driver's session for the
 * screenshots to <session-file>.
 *   PREV_URL=... NEW_URL=... OWNER_KEY=... npx tsx scripts/lookup-staging-driver.ts <session-file> <out.json>
 */
import { writeFileSync } from "node:fs";

const PREV = process.env.PREV_URL!.replace(/\/$/, "");
const NEW = process.env.NEW_URL!.replace(/\/$/, "");
const KEY = process.env.OWNER_KEY!;
const [sessionFile, outFile] = process.argv.slice(2);
if (!/^https:\/\/matni-lookup-staging\.[a-z0-9-]+\.workers\.dev$/.test(NEW)) throw new Error("Refusing: NEW_URL is not the lookup staging Worker.");

type Res = { status: number; body: any };
async function call(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, body: parsed };
}
const owner = { "X-Owner-Key": KEY };
const drv = (t: string) => ({ "X-Driver-Account-Session": t });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inYears = (n: number) => new Date(Date.now() + n * 365 * 864e5).toISOString().slice(0, 10);
const london = (d: Date) => ({
  ymd: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d),
  hm: new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d),
});
function must(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }

async function main() {
  const stamp = Date.now().toString(36);
  const inv = await call(NEW, "POST", "/owner/driver-accounts/invite", { name: "Staging Lookup Driver", email: `lookup-${stamp}@example.com`, mobile: "07700 900125" }, owner);
  must(inv.status === 201, `invite ${inv.status} ${JSON.stringify(inv.body)}`);
  const acc = await call(NEW, "POST", "/driver-portal/account/accept-invite", { token: inv.body.inviteToken, operatorName: "Staging Cars", operatorLicenceNumber: "OL-LOOKUP", confirmOwnOperatorLicence: true, vehicleSummary: "Skoda Superb" });
  must(acc.status === 200, `apply ${acc.status}`);
  const token = acc.body.sessionToken as string;
  for (const kind of ["operator_licence", "phv_driver_licence", "vehicle_licence", "insurance"]) {
    const d = await call(NEW, "POST", "/driver-portal/account/documents", { kind, expiresOn: inYears(1), reference: "REF" }, drv(token));
    must(d.status === 200 || d.status === 201, `document ${kind}: ${d.status} ${JSON.stringify(d.body).slice(0, 300)}`);
    const rv = await call(NEW, "POST", "/owner/driver-accounts/document-review", { documentId: d.body.documentId, decision: "accept" }, owner);
    must(rv.status === 200, `doc accept ${kind}: ${rv.status} ${JSON.stringify(rv.body).slice(0, 300)}`);
  }
  const ap = await call(NEW, "POST", "/owner/driver-accounts/status", { driverId: inv.body.driverId, action: "approve" }, owner);
  must(ap.status === 200, `approve: ${ap.status} ${JSON.stringify(ap.body).slice(0, 300)}`);
  must((await call(NEW, "POST", "/driver-portal/account/availability", { available: true }, drv(token))).status === 200, "available");
  must((await call(NEW, "POST", "/driver-portal/jobs/vehicle", { vehicleReg: "LK12 UPS" }, drv(token))).status === 200, "reg");

  const soon = london(new Date(Date.now() + 4 * 3_600_000));
  const tb = await call(NEW, "POST", "/staging/test-booking", { action: "create", tripDate: soon.ymd, tripTime: soon.hm }, owner);
  must(tb.status === 201, `test booking ${tb.status} ${JSON.stringify(tb.body)}`);
  let offer: Res = { status: 0, body: null };
  for (let i = 0; i < 30; i++) {
    offer = await call(NEW, "POST", "/owner/driver-jobs/offers", { reference: tb.body.id, mode: "fixed", feePence: 4500, driverIds: [inv.body.driverId] }, owner);
    if (offer.status !== 404) break;
    await pause(3000);
  }
  must(offer.status === 201, `offer ${offer.status} ${JSON.stringify(offer.body)}`);
  const view = await call(NEW, "GET", "/driver-portal/jobs", undefined, drv(token));
  must(view.body.offers?.length === 1, "offer not shown to driver");
  const accept = await call(NEW, "POST", "/driver-portal/jobs/offer-response", { offerId: view.body.offers[0].id, action: "accept" }, drv(token));
  must(accept.status === 200, `accept ${accept.status}`);
  writeFileSync(sessionFile, token);

  const strip = (v: any) => JSON.stringify(v, (k, x) => (/^(serverTime|now|generatedAt)$/.test(k) ? undefined : x));
  const results: Record<string, unknown> = {};
  let problems = 0;
  for (const [name, path] of [["driver portal jobs", "/driver-portal/jobs"], ["driver portal account", "/driver-portal/account/me"]] as const) {
    const a = await call(PREV, "GET", path, undefined, drv(token));
    const b = await call(NEW, "GET", path, undefined, drv(token));
    const same = a.status === b.status && strip(a.body) === strip(b.body);
    if (!same || b.status !== 200) problems++;
    results[name] = { live: a.status, fix: b.status, same, jobs: b.body?.jobs?.length };
    console.log(`driver     ${name.padEnd(46)} live ${a.status} | fix ${b.status} | ${same ? "same as live" : "FAIL: differs"}${b.body?.jobs ? ` | ${b.body.jobs.length} job(s)` : ""}`);
  }
  writeFileSync(outFile, JSON.stringify({ ...results, testBooking: tb.body.id, problems }, null, 1));
  if (problems) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
