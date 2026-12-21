/**
 * The owner's own journeys can never lose a change (owner decision, 18 Dec 2026).
 *
 * Before: one KV document, read, changed and written back. KV serves each Cloudflare location from its own
 * cache for up to a minute, so two quick changes answered at two locations lost the first one without an
 * error, and its reservation was then released. Now each change is applied to the newest copy in the
 * reservation ledger (a Durable Object: one writer), and every ledger sync carries the journeys' version.
 *
 * Fictional journeys only; no network. The REAL handler, wiring and ledger class run against in-process
 * stand-ins: one Durable Object, and KV read through per-location caches that keep a value for 60 s, as
 * Cloudflare documents.
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { handleOwnerSmartJourney, SJ_JOURNEYS_KEY } from "../workers/addresses/src/smart-journey-handlers";
import { manualJourneysNow } from "../workers/addresses/src/reservations-activation-handlers";
import { syncManualJourneys } from "../workers/addresses/src/booking-reservations-wiring";
import { decideManualSync, emptyLedger } from "../shared/booking-reservations";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${passed}. ${name}`);
};

function fakeNamespace(opts: { down?: () => boolean } = {}) {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        // A little delay so simultaneous requests really interleave.
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        if (opts.down?.()) return new Response("unavailable", { status: 503 });
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, storage };
}

/** One KV store; each "location" reads through its own cache that keeps a value for 60 s. */
function kvWithLocations() {
  const backing = new Map<string, string>();
  let clock = 0;
  const location = () => {
    const cache = new Map<string, { v: string | null; at: number }>();
    return {
      async get(key: string, type?: string) {
        const c = cache.get(key);
        let v: string | null;
        if (c && clock - c.at < 60_000) v = c.v;
        else {
          v = backing.get(key) ?? null;
          cache.set(key, { v, at: clock });
        }
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        backing.set(key, value);
        cache.set(key, { v: value, at: clock });
      },
      async delete(key: string) {
        backing.delete(key);
        cache.set(key, { v: null, at: clock });
      },
      async list(o?: { prefix?: string }) {
        return { keys: [...backing.keys()].filter((k) => !o?.prefix || k.startsWith(o.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
      },
    } as unknown as KVNamespace;
  };
  return { backing, location, tick: (ms: number) => (clock += ms) };
}

const KEY = "owner-test-key";
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + n * 86_400_000));
const roads: SjRouteProvider = async (a, b) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: Math.round((miles / 50) * 60) + 3, source: "road" };
};
const GLEN = { label: "Glengormley, Newtownabbey", lat: 54.6825, lng: -5.9522 };
const DUB = { label: "Dublin Airport", lat: 53.4264, lng: -6.2499 };
const job = (label: string, d: number, time: string) => ({ kind: "external_booking", label, externalSource: "ots", date: day(d), time, from: GLEN, to: DUB, confirmed: true });

function setUp(opts: { down?: () => boolean; withLedger?: boolean } = {}) {
  const ledger = fakeNamespace(opts);
  const kv = kvWithLocations();
  const at = () => ({ TRACKING_STORE: kv.location(), OWNER_ACCESS_KEY: KEY, ...(opts.withLedger === false ? {} : { BOOKING_RESERVATIONS: ledger.ns }), BOOKING_RESERVATIONS_MODE: "enforce" });
  const call = (env: unknown, method: string, path: string, body?: unknown) =>
    handleOwnerSmartJourney(
      new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": KEY }, body: body === undefined ? undefined : JSON.stringify(body) }),
      env as never,
      { routes: roads, now: () => new Date() },
    );
  const claims = async () =>
    (await reservationLedger(ledger.ns).list(Date.now() - 86_400_000, Date.now() + 70 * 86_400_000)).reservations.filter((r) => r.stage === "confirmed" && String(r.idempotencyKey).startsWith("manual:"));
  return { ledger, kv, at, call, claims };
}

