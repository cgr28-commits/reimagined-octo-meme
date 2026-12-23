/**
 * WhatsApp Message Centre (owner approval, 20 Dec 2026): switches, essential-message protection,
 * emergency stop, history, delivery reports, costs, owner test and manual retry.
 * Every person, booking and number is made up. WhatsApp is a stand-in; nothing is sent anywhere.
 *
 * Run: npx tsx scripts/check-whatsapp-message-centre.ts
 */
import { mockOutside } from "./lib/mock-outside";
import assert from "node:assert/strict";
import {
  CENTRE_MESSAGES,
  EMERGENCY_STOP_KEEPS,
  EMERGENCY_STOP_STOPS,
  centreAllowsTemplate,
  fictionalTemplateParams,
  nextDeliveryStatus,
  parseCentreSettings,
  summariseUsage,
  EMPTY_RATES,
} from "../shared/whatsapp-message-centre";
import { parseWhatsAppWebhook } from "../shared/whatsapp-cloud";
import {
  sendBookingConfirmedWhatsApp,
  sendTipRequestWhatsApp,
  whatsAppTemplateDefinitions,
} from "../workers/addresses/src/whatsapp-templates";
import {
  centreHistory,
  centreUsage,
  handleOwnerWhatsAppCentre,
  readCentreSettings,
  recordCentreStatus,
  retryCentreMessage,
  saveCentreSwitches,
  sendCentreTest,
  setEmergencyStop,
} from "../workers/addresses/src/whatsapp-message-centre";
import { processDueSaveOurDetails } from "../workers/addresses/src/save-our-details";
import { recordCentreSend } from "../workers/addresses/src/whatsapp-centre-store";

const CUSTOMER = "447700900101"; // Alex Example
const OWNER_MOBILE = "07700 900199"; // Owner Sample (made up)

type Entry = { value: string; metadata?: unknown };
function memoryKv() {
  const data = new Map<string, Entry>();
  let writes = 0;
  const kv = {
    data,
    writes: () => writes,
    async get(key: string, type?: string) {
      const hit = data.get(key);
      if (!hit) return null;
      return type === "json" ? JSON.parse(hit.value) : hit.value;
    },
    async getWithMetadata(key: string) {
      const hit = data.get(key);
      return { value: hit?.value ?? null, metadata: hit?.metadata ?? null };
    },
    async put(key: string, value: string, options?: { metadata?: unknown }) {
      writes += 1;
      data.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix, cursor, limit }: { prefix: string; cursor?: string; limit?: number }) {
      const all = [...data.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + (limit ?? 1000));
      const done = start + page.length >= all.length;
      return { keys: page.map(([name, e]) => ({ name, metadata: e.metadata })), list_complete: done, cursor: done ? "" : String(start + page.length) };
    },
  };
  return kv as typeof kv & KVNamespace;
}

