/**
 * The WhatsApp quote reminder as the branded quotation message (owner, 20 Dec 2026).
 *
 * Runs the real path end to end: the 5-minute cron picks the reminder up and hands it to the
 * customer's reply runner (a Durable Object), whose alarm draws the personal picture and sends one
 * "Book now" message. WhatsApp is a stand-in; every person, address and number here is made up
 * (scripts/fixtures/fictional-customers.ts style).
 *
 * Times are relative to the real clock (the runner reads it), and no fare is calculated here, so
 * no calendar date can make these checks fail.
 *
 * Run: npx tsx scripts/check-whatsapp-follow-up-card.ts
 */
import assert from "node:assert/strict";
import { saveQuickQuote } from "../workers/addresses/src/quick-quote-store";
import type { QuickQuoteRecord } from "../shared/quick-quote";
import {
  buildWhatsAppFollowUpCardText,
  buildWhatsAppFollowUpText,
  getWhatsAppFollowUp,
  scheduleWhatsAppFollowUp,
  whatsAppFollowUpValidityLabel,
  type WhatsAppFollowUp,
} from "../workers/addresses/src/whatsapp-follow-up";
import { processWhatsAppFollowUps, sendWhatsAppFollowUpNow } from "../workers/addresses/src/whatsapp-handlers";
import { WhatsAppReplyRunner } from "../workers/addresses/src/whatsapp-reply-runner";
import { appendWhatsAppChat } from "../workers/addresses/src/whatsapp-chat-log";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PHONE = "447700900101"; // Alex Example
const BOOKING_URL = "https://www.myairporttaxini.co.uk/book-quote/?id=0123456789abcdef0123456789abcdef0123456789abcdef";
const CITY_HALL = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS";
const DUB = "Dublin Airport, Co. Dublin, Ireland";
const BFS = "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB";
const HOME = "12 Example Street, Lisburn BT28 1AA";

// ---------------------------------------------------------------------------------------------
// Stand-ins: KV, the WhatsApp provider (global fetch) and the runner's Durable Object storage.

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
    async list({ prefix }: { prefix: string }) {
      const keys = [...data.entries()].filter(([k]) => k.startsWith(prefix)).map(([name, e]) => ({ name, metadata: e.metadata }));
      return { keys, list_complete: true, cursor: "" };
    },
  };
  return kv as typeof kv & KVNamespace;
}

type Call = { url: string; json?: Record<string, any>; form?: FormData };
let calls: Call[] = [];
let answers: (Response | Error)[] = [];
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const refuse = (status: number) => new Response(JSON.stringify({ error: { message: "refused" } }), { status });
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  calls.push({ url: String(url), ...(typeof init.body === "string" ? { json: JSON.parse(init.body) } : { form: init.body as FormData }) });
  const answer = answers.shift() ?? (String(url).endsWith("/media") ? ok({ id: `MEDIA${calls.length}` }) : ok({ messages: [{ id: `wamid.${calls.length}` }] }));
  if (answer instanceof Error) throw answer;
  return answer;
}) as unknown as typeof fetch;
const uploads = () => calls.filter((c) => c.url.endsWith("/media"));
const messages = () => calls.filter((c) => c.url.endsWith("/messages")).map((c) => c.json!);

function fakeRunnerNamespace(env: Record<string, unknown>) {
  const runners = new Map<string, WhatsAppReplyRunner>();
  const storages = new Map<string, Map<string, unknown>>();
  const runnerFor = (name: string) => {
    if (!runners.has(name)) {
      const map = new Map<string, unknown>();
      storages.set(name, map);
      const storage = {
        async put(key: string, value: unknown) { map.set(key, value); },
        async delete(key: string) { map.delete(key); },
        async list({ prefix, limit }: { prefix: string; limit: number }) {
          return new Map([...map.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit));
        },
        async getAlarm() { return null; },
        async setAlarm() {},
      };
      runners.set(name, new WhatsAppReplyRunner({ storage } as never, env as never));
    }
    return runners.get(name)!;
  };
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string) => ({ fetch: (url: string, init: RequestInit) => runnerFor(name).fetch(new Request(url, init)) }),
  };
  return { namespace, runnerFor, storages, runAlarms: async () => { for (const r of runners.values()) await r.alarm(); } };
}

