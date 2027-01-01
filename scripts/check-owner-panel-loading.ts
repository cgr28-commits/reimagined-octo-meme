/**
 * Owner Dashboard → WhatsApp Message Centre: reading and saving the Fare explanation and Picture cards
 * settings when the server is slow, silent or unsure (owner, 29 Dec 2026: "the buttons don't work").
 *
 *   npm run test:safe -- scripts/check-owner-panel-loading.ts
 *
 * What must hold:
 *   - the switches unlock only on settings the server actually stated (never on a reply that can't be read);
 *   - a read is asked again by itself, each request has a time limit and so does the whole read;
 *   - a save is sent once, whatever happens, and only when the page is showing what the server holds;
 *   - "Saved" is said only when the server's reply shows it, or reading the saved settings back does;
 *   - after any unclear outcome the saved settings are read back before another save is possible, and
 *     where they can't be read the panel stays locked.
 *
 * No outside request: fetch is a stand-in for the Worker, and the clock is the check's own, so the real
 * 8- and 20-second limits are exercised without waiting for them. The address these panels ask, as
 * published, is checked by scripts/check-owner-panel-published-paths.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  OWNER_PANEL_CHANGED_ELSEWHERE,
  OWNER_PANEL_KEY_REFUSED,
  OWNER_PANEL_READ_LIMIT_MS,
  OWNER_PANEL_REQUEST_LIMIT_MS,
  OWNER_PANEL_RETRY_DELAYS_MS,
  OWNER_PANEL_SAVE_LIMIT_MS,
  OWNER_PANEL_SAVE_NOT_SHOWN,
  OWNER_PANEL_SAVE_UNKNOWN,
  OWNER_PANEL_SAVED_ON_CHECK,
  OWNER_PANEL_UNREACHABLE,
  ownerPanelHeaders,
  ownerPanelReadingIsBehind,
  ownerPanelReadProblem,
  ownerPanelUrl,
  readOwnerPanel,
  sendOwnerPanelSave,
  type OwnerPanelSave,
} from "../src/lib/owner-panel-fetch";
import { fetchBelfastDublinOffer, sameBelfastDublinOfferChoices, saveBelfastDublinOffer, type BelfastDublinOfferChoices } from "../src/lib/belfast-dublin-offer-api";
import { fetchPriceOffer, samePriceOfferChoices, savePriceOffer, type PriceOfferChoices } from "../src/lib/price-offer-api";
import { fetchFareExplanation, sameFareExplanationChoices, saveFareExplanation, type FareExplanationChoices } from "../src/lib/fare-explanation-api";
import { fetchPictureCards, samePictureCardChoices, savePictureCards, type PictureCardChoices } from "../src/lib/whatsapp-picture-cards-api";
import { PICTURE_CARD_KINDS } from "../shared/whatsapp-picture-cards";

const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const KEY = "test-owner-key";

// ---------------------------------------------------------------------------------------------------
// The check's own clock.
// ---------------------------------------------------------------------------------------------------
const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
let time = 1_000_000;
let timerId = 0;
const timers = new Map<number, { at: number; run: () => void }>();
globalThis.setTimeout = ((run: () => void, ms = 0) => {
  timerId += 1;
  timers.set(timerId, { at: time + ms, run });
  return timerId;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout;
Date.now = () => time;

/** Runs work to its end, moving the clock on whenever everything is waiting for it. */
async function run<T>(work: () => Promise<T>): Promise<{ value: T; took: number }> {
  const started = time;
  const state: { done?: { value: T } | { error: unknown } } = {};
  work().then(
    (value) => (state.done = { value }),
    (error) => (state.done = { error }),
  );
  for (let turns = 0; !state.done; turns += 1) {
    assert.ok(turns < 5000, "the work never finished");
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (state.done) break;
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
    assert.ok(next, "the work is waiting for something that will never happen");
    timers.delete(next[0]);
    time = Math.max(time, next[1].at);
    next[1].run();
  }
  const done = state.done as { value: T } | { error: unknown };
  if ("error" in done) throw done.error;
  return { value: done.value, took: time - started };
}

