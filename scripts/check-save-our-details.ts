/**
 * "Save our details" WhatsApp message (owner, 20 Dec 2026). Every person and number is made up
 * (scripts/fixtures/fictional-customers.ts style). WhatsApp is a stand-in. No calendar date matters:
 * times are built from a fixed clock passed in.
 *
 * Run: npx tsx scripts/check-save-our-details.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SAVE_OUR_DETAILS_DEFAULT_TEXT,
  SAVE_OUR_DETAILS_VCARD_URL,
  parseSaveOurDetailsSettings,
  saveOurDetailsIntro,
} from "../shared/save-our-details";
import { buildSaveOurDetailsContactsMessage, businessContactFacts } from "../shared/save-our-details-contact";
import { paidBookingCreatedDayIndexKey } from "../shared/paid-booking-record";
import {
  handleOwnerSaveOurDetails,
  processDueSaveOurDetails,
  queueSaveOurDetails,
  readSaveOurDetailsSettings,
  resendSaveOurDetails,
  saveOurDetailsReport,
  saveSaveOurDetailsSettings,
  sendSaveOurDetailsTest,
} from "../workers/addresses/src/save-our-details";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = new Date("2027-02-03T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const PHONE = "447700900101"; // Alex Example
const MOBILE = "07700 900101";

type Entry = { value: string; metadata?: unknown };
function memoryKv() {
  const data = new Map<string, Entry>();
  const kv = {
    data,
    async get(key: string, type?: string) {
      const hit = data.get(key);
      if (!hit) return null;
      return type === "json" ? JSON.parse(hit.value) : hit.value;
    },
    async put(key: string, value: string, options?: { metadata?: unknown }) {
      data.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix, limit }: { prefix: string; limit?: number }) {
      const keys = [...data.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit ?? 1000)
        .map(([name, e]) => ({ name, metadata: e.metadata }));
      return { keys, list_complete: true, cursor: "" };
    },
  };
  return kv as typeof kv & KVNamespace;
}

type Call = { url: string; json: Record<string, any> };
function provider(answers: (Response | Error)[] = []) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), json: JSON.parse(String(init.body ?? "{}")) });
    const answer = answers.shift() ?? new Response(JSON.stringify({ messages: [{ id: `wamid.${calls.length}` }] }), { status: 200 });
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const refuse = () => new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });

function setUp(enabled = true) {
  const store = memoryKv();
  const env = { TRACKING_STORE: store, D360_API_KEY: "test-key" };
  const ready = enabled ? saveSaveOurDetailsSettings(store, { enabled: true, text: SAVE_OUR_DETAILS_DEFAULT_TEXT }, T0) : Promise.resolve();
  return { store, env, ready };
}
async function customerWrote(store: ReturnType<typeof memoryKv>, when: Date, phone = PHONE) {
  const key = `whatsapp:chat:${phone}`;
  const chat = (await store.get(key, "json")) ?? { phone, updatedAt: when.toISOString(), messages: [] };
  chat.messages.push({ from: "customer", text: "Thanks", at: when.toISOString() });
  await store.put(key, JSON.stringify(chat));
}
async function booking(store: ReturnType<typeof memoryKv>, ref: string, status = "confirmed") {
  await store.put(`booking:ref:${ref}`, JSON.stringify({ paymentReference: ref, status, mobileNumber: MOBILE }));
}
const queueInput = (ref: string) => ({ paymentReference: ref, customerReference: "MAT-0101", mobile: MOBILE, customerName: "Alex Example", tripDate: "2027-02-10" });

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  await check("the contact card comes from the TAP vCard: business details only, never a personal name or home address", () => {
    const facts = businessContactFacts();
    assert.deepEqual(facts, {
      name: "My Airport Taxi NI",
      title: "Belfast & Northern Ireland Airport Transfers",
      businessLine: "+442896022952",
      whatsApp: "+447549815538",
      email: "bookings@myairporttaxini.co.uk",
      website: "https://www.myairporttaxini.co.uk",
    });
    const card = JSON.stringify(buildSaveOurDetailsContactsMessage(facts));
    assert.doesNotMatch(card, /colin|rice|glen manor|BT36|glengormley|07377/i);
    const message = buildSaveOurDetailsContactsMessage(facts) as any;
    assert.equal(message.type, "contacts");
    assert.equal(message.contacts[0].phones[1].wa_id, "447549815538", "WhatsApp number gets the Message button");
    assert.equal(SAVE_OUR_DETAILS_VCARD_URL, "https://reimagined-octo-meme.cgr28.workers.dev/contact.vcf", "fallback opens the existing TAP contact card");
    // The dashboard module never pulls in the vCard (it embeds the logo).
    assert.doesNotMatch(readFileSync("shared/save-our-details.ts", "utf8"), /from "\.\/contact-vcard"/);
  });

  await check("owner wording: heading, then the approved text; settings validated", () => {
    assert.equal(
      saveOurDetailsIntro({ text: SAVE_OUR_DETAILS_DEFAULT_TEXT }),
      "*📲 Save our details*\n\nSave My Airport Taxi NI to your contacts so you can easily recognise our messages, contact us about your journey and book with us again.",
    );
    assert.equal(parseSaveOurDetailsSettings({ enabled: true, text: "" }), null);
    assert.equal(parseSaveOurDetailsSettings({ enabled: true, text: "x".repeat(601) }), null);
    assert.equal(parseSaveOurDetailsSettings({ enabled: "yes", text: "Hi" }), null);
  });

  await check("switched off by default: nothing is queued or sent", async () => {
    const { store, env } = setUp(false);
    assert.equal((await readSaveOurDetailsSettings(store)).enabled, false);
    assert.deepEqual(await queueSaveOurDetails(env, queueInput("TESTPAY1"), T0), { queued: false, reason: "off" });
    assert.equal([...store.data.keys()].filter((k) => k.includes("save-details")).length, 0, "only a settings read");
    const p = provider();
    await customerWrote(store, T0);
    assert.deepEqual(await processDueSaveOurDetails(env, at(10 * MIN), p.fetchImpl), { queued: 0, checked: 0, sent: 0, failed: 0, waiting: 0, dropped: 0 });
    assert.equal(p.calls.length, 0);
  });

  await check("after a confirmed booking, inside the 24-hour window: intro with the brand banner, then the contact card, once", async () => {
    const { store, env, ready } = setUp();
    await ready;
    await booking(store, "TESTPAY1");
    await customerWrote(store, at(-30 * MIN)); // quoted and booked on WhatsApp
    assert.deepEqual(await queueSaveOurDetails(env, queueInput("TESTPAY1"), T0), { queued: true });
    const p = provider();
    // The booking confirmation always goes first: nothing before the 2-minute delay.
    await processDueSaveOurDetails(env, at(1 * MIN), p.fetchImpl);
    assert.equal(p.calls.length, 0);
    const run = await processDueSaveOurDetails(env, at(5 * MIN), p.fetchImpl);
    assert.equal(run.sent, 1);
    assert.equal(p.calls.length, 2, "two messages");
    assert.equal(p.calls[0]!.json.type, "image");
    assert.equal(p.calls[0]!.json.image.link, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
    assert.match(p.calls[0]!.json.image.caption, /^\*📲 Save our details\*\n\nSave My Airport Taxi NI to your contacts/);
    assert.equal(p.calls[1]!.json.type, "contacts");
    assert.equal(p.calls[0]!.json.to, PHONE);
    // Never again: another cron run, a return journey, a later booking.
    await processDueSaveOurDetails(env, at(60 * MIN), p.fetchImpl);
    await booking(store, "TESTPAY2");
    assert.deepEqual(await queueSaveOurDetails(env, queueInput("TESTPAY2"), at(2 * HOUR)), { queued: false, reason: "already_sent" });
    await processDueSaveOurDetails(env, at(3 * HOUR), p.fetchImpl);
    assert.equal(p.calls.length, 2, "once per customer");
    const report = await saveOurDetailsReport(store);
    assert.deepEqual(report.totals, { sent: 1, failed: 0 });
    assert.equal(report.history[0]!.status, "sent");
    assert.equal(report.history[0]!.phone, "•••0101", "masked for the dashboard");
    assert.doesNotMatch(JSON.stringify(report), /447700900101/);
  });

  await check("window closed (website booking, no recent WhatsApp): waits, sends when the customer next writes, lapses after the journey", async () => {
    const { store, env, ready } = setUp();
    await ready;
    await booking(store, "TESTPAY3");
    await queueSaveOurDetails(env, queueInput("TESTPAY3"), T0);
    const p = provider();
    const first = await processDueSaveOurDetails(env, at(10 * MIN), p.fetchImpl);
    assert.equal(first.waiting, 1);
    assert.equal(p.calls.length, 0, "no template, nothing outside the window");
    await customerWrote(store, at(2 * HOUR));
    await processDueSaveOurDetails(env, at(2 * HOUR + 5 * MIN), p.fetchImpl);
    assert.equal(p.calls.length, 2, "sent once the customer messaged");

    const lapsed = setUp();
    await lapsed.ready;
    await booking(lapsed.store, "TESTPAY4");
    await queueSaveOurDetails(lapsed.env, queueInput("TESTPAY4"), T0); // journey 10 Feb
    const q = provider();
    const run = await processDueSaveOurDetails(lapsed.env, new Date("2027-02-12T00:30:00Z"), q.fetchImpl);
    assert.equal(run.dropped, 1);
    assert.equal(q.calls.length, 0);
    assert.equal((await saveOurDetailsReport(lapsed.store)).history[0]!.status, "not_sent");
  });

  await check("never sent to opted-out customers, cancelled or refunded bookings, or once switched off", async () => {
    for (const [name, arrange] of [
      ["opted out", async (s: ReturnType<typeof memoryKv>) => { await s.put(`whatsapp:optout:${PHONE}`, "1"); }],
      ["cancelled", async (s: ReturnType<typeof memoryKv>) => { await booking(s, "TESTPAY5", "cancelled"); }],
      ["refunded", async (s: ReturnType<typeof memoryKv>) => { await booking(s, "TESTPAY5", "refunded"); }],
      ["switched off", async (s: ReturnType<typeof memoryKv>) => { await saveSaveOurDetailsSettings(s, { enabled: false, text: SAVE_OUR_DETAILS_DEFAULT_TEXT }); }],
    ] as const) {
      const { store, env, ready } = setUp();
      await ready;
      await booking(store, "TESTPAY5");
      await customerWrote(store, T0);
      await queueSaveOurDetails(env, queueInput("TESTPAY5"), T0);
      await arrange(store);
      const p = provider();
      await processDueSaveOurDetails(env, at(10 * MIN), p.fetchImpl);
      assert.equal(p.calls.length, 0, name);
    }
  });

  await check("contact card refused: the Save contact button opens the TAP card; no answer from WhatsApp: nothing more", async () => {
    const { store, env, ready } = setUp();
    await ready;
    await booking(store, "TESTPAY6");
    await customerWrote(store, T0);
    await queueSaveOurDetails(env, queueInput("TESTPAY6"), T0);
    const p = provider([new Response(JSON.stringify({ messages: [{ id: "w1" }] })), refuse()]);
    await processDueSaveOurDetails(env, at(5 * MIN), p.fetchImpl);
    assert.equal(p.calls.length, 3);
    assert.equal(p.calls[2]!.json.interactive.type, "cta_url");
    assert.deepEqual(p.calls[2]!.json.interactive.action.parameters, { display_text: "Save contact", url: SAVE_OUR_DETAILS_VCARD_URL });

    const b = setUp();
    await b.ready;
    await booking(b.store, "TESTPAY7");
    await customerWrote(b.store, T0);
    await queueSaveOurDetails(b.env, queueInput("TESTPAY7"), T0);
    const q = provider([new Response(JSON.stringify({ messages: [{ id: "w1" }] })), new Error("network timeout")]);
    const run = await processDueSaveOurDetails(b.env, at(5 * MIN), q.fetchImpl);
    assert.equal(q.calls.length, 2, "no button after an unanswered card");
    assert.equal(run.failed, 1);
    await processDueSaveOurDetails(b.env, at(30 * MIN), q.fetchImpl);
    assert.equal(q.calls.length, 2, "and no automatic retry");
  });

  await check("send test: only to the verified owner mobile (server secret), never a typed number; window needed; never marks a customer done", async () => {
    const { store, env, ready } = setUp(false);
    await ready;
    const p = provider();
    // No verified owner mobile on the server: no test at all.
    assert.equal((await sendSaveOurDetailsTest(env, T0, p.fetchImpl)).status, 409);
    const ownerEnv = { ...env, OWNER_APPROVAL_WHATSAPP: "07700 900202" };
    const closed = await sendSaveOurDetailsTest(ownerEnv, T0, p.fetchImpl);
    assert.equal(closed.status, 409, "owner's window closed");
    assert.equal(p.calls.length, 0);
    // The route reads the real clock, so these messages are dated just before now (and before T0).
    await customerWrote(store, new Date(Math.min(Date.now(), T0.getTime()) - 5 * MIN), "447700900202");
    await customerWrote(store, new Date(Math.min(Date.now(), T0.getTime()) - 5 * MIN), "447700900999"); // someone else with an open window
    // A number in the request is ignored: the route has no way to pick the recipient.
    const realFetch = globalThis.fetch;
    globalThis.fetch = p.fetchImpl;
    const res = await handleOwnerSaveOurDetails(
      new Request("https://w/owner/whatsapp-centre/save-details/test", { method: "POST", body: JSON.stringify({ phone: "07700 900999" }) }),
      ownerEnv as never,
      "/owner/whatsapp-centre/save-details/test",
    );
    globalThis.fetch = realFetch;
    assert.equal(res.status, 200);
    assert.deepEqual(p.calls.map((c) => c.json.to), ["447700900202", "447700900202"], "the typed number got nothing");
    p.calls.length = 0;
    const history = (await saveOurDetailsReport(store)).history;
    assert.equal(history[0]!.test, true);
    assert.equal(history[0]!.phone, "•••0202", "sent to the owner mobile, not the typed number");
    assert.equal(await store.get("whatsapp:save-details:done:447700900202"), null);
    const sent = await sendSaveOurDetailsTest(ownerEnv, new Date(), p.fetchImpl);
    assert.equal(sent.ok, true, "works while switched off (preview before go-live)");
    assert.deepEqual(p.calls.map((c) => c.json.to), ["447700900202", "447700900202"]);
    assert.doesNotMatch(readFileSync("src/components/OwnerWhatsAppMessageCentre.tsx", "utf8"), /type="tel"|testPhone/, "no number box on the dashboard");
  });

  await check("manual resend from the history: window and opt-out respected", async () => {
    const { store, env, ready } = setUp();
    await ready;
    await booking(store, "TESTPAY8");
    await customerWrote(store, T0);
    await queueSaveOurDetails(env, queueInput("TESTPAY8"), T0);
    const p = provider();
    await processDueSaveOurDetails(env, at(5 * MIN), p.fetchImpl);
    const id = (await saveOurDetailsReport(store)).history[0]!.id;
    const closed = await resendSaveOurDetails(env, id, at(30 * HOUR), p.fetchImpl);
    assert.equal(closed.status, 409, "window closed");
    await customerWrote(store, at(30 * HOUR));
    const ok = await resendSaveOurDetails(env, id, at(30 * HOUR + MIN), p.fetchImpl);
    assert.equal(ok.ok, true);
    assert.equal(p.calls.length, 4);
    await store.put(`whatsapp:optout:${PHONE}`, "1");
    assert.equal((await resendSaveOurDetails(env, id, at(30 * HOUR + 2 * MIN), p.fetchImpl)).status, 409, "opted out");
    assert.equal((await saveOurDetailsReport(store)).history[0]!.manual, true);
  });

  await check("found by the cron from confirmed bookings: 2 minutes after confirmation, only those after switch-on, each once", async () => {
    const { store, env, ready } = setUp(); // switched on at T0
    await ready;
    const day = "2027-02-03";
    const paid = async (ref: string, createdAt: Date, status = "confirmed", mobile = MOBILE) => {
      await store.put(`booking:ref:${ref}`, JSON.stringify({ paymentReference: ref, status, mobileNumber: mobile, customerName: "Alex Example", customerReference: "MAT-0102", tripDate: "2027-02-10", createdAt: createdAt.toISOString() }));
      const ids = ((await store.get(paidBookingCreatedDayIndexKey(day), "json")) as string[] | null) ?? [];
      await store.put(paidBookingCreatedDayIndexKey(day), JSON.stringify([...ids, ref]));
    };
    await paid("PAYBEFORE", at(-HOUR), "confirmed", "07700 900303"); // confirmed before the switch went on
    await paid("PAYCANCEL", at(MIN), "cancelled", "07700 900404");
    await paid("PAYNEW", at(10 * MIN));
    for (const p of ["447700900303", "447700900404", PHONE]) await customerWrote(store, at(5 * MIN), p);
    const p = provider();
    const early = await processDueSaveOurDetails(env, at(11 * MIN), p.fetchImpl);
    assert.equal(early.queued, 0, "under 2 minutes old: the booking confirmation goes first");
    assert.equal(p.calls.length, 0);
    const run = await processDueSaveOurDetails(env, at(13 * MIN), p.fetchImpl);
    assert.equal(run.queued, 1, "only the booking confirmed after switch-on, not cancelled");
    assert.equal(run.sent, 1);
    assert.deepEqual(p.calls.map((c) => c.json.to), [PHONE, PHONE]);
    await processDueSaveOurDetails(env, at(20 * MIN), p.fetchImpl);
    assert.equal(p.calls.length, 2, "each booking looked at once");
    // Switching off then on again starts a new clock; it never reaches back to older bookings.
    await saveSaveOurDetailsSettings(store, { enabled: false, text: SAVE_OUR_DETAILS_DEFAULT_TEXT }, at(30 * MIN));
    const on = await saveSaveOurDetailsSettings(store, { enabled: true, text: SAVE_OUR_DETAILS_DEFAULT_TEXT }, at(40 * MIN));
    assert.equal(on.enabledAt, at(40 * MIN).toISOString());
  });

  await check("never at the quotation stage, and the booking and payment code is untouched", async () => {
    const broken = { TRACKING_STORE: { get: async () => { throw new Error("KV down"); } } } as never;
    // Storage down: treated as switched off (nothing queued, nothing thrown).
    assert.equal((await queueSaveOurDetails(broken, queueInput("TESTPAY9"), T0)).queued, false);
    for (const file of [
      "workers/addresses/src/finalize-paid-checkout.ts",
      "workers/addresses/src/whatsapp-templates.ts",
      "workers/addresses/src/whatsapp-handlers.ts",
      "workers/addresses/src/quick-quote-handlers.ts",
      "workers/addresses/src/whatsapp-follow-up.ts",
    ]) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /save-our-details|SaveOurDetails/, file);
    }
    // No WhatsApp template (so no Meta approval) is involved.
    assert.doesNotMatch(readFileSync("workers/addresses/src/save-our-details.ts", "utf8"), /type: "template"|sendTemplate/);
  });

  console.log(`\n${passed} Save our details checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
