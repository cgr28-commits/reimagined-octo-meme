/**
 * Tests a running glasses Worker from outside, over HTTPS, as glasses and an owner would use it.
 * GLASSES_URL=https://… npx tsx test/staging/server.ts
 */
import assert from "node:assert/strict";
const BASE = process.env.GLASSES_URL!.replace(/\/$/, "");
assert.match(BASE, /^(http:\/\/(localhost|127\.0\.0\.1):\d+|https:\/\/matni-glasses-staging\.[a-z0-9-]+\.workers\.dev)$/, "staging only");
const API = `${BASE}/glasses/api/`;
let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (e) {
    console.error(`FAIL ${name}`);
    throw e;
  }
  passed++;
  console.log(`ok   ${name}`);
}

/** A browser with its own cookie jar. */
class Client {
  jar = new Map<string, string>();
  async call(path: string, body?: unknown, extra: Record<string, string> = {}) {
    const r = await fetch(API + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(body === undefined ? {} : { "Content-Type": "application/json", Origin: BASE }), ...extra },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    for (const c of r.headers.getSetCookie()) {
      const [, name, value] = c.match(/^([^=]+)=([^;]*)/)!;
      if (/Max-Age=0/.test(c)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await r.text();
    return { status: r.status, text, data: text ? JSON.parse(text) : null, headers: r.headers };
  }
}
async function room() {
  const owner = new Client();
  const r = await owner.call("staging/room", {});
  assert.equal(r.status, 201, r.text);
  return { owner, room: r.data.room as string };
}
async function pair(owner: Client, roomId: string, wearer: string) {
  const glasses = new Client();
  const started = await glasses.call("pair/start", { room: roomId });
  assert.equal(started.status, 200, started.text);
  assert.equal((await glasses.call("pair/check", {})).data.state, "waiting");
  const ok = await owner.call("owner/approve", { code: started.data.code, wearer });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await glasses.call("pair/check", {})).data.state, "paired");
  return { glasses, code: started.data.code as string };
}
const snapshot = async (c: Client) => (await c.call("snapshot")).data;
const main = await room();