// ---------------------------------------------------------------------------------------------------
// A stand-in Worker for one panel.
// ---------------------------------------------------------------------------------------------------
/** The stand-in stamps every stored save with this. EARLIER and EARLIEST are before it. */
const EARLIEST = "2026-12-29T23:00:00.000Z";
const EARLIER = "2026-12-29T23:30:00.000Z";
const STORED = "2026-12-30T00:00:00.000Z";

/** How one request is answered. A number is that status with the Worker's usual error body. */
type Answer = "ok" | "no reply" | "hangs" | number | { status?: number; body: unknown; raw?: string } | { after: number };

function standIn<S extends object>(route: string, start: S, extra: Record<string, unknown> = {}) {
  const address = `${WORKER}/owner/whatsapp-centre/${route}`;
  const server = {
    saved: { ...start, updatedAt: null as string | null },
    calls: [] as string[],
    cancelled: 0,
    /** Answers for the coming reads, in order. Once used up, reads are answered properly. */
    reads: [] as Answer[],
    /** How the next save is answered, and whether the server stores it first. */
    save: { stores: true, answer: "ok" as Answer },
    get posts() {
      return server.calls.filter((c) => c === "POST").length;
    },
    get gets() {
      return server.calls.filter((c) => c === "GET").length;
    },
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const answerWith = (answer: Answer, proper: () => Response, signal: AbortSignal | null | undefined): Promise<Response> => {
    if (answer === "ok") return Promise.resolve(proper());
    if (answer === "no reply") return Promise.reject(new TypeError("Load failed"));
    const untilCancelled = (reject: (reason: unknown) => void) =>
      signal?.addEventListener("abort", () => {
        server.cancelled += 1;
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    if (answer === "hangs") return new Promise((_, reject) => untilCancelled(reject));
    if (typeof answer === "number") return Promise.resolve(json({ error: answer === 401 ? "Unauthorized" : `Refused ${answer}` }, answer));
    if ("after" in answer)
      return new Promise((resolve, reject) => {
        untilCancelled(reject);
        setTimeout(() => resolve(proper()), answer.after);
      });
    return Promise.resolve(answer.raw !== undefined ? new Response(answer.raw, { status: answer.status ?? 200 }) : json(answer.body, answer.status ?? 200));
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // The address is exact: nothing relative, nothing doubled, the owner key in its header only.
    assert.equal(String(input), address);
    assert.equal(new Headers(init?.headers).get("X-Owner-Key"), KEY);
    const method = init?.method ?? "GET";
    server.calls.push(method);
    if (method === "GET") {
      return answerWith(server.reads.shift() ?? "ok", () => json({ settings: server.saved, ownerReady: true, audit: [], ...extra }), init?.signal);
    }
    assert.equal(method, "POST");
    const sent = (JSON.parse(String(init?.body)) as { settings: S }).settings;
    const { stores, answer } = server.save;
    server.save = { stores: true, answer: "ok" };
    const before = server.saved;
    if (stores) server.saved = { ...sent, updatedAt: STORED };
    return answerWith(answer, () => json({ ok: true, settings: stores ? server.saved : before, change: "Changed" }), init?.signal);
  }) as typeof fetch;
  return server;
}

// ---------------------------------------------------------------------------------------------------
// 1. The address, and reading.
// ---------------------------------------------------------------------------------------------------
async function reading() {
  assert.equal(ownerPanelUrl("fare-explanation"), `${WORKER}/owner/whatsapp-centre/fare-explanation`);
  assert.equal(ownerPanelUrl("picture-cards", "preview"), `${WORKER}/owner/whatsapp-centre/picture-cards/preview`);
  assert.equal(new URL(ownerPanelUrl("save-details", "resend")).pathname, "/owner/whatsapp-centre/save-details/resend");

  const read = () => run(() => readOwnerPanel(ownerPanelUrl("x"), ownerPanelHeaders(KEY)));

  // A reply first time: asked once, no waiting.
  let server = standIn("x", {});
  let result = await read();
  assert.deepEqual([result.value.status, server.gets, result.took], [200, 1, 0]);

  // No reply, then briefly unavailable, then a reply: asked again by itself.
  server = standIn("x", {});
  server.reads = ["no reply", 503, "ok"];
  result = await read();
  assert.deepEqual([result.value.status, server.gets, result.took], [200, 3, OWNER_PANEL_RETRY_DELAYS_MS[0] + OWNER_PANEL_RETRY_DELAYS_MS[1]]);

  // Never a reply: it stops after the last retry and says so in plain words, not "Load failed".
  server = standIn("x", {});
  server.reads = ["no reply", "no reply", "no reply", "no reply", "no reply"];
  await assert.rejects(read, { message: OWNER_PANEL_UNREACHABLE });
  assert.equal(server.gets, 1 + OWNER_PANEL_RETRY_DELAYS_MS.length);

  // The server's own refusals stand: not asked again.
  for (const status of [400, 401, 403, 404]) {
    server = standIn("x", {});
    server.reads = [status];
    result = await read();
    assert.deepEqual([result.value.status, server.gets, result.took], [status, 1, 0]);
  }
  assert.equal(ownerPanelReadProblem({ status: 401, payload: null }), OWNER_PANEL_KEY_REFUSED);
  assert.equal(ownerPanelReadProblem({ status: 403, payload: null }), OWNER_PANEL_KEY_REFUSED);

  // Unavailable every time: the server's last answer is what comes back, with its number.
  server = standIn("x", {});
  server.reads = [503, 503, 503, 503];
  result = await read();
  assert.deepEqual([result.value.status, server.gets], [503, 4]);
  assert.match(ownerPanelReadProblem(result.value), /^The server has a problem right now \(503\)\.$/);

  // A request that never answers is cancelled at its own limit, not left to the browser's minute.
  server = standIn("x", {});
  server.reads = ["hangs", "ok"];
  result = await read();
  assert.deepEqual([result.value.status, server.gets, server.cancelled], [200, 2, 1]);
  assert.equal(result.took, OWNER_PANEL_REQUEST_LIMIT_MS + OWNER_PANEL_RETRY_DELAYS_MS[0]);

  // A slow reply inside the limit is simply used.
  server = standIn("x", {});
  server.reads = [{ after: OWNER_PANEL_REQUEST_LIMIT_MS - 1 }];
  result = await read();
  assert.deepEqual([result.value.status, server.gets, server.cancelled, result.took], [200, 1, 0, OWNER_PANEL_REQUEST_LIMIT_MS - 1]);

  // Nothing ever answers: the whole read ends inside its limit, every request cancelled.
  server = standIn("x", {});
  server.reads = ["hangs", "hangs", "hangs", "hangs", "hangs"];
  const started = time;
  await assert.rejects(read, { message: OWNER_PANEL_UNREACHABLE });
  assert.ok(time - started <= OWNER_PANEL_READ_LIMIT_MS, `a read took ${time - started} ms`);
  assert.equal(server.cancelled, server.gets);
  assert.ok(server.gets >= 2 && server.gets <= 1 + OWNER_PANEL_RETRY_DELAYS_MS.length);
  assert.ok(OWNER_PANEL_REQUEST_LIMIT_MS <= 8000 && OWNER_PANEL_READ_LIMIT_MS <= 20000 && OWNER_PANEL_SAVE_LIMIT_MS <= 15000);

  // A save is sent once whatever happens. No reply, or none in time, comes back as "not known" (null).
  for (const answer of ["no reply", "hangs"] as const) {
    server = standIn("x", {});
    server.save = { stores: true, answer };
    const sent = await run(() => sendOwnerPanelSave(ownerPanelUrl("x"), ownerPanelHeaders(KEY), { settings: {} }));
    assert.deepEqual([sent.value, server.posts, server.gets], [null, 1, 0]);
    assert.equal(sent.took, answer === "hangs" ? OWNER_PANEL_SAVE_LIMIT_MS : 0);
    assert.equal(server.cancelled, answer === "hangs" ? 1 : 0);
  }
}

// ---------------------------------------------------------------------------------------------------
// 2. Each panel, through its own functions.
// ---------------------------------------------------------------------------------------------------
type Stamped<S> = S & { updatedAt: string | null };
type Panel<S extends object, R extends { settings: Stamped<S> }> = {
  name: string;
  route: string;
  extra: Record<string, unknown>;
  /** Three different sets of choices. `off` is everything off. */
  off: S;
  wanted: S;
  other: S;
  /** Replies that state no usable settings. */
  unusable: unknown[];
  same: (a: S, b: S) => boolean;
  fetch: (key: string) => Promise<R>;
  save: (key: string, shown: Stamped<S>, choices: S, onChecking?: () => void) => Promise<OwnerPanelSave<R>>;
};

async function panel<S extends object, R extends { settings: Stamped<S> }>(p: Panel<S, R>) {
  const fresh = (saved: S = p.off, at: string | null = null) => {
    const server = standIn(p.route, saved, p.extra);
    server.saved.updatedAt = at;
    return server;
  };
  const holds = (server: ReturnType<typeof fresh>, expected: S) => assert.ok(p.same(server.saved as unknown as S, expected), `${p.name}: the server holds something else`);
  let checking = 0;
  /** A save from a page showing `shown` (stamped `at`), asking for `choices`. */
  const save = (shown: S, choices: S, at: string | null = null) => run(() => p.save(KEY, { ...shown, updatedAt: at }, choices, () => (checking += 1)));
  /** A reading of the saved settings as some part of the store would give it. */
  const readingOf = (settings: S, at: string | null): Answer => ({ body: { settings: { ...settings, updatedAt: at }, ownerReady: true, audit: [], ...p.extra } });

  // --- Reading ---
  let server = fresh(p.wanted);
  let report = (await run(() => p.fetch(KEY))).value;
  assert.ok(p.same(report.settings, p.wanted), p.name);

  // A refused key, a missing route, or a reply that doesn't state the settings: the panel is told, and
  // gets no settings to unlock with. In particular an unreadable reply is never shown as "Off".
  for (const status of [401, 403]) {
    server = fresh(p.wanted);
    server.reads = [status];
    await assert.rejects(run(() => p.fetch(KEY)), { message: OWNER_PANEL_KEY_REFUSED }, p.name);
    assert.equal(server.gets, 1);
  }
  for (const body of p.unusable) {
    server = fresh(p.wanted);
    server.reads = [{ body }];
    await assert.rejects(run(() => p.fetch(KEY)), { message: "The server's reply couldn't be used (200)." }, `${p.name}: ${JSON.stringify(body)}`);
  }
  server = fresh(p.wanted);
  server.reads = [{ body: null, raw: "<html>Bad gateway</html>" }];
  await assert.rejects(run(() => p.fetch(KEY)), { message: "The server's reply couldn't be used (200)." }, p.name);
  // Settings inside an error answer are not settings: only a proper reply unlocks the panel.
  server = fresh(p.wanted);
  server.reads = [1, 2, 3, 4].map(() => ({ status: 503, body: { settings: { ...p.wanted, updatedAt: null }, ownerReady: true, audit: [], ...p.extra } }));
  await assert.rejects(run(() => p.fetch(KEY)), { message: "The server has a problem right now (503)." }, p.name);
  assert.equal(server.gets, 4);
  server = fresh(p.wanted);
  server.reads = [404];
  await assert.rejects(run(() => p.fetch(KEY)), { message: "The server's reply couldn't be used (404)." }, p.name);
  server = fresh(p.wanted);
  server.reads = ["no reply", "no reply", "no reply", "no reply"];
  await assert.rejects(run(() => p.fetch(KEY)), { message: OWNER_PANEL_UNREACHABLE }, p.name);

  // --- Saving: the ordinary case ---
  server = fresh();
  let result = (await save(p.off, p.wanted)).value;
  assert.equal(result.outcome, "saved", p.name);
  assert.equal(result.message, "Saved. Changed");
  assert.ok(result.outcome === "saved" && p.same(result.report.settings, p.wanted) && result.report.settings.updatedAt === STORED);
  assert.deepEqual([server.posts, checking], [1, 0]);
  holds(server, p.wanted);

  // --- The reply is lost after the server stored the change ---
  // Sent once. Not called saved on trust: the saved settings are read back, and they confirm it.
  // The last two: a reply that states other settings, and one that states the right settings without saying the save succeeded.
  const unclear: Answer[] = ["no reply", "hangs", 500, 502, 503, 504, 429, 408, { body: {} }, { body: { ok: true } }, { body: null, raw: "<html>" }, { body: { ok: true, settings: p.other } }, { body: { settings: { ...p.wanted, updatedAt: STORED } } }];
  for (const answer of unclear) {
    server = fresh();
    server.save = { stores: true, answer };
    checking = 0;
    result = (await save(p.off, p.wanted)).value;
    const label = `${p.name}: stored, then ${JSON.stringify(answer)}`;
    assert.equal(result.outcome, "saved", label);
    assert.equal(result.message, OWNER_PANEL_SAVED_ON_CHECK, label);
    assert.ok(result.outcome === "saved" && p.same(result.report.settings, p.wanted), label);
    assert.deepEqual([server.posts, checking], [1, 1], label);
    holds(server, p.wanted);
  }

  // --- The same unclear answers when the server did NOT store it ---
  // Sent once, never called saved, and the page is given what the server holds: the unsent draft is gone.
  for (const answer of ["no reply", "hangs", 500, 503, 429, { body: {} }, { body: { ok: true } }] as Answer[]) {
    server = fresh();
    server.save = { stores: false, answer };
    checking = 0;
    result = (await save(p.off, p.wanted)).value;
    const label = `${p.name}: not stored, then ${JSON.stringify(answer)}`;
    assert.equal(result.outcome, "showing_saved", label);
    assert.equal(result.message, OWNER_PANEL_SAVE_NOT_SHOWN, label);
    assert.ok(result.outcome === "showing_saved" && p.same(result.report.settings, p.off), label);
    assert.deepEqual([server.posts, checking], [1, 1], label);
    holds(server, p.off);
  }
  // A reply that claims success for the old values is not believed either.
  server = fresh();
  server.save = { stores: false, answer: "ok" };
  result = (await save(p.off, p.wanted)).value;
  assert.equal(result.outcome, "showing_saved", p.name);
  assert.equal(server.posts, 1);

  // --- No reply to the save, and the saved settings can't be read either ---
  // Not known. Nothing is claimed, the save is not sent again, and the panel has no settings to unlock with.
  server = fresh();
  server.save = { stores: true, answer: "no reply" };
  server.reads = ["ok", "no reply", "no reply", "no reply", "no reply"];
  result = (await save(p.off, p.wanted)).value;
  assert.deepEqual([result.outcome, result.message, server.posts], ["unknown", OWNER_PANEL_SAVE_UNKNOWN, 1], p.name);
  assert.ok(!("report" in result), p.name);
  // "Check saved settings" is a read. Once it answers, the panel knows.
  report = (await run(() => p.fetch(KEY))).value;
  assert.ok(p.same(report.settings, p.wanted), p.name);
  assert.equal(server.posts, 1);

  // --- The server refuses ---
  // Its answer stands: nothing stored, nothing read back, nothing sent again.
  for (const status of [401, 403]) {
    server = fresh();
    server.save = { stores: false, answer: status };
    checking = 0;
    result = (await save(p.off, p.wanted)).value;
    assert.deepEqual([result.outcome, result.message], ["not_saved", `Not saved. ${OWNER_PANEL_KEY_REFUSED}`], p.name);
    assert.deepEqual([server.posts, server.gets, checking], [1, 1, 0], p.name);
    holds(server, p.off);
  }
  server = fresh();
  server.save = { stores: false, answer: { status: 400, body: { error: "Choose Off, Owner only or On" } } };
  result = (await save(p.off, p.wanted)).value;
  assert.deepEqual([result.outcome, result.message, server.posts, server.gets], ["not_saved", "Not saved: Choose Off, Owner only or On.", 1, 1], p.name);

  // --- A stale page ---
  // The settings were changed elsewhere after this page loaded. Its draft is not sent: sending it would
  // put back the values the page happened to be showing, including a switch someone had turned off.
  server = fresh(p.other);
  result = (await save(p.off, p.wanted)).value;
  assert.deepEqual([result.outcome, result.message, server.posts], ["showing_saved", OWNER_PANEL_CHANGED_ELSEWHERE, 0], p.name);
  assert.ok(result.outcome === "showing_saved" && p.same(result.report.settings, p.other), p.name);
  holds(server, p.other);

  // --- The saved settings can't be read first ---
  // Nothing is sent.
  for (const reads of [["no reply", "no reply", "no reply", "no reply"], ["hangs", "hangs", "hangs", "hangs"], [401], [{ body: {} }]] as Answer[][]) {
    server = fresh();
    server.reads = [...reads];
    result = (await save(p.off, p.wanted)).value;
    assert.equal(result.outcome, "not_saved", p.name);
    assert.match(result.message, /^Not saved\. /, p.name);
    assert.equal(server.posts, 0, p.name);
    holds(server, p.off);
  }

  // --- Confirmed by the reply, but the refresh afterwards fails or is behind ---
  // Still saved: the server said so itself. The page gets the settings from that reply, with their new
  // stamp, and is not handed a reading that contradicts it.
  for (const after of ["no reply", readingOf(p.off, null)] as Answer[]) {
    server = fresh();
    server.reads = ["ok", after, "no reply", "no reply", "no reply"];
    result = (await save(p.off, p.wanted)).value;
    assert.deepEqual([result.outcome, result.message, server.posts], ["saved", "Saved. Changed", 1], p.name);
    assert.ok(result.outcome === "saved" && p.same(result.report.settings, p.wanted) && result.report.settings.updatedAt === STORED, p.name);
    holds(server, p.wanted);
  }

  // --- A reading that is behind ---
  // The Worker's store can take up to a minute to agree with itself. A reading stamped earlier than what
  // this page has already seen is not "changed elsewhere": the page knows better, and the save goes ahead.
  server = fresh(p.wanted, EARLIER);
  server.reads = [readingOf(p.off, EARLIEST)];
  result = (await save(p.wanted, p.other, EARLIER)).value;
  assert.deepEqual([result.outcome, server.posts], ["saved", 1], `${p.name}: a reading that is behind stopped a save`);
  holds(server, p.other);
  // The same reading stamped later than the page's is a real change elsewhere, and stops it.
  server = fresh(p.off, EARLIER);
  result = (await save(p.wanted, p.other, EARLIEST)).value;
  assert.deepEqual([result.outcome, result.message, server.posts], ["showing_saved", OWNER_PANEL_CHANGED_ELSEWHERE, 0], p.name);
  // After an unclear save, a reading that is behind proves nothing either way: not known, so locked.
  server = fresh(p.wanted, EARLIER);
  server.save = { stores: true, answer: "no reply" };
  server.reads = ["ok", readingOf(p.off, EARLIEST)];
  result = (await save(p.wanted, p.other, EARLIER)).value;
  assert.deepEqual([result.outcome, result.message, server.posts], ["unknown", OWNER_PANEL_SAVE_UNKNOWN, 1], `${p.name}: a reading that is behind was shown as what is saved`);
  // A current reading that doesn't show the change is what is saved.
  server = fresh(p.wanted, EARLIER);
  server.save = { stores: false, answer: "no reply" };
  result = (await save(p.wanted, p.other, EARLIER)).value;
  assert.deepEqual([result.outcome, result.message, server.posts], ["showing_saved", OWNER_PANEL_SAVE_NOT_SHOWN, 1], p.name);
  assert.ok(result.outcome === "showing_saved" && p.same(result.report.settings, p.wanted) && result.report.settings.updatedAt === EARLIER, p.name);
}

// ---------------------------------------------------------------------------------------------------
// 3. The panels themselves: locked until settings load, the reason at the top, turning on asks twice.
// ---------------------------------------------------------------------------------------------------
function panels() {
  for (const file of ["OwnerFareExplanation", "OwnerPriceOffer", "OwnerBelfastDublinOffer", "OwnerWhatsAppPictureCards"]) {
    const source = readFileSync(`src/components/${file}.tsx`, "utf8");
    const firstSwitch = source.indexOf('role="radiogroup"');
    // Loading, and the reason for a lock with its button, come before the first switch.
    for (const marker of ["data-panel-loading", "{!report && !reading ? locked(false) : null}"]) {
      const at = source.indexOf(marker);
      assert.ok(at > 0 && at < firstSwitch, `${file}: ${marker}`);
    }
    assert.match(source, /\{unconfirmed \? "Check saved settings" : "Try again"\}/, file);
    // After a save with no reply the same notice is beside the Save button too.
    assert.ok(source.indexOf("{!report && unconfirmed && !reading ? locked(true) : null}") > firstSwitch, file);
    // Every switch and Save are locked while there are no settings or a save is under way.
    const switches = source.match(/disabled=\{!report \|\| busy\}/g) ?? [];
    assert.ok(switches.length >= 1, file);
    assert.equal((source.match(/role="radio"/g) ?? []).length, (source.match(/role="radio"[\s\S]{0,260}?disabled=\{!report \|\| busy\}/g) ?? []).length, `${file}: a switch is not locked`);
    assert.match(source, /disabled=\{!report \|\| busy \|\| !dirty\} onClick=\{\(\) => void save\(\)\}/, file);
    // Turning on for customers still takes a second tap, and it is decided before anything is sent.
    const save = source.slice(source.indexOf("async function save()"), source.indexOf("/** Why the switches are locked"));
    assert.match(save, /&& !confirmOn\) \{\s*setConfirmOn\(true\);\s*return;/, file);
    assert.ok(save.indexOf("setConfirmOn(true)") < save.indexOf("await save"), file);
    assert.match(source, /"Tap again to turn on for customers"/, file);
    // What the panel does with each outcome: locked when unknown, the server's values otherwise.
    assert.match(save, /result\.outcome === "unknown"\) \{\s*setReport\(null\);\s*setUnconfirmed\(\{ sent, seenAt: report\.settings\.updatedAt \}\);/, file);
    assert.match(save, /result\.outcome === "saved" \|\| result\.outcome === "showing_saved"\) \{\s*show(Saved)?\(result\.report\);/, file);
    // "Check saved settings" never unlocks on a reading older than one the page had already seen.
    const load = source.slice(source.indexOf("async function load()"), source.indexOf("useEffect(() => {"));
    const guard = load.indexOf("if (unconfirmed && ownerPanelReadingIsBehind(next.settings.updatedAt, unconfirmed.seenAt)) {");
    assert.ok(guard > 0 && guard < load.search(/\n {6}show(Saved)?\(next\);/), `${file}: the reading is shown before its stamp is checked`);
    assert.match(load.slice(guard), /^.*\n\s*setProblem\(OWNER_PANEL_BEHIND\);\s*return;/, file);
    // The panel asks only through its own functions: no request of its own to go wrong.
    assert.doesNotMatch(source, /\bfetch\(/, file);
  }
  // The three settings modules ask through the shared address, and keep no path of their own.
  for (const file of ["fare-explanation-api", "price-offer-api", "belfast-dublin-offer-api", "whatsapp-picture-cards-api", "whatsapp-centre-api"]) {
    const source = readFileSync(`src/lib/${file}.ts`, "utf8");
    assert.match(source, /ownerPanelUrl\(ROUTE/, file);
    assert.doesNotMatch(source, /resolveWorkerBaseUrl|whatsapp-centre\//, file);
  }
}

async function main() {
  await reading();

  const fareOff: FareExplanationChoices = { whatsapp: "off", email: "off", phone: "off", website: "off", whenAbove: "omit", dublin: "omit", irish: "off" };
  await panel({
    name: "Fare explanation",
    route: "fare-explanation",
    extra: {},
    off: fareOff,
    wanted: { ...fareOff, whatsapp: "owner", dublin: "show" },
    other: { ...fareOff, email: "on" },
    // Nothing, the wrong shape, one switch missing, one switch with a value it can't have.
    unusable: [{}, { settings: null }, { settings: "off" }, { settings: { whatsapp: "on", email: "on", phone: "on", website: "on", whenAbove: "omit" } }, { settings: { whatsapp: "on", email: "on", phone: "on", whenAbove: "omit", dublin: "omit" } }, { settings: { ...fareOff, whatsapp: ["on"] } }, { settings: { ...fareOff, dublin: "sometimes" } }, { settings: { ...fareOff, irish: undefined } }, { settings: { ...fareOff, irish: "on" } }],
    same: sameFareExplanationChoices,
    fetch: fetchFareExplanation,
    save: saveFareExplanation,
  });

  // Every one of the six choices counts when two sets are compared: a change to any single one is a
  // change to save, to confirm and to notice when it was made elsewhere.
  assert.ok(sameFareExplanationChoices(fareOff, { ...fareOff }));
  const oneChange: Partial<FareExplanationChoices>[] = [{ whatsapp: "owner" }, { whatsapp: "on" }, { email: "on" }, { phone: "on" }, { website: "on" }, { whenAbove: "show" }, { dublin: "show" }, { dublin: "off" }, { irish: "omit" }, { irish: "show" }];
  for (const change of oneChange) assert.ok(!sameFareExplanationChoices(fareOff, { ...fareOff, ...change }), JSON.stringify(change));

  const offerOff: PriceOfferChoices = { whatsapp: "off", quickReminder: "off" };
  await panel({
    name: "10% price offer",
    route: "price-offer",
    extra: { serverReady: true, results: null },
    off: offerOff,
    wanted: { whatsapp: "owner", quickReminder: "off" },
    other: { whatsapp: "off", quickReminder: "on" },
    unusable: [{}, { settings: null }, { settings: "off" }, { settings: { whatsapp: "on" } }, { settings: { quickReminder: "on" } }, { settings: { whatsapp: "always", quickReminder: "off" } }],
    same: samePriceOfferChoices,
    fetch: fetchPriceOffer,
    save: savePriceOffer,
  });

  const routeOff: BelfastDublinOfferChoices = { website: "off", whatsapp: "off", percent: 10 };
  await panel({
    name: "Belfast and Dublin offer",
    route: "belfast-dublin-offer",
    extra: { serverReady: true, whatsappReady: true, ownerReady: true },
    off: routeOff,
    wanted: { website: "on", whatsapp: "off", percent: 10 },
    other: { website: "off", whatsapp: "owner", percent: 4 },
    unusable: [{}, { settings: null }, { settings: "off" }, { settings: { website: "on", whatsapp: "off" } }, { settings: { website: "on", percent: 5 } }, { settings: { ...routeOff, percent: 11 } }, { settings: { ...routeOff, whatsapp: "always" } }],
    same: sameBelfastDublinOfferChoices,
    fetch: fetchBelfastDublinOffer,
    save: saveBelfastDublinOffer,
  });

  const cardsOff: PictureCardChoices = { mode: "off", kinds: {} };
  for (const mode of ["owner", "on"] as const) assert.ok(!samePictureCardChoices(cardsOff, { mode, kinds: {} }), mode);
  for (const kind of PICTURE_CARD_KINDS) assert.ok(!samePictureCardChoices(cardsOff, { mode: "off", kinds: { [kind]: false } }), kind);
  await panel({
    name: "Picture cards",
    route: "picture-cards",
    extra: { kinds: [], runnerReady: true },
    off: cardsOff,
    wanted: { mode: "owner", kinds: { driver_arrived: false } },
    other: { mode: "off", kinds: { booking_confirmed: false } },
    unusable: [{}, { settings: null }, { settings: { kinds: {} } }, { settings: { mode: "sometimes", kinds: {} } }, { settings: { mode: "on" } }, { settings: { mode: "on", kinds: [] } }],
    same: samePictureCardChoices,
    fetch: fetchPictureCards,
    save: savePictureCards,
  });
  // A message that isn't listed carries a card, so listing it as on is not a change.
  assert.ok(samePictureCardChoices({ mode: "on", kinds: {} }, { mode: "on", kinds: { driver_arrived: true } }));
  assert.ok(!samePictureCardChoices({ mode: "on", kinds: {} }, { mode: "on", kinds: { driver_arrived: false } }));

  // Stamps: only a reading earlier than one already seen is behind.
  const behind: [string | null | undefined, string | null | undefined, boolean][] = [
    [null, null, false],
    [undefined, undefined, false],
    [EARLIER, null, false],
    [EARLIER, EARLIER, false],
    [STORED, EARLIER, false],
    [EARLIEST, EARLIER, true],
    [null, EARLIER, true],
    [undefined, EARLIER, true],
  ];
  for (const [readAt, seenAt, expected] of behind) assert.equal(ownerPanelReadingIsBehind(readAt, seenAt), expected, `${readAt} after ${seenAt}`);

  panels();

  Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
  Date.now = real.now;
  console.log("Owner panel loading and saving checks passed.");
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