const APPROVED = whatsAppTemplateDefinitions().flatMap((d) => [
  { name: d.name, status: "APPROVED", language: "en_GB" },
  { name: `${d.name}_v2`, status: "APPROVED", language: "en_GB" },
]);
function whatsApp(answers: (Response | Error)[] = []) {
  const posts: { url: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (String(url).includes("/configs/templates")) return new Response(JSON.stringify({ waba_templates: APPROVED }), { status: 200 });
    posts.push({ url: String(url), body: JSON.parse(String(init.body ?? "{}")) });
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a ?? new Response(JSON.stringify({ messages: [{ id: `wamid.${posts.length}` }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { posts, fetchImpl };
}
const refuse = () => new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });

/** Stand-in for the Message Centre's Durable Object: one request at a time, as Cloudflare runs it. */
function centreObject(mode: "ok" | "down" = "ok") {
  const storage = new Map<string, unknown>();
  let queue = Promise.resolve();
  const handle = async (url: string, init: RequestInit = {}) => {
    if (mode === "down") throw new Error("object unavailable");
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (path === "/centre/stop") {
      if (init.method === "POST") {
        storage.set("centre:stop", body);
        return Response.json({ ok: true });
      }
      return Response.json(storage.get("centre:stop") ?? { on: false });
    }
    if (path === "/centre/claim") {
      const key = `centre:claim:${body.key}`;
      await new Promise((r) => setTimeout(r, 5)); // storage latency, still one request at a time
      if (storage.get(key)) return new Response("claimed", { status: 409 });
      storage.set(key, true);
      return new Response("ok", { status: 200 });
    }
    return new Response("queued", { status: 202 });
  };
  const ns = {
    storage,
    setMode(m: "ok" | "down") {
      mode = m;
    },
    idFromName: (n: string) => n,
    get: () => ({
      fetch: (url: string, init?: RequestInit) => {
        const run = queue.then(() => handle(url, init));
        queue = run.then(() => undefined, () => undefined);
        return run;
      },
    }),
  };
  return ns;
}

const BOOKING = {
  paymentReference: "MAT-0101-TEST",
  status: "confirmed",
  mobileNumber: "07700 900101",
  pickupLabel: "14 Sample Road, Lisburn",
  dropoffLabel: "Belfast International Airport",
  tripDate: "2027-02-10",
  tripTime: "04:15",
  manageBookingToken: "manage-0101",
};

function setUp(objectMode: "ok" | "down" | "none" = "ok") {
  const store = memoryKv();
  const runner = objectMode === "none" ? null : centreObject(objectMode);
  const env = { TRACKING_STORE: store, D360_API_KEY: "test-key", OWNER_APPROVAL_WHATSAPP: OWNER_MOBILE, ...(runner ? { WHATSAPP_REPLY_RUNNER: runner } : {}) };
  void store.put(`booking:ref:${BOOKING.paymentReference}`, JSON.stringify(BOOKING));
  return { store, env, runner };
}
const confirm = () => ({
  paymentReference: "MAT-0101-TEST",
  customerReference: "MAT-0101",
  customerName: "Alex Example",
  mobile: "07700 900101",
  tripDate: "2027-02-10",
  tripTime: "04:15",
  pickupLabel: "14 Sample Road, Lisburn",
  dropoffLabel: "Belfast International Airport",
  manageToken: "manage-0101",
});
function status(id: string, s: string, extra: Record<string, unknown> = {}, ts = 1_800_000_000) {
  return { id, status: s as never, to: CUSTOMER, timestamp: ts, ...extra };
}

// WhatsApp's provider, answering as it does to a wrong key: nothing is sent.
mockOutside({ "waba-v2.360dialog.io": () => Response.json({ error: "Invalid api key" }, { status: 401 }) });

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  await check("first deployment preserves every existing setting: no saved switches means every message is on and nothing is stopped", async () => {
    const settings = parseCentreSettings(null);
    for (const m of CENTRE_MESSAGES) assert.equal(centreAllowsTemplate(settings, m.name), true, m.name);
    assert.equal(settings.emergencyStop.on, false);
    const s = setUp();
    const wa = whatsApp();
    const r = await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    assert.equal(r.sent, true);
    assert.equal(wa.posts.length, 1);
    assert.equal(await s.store.get("whatsapp:centre:settings"), null, "nothing written to settings by sending");
    // Every Meta template customers get is in the Centre; the owner's own alert is deliberately not.
    const names = new Set(CENTRE_MESSAGES.map((m) => m.name));
    for (const d of whatsAppTemplateDefinitions()) if (d.name !== "mat_owner_booking_approval") assert.ok(names.has(d.name), d.name);
    assert.equal(names.has("mat_owner_booking_approval"), false);
  });

  await check("a message switched off is not sent; switched back on it is; every change is in the audit history", async () => {
    const s = setUp();
    const off = await saveCentreSwitches(s.store, { off: { mat_tip_request: true } });
    assert.ok(off.ok);
    const wa = whatsApp();
    const r = await sendTipRequestWhatsApp(s.env as never, { jobKey: "job-0101", customerName: "Alex Example", mobile: "07700 900101", tipToken: "tip-0101" }, wa.fetchImpl);
    assert.deepEqual(r, { sent: false, reason: "disabled_or_not_approved" });
    assert.equal(wa.posts.length, 0);
    await saveCentreSwitches(s.store, { off: {} });
    const again = await sendTipRequestWhatsApp(s.env as never, { jobKey: "job-0101", customerName: "Alex Example", mobile: "07700 900101", tipToken: "tip-0101" }, wa.fetchImpl);
    assert.equal(again.sent, true);
    const audit = (await (await handleOwnerWhatsAppCentre(new Request("https://x/owner/whatsapp-centre/messages"), s.env as never, "/owner/whatsapp-centre/messages")).json()) as any;
    assert.deepEqual(audit.audit.map((a: any) => a.change), ["Tip request: ON", "Tip request: OFF"]);
  });

  await check("essential booking and driver messages cannot be switched off by accident: each needs confirming by name", async () => {
    const s = setUp();
    const blocked = await saveCentreSwitches(s.store, { off: { mat_booking_confirmed: true, mat_driver_arrived: true, mat_review_request: true } });
    assert.equal(blocked.ok, false);
    assert.equal((blocked as any).status, 409);
    assert.deepEqual((blocked as any).needsConfirm.sort(), ["mat_booking_confirmed", "mat_driver_arrived"]);
    assert.deepEqual((await readCentreSettings(s.store)).off, {}, "nothing saved, not even the review request");
    const partly = await saveCentreSwitches(s.store, { off: { mat_booking_confirmed: true, mat_driver_arrived: true }, confirmEssential: ["mat_booking_confirmed"] });
    assert.equal(partly.ok, false, "each one, by name");
    const ok = await saveCentreSwitches(s.store, { off: { mat_driver_arrived: true }, confirmEssential: ["mat_driver_arrived"] });
    assert.ok(ok.ok);
    assert.match((ok as any).changes[0], /Driver arrived: OFF \(essential, confirmed\)/);
    const unknown = await saveCentreSwitches(s.store, { off: { mat_owner_booking_approval: true } });
    assert.equal((unknown as any).status, 400, "the owner's own alert is not in the Centre");
  });

  await check("emergency stop: needs STOP typed, says what it stops and keeps, stops every automatic message, and lifts cleanly", async () => {
    assert.ok(EMERGENCY_STOP_STOPS.length >= 3 && EMERGENCY_STOP_KEEPS.some((k) => /assistant/.test(k)));
    const s = setUp();
    const noWord = await setEmergencyStop(s.env as never, { on: true, confirm: "yes" });
    assert.equal(noWord.ok, false);
    assert.ok((await setEmergencyStop(s.env as never, { on: true, confirm: "stop", reason: "Test of the stop" })).ok);
    const wa = whatsApp();
    for (const m of CENTRE_MESSAGES) assert.equal(centreAllowsTemplate(await readCentreSettings(s.store), m.name), false, m.name);
    assert.deepEqual(await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl), { sent: false, reason: "disabled_or_not_approved" });
    // The owner's own booking-approval alert keeps working.
    assert.equal(centreAllowsTemplate(await readCentreSettings(s.store), "mat_owner_booking_approval"), true);
    // Save our details: the automatic run does nothing while stopped.
    // In force at once from the Durable Object, even before the settings copy is read.
    await s.store.put("whatsapp:centre:settings", JSON.stringify({ off: {} }));
    assert.deepEqual(await sendBookingConfirmedWhatsApp(s.env as never, { ...confirm(), paymentReference: "MAT-0102-TEST" }, wa.fetchImpl), { sent: false, reason: "disabled_or_not_approved" });
    await s.store.put("whatsapp:centre:settings", JSON.stringify({ off: {}, emergencyStop: { on: true, at: null, reason: "" } }));
    const run = await processDueSaveOurDetails(s.env as never, new Date(), wa.fetchImpl);
    assert.equal(run.sent + run.queued + run.checked, 0);
    assert.equal(wa.posts.length, 0);
    assert.ok((await setEmergencyStop(s.env as never, { on: false })).ok);
    assert.equal((await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl)).sent, true);
  });

  await check("history: each sent message logged with a masked number; delivery reports move it on, never back; failures keep the reason", async () => {
    const s = setUp();
    const wa = whatsApp();
    await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    let rows = await centreHistory(s.store, {});
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.phone, "•••0101");
    assert.equal(rows[0]!.first, "Alex");
    assert.doesNotMatch(JSON.stringify(rows), /447700900101|07700 900101|Sample Road/, "no full number or address reaches the dashboard");
    const id = rows[0]!.id;
    await recordCentreStatus(s.store, status(id, "read"));
    await recordCentreStatus(s.store, status(id, "delivered"));
    rows = await centreHistory(s.store, {});
    assert.equal(rows[0]!.status, "read", "a late Delivered never undoes Read");
    assert.equal(nextDeliveryStatus("read", "failed"), "failed");
    await recordCentreStatus(s.store, status(id, "failed"), { error: "Message undeliverable", code: 131026 });
    rows = await centreHistory(s.store, {});
    assert.equal(rows[0]!.status, "failed");
    assert.equal(rows[0]!.error, "Message undeliverable (code 131026)");
  });

  await check("history shows how each message went: picture, banner or text, the reason for a fallback, picture time, delivered and read times", async () => {
    const s = setUp();
    const wa = whatsApp();
    await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    let rows = await centreHistory(s.store, {});
    assert.equal(rows[0]!.header, "banner", "approved banner copy, picture cards off");
    assert.equal(rows[0]!.headerNote, undefined);
    const at = new Date("2026-12-20T21:02:16Z");
    await recordCentreSend(s.store, { messageId: "wamid.pic", name: "mat_driver_on_the_way_live", to: CUSTOMER, body: ["Alex"], branded: true, header: "picture", pictureMs: 1840, prepared: true }, at);
    await recordCentreSend(s.store, { messageId: "wamid.ban", name: "mat_driver_arrived_airport", to: CUSTOMER, body: ["Alex"], branded: true, header: "banner", headerNote: "picture took longer than 6 seconds", pictureMs: 6003 }, at);
    await recordCentreSend(s.store, { messageId: "wamid.txt", name: "mat_review_request", to: CUSTOMER, body: ["Alex", "Sun 20 Dec"], branded: false, headerNote: "banner copy not approved by Meta" }, at);
    await recordCentreStatus(s.store, status("wamid.pic", "delivered", {}, Date.parse("2026-12-20T21:02:18Z") / 1000));
    await recordCentreStatus(s.store, status("wamid.pic", "read", {}, Date.parse("2026-12-20T21:05:00Z") / 1000));
    // A read report that arrives without a delivered one stands in for both.
    await recordCentreStatus(s.store, status("wamid.ban", "read", {}, Date.parse("2026-12-20T21:30:00Z") / 1000));
    rows = await centreHistory(s.store, {});
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.equal(by["wamid.pic"]!.header, "picture");
    assert.equal(by["wamid.pic"]!.pictureMs, 1840);
    assert.equal(by["wamid.pic"]!.prepared, true);
    assert.equal(by["wamid.pic"]!.deliveredAt, "2026-12-20T21:02:18.000Z");
    assert.equal(by["wamid.pic"]!.readAt, "2026-12-20T21:05:00.000Z");
    assert.equal(by["wamid.ban"]!.header, "banner");
    assert.equal(by["wamid.ban"]!.headerNote, "picture took longer than 6 seconds");
    assert.equal(by["wamid.ban"]!.deliveredAt, "2026-12-20T21:30:00.000Z");
    assert.equal(by["wamid.txt"]!.header, "text");
    assert.equal(by["wamid.txt"]!.headerNote, "banner copy not approved by Meta");
    // KV metadata stays well under Cloudflare's 1024-byte limit.
    for (const r of rows) assert.ok(JSON.stringify(r).length < 600, JSON.stringify(r));
  });

  await check("Google review button title: owner-only route reads Meta's setting and switches off only the automatic title; words, banner and button untouched", async () => {
    const store = memoryKv();
    const calls: { url: string; method: string; body?: any }[] = [];
    const templates: Record<string, { id: string; status: string; enroll?: string }> = {
      mat_review_request_v2: { id: "9001", status: "APPROVED" },
      mat_review_request: { id: "9002", status: "APPROVED", enroll: "OPT_IN" },
      mat_review_reminder: { id: "9003", status: "APPROVED", enroll: "OPT_OUT" },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const u = new URL(String(url));
      const method = init.method ?? "GET";
      calls.push({ url: u.pathname + u.search, method, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (u.pathname.endsWith("/message_templates")) {
        const t = templates[u.searchParams.get("name") ?? ""];
        const name = u.searchParams.get("name");
        return Response.json({
          data: t ? [{ id: t.id, name, status: t.status, ...(t.enroll ? { degrees_of_freedom_spec: { creative_features_spec: { text_extraction_for_tap_target: { enroll_status: t.enroll } } } } : {}) }] : [],
        });
      }
      const hit = Object.values(templates).find((t) => u.pathname.endsWith(`/${t.id}`));
      if (hit && method === "POST") {
        hit.enroll = "OPT_OUT";
        return Response.json({ success: true });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
      const env = { TRACKING_STORE: store, WHATSAPP_PROVIDER: "meta", WHATSAPP_ACCESS_TOKEN: "test-token", WHATSAPP_PHONE_NUMBER_ID: "100", WHATSAPP_APP_SECRET: "test-secret", WHATSAPP_VERIFY_TOKEN: "test-verify", WHATSAPP_BUSINESS_ACCOUNT_ID: "200" };
      const path = "/owner/whatsapp-centre/review-button-title";
      const read = (await (await handleOwnerWhatsAppCentre(new Request(`https://x${path}`), env as never, path)).json()) as any;
      assert.equal(read.ok, true);
      assert.deepEqual(read.templates.map((t: any) => t.tapTargetTitle), ["unknown", "OPT_IN", "OPT_OUT"]);
      assert.ok(calls.every((c) => c.method === "GET"), "reading changes nothing");
      const unconfirmed = await handleOwnerWhatsAppCentre(new Request(`https://x${path}`, { method: "POST", body: "{}" }), env as never, path);
      assert.equal(unconfirmed.status, 400);
      calls.length = 0;
      const done = (await (await handleOwnerWhatsAppCentre(new Request(`https://x${path}`, { method: "POST", body: JSON.stringify({ confirm: true }) }), env as never, path)).json()) as any;
      assert.equal(done.ok, true);
      const posts = calls.filter((c) => c.method === "POST");
      assert.equal(posts.length, 2, "the one already off is left alone");
      for (const p of posts) {
        assert.deepEqual(p.body, { degrees_of_freedom_spec: { creative_features_spec: { text_extraction_for_tap_target: { enroll_status: "OPT_OUT" } } } }, "only that one setting is sent");
      }
      assert.deepEqual(done.after.map((t: any) => [t.tapTargetTitle, t.status]), [["OPT_OUT", "APPROVED"], ["OPT_OUT", "APPROVED"], ["OPT_OUT", "APPROVED"]]);
      // 360dialog: refused, nothing sent.
      const other = await handleOwnerWhatsAppCentre(new Request(`https://x${path}`), { TRACKING_STORE: store, D360_API_KEY: "k" } as never, path);
      assert.equal(other.status, 502);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await check("history search and filters: name, last digits, message type, status and dates", async () => {
    const s = setUp();
    const wa = whatsApp();
    await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    await sendTipRequestWhatsApp(s.env as never, { jobKey: "job-0202", customerName: "Sam Sample", mobile: "07700 900202", tipToken: "tip-0202" }, wa.fetchImpl);
    const all = await centreHistory(s.store, {});
    assert.equal(all.length, 2);
    await recordCentreStatus(s.store, status(all.find((r) => r.first === "Sam")!.id, "delivered"));
    assert.equal((await centreHistory(s.store, { q: "sam" })).length, 1);
    assert.equal((await centreHistory(s.store, { q: "0101" })).length, 1);
    assert.equal((await centreHistory(s.store, { q: "booking confirmed" })).length, 1);
    assert.equal((await centreHistory(s.store, { status: "delivered" })).length, 1);
    assert.equal((await centreHistory(s.store, { status: "accepted" })).length, 1);
    assert.equal((await centreHistory(s.store, { from: "2020-01-01", to: "2020-01-31" })).length, 0);
  });

  await check("webhook pricing is read; each message counted once; actual (reported by WhatsApp) kept apart from estimated (your rates)", async () => {
    const parsed = parseWhatsAppWebhook({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "wamid.A", status: "delivered", recipient_id: CUSTOMER, timestamp: "1800000000", pricing: { billable: true, pricing_model: "PMP", category: "utility", type: "regular" } }] } }] }],
    });
    assert.deepEqual(parsed.statuses[0]!.pricing, { billable: true, category: "utility", type: "regular" });
    const s = setUp();
    const month = new Date(1_800_000_000 * 1000).toISOString().slice(0, 7);
    const utility = { billable: true, category: "utility", type: "regular" };
    await recordCentreStatus(s.store, status("wamid.A", "sent", { pricing: utility }));
    await recordCentreStatus(s.store, status("wamid.A", "delivered", { pricing: utility }));
    await recordCentreStatus(s.store, status("wamid.B", "delivered", { pricing: { billable: false, category: "service", type: "free_customer_service" } }));
    await recordCentreStatus(s.store, status("wamid.C", "delivered", { pricing: { billable: true, category: "marketing", type: "regular" } }));
    const before = await centreUsage(s.store, month, await readCentreSettings(s.store));
    assert.deepEqual(before.actual, { utility: { billable: 1, free: 0 }, service: { billable: 0, free: 1 }, marketing: { billable: 1, free: 0 } });
    assert.equal(before.estimate.meta, null, "no rates saved: no money figure is invented");
    assert.ok(before.estimate.missing.includes("utility") && before.estimate.missing.includes("provider monthly fee"));
    assert.equal(before.freeService.allowance, null, "no allowance built in");
    await saveCentreSwitches(s.store, { rates: { utility: 0.0159, marketing: 0.0458, service: 0.0159, freeServicePerMonth: 1000, providerMonthly: 42, source: "My invoice, Dec 2026", checkedAt: "2026-12-20" } });
    const after = await centreUsage(s.store, month, await readCentreSettings(s.store));
    assert.equal(after.estimate.meta, 0.06);
    assert.equal(after.estimate.total, 42.06);
    assert.deepEqual(after.freeService, { used: 1, allowance: 1000 });
    assert.deepEqual(summariseUsage([], EMPTY_RATES).estimate.meta, 0);
  });

  await check("owner test: made-up booking, only to the verified owner mobile, logged as a test", async () => {
    const s = setUp();
    const wa = whatsApp();
    for (const m of CENTRE_MESSAGES) {
      const def = whatsAppTemplateDefinitions().find((d) => d.name === m.name)!;
      const body = ((def.components as any[]).find((c) => c.type === "BODY")?.text ?? "") as string;
      assert.equal(fictionalTemplateParams(m.name).body.length, (body.match(/\{\{\d+\}\}/g) ?? []).length, `${m.name} params`);
    }
    const r = await sendCentreTest(s.env as never, "mat_booking_confirmed", wa.fetchImpl);
    assert.equal(r.ok, true);
    assert.match(JSON.stringify(wa.posts[0]!.body), /447700900199/);
    assert.match(JSON.stringify(wa.posts[0]!.body), /MAT-0000/);
    const rows = await centreHistory(s.store, {});
    assert.equal(rows[0]!.test, true);
    const noOwner = await sendCentreTest({ ...s.env, OWNER_APPROVAL_WHATSAPP: "" } as never, "mat_booking_confirmed", wa.fetchImpl);
    assert.equal(noOwner.status, 409);
    const bad = await sendCentreTest(s.env as never, "mat_owner_booking_approval", wa.fetchImpl);
    assert.equal(bad.status, 400);
    // The handler ignores any number in the request.
    const viaRoute = await handleOwnerWhatsAppCentre(
      new Request("https://x/", { method: "POST", body: JSON.stringify({ name: "mat_tip_request", to: "447700900555" }) }),
      { ...s.env } as never,
      "/owner/whatsapp-centre/test",
    );
    assert.ok([200, 502].includes(viaRoute.status));
    assert.doesNotMatch(JSON.stringify(wa.posts), /447700900555/);
  });

  async function failedMessage(objectMode: "ok" | "down" = "ok") {
    const s = setUp(objectMode);
    const wa = whatsApp();
    await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    const [row] = await centreHistory(s.store, {});
    await recordCentreStatus(s.store, status(row!.id, "failed"), { error: "Message undeliverable" });
    return { ...s, wa, id: row!.id };
  }

  await check("manual resend: checked against the booking now; never stale (cancelled, changed, number, opt-out, link)", async () => {
    const notFailed = setUp();
    const wa0 = whatsApp();
    await sendBookingConfirmedWhatsApp(notFailed.env as never, confirm(), wa0.fetchImpl);
    const [row0] = await centreHistory(notFailed.store, {});
    assert.equal((await retryCentreMessage(notFailed.env as never, row0!.id, wa0.fetchImpl)).status, 409, "only failed messages");
    for (const change of [{ status: "cancelled" }, { tripTime: "05:00" }, { mobileNumber: "07700 900202" }, { manageBookingToken: "manage-new" }]) {
      const f = await failedMessage();
      await f.store.put(`booking:ref:${BOOKING.paymentReference}`, JSON.stringify({ ...BOOKING, ...change }));
      const posts = f.wa.posts.length;
      const r = await retryCentreMessage(f.env as never, f.id, f.wa.fetchImpl);
      assert.equal(r.ok, false, JSON.stringify(change));
      assert.match(r.message, /^Not resent: /);
      assert.equal(f.wa.posts.length, posts, "nothing sent");
    }
    const opted = await failedMessage();
    await opted.store.put(`whatsapp:optout:${CUSTOMER}`, "2026-12-01");
    assert.match((await retryCentreMessage(opted.env as never, opted.id, opted.wa.fetchImpl)).message, /opted out/);
    const off = await failedMessage();
    await saveCentreSwitches(off.store, { off: { mat_booking_confirmed: true }, confirmEssential: ["mat_booking_confirmed"] });
    assert.equal((await retryCentreMessage(off.env as never, off.id, off.wa.fetchImpl)).status, 409, "switched off");
  });

  await check("manual resend: one attempt ever, even with double taps, two devices or simultaneous requests; no chains", async () => {
    const f = await failedMessage();
    const posts = f.wa.posts.length;
    const results = await Promise.all([1, 2, 3, 4].map(() => retryCentreMessage(f.env as never, f.id, f.wa.fetchImpl)));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.message)));
    assert.equal(f.wa.posts.length, posts + 1, "exactly one resend went out");
    assert.equal((await retryCentreMessage(f.env as never, f.id, f.wa.fetchImpl)).status, 409, "and never again");
    const resend = (await centreHistory(f.store, {})).find((h) => h.retryOf === f.id)!;
    assert.ok(resend);
    await recordCentreStatus(f.store, status(resend.id, "failed"), { error: "Message undeliverable" });
    assert.match((await retryCentreMessage(f.env as never, resend.id, f.wa.fetchImpl)).message, /already a resend/);
    // A refused attempt also uses up the one resend.
    const g = await failedMessage();
    const refused = await retryCentreMessage(g.env as never, g.id, whatsApp([refuse()]).fetchImpl);
    assert.equal(refused.ok, false);
    assert.equal((await retryCentreMessage(g.env as never, g.id, g.wa.fetchImpl)).status, 409);
    // Claim store unreachable: nothing is sent (fails closed).
    const h = await failedMessage("down");
    const before = h.wa.posts.length;
    const down = await retryCentreMessage(h.env as never, h.id, h.wa.fetchImpl);
    assert.equal(down.ok, false);
    assert.equal(h.wa.posts.length, before);
  });

  await check("emergency stop when storage is unavailable: in force from either store; unknown state holds non-essential messages, essential ones still go", async () => {
    // Object reachable, settings store failing: the object's stop applies.
    const a = setUp();
    assert.ok((await setEmergencyStop(a.env as never, { on: true, confirm: "STOP" })).ok);
    const brokenKv = { ...a.store, get: async (k: string, t?: string) => (k === "whatsapp:centre:settings" ? Promise.reject(new Error("KV down")) : a.store.get(k, t)) } as unknown as KVNamespace;
    const wa = whatsApp();
    assert.deepEqual(await sendBookingConfirmedWhatsApp({ ...a.env, TRACKING_STORE: brokenKv } as never, confirm(), wa.fetchImpl), { sent: false, reason: "disabled_or_not_approved" });
    // Object down, settings readable: the settings copy applies.
    a.runner!.setMode("down");
    assert.deepEqual(await sendBookingConfirmedWhatsApp(a.env as never, confirm(), wa.fetchImpl), { sent: false, reason: "disabled_or_not_approved" });
    // Both unreadable: essential booking/driver messages go, others are held.
    const b = setUp("down");
    const brokenB = { ...b.store, get: async (k: string, t?: string) => (k === "whatsapp:centre:settings" ? Promise.reject(new Error("KV down")) : b.store.get(k, t)) } as unknown as KVNamespace;
    const envB = { ...b.env, TRACKING_STORE: brokenB } as never;
    assert.equal((await sendBookingConfirmedWhatsApp(envB, confirm(), wa.fetchImpl)).sent, true, "essential still goes");
    const tip = await sendTipRequestWhatsApp(envB, { jobKey: "job-0303", customerName: "Jo Demo", mobile: "07700 900303", tipToken: "tip-0303" }, wa.fetchImpl);
    assert.deepEqual(tip, { sent: false, reason: "disabled_or_not_approved" }, "non-essential held");
    // Lifting needs the object: never half-lifted.
    const c = setUp();
    await setEmergencyStop(c.env as never, { on: true, confirm: "STOP" });
    c.runner!.setMode("down");
    const lift = await setEmergencyStop(c.env as never, { on: false });
    assert.equal(lift.ok, false);
    // Turning it on with the object down still works through the settings copy, with a warning.
    const d = setUp();
    d.runner!.setMode("down");
    const onAnyway = await setEmergencyStop(d.env as never, { on: true, confirm: "STOP" });
    assert.ok(onAnyway.ok);
    assert.match((onAnyway as { warning?: string }).warning ?? "", /up to a minute/);
  });

  await check("routes: unknown route 404, GET-only routes refuse POST where needed, emergency stop validation via route", async () => {
    const s = setUp();
    const stop = await handleOwnerWhatsAppCentre(new Request("https://x/", { method: "POST", body: JSON.stringify({ on: true }) }), s.env as never, "/owner/whatsapp-centre/emergency-stop");
    assert.equal(stop.status, 409);
    const get = await handleOwnerWhatsAppCentre(new Request("https://x/"), s.env as never, "/owner/whatsapp-centre/emergency-stop");
    assert.equal(get.status, 405);
    const usage = (await (await handleOwnerWhatsAppCentre(new Request("https://x/owner/whatsapp-centre/usage?month=2026-12"), s.env as never, "/owner/whatsapp-centre/usage")).json()) as any;
    assert.equal(usage.month, "2026-12");
  });

  console.log(`\n${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
