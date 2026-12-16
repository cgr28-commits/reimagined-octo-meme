/**
 * The Worker's live website check (workers/addresses/src/site-watch.ts). No network.
 * Run: npx tsx scripts/check-site-watch.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkLiveSite, runSiteWatch, SITE_WATCH_STATE_KEY } from "../workers/addresses/src/site-watch";

const GOOD = '<html><head><title>Airport Taxi Belfast, NI &amp; Ireland | My Airport Taxi NI</title><script src="/_next/static/x.js"></script></head></html>';
const README = "<html><head><title>reimagined-octo-meme</title></head><body>npm run dev</body></html>";
const BARE = "<html><head><title>My Airport Taxi NI</title></head><body>no scripts</body></html>";

function kv() {
  const data = new Map<string, string>();
  return {
    data,
    store: {
      async get(key: string, type?: string) {
        const v = data.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
    } as unknown as KVNamespace,
  };
}

let page: { status: number; body: string } | "throw" = { status: 200, body: GOOD };
const fetchImpl = (async (url: string) => {
  assert.match(String(url), /^https:\/\/www\.myairporttaxini\.co\.uk\/\?watchdog=\d+$/);
  if (page === "throw") throw new Error("network");
  return new Response(page.body, { status: page.status });
}) as unknown as typeof fetch;

async function main() {
  // The rules match the GitHub watchdog's.
  page = { status: 200, body: GOOD };
  assert.equal(await checkLiveSite(fetchImpl), null);
  page = { status: 200, body: README };
  assert.match(String(await checkLiveSite(fetchImpl)), /README/);
  page = { status: 200, body: BARE };
  assert.match(String(await checkLiveSite(fetchImpl)), /built website's files are missing/);
  page = { status: 503, body: "" };
  assert.equal(await checkLiveSite(fetchImpl), "HTTP 503");
  page = "throw";
  assert.equal(await checkLiveSite(fetchImpl), "the website did not answer");

  const { store, data } = kv();
  const told: string[] = [];
  const emails: string[] = [];
  const deps = { fetchImpl, notify: async (t: string) => void told.push(t), email: async (s: string) => void emails.push(s) };
  const env = { TRACKING_STORE: store } as never;
  const at = (hhmm: string) => new Date(`2026-12-16T${hhmm}:00Z`);

  // Routine: only on 15-minute marks while all is well.
  page = { status: 200, body: GOOD };
  assert.equal((await runSiteWatch(env, at("10:05"), deps)).outcome, "skipped");
  assert.equal((await runSiteWatch(env, at("10:15"), deps)).outcome, "ok");

  // A failure is suspected first, rechecked 5 minutes later, then alerted once.
  page = { status: 200, body: README };
  assert.equal((await runSiteWatch(env, at("10:30"), deps)).outcome, "suspected");
  assert.deepEqual([told.length, emails.length], [0, 0], "one failed check alone tells nobody");
  assert.equal((await runSiteWatch(env, at("10:35"), deps)).outcome, "alerted");
  assert.deepEqual([told, emails.length], [["Website problem"], 1]);
  // Still down: checked every 5 minutes, no repeat alert within the hour.
  for (const t of ["10:40", "10:45", "11:30"]) assert.equal((await runSiteWatch(env, at(t), deps)).outcome, "still_down");
  assert.equal((await runSiteWatch(env, at("11:35"), deps)).outcome, "reminded");
  assert.deepEqual([told.length, emails.length], [2, 2], "a reminder an hour later");
  // Back up: one message.
  page = { status: 200, body: GOOD };
  assert.equal((await runSiteWatch(env, at("11:40"), deps)).outcome, "recovered");
  assert.equal(told.at(-1), "Website is back up");
  assert.equal((await runSiteWatch(env, at("11:50"), deps)).outcome, "skipped", "back to every 15 minutes");
  assert.equal((await runSiteWatch(env, at("12:00"), deps)).outcome, "ok");
  assert.deepEqual([told.length, emails.length], [3, 3]);

  // A single blip that clears by the recheck alerts nobody.
  page = "throw";
  assert.equal((await runSiteWatch(env, at("12:15"), deps)).outcome, "suspected");
  page = { status: 200, body: GOOD };
  assert.equal((await runSiteWatch(env, at("12:20"), deps)).outcome, "ok");
  assert.deepEqual([told.length, emails.length], [3, 3], "a blip is not an alarm");
  assert.ok(data.has(SITE_WATCH_STATE_KEY));

  // Never throws, and does nothing without storage. A failing alert does not stop the check.
  assert.equal((await runSiteWatch({} as never, at("12:30"), deps)).outcome, "skipped");
  const broken = { fetchImpl, notify: async () => { throw new Error("push down"); }, email: async () => { throw new Error("mail down"); } };
  const k2 = kv();
  page = { status: 500, body: "" };
  await runSiteWatch({ TRACKING_STORE: k2.store } as never, at("13:00"), broken);
  assert.equal((await runSiteWatch({ TRACKING_STORE: k2.store } as never, at("13:05"), broken)).outcome, "alert_failed", "both channels failing is not reported as alerted");

  // Review of ac6232e: an alert only counts once a channel reports delivery; undelivered channels are retried
  // at the next run, and a channel that worked is not repeated.
  {
    const k = kv();
    const e = { TRACKING_STORE: k.store } as never;
    let pushOk = false;
    let mailOk = false;
    const pushes: string[] = [];
    const mails: string[] = [];
    const flaky = {
      fetchImpl,
      notify: async (t: string) => {
        if (!pushOk) throw new Error("push down");
        pushes.push(t);
        return { sent: 1, removed: 0 };
      },
      email: async (s: string) => {
        if (!mailOk) return { sent: false, error: "mail down" };
        mails.push(s);
        return { sent: true };
      },
    };
    page = { status: 500, body: "" };
    assert.equal((await runSiteWatch(e, at("14:00"), flaky)).outcome, "suspected");
    // Both channels fail: not reported as alerted, and retried on every run.
    const r1 = await runSiteWatch(e, at("14:05"), flaky);
    assert.equal(r1.outcome, "alert_failed");
    assert.deepEqual(r1.delivered, { push: false, email: false });
    assert.equal((await runSiteWatch(e, at("14:10"), flaky)).outcome, "alert_failed", "still retrying, not silenced for an hour");
    // Email recovers: sent once. Push still down: still retried.
    mailOk = true;
    const r2 = await runSiteWatch(e, at("14:15"), flaky);
    assert.equal(r2.outcome, "alert_retried");
    assert.deepEqual(r2.delivered, { push: false, email: true });
    assert.equal(mails.length, 1);
    // Push recovers: sent once; email not repeated.
    pushOk = true;
    const r3 = await runSiteWatch(e, at("14:20"), flaky);
    assert.deepEqual(r3.delivered, { push: true, email: false });
    assert.deepEqual([pushes.length, mails.length], [1, 1], "each channel delivered exactly once");
    assert.equal((await runSiteWatch(e, at("14:25"), flaky)).outcome, "still_down", "nothing left to send");
    // The hourly reminder counts from when the alert became due (14:05).
    assert.equal((await runSiteWatch(e, at("15:05"), flaky)).outcome, "reminded");
    assert.deepEqual([pushes.length, mails.length], [2, 2]);
    // A push "sent" to no device is not a delivery.
    const k3 = kv();
    const noDevices = { fetchImpl, notify: async () => ({ sent: 0, removed: 0 }), email: async () => ({ sent: false }) };
    await runSiteWatch({ TRACKING_STORE: k3.store } as never, at("16:00"), noDevices);
    assert.equal((await runSiteWatch({ TRACKING_STORE: k3.store } as never, at("16:05"), noDevices)).outcome, "alert_failed");
    page = { status: 200, body: GOOD };
  }

  // Wiring: the 5-minute cron runs it; it never redeploys or calls GitHub.
  const index = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(index, /if \(!cron \|\| cron === "\*\/5 \* \* \* \*"\) \{\s*\/\/ Live website check[^\n]*\n\s*ctx\.waitUntil\(runSiteWatch\(env as never, new Date\(event\.scheduledTime\)\)/);
  const src = readFileSync("workers/addresses/src/site-watch.ts", "utf8");
  assert.ok(!/api\.github\.com|workflow|dispatch/i.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace(/"[^"]*"/g, "")), "reads and alerts only");
  console.log("check-site-watch: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