// ---------------------------------------------------------------------------------------------

function londonDateTime(at: Date): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

let seq = 0;
async function setUp(options: {
  journey: Partial<QuickQuoteRecord["journey"]>;
  amountLabel: string;
  linkHours: number;
  status?: QuickQuoteRecord["status"];
  /** How long ago the quotation (and the customer's last message) was. */
  agoMs?: number;
  envExtra?: Record<string, unknown>;
  runner?: boolean;
}) {
  calls = [];
  answers = [];
  const store = memoryKv();
  const env: Record<string, unknown> = { TRACKING_STORE: store, D360_API_KEY: "test-key", WHATSAPP_QUOTE_CARD: "on", ...options.envExtra };
  const runner = fakeRunnerNamespace(env);
  if (options.runner !== false) env.WHATSAPP_REPLY_RUNNER = runner.namespace;
  const quotedAt = new Date(Date.now() - (options.agoMs ?? 65 * MINUTE));
  const id = `f0${String(++seq).padStart(2, "0")}`.padEnd(32, "0");
  const quote = {
    id,
    createdAt: quotedAt.toISOString(),
    expiresAt: new Date(quotedAt.getTime() + options.linkHours * HOUR).toISOString(),
    status: options.status ?? "open",
    journey: { passengers: 2, suitcases: 2, returnJourney: false, outboundDate: "", outboundTime: "", pickupAddress: "", dropoffAddress: "", ...options.journey },
    quotedAmount: Number(options.amountLabel.replace(/[£,]/g, "")),
    quotedAmountLabel: options.amountLabel,
    pricingSource: "website",
  } as unknown as QuickQuoteRecord;
  await saveQuickQuote(store, quote);
  // The customer's message was logged before the quotation was sent and the reminder scheduled.
  await store.put(`whatsapp:chat:${PHONE}`, JSON.stringify({ phone: PHONE, updatedAt: quotedAt.toISOString(), messages: [{ from: "customer", text: "Quote please", at: new Date(quotedAt.getTime() - 1000).toISOString() }] }));
  await scheduleWhatsAppFollowUp(
    store,
    { phone: PHONE, name: "Alex Example", quoteId: id, amountLabel: options.amountLabel, bookingUrl: BOOKING_URL, journeyLabel: "Belfast City Hall → Dublin Airport" },
    60 * MINUTE,
    quotedAt,
  );
  const record = (await getWhatsAppFollowUp(store, PHONE))!;
  const quoteSnapshot = store.data.get(`quick-quote:id:${id}`)!.value;
  return { store, env, runner, quote, record, quoteSnapshot };
}