await check("pages carry the private, no-index and security headers", async () => {
  for (const path of ["/glasses/", "/glasses/try/", "/glasses/simulator/"]) {
    const r = await fetch(BASE + path);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get("x-robots-tag")!, /noindex/);
    assert.match(r.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.match(r.headers.get("permissions-policy")!, /camera=\(\), microphone=\(\)/);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.match(await r.text(), /name="robots" content="noindex/);
  }
  for (const path of ["/", "/owner/", "/glasses/api/none", "/glasses/nothing-here", "/.env"]) assert.equal((await fetch(BASE + path)).status, 404, path);
});

await check("nothing opens without signing in", async () => {
  const stranger = new Client();
  assert.equal((await stranger.call("snapshot")).status, 401);
  assert.equal((await stranger.call("owner/state")).status, 401);
  assert.equal((await stranger.call("owner/settings", { enabled: true })).status, 401);
  assert.equal((await stranger.call("step", {})).status, 401);
  stranger.jar.set("__Host-glasses", `${main.room}.gls_${"0".repeat(64)}`);
  assert.equal((await stranger.call("snapshot")).data.denied, "unknown_device");
  stranger.jar.set("__Host-glasses-test-owner", `${main.room}.${"a".repeat(40)}`);
  assert.equal((await stranger.call("owner/state")).status, 401);
});

await check("the sign-in cookies cannot be read by scripts or sent from other sites", async () => {
  const r = await fetch(`${API}pair/start`, { method: "POST", headers: { "Content-Type": "application/json", Origin: BASE }, body: JSON.stringify({ room: main.room }) });
  const c = r.headers.getSetCookie()[0];
  assert.match(c, /^__Host-/);
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(c.includes(flag), flag);
  const secret = c.split(";")[0].split(".")[2];
  assert.ok(!(await r.text()).includes(secret), "the device secret must not be in the reply");
});

await check("changes are refused from other sites, as forms, or oversized", async () => {
  assert.equal((await main.owner.call("owner/settings", { enabled: false }, { Origin: "https://example.com" })).status, 403);
  assert.equal((await main.owner.call("owner/settings", "enabled=false", { "Content-Type": "application/x-www-form-urlencoded" })).status, 415);
  assert.equal((await main.owner.call("owner/settings", { x: "y".repeat(5000) })).status, 413);
  assert.equal((await main.owner.call("owner/settings", "[1]")).status, 400);
  assert.equal((await main.owner.call("owner/state")).data.settings.enabled, true);
});

const owner = await pair(main.owner, main.room, "owner");
const sam = await pair(main.owner, main.room, "sam");
const alex = await pair(main.owner, main.room, "alex");

await check("a pairing code works once, and only for the glasses that showed it", async () => {
  assert.equal((await main.owner.call("owner/approve", { code: owner.code, wearer: "owner" })).status, 400);
  const real = new Client();
  const started = await real.call("pair/start", { room: main.room });
  await main.owner.call("owner/approve", { code: started.data.code, wearer: "owner" });
  const thief = new Client();
  thief.jar.set("__Host-glasses-pair", `${main.room}.${started.data.code}.gds_${"0".repeat(64)}`);
  assert.equal((await thief.call("pair/check", {})).data.state, "expired");
  assert.equal((await real.call("pair/check", {})).data.state, "paired");
});

await check("the owner sees every journey, money and the unassigned alert", async () => {
  const s = await snapshot(owner.glasses);
  assert.equal(s.role, "owner");
  // Late in the evening most of the invented day falls tomorrow, so fewer are shown.
  assert.ok(s.journeys.length >= 4, String(s.journeys.length));
  assert.equal(s.money.state, "ok");
  assert.equal(s.money.data.outstandingTotal, "£307.00");
  assert.match(s.money.data.month, /^£\d/);
  assert.ok(s.alerts.state === "ok" && s.alerts.data.some((a: { kind: string }) => a.kind === "unassigned"));
  assert.equal(s.smartJourney.state, "off");
  assert.equal(s.writeEnabled, false);
  const airport = s.journeys.find((j: { collection: unknown }) => j.collection);
  assert.match(airport.collection.flightNumber, /^ZZ/);
});

await check("drivers get their own jobs only, and no fares, contacts or owner pages", async () => {
  const all = await snapshot(owner.glasses);
  const a = await snapshot(sam.glasses), b = await snapshot(alex.glasses);
  const names = (s: { journeys: { passengerName: string }[] }) => s.journeys.map((j) => j.passengerName);
  assert.ok(names(a).length > 0 && names(a).every((n) => ["Priya Placeholder", "Oisin Specimen"].includes(n)), names(a).join());
  assert.ok(names(b).every((n) => n === "Dana Invented"), names(b).join());
  for (const s of [a, b]) {
    const text = JSON.stringify(s);
    assert.deepEqual([s.money.state, s.alerts.state, s.smartJourney.state], ["off", "off", "off"]);
    for (const j of all.journeys) if (j.fare) assert.ok(!text.includes(j.fare.amount), j.fare.amount);
  }
  for (const s of [all, a, b]) for (const secret of ["07700", "@example.com", "GLASSES-DEMO", "demo-password"]) assert.ok(!JSON.stringify(s).includes(secret), secret);
});

await check("a driver's glasses cannot reach owner controls", async () => {
  assert.equal((await sam.glasses.call("owner/state")).status, 401);
  assert.equal((await sam.glasses.call("owner/approve", { code: "ABCDEFGH", wearer: "owner" })).status, 401);
});

await check("one test room cannot open another", async () => {
  const other = await room();
  const s = (await other.owner.call("owner/state")).data;
  assert.equal(s.devices.length, 0);
  const crossed = new Client();
  crossed.jar.set("__Host-glasses", owner.glasses.jar.get("__Host-glasses")!.replace(main.room, other.room));
  assert.equal((await crossed.call("snapshot")).status, 401);
});

await check("status changes are refused", async () => {
  const j = (await snapshot(sam.glasses)).journeys[0];
  const r = await sam.glasses.call("step", { journeyId: j.id, action: "start_tracking", expectedStatus: j.status, idempotencyKey: "x", confirmed: true });
  assert.equal(r.status, 403);
  assert.equal(r.data.reason, "writes_off");
  await main.owner.call("owner/settings", { readOnly: false });
  assert.equal((await sam.glasses.call("step", {})).data.reason, "writes_off", "the owner's switch cannot unlock it");
  assert.equal((await snapshot(sam.glasses)).writeEnabled, false);
  assert.equal((await snapshot(sam.glasses)).journeys[0].status, j.status);
  await main.owner.call("owner/settings", { readOnly: true });
});

await check("60 refreshes from three pairs do not read the booking store again", async () => {
  await Promise.all([snapshot(owner.glasses), snapshot(sam.glasses)]);
  const before = (await main.owner.call("owner/state")).data.counters;
  const all = await Promise.all(Array.from({ length: 60 }, (_, i) => [owner, sam, alex][i % 3].glasses.call("snapshot")));
  assert.ok(all.every((r) => r.status === 200));
  const after = (await main.owner.call("owner/state")).data.counters;
  assert.equal(after.refreshes - before.refreshes, 60);
  // One extra read is fair only if the two-minute mark happened to pass during the burst.
  assert.ok(after.journeyReads - before.journeyReads <= 1);
  assert.ok(after.journeyReads <= 4, `journey reads ${after.journeyReads}`);
  assert.ok(after.moneyReads <= 1, `money reads ${after.moneyReads}`);
  console.log(`     ${after.refreshes} refreshes, ${after.journeyReads} journey reads, ${after.moneyReads} money read, ${after.storeReads} store reads in all`);
});

await check("privacy switches remove the information at the server", async () => {
  await main.owner.call("owner/settings", { showCustomerDetails: false, showFinancials: false });
  const s = await snapshot(owner.glasses);
  const text = JSON.stringify(s);
  assert.ok(!text.includes("Testerton") && !text.includes("Example Avenue") && !text.includes("£"), "still present");
  assert.equal(s.money.state, "off");
  await main.owner.call("owner/settings", { showCustomerDetails: true, showFinancials: true });
});

await check("removing glasses, dropping a driver and the master switch all work on the next request", async () => {
  const state = (await main.owner.call("owner/state")).data;
  const samId = state.devices.find((d: { wearer: string }) => d.wearer.startsWith("Sam")).id;
  assert.equal((await main.owner.call("owner/remove", { device: samId })).data.ok, true);
  const gone = await sam.glasses.call("snapshot");
  assert.deepEqual([gone.status, gone.data.denied], [401, "revoked"]);
  assert.equal(sam.glasses.jar.has("__Host-glasses"), false, "the cookie is cleared too");
  await main.owner.call("owner/settings", { eligibleDriverKeys: ["sam"] });
  assert.equal((await alex.glasses.call("snapshot")).data.denied, "driver_not_eligible");
  await main.owner.call("owner/settings", { enabled: false });
  assert.equal((await owner.glasses.call("snapshot")).data.denied, "glasses_off");
  await main.owner.call("owner/settings", { enabled: true, eligibleDriverKeys: ["sam", "alex"] });
  assert.equal((await owner.glasses.call("snapshot")).status, 200);
  assert.equal((await alex.glasses.call("snapshot")).status, 200);
});

await check("guessing pairing codes is stopped", async () => {
  const r = await room();
  for (let i = 0; i < 8; i++) assert.match((await r.owner.call("owner/approve", { code: `WRNG${i}${i}${i}${i}`, wearer: "owner" })).data.error, /not valid/);
  assert.match((await r.owner.call("owner/approve", { code: "WRNG9999", wearer: "owner" })).data.error, /Too many/);
  const g = new Client();
  let last = 200;
  for (let i = 0; i < 21; i++) last = (await g.call("pair/start", { room: r.room })).status;
  assert.equal(last, 429);
});

console.log(`${passed} server checks passed against ${BASE}`);