async function main() {
  // ── 1. The case that lost a job: two quick changes answered at two locations ──────────────────
  {
    const { kv, at, call, claims } = setUp();
    const A = at();
    const B = at();
    await call(A, "POST", "/owner/smart-journey/settings", { activated: true });
    kv.tick(120_000);
    assert.equal(((await call(B, "GET", "/owner/smart-journey/journeys")).body as { journeys: unknown[] }).journeys.length, 0, "the diary is opened at location B");
    kv.tick(5_000);
    assert.equal((await call(A, "POST", "/owner/smart-journey/journeys", job("Job one", 10, "07:00"))).status, 201, "job one added at location A");
    kv.tick(20_000);
    assert.equal((await call(B, "POST", "/owner/smart-journey/journeys", job("Job two", 12, "09:00"))).status, 201, "job two added at location B, whose KV copy is still the old one");
    const listedB = ((await call(B, "GET", "/owner/smart-journey/journeys")).body as { journeys: Array<{ label: string }> }).journeys.map((j) => j.label).sort();
    assert.deepEqual(listedB, ["Job one", "Job two"], "both jobs kept, and seen at once even at the location with the old copy");
    assert.equal((await claims()).length, 2, "both jobs protected in the ledger");
    const copy = JSON.parse(kv.backing.get(SJ_JOURNEYS_KEY)!) as { items: unknown[] };
    assert.equal(copy.items.length, 2, "the KV copy (for read-only reports) follows");
    ok("the case that lost a job: two quick changes answered at two Cloudflare locations (one with a minute-old copy) both keep their job, both are protected, and the diary shows both everywhere at once");
  }

  // ── 2. Simultaneous changes from different devices and locations ─────────────────────────────
  {
    const { at, call, claims } = setUp();
    const locations = [at(), at(), at(), at()];
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => call(locations[i % 4], "POST", "/owner/smart-journey/journeys", job(`Job ${i + 1}`, 3 + i, "07:00"))));
    assert.deepEqual(results.map((r) => r.status), Array(20).fill(201), "every change is saved");
    const versions = results.map((r) => (r.body as { version: number }).version).sort((a, b) => a - b);
    assert.deepEqual(versions, Array.from({ length: 20 }, (_, i) => i + 1), "applied one after another, each to the newest copy");
    const listed = ((await call(locations[2], "GET", "/owner/smart-journey/journeys")).body as { journeys: unknown[]; version: number });
    assert.equal(listed.journeys.length, 20);
    assert.equal(listed.version, 20);
    assert.equal((await claims()).length, 20, "all 20 protected: no sync undid another");
    // Edits to different journeys and a delete, all at once.
    const all = (listed.journeys as Array<{ id: string; label: string; updatedAt: string }>);
    const edits = await Promise.all([
      call(locations[0], "PUT", "/owner/smart-journey/journeys", { id: all[0].id, journey: { ...job("Job 1 moved", 3, "10:00"), updatedAt: all[0].updatedAt } }),
      call(locations[1], "PUT", "/owner/smart-journey/journeys", { id: all[1].id, journey: { ...job("Job 2 moved", 4, "11:00"), updatedAt: all[1].updatedAt } }),
      call(locations[2], "DELETE", `/owner/smart-journey/journeys?id=${all[2].id}`),
      call(locations[3], "POST", "/owner/smart-journey/journeys", job("Job 21", 30, "07:00")),
    ]);
    assert.deepEqual(edits.map((r) => r.status), [200, 200, 200, 201]);
    const after = ((await call(locations[3], "GET", "/owner/smart-journey/journeys")).body as { journeys: Array<{ label: string; time: string }> }).journeys;
    assert.equal(after.length, 20);
    assert.ok(after.some((j) => j.label === "Job 1 moved" && j.time === "10:00") && after.some((j) => j.label === "Job 2 moved") && after.some((j) => j.label === "Job 21"));
    assert.ok(!after.some((j) => j.label === all[2].label), "the deleted one is gone");
    const c = await claims();
    assert.equal(c.length, 20, "protection matches the journeys exactly");
    ok("simultaneous changes: 20 jobs added at once from four locations are all saved (versions 1–20) and all protected; then two edits, a delete and an add at the same moment all apply, with protection matching exactly");
  }

  // ── 3. The same journey changed on two devices: never silently overwritten ────────────────────
  {
    const { at, call } = setUp();
    const phone = at();
    const laptop = at();
    const made = (await call(phone, "POST", "/owner/smart-journey/journeys", job("School run", 5, "08:00"))).body as { journey: { id: string; updatedAt: string } };
    const seen = made.journey;
    await new Promise((r) => setTimeout(r, 5));
    const first = await call(phone, "PUT", "/owner/smart-journey/journeys", { id: seen.id, journey: { ...job("School run (phone)", 5, "08:15"), updatedAt: seen.updatedAt } });
    assert.equal(first.status, 200);
    const second = await call(laptop, "PUT", "/owner/smart-journey/journeys", { id: seen.id, journey: { ...job("School run (laptop)", 5, "09:00"), updatedAt: seen.updatedAt } });
    assert.equal(second.status, 409, "an edit made from the older view is refused");
    assert.match((second.body as { error: string }).error, /changed on another device/);
    const kept = ((await call(laptop, "GET", "/owner/smart-journey/journeys")).body as { journeys: Array<{ label: string; time: string }> }).journeys;
    assert.deepEqual(kept.map((j) => [j.label, j.time]), [["School run (phone)", "08:15"]], "the phone's change stands");
    // The whole-diary version the dashboard sends is checked against the newest copy too.
    const stale = await call(laptop, "POST", "/owner/smart-journey/journeys", { ...job("Another", 6, "08:00"), ifVersion: 1 });
    assert.equal(stale.status, 409);
    ok("the same journey edited on two devices: the second edit, made from the older view, is refused with a plain message and nothing saved; the first stands; the dashboard's diary version is checked against the newest copy");
  }

  // ── 4. A slow, older sync can never release a newer job's protection ─────────────────────────
  {
    let s = emptyLedger();
    let n = 0;
    const id = () => `id${++n}`;
    const nowMs = Date.now();
    const w = (k: string, h: number) => ({ key: `manual:${k}`, startMs: nowMs + h * 3_600_000, endMs: nowMs + (h + 2) * 3_600_000 });
    const base = { horizonEndMs: nowMs + 60 * 86_400_000, driver: "owner", vehicle: "owner-car" };
    s = decideManualSync(s, { ...base, version: 2, wanted: [w("a", 10), w("b", 20)] }, nowMs, id).state;
    const late = decideManualSync(s, { ...base, version: 1, wanted: [w("a", 10)] }, nowMs, id);
    assert.equal(late.result.skipped, true, "a sync from version 1 arriving after version 2 is ignored");
    assert.equal(late.state.reservations.filter((r) => r.stage === "confirmed").length, 2, "job b keeps its protection");
    const next = decideManualSync(s, { ...base, version: 3, wanted: [w("b", 20)] }, nowMs, id);
    assert.equal(next.result.released, 1, "a newer version releases what was really removed");
    // Through the wiring and the real ledger object: the same.
    const { ledger, at } = setUp();
    const env = at();
    await syncManualJourneys(env as never, [], Date.now(), () => undefined, 5);
    const r = await reservationLedger(ledger.ns).manualSync({ ...base, version: 4, wanted: [] });
    assert.equal(r.skipped, true);
    ok("an older sync can never undo a newer one: a version-1 sync arriving after version 2 is ignored and keeps the newer job protected; a newer version releases what was really removed (pure rule and the real ledger object)");
  }

  // ── 5. First use, the KV copy, and a ledger that cannot be reached ───────────────────────────
  {
    let down = false;
    const { kv, at, call, claims } = setUp({ down: () => down });
    // The journeys as they were in KV before this change: they are taken over on first use.
    kv.backing.set(SJ_JOURNEYS_KEY, JSON.stringify({ version: 7, items: [{ id: "old1", kind: "external_booking", label: "Existing job", externalSource: "ots", date: day(8), time: "07:00", from: GLEN, to: DUB, confirmed: true, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }] }));
    const env = at();
    const first = (await call(env, "GET", "/owner/smart-journey/journeys")).body as { version: number; journeys: Array<{ label: string }> };
    assert.deepEqual([first.version, first.journeys.map((j) => j.label)], [7, ["Existing job"]], "existing journeys carried over unchanged");
    assert.equal((await call(env, "POST", "/owner/smart-journey/journeys", job("New job", 9, "07:00"))).status, 201);
    assert.equal(JSON.parse(kv.backing.get(SJ_JOURNEYS_KEY)!).version, 8);
    const sync = await manualJourneysNow(env as never, new Date());
    assert.equal(sync?.version, 8);
    assert.equal((await claims()).length, 2);
    // The ledger cannot be reached: a change is refused and nothing is written anywhere.
    down = true;
    const before = kv.backing.get(SJ_JOURNEYS_KEY);
    const refused = await call(env, "POST", "/owner/smart-journey/journeys", job("While down", 11, "07:00"));
    assert.equal(refused.status, 503, "not saved, and the owner is told");
    assert.match((refused.body as { error: string }).error, /could not be confirmed/);
    assert.equal(kv.backing.get(SJ_JOURNEYS_KEY), before, "the copy is not changed on its own");
    assert.equal(((await call(env, "GET", "/owner/smart-journey/journeys")).body as { journeys: unknown[] }).journeys.length, 2, "reading still works from the copy");
    assert.equal(await manualJourneysNow(env as never, new Date()), null, "no sync is made from the copy");
    down = false;
    assert.equal(((await call(env, "GET", "/owner/smart-journey/journeys")).body as { journeys: unknown[] }).journeys.length, 2, "nothing was lost or half-saved");
    // A ledger that never answers holds no reader up: the copy is read after a short wait.
    const hung = { ...env, BOOKING_RESERVATIONS: { idFromName: (n: string) => n, get: () => ({ fetch: () => new Promise(() => undefined) }) } };
    const t0 = Date.now();
    const read = (await call(hung, "GET", "/owner/smart-journey/journeys")).body as { journeys: unknown[] };
    assert.equal(read.journeys.length, 2);
    assert.ok(Date.now() - t0 < 4000, "answered from the copy within the time limit");
    const t1 = Date.now();
    const notConfirmed = await call(hung, "POST", "/owner/smart-journey/journeys", job("While hung", 12, "07:00"));
    assert.equal(notConfirmed.status, 503, "a change the ledger does not confirm is reported as not confirmed");
    assert.match((notConfirmed.body as { error: string }).error, /could not be confirmed/);
    assert.ok(Date.now() - t1 < 12_000, "within the time limits (read 2.5 s + change 8 s)");
    ok("first use takes over the existing journeys and version from KV; the KV copy follows each change; with the ledger unreachable a change is refused (503) and nothing is written, reading falls back to the copy, and no sync is made from it; a ledger that never answers holds no reader up (copy after 2.5 s) and a change it does not confirm within 8 s is reported as not confirmed");
  }

  // ── 6. A journey saved but its ledger sync failed: retried automatically before the next checkout ──
  {
    const { ledger, kv, at, call, claims } = setUp();
    let failSync = false;
    const flaky = {
      idFromName: (n: string) => ledger.ns.idFromName(n),
      get: (id: unknown) => {
        const stub = ledger.ns.get(id as never);
        return {
          fetch: async (url: string, init: RequestInit) => {
            if (failSync && JSON.parse(String(init.body ?? "{}")).op === "manual_sync") return new Response("unavailable", { status: 503 });
            return stub.fetch(url, init);
          },
        };
      },
    };
    const env = { ...at(), BOOKING_RESERVATIONS: flaky };
    failSync = true;
    assert.equal((await call(env, "POST", "/owner/smart-journey/journeys", job("Saved, sync failed", 9, "07:00"))).status, 201, "the journey itself is saved");
    assert.equal((await claims()).length, 0, "its protection could not be recorded");
    assert.ok(kv.backing.has("reservations:manual-sync-retry"), "and a retry is marked");
    failSync = false;
    const { reconcilePending } = await import("../workers/addresses/src/booking-reservations-wiring");
    assert.equal(await reconcilePending(env as never, Date.now(), () => undefined), true, "the pass before the next checkout retries it");
    assert.equal((await claims()).length, 1, "the journey is now protected");
    assert.ok(!kv.backing.has("reservations:manual-sync-retry"), "the retry mark is cleared");
    ok("a journey saved while its ledger sync failed is marked, and the pass that runs before every checkout retries the sync from the ledger's journeys and version, protecting it");
  }

  // ── 7. A change the ledger saved but did not confirm in time (independent review, 19 Dec 2026) ─────────
  // The owner is told it couldn't be confirmed; it landed anyway. It must still be protected, and while its
  // protection can't be re-synced an enforced checkout is refused.
  {
    const { ledger, kv, at, call, claims } = setUp();
    let mode: "lostAnswer" | "unreachable" | "ok" = "lostAnswer";
    const flaky = {
      idFromName: (n: string) => ledger.ns.idFromName(n),
      get: (id: unknown) => {
        const stub = ledger.ns.get(id as never);
        return {
          fetch: async (url: string, init: RequestInit) => {
            const op = JSON.parse(String(init.body ?? "{}")).op;
            if (mode === "unreachable" && (op === "journeys_get" || op === "manual_sync" || op === "list")) return new Response("unavailable", { status: 503 });
            const res = await stub.fetch(url, init);
            // The change is applied by the ledger, but its answer never arrives.
            if (mode === "lostAnswer" && op === "journeys_change") return new Response("unavailable", { status: 503 });
            return res;
          },
        };
      },
    };
    const env = { ...at(), BOOKING_RESERVATIONS: flaky, BOOKING_RESERVATIONS_MODE: "enforce" };
    const r = await call(env, "POST", "/owner/smart-journey/journeys", job("Landed, not confirmed", 9, "07:00"));
    assert.equal(r.status, 503, "the owner is told it could not be confirmed");
    assert.equal((await call({ ...at(), BOOKING_RESERVATIONS: ledger.ns }, "GET", "/owner/smart-journey/journeys")).body.journeys.length, 1, "but it was saved");
    assert.equal((await claims()).length, 0, "and it is not protected yet");
    assert.ok(kv.backing.has("reservations:manual-sync-retry"), "so a re-sync is marked");
    const { reconcilePending } = await import("../workers/addresses/src/booking-reservations-wiring");
    mode = "unreachable";
    assert.equal(await reconcilePending(env as never, Date.now(), () => undefined), false, "while it can't be re-synced, enforced checkouts are refused");
    mode = "ok";
    assert.equal(await reconcilePending(env as never, Date.now(), () => undefined), true);
    assert.equal((await claims()).length, 1, "the journey is protected");
    assert.ok(!kv.backing.has("reservations:manual-sync-retry"), "the mark is cleared");
    ok("a change the ledger saved without confirming in time is marked for a re-sync; until it is protected, enforced checkouts are refused; then it is protected");
  }

  // ── 8. A re-sync that keeps failing alerts Colin once and narrows to his journeys' own times (20 Dec 2026) ──
  // Before: every payment was refused for up to 14 days with no alert. Now: refused while the failure is new; once
  // stuck (3 failures over 15 minutes) and only if the ledger can still be READ, the journeys the LEDGER holds stay
  // refused (never the copy, which can miss a change whose answer was lost); a full outage stays refused.
  {
    const { ledger, kv, at, call } = setUp();
    let mode: "lostAnswer" | "syncFails" | "down" | "ok" = "lostAnswer";
    const flaky = {
      idFromName: (n: string) => ledger.ns.idFromName(n),
      get: (id: unknown) => {
        const stub = ledger.ns.get(id as never);
        return {
          fetch: async (url: string, init: RequestInit) => {
            const op = JSON.parse(String(init.body ?? "{}")).op;
            if (mode === "down" && (op === "journeys_get" || op === "manual_sync")) return new Response("unavailable", { status: 503 });
            if (mode === "syncFails" && op === "manual_sync") return new Response("unavailable", { status: 503 });
            const res = await stub.fetch(url, init);
            if (mode === "lostAnswer" && op === "journeys_change") return new Response("unavailable", { status: 503 });
            return res;
          },
        };
      },
    };
    const env = { ...at(), BOOKING_RESERVATIONS: flaky, BOOKING_RESERVATIONS_MODE: "enforce" };
    // The journey reaches the ledger but its answer is lost: the copy doesn't have it.
    assert.equal((await call(env, "POST", "/owner/smart-journey/journeys", job("School run", 9, "08:00"))).status, 503);
    const W = await import("../workers/addresses/src/booking-reservations-wiring");
    const note = () => JSON.parse(String(kv.backing.get("reservations:manual-sync-retry"))) as { since: string; failures: number; alertedAt?: string };
    const alerts: string[][] = [];
    W.setAlertHookForTests((lines) => alerts.push(lines));
    try {
      mode = "syncFails";
      const t0 = Date.now();
      // One failure, however long ago it started, is not "stuck" (3 failures are needed).
      const first = await W.recoverPending(env as never, t0 + 60 * 60_000, () => undefined, { alert: true });
      assert.equal(first.done, false, "a new failure refuses every payment, as before");
      const since = note().since;
      await W.markManualSyncRetry(env.TRACKING_STORE as never);
      assert.equal(note().since, since, "marking again keeps the first failure's time");
      assert.equal(note().failures, 1, "and its count");
      assert.equal((await W.recoverPending(env as never, t0 + 61 * 60_000, () => undefined, { alert: true })).done, false);
      assert.equal(alerts.length, 0, "no alert yet");
      const stuck = await W.recoverPending(env as never, t0 + 62 * 60_000, () => undefined, { alert: true });
      assert.equal(stuck.done, true, "once stuck, other times can be booked again");
      const mine = stuck.holds.filter((h) => h.ref.startsWith("manual:"));
      assert.equal(mine.length, 1, "the journey the ledger holds stays refused, although the copy never had it");
      assert.equal(alerts.length, 1, "Colin is alerted once (scheduled pass)");
      assert.ok(alerts[0].join(" ").length <= 140, "the alert fits a phone notification");
      assert.equal((await W.recoverPending(env as never, t0 + 70 * 60_000, () => undefined, { alert: true })).done, true);
      assert.equal(alerts.length, 1, "and not again");
      // A full outage (the ledger can't even be read) stays refused, stuck or not.
      mode = "down";
      assert.equal((await W.recoverPending(env as never, t0 + 80 * 60_000, () => undefined)).done, false, "a full outage refuses everything");
      // Checkouts never send the alert themselves (only the scheduled pass does).
      kv.backing.set("reservations:manual-sync-retry", JSON.stringify({ since: new Date(t0).toISOString(), failures: 5 }));
      mode = "syncFails";
      const fresh = { ...at(), BOOKING_RESERVATIONS: flaky, BOOKING_RESERVATIONS_MODE: "enforce" }; // a location without the cached note
      await W.recoverPending(fresh as never, t0 + 90 * 60_000, () => undefined);
      assert.equal(alerts.length, 1, "a checkout's recovery pass sends no alert");
      // Recovered: nothing extra held, mark cleared.
      mode = "ok";
      const done = await W.recoverPending(env as never, t0 + 95 * 60_000, () => undefined);
      assert.equal(done.done, true);
      assert.equal(done.holds.filter((h) => h.ref.startsWith("manual:")).length, 0, "once the re-sync succeeds, nothing extra is held");
      assert.ok(!kv.backing.has("reservations:manual-sync-retry"), "and the mark is cleared");
    } finally {
      W.setAlertHookForTests(undefined);
    }
    ok("a re-sync that keeps failing refuses payments while new; once stuck, if the ledger can be read, only the journeys the ledger holds stay refused (even one the copy missed) and Colin is alerted once by the scheduled pass; a full outage stays refused; cleared on success");
  }

  // ── 9. A ledger that has never held the journeys is not seeded from a copy that couldn't be read (review of #1284) ──
  {
    const { kv, at, call } = setUp();
    kv.backing.set(SJ_JOURNEYS_KEY, JSON.stringify({ version: 4, items: [{ id: "keep1", kind: "external_booking", label: "Seed job", externalSource: "ots", date: day(8), time: "07:00", from: GLEN, to: DUB, confirmed: true, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }] }));
    const base = at();
    let failing = true;
    const flakyStore = new Proxy(base.TRACKING_STORE as object, {
      get(t, k) {
        const v = (t as Record<string | symbol, unknown>)[k];
        if (k === "get") return async (...a: unknown[]) => { if (failing) throw new Error("KV read failed"); return (v as (...x: unknown[]) => unknown).apply(t, a); };
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const env = { ...base, TRACKING_STORE: flakyStore };
    const W = await import("../workers/addresses/src/booking-reservations-wiring");
    const blind = await W.readManualJourneys(env as never);
    assert.equal(blind.fromLedger, false, "a failed copy read does not seed the ledger");
    const write = await W.changeManualJourneys(env as never, { action: "add", journey: { ...job("While unreadable", 9, "07:00"), id: "unread1", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z" } } as never);
    assert.equal(write, null, "a change while the copy is unreadable is not saved over an empty seed");
    failing = false;
    const seen = await W.readManualJourneys(env as never);
    assert.deepEqual([seen.fromLedger, seen.version, seen.items.map((j) => (j as { label: string }).label)], [true, 4, ["Seed job"]], "once the copy reads, the ledger is seeded with the real journeys");
    assert.equal(((await call(env, "GET", "/owner/smart-journey/journeys")).body as { journeys: unknown[] }).journeys.length, 1);
    ok("a ledger that has never held the journeys is never seeded from a copy that failed to read; it seeds from the real copy once it reads");
  }

  console.log(`\nAll ${passed} owner-journey checks passed. Fictional journeys only; no network.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