/** Cron tick then the runner's alarm, as on Cloudflare. */
async function cronThenRunner(ctx: Awaited<ReturnType<typeof setUp>>) {
  const cron = await processWhatsAppFollowUps(ctx.env as never);
  const duringCron = calls.length;
  await ctx.runner.runAlarms();
  return { cron, duringCron };
}

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  const inTenDays = londonDateTime(new Date(Date.now() + 10 * 24 * HOUR));
  const inFiveHours = londonDateTime(new Date(Date.now() + 5 * HOUR));
  const inTwelveDays = londonDateTime(new Date(Date.now() + 12 * 24 * HOUR));

  const cityHallToDublin = { pickupAddress: CITY_HALL, dropoffAddress: DUB, airportCode: "DUB" as const, fromAirport: false, outboundDate: inTenDays.date, outboundTime: "05:30", vehicleChoice: "Saloon" as const };

  await check("normal quotation: the cron hands it to the reply runner, which draws the personal picture", async () => {
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
    const { cron, duringCron } = await cronThenRunner(ctx);
    assert.deepEqual(cron, { sent: 0, queued: 1, skipped: 0 });
    assert.equal(duringCron, 0, "nothing is drawn or sent inside the cron (about 10 ms of processing there)");
    assert.equal(uploads().length, 1, "one personal picture, uploaded in the runner");
    const file = uploads()[0]!.form!.get("file") as File;
    assert.ok(file.size > 20_000, "a real picture");
    assert.equal(messages().length, 1, "one message");
    const sent = messages()[0]! as { interactive: any };
    assert.equal(sent.interactive.type, "cta_url");
    assert.equal(sent.interactive.header.type, "image");
    assert.ok(sent.interactive.header.image.id && !sent.interactive.header.image.link, "picture by media id, never a web address");
    assert.deepEqual(sent.interactive.action.parameters, { display_text: "Book now", url: BOOKING_URL }, "the original booking link, on the button");
    const body: string = sent.interactive.body.text;
    assert.match(body, /^Hi Alex, just checking in to see if you would still like to book your journey from Belfast City Hall to Dublin Airport\.\n\nYour fixed fare is \*£273\*\.\n\n\*What's included\*\n/);
    assert.match(body, /✓ Fixed fare – no extra charge for traffic/);
    assert.match(body, /✓ Pre-booked driver/);
    assert.match(body, /Road tolls/i);
    assert.match(body, /✓ 10 minutes' free waiting at pickup/);
    assert.match(body, /✓ Free cancellation up to 24 hours before collection/);
    assert.match(body, /If you have any questions or need to change anything, just reply and we'll be happy to help\.$/);
    assert.doesNotMatch(body, /https?:\/\//, "no visible link in the text");
    assert.doesNotMatch(body, /5%|discount|off\b/i, "no discount");
    assert.equal(sent.interactive.footer.text, "Tap Book now to pay securely. Valid for another 22 hours.", "24-hour quote, 65 minutes on: 22 hours left");
    // Nothing re-priced, no new quotation, the expiry not restarted.
    assert.equal(ctx.store.data.get(`quick-quote:id:${ctx.quote.id}`)!.value, ctx.quoteSnapshot, "the stored quotation is untouched");
    assert.equal([...ctx.store.data.keys()].filter((k) => k.startsWith("quick-quote:id:")).length, 1, "no new quotation");
    const chat = JSON.parse(ctx.store.data.get(`whatsapp:chat:${PHONE}`)!.value);
    assert.match(chat.messages.at(-1).text, /\[Reminder \| Quotation picture \| Button: Book now\]$/);
  });

  await check("one reminder only: a second cron tick and a repeated runner job send nothing more", async () => {
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
    await cronThenRunner(ctx);
    assert.equal(messages().length, 1);
    const again = await cronThenRunner(ctx);
    assert.deepEqual(again.cron, { sent: 0, queued: 0, skipped: 0 }, "nothing left to pick up");
    // The same job delivered to the runner twice (a retry): still one message.
    await ctx.runner.runnerFor(PHONE).fetch(new Request("https://whatsapp-runner/enqueue", { method: "POST", body: JSON.stringify({ kind: "whatsapp-follow-up", record: ctx.record }) }));
    await ctx.runner.runnerFor(PHONE).fetch(new Request("https://whatsapp-runner/enqueue", { method: "POST", body: JSON.stringify({ kind: "whatsapp-follow-up", record: ctx.record }) }));
    await ctx.runner.runAlarms();
    assert.equal(messages().length, 1, "never a duplicate");
    assert.equal(uploads().length, 1);
  });

  await check("short-notice quotation: the real time left (2-hour hold), no restart, no free cancellation", async () => {
    const ctx = await setUp({ journey: { ...cityHallToDublin, outboundDate: inFiveHours.date, outboundTime: inFiveHours.time }, amountLabel: "£273", linkHours: 2 });
    await cronThenRunner(ctx);
    const sent = messages()[0]! as { interactive: any };
    assert.equal(sent.interactive.header.type, "image");
    // 55 minutes left, give or take the few milliseconds the test itself takes (rounded down, never up).
    assert.match(sent.interactive.footer.text, /^Tap Book now to pay securely\. Valid for another 5[45] minutes\.$/, "2-hour hold, 65 minutes on");
    assert.doesNotMatch(sent.interactive.body.text, /cancellation/i, "inside 24 hours: not offered");
    assert.doesNotMatch(sent.interactive.body.text, /held for 2 hours/, "the original 2-hour note is not repeated");
    assert.equal(ctx.store.data.get(`quick-quote:id:${ctx.quote.id}`)!.value, ctx.quoteSnapshot);
  });

  await check("return quotation: return wording, return fare, both legs in the picture's journey", async () => {
    const ctx = await setUp({
      journey: { ...cityHallToDublin, returnJourney: true, returnDate: inTwelveDays.date, returnTime: "21:40", passengers: 4, suitcases: 4, vehicleChoice: "Estate" as never },
      amountLabel: "£519",
      linkHours: 24,
    });
    await cronThenRunner(ctx);
    const body: string = (messages()[0] as any).interactive.body.text;
    assert.match(body, /book your return journey from Belfast City Hall to Dublin Airport\./);
    assert.match(body, /Your fixed return fare is \*£519\*\./);
    assert.match(body, /✓ Outward: 10 minutes' free waiting at pickup/);
    assert.match(body, /✓ Return: up to 60 minutes' free waiting after landing/);
    assert.match(body, /Flight monitoring/);
  });

  await check("airport collection: flight monitoring and 60 minutes from landing; terminal pick-up when in the fare", async () => {
    const ctx = await setUp({
      journey: { pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true, outboundDate: inTenDays.date, outboundTime: "14:35", terminalAccessIncluded: true, vehicleChoice: "Saloon" },
      amountLabel: "£54",
      linkHours: 24,
    });
    await cronThenRunner(ctx);
    const body: string = (messages()[0] as any).interactive.body.text;
    assert.match(body, /book your journey from Belfast International Airport to Lisburn\./, "town only, never the house number");
    assert.doesNotMatch(body, /12 Example Street/);
    assert.match(body, /✓ Terminal pick-up included – no extra airport access fee/);
    assert.match(body, /✓ Flight monitoring/);
    assert.match(body, /✓ Up to 60 minutes' free waiting after landing/);
    assert.doesNotMatch(body, /10 minutes/);
  });

  await check("never sent for paid, cancelled, expired, expiring, superseded, paused, quiet-window or chatting customers", async () => {
    const cases: [string, (ctx: Awaited<ReturnType<typeof setUp>>) => Promise<void>, Parameters<typeof setUp>[0]?][] = [
      ["paid", async () => {}, { journey: cityHallToDublin, amountLabel: "£273", linkHours: 24, status: "paid" }],
      ["cancelled", async () => {}, { journey: cityHallToDublin, amountLabel: "£273", linkHours: 24, status: "cancelled" }],
      ["expired", async () => {}, { journey: cityHallToDublin, amountLabel: "£273", linkHours: 1 }],
      ["under 15 minutes left", async () => {}, { journey: cityHallToDublin, amountLabel: "£273", linkHours: 1.25 }],
      ["outside WhatsApp's 24-hour window", async () => {}, { journey: cityHallToDublin, amountLabel: "£273", linkHours: 48, agoMs: 24 * HOUR }],
      ["assistant paused (owner replied)", async (ctx) => { await ctx.store.put(`whatsapp:paused:${PHONE}`, "1"); }],
      ["follow-ups switched off", async (ctx) => { ctx.env.WHATSAPP_FOLLOW_UP_MINUTES = "off"; }],
      ["assistant switched off", async (ctx) => { ctx.env.WHATSAPP_BOT_ENABLED = "false"; }],
    ];
    for (const [name, arrange, options] of cases) {
      const ctx = await setUp(options ?? { journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
      await arrange(ctx);
      await cronThenRunner(ctx);
      assert.equal(calls.length, 0, `${name}: nothing sent`);
    }
    // Picked up by the cron, then the customer writes (a question, "stop", "booked elsewhere") before the runner sends.
    for (const text of ["STOP", "Can I add a child seat?"]) {
      const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
      await processWhatsAppFollowUps(ctx.env as never);
      await appendWhatsAppChat(ctx.store, PHONE, { from: "customer", text });
      await ctx.runner.runAlarms();
      assert.equal(calls.length, 0, `customer wrote "${text}": dropped`);
    }
    // Superseded: a newer quotation was sent (with its own reminder) between pick-up and sending.
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
    await processWhatsAppFollowUps(ctx.env as never);
    await scheduleWhatsAppFollowUp(ctx.store, { ...ctx.record, quoteId: "abcdef".padEnd(32, "0") }, 60 * MINUTE);
    await ctx.runner.runAlarms();
    assert.equal(calls.length, 0, "superseded: dropped");
    // Paid between pick-up and sending.
    const paid = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
    await processWhatsAppFollowUps(paid.env as never);
    await saveQuickQuote(paid.store, { ...paid.quote, status: "paid" });
    await paid.runner.runAlarms();
    assert.equal(calls.length, 0, "paid in the meantime: dropped");
  });

  await check("text fallback: WhatsApp refuses the picture and the banner, so the text reminder goes (with the original link)", async () => {
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
    await processWhatsAppFollowUps(ctx.env as never);
    answers = [ok({ id: "MEDIA1" }), refuse(400), refuse(400), ok({ messages: [{ id: "wamid.TEXT" }] })];
    await ctx.runner.runAlarms();
    const sent = messages();
    assert.equal(sent.length, 3, "picture message, banner message, then the text");
    assert.equal(sent[2]!.type, "text");
    assert.match(sent[2]!.text.body, /^Hi Alex, just checking in/);
    assert.match(sent[2]!.text.body, /Book securely here \(valid for another 22 hours\):\nhttps:\/\/www\.myairporttaxini\.co\.uk\/book-quote\/\?id=/);
  });

  await check("no answer from WhatsApp: it may have arrived, so nothing else is sent", async () => {
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24 });
    await processWhatsAppFollowUps(ctx.env as never);
    answers = [ok({ id: "MEDIA1" }), new Error("network timeout")];
    await ctx.runner.runAlarms();
    assert.equal(messages().length, 1, "one attempt, no text after it");
    await cronThenRunner(ctx);
    assert.equal(messages().length, 1, "and never retried later");
  });

  await check("picture quotations switched off: the text reminder only (the quick way back)", async () => {
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24, envExtra: { WHATSAPP_QUOTE_CARD: "off" } });
    const { cron } = await cronThenRunner(ctx);
    assert.deepEqual(cron, { sent: 1, queued: 0, skipped: 0 });
    assert.equal(uploads().length, 0);
    assert.equal(messages().length, 1);
    assert.equal(messages()[0]!.type, "text");
  });

  await check("without the reply runner: the branded message with the brand banner (no picture drawn in the cron)", async () => {
    const ctx = await setUp({ journey: cityHallToDublin, amountLabel: "£273", linkHours: 24, runner: false });
    const { cron } = await cronThenRunner(ctx);
    assert.deepEqual(cron, { sent: 1, queued: 0, skipped: 0 });
    assert.equal(uploads().length, 0);
    const sent = messages()[0]! as { interactive: any };
    assert.equal(sent.interactive.header.image.link, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
    assert.match(sent.interactive.body.text, /\n2 passengers · 2 suitcases · Standard Saloon \(Sedan\)\n/, "without the picture, the text carries the details");
  });

  await check("wording helpers: validity rounds down; no journey, no benefit claimed", () => {
    const now = new Date("2027-01-05T10:00:00Z");
    assert.equal(whatsAppFollowUpValidityLabel("2027-01-06T09:00:00Z", now), "23 hours");
    assert.equal(whatsAppFollowUpValidityLabel("2027-01-05T11:59:59Z", now), "1 hour");
    assert.equal(whatsAppFollowUpValidityLabel("2027-01-05T10:40:30Z", now), "40 minutes");
    assert.equal(whatsAppFollowUpValidityLabel(null, now), null);
    const record: WhatsAppFollowUp = { phone: PHONE, quoteId: "q", amountLabel: "£273", bookingUrl: BOOKING_URL, dueAt: "", lastCustomerAt: "" };
    assert.doesNotMatch(buildWhatsAppFollowUpText(record), /✓/);
    assert.equal(buildWhatsAppFollowUpCardText(record, { now }, true).footer, "Tap Book now to pay securely.");
    assert.match(buildWhatsAppFollowUpCardText(record, { now }, true).body, /^Hi, just checking in/);
  });

  console.log(`\n${passed} WhatsApp follow-up picture checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
