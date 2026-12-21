/**
 * Personalised WhatsApp picture cards on the booking templates (owner approval, 20 Dec 2026).
 * Every person, place, booking and number is made up (scripts/fixtures/fictional-customers.ts
 * style). WhatsApp and the Durable Object are stand-ins; nothing is sent anywhere.
 *
 * Run: npx tsx scripts/check-whatsapp-picture-cards.ts
 * Pictures are written to test-results/whatsapp-picture-cards/ for a look.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  PICTURE_CARD_KINDS,
  parsePictureCardSettings,
  pictureCardAllowed,
  type PictureCardKind,
} from "../shared/whatsapp-picture-cards";
import { buildBookingCardFacts, sampleBookingCardInput, type BookingCardBooking } from "../shared/whatsapp-booking-card";
import { layoutQuoteCard, renderQuoteCardPng, buildQuoteCardFacts } from "../shared/whatsapp-quote-card";
import {
  sendAddFlightNumberWhatsApp,
  sendBookingConfirmedWhatsApp,
  sendDriverArrivedWhatsApp,
  sendDriverOnTheWayWhatsApp,
} from "../workers/addresses/src/whatsapp-templates";
import { URGENT_BUDGET_MS, prepareJobsAfter, prepareTemplateCard, sendTemplateCardJob } from "../workers/addresses/src/whatsapp-template-cards";
import { isTemplateCardJob, type TemplateCardJob } from "../workers/addresses/src/whatsapp-template-card-queue";
import { handleOwnerPictureCards, savePictureCardSettings } from "../workers/addresses/src/whatsapp-picture-card-settings";

const OWNER = "447700900199"; // Owner Sample (made up)
const CUSTOMER = "447700900101"; // Alex Example
const REF = "MAT-0101-TEST";
const TOKEN = "tok-0101-example";
const OUT = "test-results/whatsapp-picture-cards";

type Entry = { value: string };
function memoryKv() {
  const data = new Map<string, Entry>();
  const kv = {
    data,
    async get(key: string, type?: string) {
      const hit = data.get(key);
      if (!hit) return null;
      return type === "json" ? JSON.parse(hit.value) : hit.value;
    },
    async put(key: string, value: string) {
      data.set(key, { value });
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  };
  return kv as typeof kv & KVNamespace;
}
function localStore() {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key: string) {
      return data.get(key);
    },
    async put(key: string, value: unknown) {
      data.set(key, value);
    },
    async delete(key: string) {
      return data.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      return new Map([...data].filter(([k]) => k.startsWith(prefix)));
    },
  };
}

const ALL_APPROVED = (() => {
  const names = [
    "mat_booking_confirmed",
    "mat_add_flight_number",
    "mat_journey_reminder",
    "mat_airport_pickup",
    "mat_driver_details",
    "mat_driver_on_the_way",
    "mat_driver_on_the_way_live",
    "mat_driver_arrived",
    "mat_driver_arrived_airport",
  ];
  return names.flatMap((name) => [{ name, status: "APPROVED", language: "en_GB" }, { name: `${name}_v2`, status: "APPROVED", language: "en_GB" }]);
})();

type Call = { url: string; body: any };
type Answer = Response | Error | (() => Promise<Response>);
function whatsApp(options: { messages?: Answer[]; media?: Answer[] } = {}) {
  const messages = [...(options.messages ?? [])];
  const media = [...(options.media ?? [])];
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = String(url);
    if (u.includes("/configs/templates")) return new Response(JSON.stringify({ waba_templates: ALL_APPROVED }), { status: 200 });
    let body: any = null;
    try {
      body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    } catch {
      body = init.body;
    }
    calls.push({ url: u, body });
    const queue = u.endsWith("/media") ? media : messages;
    const next = queue.shift();
    const answer = typeof next === "function" ? await next() : next;
    if (answer instanceof Error) throw answer;
    if (answer) return answer;
    return u.endsWith("/media")
      ? new Response(JSON.stringify({ id: `media-${calls.length}` }), { status: 200 })
      : new Response(JSON.stringify({ messages: [{ id: `wamid.${calls.length}` }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, posts: () => calls.filter((c) => c.url.endsWith("/messages")), uploads: () => calls.filter((c) => c.url.endsWith("/media")) };
}
const refuse = () => new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });

/** A Durable Object namespace stand-in that records jobs (or fails, when told to). */
function runnerNamespace(mode: "accept" | "throw" | "reject" = "accept") {
  const jobs: TemplateCardJob[] = [];
  const names: string[] = [];
  const ns = {
    idFromName(name: string) {
      names.push(name);
      return name;
    },
    get() {
      return {
        async fetch(_url: string, init: RequestInit) {
          if (mode === "throw") throw new Error("runner unavailable");
          if (mode === "reject") return new Response("busy", { status: 503 });
          const job = JSON.parse(String(init.body));
          assert.ok(isTemplateCardJob(job));
          jobs.push(job);
          return new Response("queued", { status: 202 });
        },
      };
    },
  };
  return { ns: ns as unknown as DurableObjectNamespace, jobs, names };
}

const BOOKING: BookingCardBooking & Record<string, unknown> = {
  paymentReference: REF,
  status: "confirmed",
  paymentMethod: "FULL_ONLINE",
  customerName: "Alex Example",
  mobileNumber: "07700 900101",
  pickupLabel: "14 Sample Road, Lisburn BT27 4ZZ",
  dropoffLabel: "Belfast International Airport (BFS)",
  returnJourney: false,
  tripDate: "2027-02-10",
  tripTime: "04:15",
  passengers: 3,
  suitcases: 2,
  vehicle: "saloon",
  flightNumber: "ZZ1234",
};
const TRACKED = {
  token: TOKEN,
  paymentReference: REF,
  customerName: "Alex Example",
  customerMobile: "07700 900101",
  pickupLabel: BOOKING.pickupLabel,
  dropoffLabel: BOOKING.dropoffLabel,
  tripDate: BOOKING.tripDate,
  tripTime: BOOKING.tripTime,
  journeyLeg: "outbound",
};

function setUp(runner = runnerNamespace(), mode: "off" | "owner" | "on" = "on", customer = CUSTOMER) {
  const store = memoryKv();
  const env = { TRACKING_STORE: store, D360_API_KEY: "test-key", WHATSAPP_REPLY_RUNNER: runner.ns, OWNER_APPROVAL_WHATSAPP: "07700 900199" };
  const ready = (async () => {
    await store.put(`booking:ref:${REF}`, JSON.stringify(BOOKING));
    await store.put(`track:job:${TOKEN}`, JSON.stringify(TRACKED));
    if (mode !== "off") await savePictureCardSettings(store, { mode });
  })();
  return { store, env, runner, ready, customer };
}

const confirm = (mobile = "07700 900101") => ({
  paymentReference: REF,
  customerReference: "MAT-0101",
  customerName: "Alex Example",
  mobile,
  tripDate: BOOKING.tripDate,
  tripTime: BOOKING.tripTime,
  pickupLabel: BOOKING.pickupLabel,
  dropoffLabel: BOOKING.dropoffLabel,
  manageToken: "manage-0101",
});

function texts(kind: PictureCardKind, booking?: Partial<BookingCardBooking>): string {
  const input = sampleBookingCardInput(kind);
  const facts = buildBookingCardFacts({ ...input, booking: input.booking ? { ...input.booking, ...booking } : null });
  return facts ? layoutQuoteCard(facts).texts.map((t) => t.text).join(" | ") : "";
}

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  await check("settings: off unless switched on; Owner only reaches the verified owner mobile alone; one message can be switched off", () => {
    const off = parsePictureCardSettings(null);
    assert.equal(off.mode, "off");
    assert.equal(parsePictureCardSettings({ mode: "yes" }).mode, "off", "anything unreadable is off");
    for (const kind of PICTURE_CARD_KINDS) assert.equal(pictureCardAllowed(off, kind, CUSTOMER, OWNER), false);
    const owner = parsePictureCardSettings({ mode: "owner" });
    assert.equal(pictureCardAllowed(owner, "booking_confirmed", "+44 7700 900199", "07700 900199"), true);
    assert.equal(pictureCardAllowed(owner, "booking_confirmed", CUSTOMER, "07700 900199"), false);
    assert.equal(pictureCardAllowed(owner, "booking_confirmed", OWNER, ""), false, "no owner number: nobody");
    const one = parsePictureCardSettings({ mode: "on", kinds: { driver_arrived: false, nonsense: true } });
    assert.equal(pictureCardAllowed(one, "driver_arrived", CUSTOMER, OWNER), false);
    assert.equal(pictureCardAllowed(one, "driver_on_the_way", CUSTOMER, OWNER), true);
    assert.deepEqual(Object.keys(one.kinds), ["driver_arrived"]);
  });

  await check("cards show towns, never a house number, postcode, customer name or phone number", () => {
    for (const kind of PICTURE_CARD_KINDS) {
      const all = texts(kind);
      assert.ok(all, `${kind} has a card`);
      assert.doesNotMatch(all, /\b12 Example|Example Avenue|BT1|\b1AA\b|07700|\+44|Alex/i, `${kind}: ${all}`);
    }
    const facts = buildBookingCardFacts({ kind: "journey_reminder", booking: BOOKING, job: TRACKED as never })!;
    assert.equal(facts.from, "Lisburn");
    assert.equal(facts.to, "Belfast International Airport");
  });

  await check("cards reflect the booking: paid or deposit, vehicle, party, flight; nothing unconfirmed", () => {
    assert.match(texts("booking_confirmed"), /BOOKING CONFIRMED \| Paid \| Business Class/);
    assert.match(texts("booking_confirmed", { paymentMethod: "DEPOSIT_CASH" }), /Deposit paid/);
    assert.match(texts("booking_confirmed"), /2 passengers · 2 suitcases/);
    assert.match(texts("journey_reminder"), /Flight EI3328/);
    assert.doesNotMatch(texts("journey_reminder"), /Collection 05:30/, "the time is the big figure, not repeated");
    assert.doesNotMatch(texts("booking_confirmed", { vehicle: null }), /Saloon|Business|Estate|7 Seater/, "no vehicle on record, none shown");
    assert.doesNotMatch(texts("journey_reminder", { flightNumber: null }), /Flight/, "no flight on record, none shown");
    assert.doesNotMatch(texts("booking_confirmed", { passengers: null, suitcases: null }), /passenger|suitcase/);
    const driver = texts("driver_details");
    assert.match(driver, /YOUR DRIVER \| Sam \| Black Skoda Superb/);
    assert.match(driver, /Reg AB12/);
    assert.doesNotMatch(driver, /CDE|Example/, "the registration is shortened as in the template, the surname never drawn");
  });

  await check("no card (the usual banner) when the booking is not what the message assumes", () => {
    for (const status of ["cancelled", "refunded", "refunded_active"]) {
      for (const kind of PICTURE_CARD_KINDS) assert.equal(texts(kind, { status }), "", `${kind} ${status}`);
    }
    assert.equal(texts("booking_confirmed", { status: "partially_refunded" }), "", "a confirmation card only for a confirmed booking");
    assert.ok(texts("driver_on_the_way", { status: "partially_refunded" }), "still travelling: driver updates keep their card");
    assert.equal(texts("add_flight_number", { flightNumber: "EI3329" }), "", "flight already added: the request card would be wrong");
    assert.equal(buildBookingCardFacts({ kind: "driver_details", booking: BOOKING, driver: {} }), null, "no driver facts: no driver card");
    assert.equal(buildBookingCardFacts({ kind: "booking_confirmed", booking: null }), null, "no booking record: no confirmation card");
    // The way back is the airport collection: the card follows that leg.
    const back = buildBookingCardFacts({
      kind: "add_flight_number",
      booking: { ...BOOKING, pickupLabel: "14 Sample Road, Lisburn BT27 4ZZ", dropoffLabel: "Dublin Airport", returnJourney: true, returnDate: "2027-02-17", returnTime: "21:10", returnFlightNumber: null },
    })!;
    assert.equal(back.from, "Dublin Airport");
    assert.equal(back.to, "Lisburn");
    assert.equal(back.legs[0]!.dateLabel, "Wed 17 Feb");
  });

  await check("every card fits: no text runs past its space, even with long names", () => {
    const long: Partial<BookingCardBooking> = {
      pickupLabel: "The Very Long Named Country House Hotel and Spa Estate, Ballyexample",
      dropoffLabel: "Dublin Airport Terminal Two Departures",
      vehicle: "Business Class",
    };
    for (const kind of PICTURE_CARD_KINDS) {
      for (const extra of [{}, long]) {
        const input = sampleBookingCardInput(kind);
        const facts = buildBookingCardFacts({ ...input, booking: { ...input.booking!, ...extra } });
        if (!facts) continue;
        for (const t of layoutQuoteCard(facts).texts) assert.ok(t.width <= t.maxWidth + 0.5, `${kind} ${t.role}: ${t.text}`);
        for (const t of layoutQuoteCard(facts).texts) assert.ok(t.size >= 36, `${kind} ${t.role} readable`);
        for (const t of layoutQuoteCard(facts).texts.filter((x) => !x.role.startsWith("route"))) {
          assert.ok(t.baseline + t.size * 0.25 <= 458, `${kind} ${t.role} stays above the green band`);
        }
      }
    }
  });

  await check("the quotation picture is unchanged by the new optional fields", () => {
    const facts = buildQuoteCardFacts(
      { pickupAddress: "Belfast City Hall, Belfast", dropoffAddress: "Dublin Airport", outboundDate: "2027-01-14", outboundTime: "05:30", passengers: 2, suitcases: 2 } as never,
      "£95",
    );
    assert.equal(facts.fareSizes, undefined);
    assert.equal(facts.extraLines, undefined);
    const fare = layoutQuoteCard(facts).texts.find((t) => t.role === "fare")!;
    assert.equal(fare.size, 216, "fare still drawn from 216");
  });

  await check("pictures render for every message (written out to look at), each in well under a second", async () => {
    mkdirSync(OUT, { recursive: true });
    for (const kind of PICTURE_CARD_KINDS) {
      const facts = buildBookingCardFacts(sampleBookingCardInput(kind))!;
      const started = performance.now();
      const png = await renderQuoteCardPng(facts);
      const ms = performance.now() - started;
      assert.ok(png.length > 5000 && png.length < 400_000, `${kind} ${png.length} bytes`);
      assert.ok(ms < 1000, `${kind} ${ms} ms`);
      writeFileSync(`${OUT}/${kind}.png`, png);
    }
  });

  await check("switched off: the template goes exactly as before (banner link), nothing queued", async () => {
    const s = setUp(runnerNamespace(), "off");
    await s.ready;
    const wa = whatsApp();
    const result = await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    assert.equal(result.sent, true);
    assert.equal(s.runner.jobs.length, 0);
    const header = wa.posts()[0]!.body.template.components[0];
    assert.deepEqual(header, { type: "header", parameters: [{ type: "image", image: { link: "https://www.myairporttaxini.co.uk/whatsapp/header.jpg" } }] });
    assert.equal(wa.posts()[0]!.body.template.name, "mat_booking_confirmed_v2");
  });

  await check("Owner only: a customer's message is unchanged; the owner's own booking is queued for a card", async () => {
    const s = setUp(runnerNamespace(), "owner");
    await s.ready;
    const wa = whatsApp();
    await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    assert.equal(s.runner.jobs.length, 0);
    assert.equal(wa.posts().length, 1);
    const s2 = setUp(runnerNamespace(), "owner");
    await s2.ready;
    const wa2 = whatsApp();
    const r = await sendBookingConfirmedWhatsApp(s2.env as never, confirm("07700 900199"), wa2.fetchImpl);
    assert.deepEqual(r, { sent: true, queued: true });
    assert.equal(wa2.posts().length, 0, "nothing sent inline");
    assert.equal(s2.runner.jobs.length, 1);
    assert.equal(s2.runner.names.at(-1), `cards:${OWNER}`, "its own runner, not the chat runner");
  });

  await check("queued once: a second trigger, a retry or a cron re-run sends nothing", async () => {
    const s = setUp();
    await s.ready;
    const wa = whatsApp();
    const first = await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    const again = await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    const both = await Promise.all([sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl), sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl)]);
    assert.equal(first.sent, true);
    assert.deepEqual(again, { sent: false, reason: "already_sent" });
    assert.ok(both.every((r) => !r.sent));
    assert.equal(s.runner.jobs.length, 1);
    assert.equal(wa.posts().length, 0);
  });

  await check("runner unavailable or busy: sent straight away with the banner, and a late job then sends nothing", async () => {
    for (const mode of ["throw", "reject"] as const) {
      const s = setUp(runnerNamespace(mode));
      await s.ready;
      const wa = whatsApp();
      const r = await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
      assert.equal(r.sent, true, mode);
      assert.equal(wa.posts().length, 1);
      assert.equal(wa.posts()[0]!.body.template.components[0].parameters[0].image.link, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
      // Had the job reached the runner after all, its claim is gone:
      const late = await sendTemplateCardJob(
        s.env as never,
        { kind: "whatsapp-template-card", name: "mat_booking_confirmed", to: CUSTOMER, bodyParams: ["Alex"], markerKey: `whatsapp:tpl:mat_booking_confirmed:${REF}`, claim: "lost", queuedAt: new Date().toISOString(), source: { kind: "booking_confirmed", paymentReference: REF } },
        localStore(),
        { fetchImpl: wa.fetchImpl },
      );
      assert.equal(late.skipped, "claim_changed");
      assert.equal(wa.posts().length, 1, "still one message");
    }
  });

  async function queued(kind: "confirm" | "on_the_way" | "arrived" = "confirm") {
    const s = setUp();
    await s.ready;
    const wa = whatsApp();
    if (kind === "confirm") await sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl);
    if (kind === "on_the_way") await sendDriverOnTheWayWhatsApp(s.env as never, { jobKey: TOKEN, customerName: "Alex Example", mobile: "07700 900101" }, wa.fetchImpl);
    if (kind === "arrived") await sendDriverArrivedWhatsApp(s.env as never, { jobKey: TOKEN, customerName: "Alex Example", mobile: "07700 900101", pickupLabel: BOOKING.pickupLabel }, wa.fetchImpl);
    assert.equal(s.runner.jobs.length, 1, `${kind} queued`);
    return { ...s, job: s.runner.jobs[0]! };
  }

  await check("runner sends the same approved template with the picture as its header; the words and button are unchanged", async () => {
    const q = await queued();
    const wa = whatsApp();
    const local = localStore();
    const out = await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl });
    assert.equal(out.sent, true);
    assert.equal(out.header, "picture");
    assert.equal(wa.uploads().length, 1);
    const sent = wa.posts()[0]!.body;
    assert.equal(sent.template.name, "mat_booking_confirmed_v2");
    assert.deepEqual(sent.template.components[0], { type: "header", parameters: [{ type: "image", image: { id: "media-1" } }] });
    // Body and button exactly as the banner version would send them.
    const plain = whatsApp();
    const s = setUp(runnerNamespace(), "off");
    await s.ready;
    await sendBookingConfirmedWhatsApp(s.env as never, confirm(), plain.fetchImpl);
    assert.deepEqual(sent.template.components.slice(1), plain.posts()[0]!.body.template.components.slice(1));
    assert.ok(/^\d{4}-/.test(String(await q.store.get(q.job.markerKey))), "marker now says sent");
    const chat = (await q.store.get(`whatsapp:chat:${CUSTOMER}`, "json")) as { messages: { text: string }[] };
    assert.ok(chat.messages.length === 1, "recorded in the chat once");
    assert.doesNotMatch(JSON.stringify(sent), /https?:\/\/[^"]*\.png/, "no picture web address");
  });

  await check("picture cannot be made or uploaded: the banner goes instead, once, with no delay", async () => {
    for (const fault of ["upload", "render"] as const) {
      const q = await queued();
      // No party, vehicle or flight on record is fine; a failed upload or a picture error gives the banner.
      const wa = whatsApp({ media: fault === "upload" ? [refuse()] : [new Error("upload connection reset")] });
      const out = await sendTemplateCardJob(q.env as never, q.job, localStore(), { fetchImpl: wa.fetchImpl });
      assert.equal(out.sent, true, fault);
      assert.equal(out.header, "banner");
      assert.equal(wa.posts().length, 1);
      assert.equal(wa.posts()[0]!.body.template.components[0].parameters[0].image.link, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
    }
  });

  await check("WhatsApp refuses the picture message: sent again with the banner, exactly once", async () => {
    const q = await queued();
    const wa = whatsApp({ messages: [refuse()] });
    const out = await sendTemplateCardJob(q.env as never, q.job, localStore(), { fetchImpl: wa.fetchImpl });
    assert.equal(out.sent, true);
    assert.equal(out.header, "banner");
    assert.equal(wa.posts().length, 2);
    assert.ok("id" in wa.posts()[0]!.body.template.components[0].parameters[0].image);
    assert.ok("link" in wa.posts()[1]!.body.template.components[0].parameters[0].image);
  });

  await check("no answer from WhatsApp (timeout): never sent again, by this job, a retry or a later trigger", async () => {
    const q = await queued();
    const local = localStore();
    const wa = whatsApp({ messages: [new Error("network timeout")] });
    const out = await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl });
    assert.equal(out.sent, false);
    const postsAfterTimeout = wa.posts().length;
    const retry = await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl });
    assert.ok(retry.skipped);
    const trigger = await sendBookingConfirmedWhatsApp(q.env as never, confirm(), wa.fetchImpl);
    assert.deepEqual(trigger, { sent: false, reason: "already_sent" });
    assert.equal(wa.posts().length, postsAfterTimeout, "nothing more went out");
  });

  await check("refused outright (both picture and banner): the marker is freed, as before, so the next trigger may try", async () => {
    const q = await queued();
    const wa = whatsApp({ messages: [refuse(), refuse()] });
    const out = await sendTemplateCardJob(q.env as never, q.job, localStore(), { fetchImpl: wa.fetchImpl });
    assert.equal(out.sent, false);
    assert.equal(await q.store.get(q.job.markerKey), null);
  });

  await check("the same job twice in the runner: one message", async () => {
    const q = await queued();
    const wa = whatsApp();
    const local = localStore();
    const [a, b] = [await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl }), await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl })];
    assert.equal(a.sent, true);
    assert.equal(b.skipped, "claim_changed");
    assert.equal(wa.posts().length, 1);
  });

  await check("cancelled, refunded or changed after the trigger: checked again and NOT sent (no banner substitute); marker freed for a fresh trigger", async () => {
    for (const change of [{ status: "cancelled" }, { status: "refunded" }, { tripTime: "06:45" }, { pickupLabel: "1 Other Street, Lisburn" }]) {
      const q = await queued();
      await q.store.put(`booking:ref:${REF}`, JSON.stringify({ ...BOOKING, ...change }));
      const wa = whatsApp();
      const out = await sendTemplateCardJob(q.env as never, q.job, localStore(), { fetchImpl: wa.fetchImpl });
      assert.equal(out.sent, false, JSON.stringify(change));
      assert.equal(out.skipped, "no_longer_valid");
      assert.equal(wa.posts().length + wa.uploads().length, 0, "nothing sent, nothing drawn");
      assert.equal(await q.store.get(q.job.markerKey), null, "a fresh trigger can send the current details");
    }
    // Journey removed (cancelled) before a driver update goes: not sent.
    const q = await queued("on_the_way");
    await q.store.delete(`track:job:${TOKEN}`);
    const wa = whatsApp();
    assert.equal((await sendTemplateCardJob(q.env as never, q.job, localStore(), { fetchImpl: wa.fetchImpl })).skipped, "no_longer_valid");
    // Only facts the message quotes count: the on-the-way message (first name only) still goes after a time change.
    const q2 = await queued("on_the_way");
    await q2.store.put(`track:job:${TOKEN}`, JSON.stringify({ ...TRACKED, tripTime: "06:45" }));
    const wa2 = whatsApp();
    const out2 = await sendTemplateCardJob(q2.env as never, q2.job, localStore(), { fetchImpl: wa2.fetchImpl });
    assert.equal(out2.sent, true);
    assert.equal(out2.header, "picture", "card drawn from the booking as it is now");
  });

  await check("flight number request: suppressed when the flight was given before it went", async () => {
    const s = setUp();
    await s.ready;
    await s.store.put(`booking:ref:${REF}`, JSON.stringify({ ...BOOKING, flightNumber: null, pickupLabel: "Belfast International Airport (BFS)", dropoffLabel: "14 Sample Road, Lisburn BT27 4ZZ" }));
    const wa = whatsApp();
    await sendAddFlightNumberWhatsApp(s.env as never, { paymentReference: REF, customerReference: "MAT-0101", customerName: "Alex Example", mobile: "07700 900101", collectionDate: BOOKING.tripDate, collectionTime: BOOKING.tripTime, manageToken: "manage-0101" }, wa.fetchImpl);
    const job = s.runner.jobs[0]!;
    await s.store.put(`booking:ref:${REF}`, JSON.stringify({ ...BOOKING, flightNumber: "ZZ1234", pickupLabel: "Belfast International Airport (BFS)", dropoffLabel: "14 Sample Road, Lisburn BT27 4ZZ" }));
    const out = await sendTemplateCardJob(s.env as never, job, localStore(), { fetchImpl: wa.fetchImpl });
    assert.equal(out.skipped, "no_longer_valid");
    assert.match(out.reason ?? "", /flight number has already been given/);
    assert.equal(wa.posts().length, 0);
  });

  await check("two triggers that both got past the KV check reach the same runner: one message", async () => {
    const s = setUp();
    await s.ready;
    const wa = whatsApp();
    // Both triggers read an empty marker before either wrote (KV is not atomic).
    const realGet = s.store.get.bind(s.store);
    let gate = 0;
    (s.store as any).get = async (k: string, t?: string) => (k.startsWith("whatsapp:tpl:") && gate++ < 2 ? null : realGet(k, t));
    await Promise.all([sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl), sendBookingConfirmedWhatsApp(s.env as never, confirm(), wa.fetchImpl)]);
    (s.store as any).get = realGet;
    assert.equal(s.runner.jobs.length, 2, "both queued");
    const local = localStore();
    const outs = [];
    for (const job of s.runner.jobs) {
      // Worst case: each job believes it still holds the claim.
      await s.store.put(job.markerKey, `card:${job.claim}`);
      outs.push(await sendTemplateCardJob(s.env as never, job, local, { fetchImpl: wa.fetchImpl }));
    }
    assert.equal(outs.filter((o) => o.sent).length, 1);
    assert.equal(wa.posts().length, 1);
  });

  await check("driver updates: the picture now has 6 seconds; a slower picture gives way to the banner, once", async () => {
    assert.equal(URGENT_BUDGET_MS, 6000);
    // 4.5 seconds (longer than the old 3-second allowance): the picture goes.
    const q0 = await queued("arrived");
    const medium = () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ id: "media-medium" }), { status: 200 })), 4500));
    const wa0 = whatsApp({ media: [medium] });
    const out0 = await sendTemplateCardJob(q0.env as never, q0.job, localStore(), { fetchImpl: wa0.fetchImpl });
    assert.equal(out0.header, "picture");
    assert.ok((out0.pictureMs ?? 0) >= 4400, `picture time recorded: ${out0.pictureMs}`);
    // 9 seconds: the banner within 6 seconds and a bit, sent once, with the reason recorded.
    const q = await queued("arrived");
    const slow = () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ id: "late" }), { status: 200 })), 9000));
    const wa = whatsApp({ media: [slow] });
    const started = Date.now();
    const out = await sendTemplateCardJob(q.env as never, q.job, localStore(), { fetchImpl: wa.fetchImpl });
    const took = Date.now() - started;
    assert.equal(out.header, "banner");
    assert.equal(out.pictureError, "picture took longer than 6 seconds");
    assert.ok(took < 6600, `${took} ms`);
    assert.equal(wa.posts().length, 1, "one message");
    // Already waited 20 seconds in the queue: straight out with the banner, no picture attempted.
    const q2 = await queued("on_the_way");
    const wa2 = whatsApp();
    const old = { ...q2.job, queuedAt: new Date(Date.now() - 25_000).toISOString() };
    const out2 = await sendTemplateCardJob(q2.env as never, old, localStore(), { fetchImpl: wa2.fetchImpl });
    assert.equal(out2.header, "banner");
    assert.equal(wa2.uploads().length, 0);
  });

  await check("prepared in advance: after a booking card goes, both driver pictures are drawn (nothing sent); the driver update then goes at once with the picture", async () => {
    const q = await queued();
    const local = localStore();
    const wa = whatsApp();
    const first = await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl });
    assert.equal(first.sent, true);
    const prepares = prepareJobsAfter(q.job, first, new Date().toISOString());
    assert.deepEqual(prepares.map((p) => p.cardKind), ["driver_on_the_way", "driver_arrived"]);
    const postsBefore = wa.posts().length;
    for (const p of prepares) assert.equal((await prepareTemplateCard(q.env as never, p, local, { fetchImpl: wa.fetchImpl })).prepared, true);
    assert.equal(wa.posts().length, postsBefore, "preparing sends nothing");
    assert.equal(wa.uploads().length, 3, "booking card + two driver pictures");
    // Preparing again reuses them: nothing drawn twice.
    assert.equal((await prepareTemplateCard(q.env as never, prepares[0]!, local, { fetchImpl: wa.fetchImpl })).reused, true);
    assert.equal(wa.uploads().length, 3);

    // The driver taps "on the way": same runner store, the prepared picture goes, no upload, no waiting.
    const s = setUp();
    await s.ready;
    const wa2 = whatsApp();
    await sendDriverOnTheWayWhatsApp(s.env as never, { jobKey: TOKEN, customerName: "Alex Example", mobile: "07700 900101" }, wa2.fetchImpl);
    const job = s.runner.jobs[0]!;
    // The job is run against the runner store that holds the prepared pictures (same made-up booking).
    await q.store.put(job.markerKey, `card:${job.claim}`);
    const sent = await sendTemplateCardJob(q.env as never, job, local, { fetchImpl: wa2.fetchImpl });
    assert.equal(sent.sent, true);
    assert.equal(sent.header, "picture");
    assert.equal(sent.prepared, true);
    assert.equal(wa2.uploads().length, 0, "no upload at the moment of sending");
    assert.ok((sent.pictureMs ?? 99) < 500, `picture ready in ${sent.pictureMs} ms`);
    assert.deepEqual(prepareJobsAfter(job, sent, "x").map((p) => p.cardKind), ["driver_arrived"]);
  });

  await check("prepared pictures are only used while still exactly right; switched off or cancelled means nothing drawn", async () => {
    const q = await queued();
    const local = localStore();
    const wa = whatsApp();
    const first = await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa.fetchImpl });
    for (const p of prepareJobsAfter(q.job, first, new Date().toISOString())) await prepareTemplateCard(q.env as never, p, local, { fetchImpl: wa.fetchImpl });
    const uploads = wa.uploads().length;
    // The collection time changes after the pictures were prepared: a fresh picture, never the old one.
    await q.store.put(`track:job:${TOKEN}`, JSON.stringify({ ...TRACKED, tripDate: "2027-02-11" }));
    await q.store.put(`booking:ref:${REF}`, JSON.stringify({ ...BOOKING, tripDate: "2027-02-11" }));
    const s = setUp();
    await s.ready;
    await sendDriverOnTheWayWhatsApp(s.env as never, { jobKey: TOKEN, customerName: "Alex Example", mobile: "07700 900101" }, whatsApp().fetchImpl);
    const job = s.runner.jobs[0]!;
    await q.store.put(job.markerKey, `card:${job.claim}`);
    const out = await sendTemplateCardJob(q.env as never, job, local, { fetchImpl: wa.fetchImpl });
    assert.equal(out.header, "picture");
    assert.equal(out.prepared, false, "drawn again from the changed booking");
    assert.equal(wa.uploads().length, uploads + 1);
    // Picture cards switched off: nothing prepared.
    const off = setUp(runnerNamespace(), "off");
    await off.ready;
    const p = prepareJobsAfter(q.job, first, "x")[0]!;
    assert.equal((await prepareTemplateCard(off.env as never, p, localStore(), { fetchImpl: wa.fetchImpl })).skipped, "picture cards off");
    // Cancelled: nothing prepared, nothing sent.
    const c = setUp();
    await c.ready;
    await c.store.put(`booking:ref:${REF}`, JSON.stringify({ ...BOOKING, status: "cancelled" }));
    const wa3 = whatsApp();
    assert.equal((await prepareTemplateCard(c.env as never, p, localStore(), { fetchImpl: wa3.fetchImpl })).skipped, "no longer valid");
    assert.equal(wa3.calls.length, 0);
  });

  await check("a prepared picture WhatsApp refuses: the banner goes once, and that picture is forgotten", async () => {
    const q = await queued("on_the_way");
    const local = localStore();
    const wa = whatsApp();
    await prepareTemplateCard(q.env as never, { kind: "whatsapp-template-card-prepare", to: q.job.to, cardKind: "driver_on_the_way", source: q.job.source, queuedAt: "x" }, local, { fetchImpl: wa.fetchImpl });
    assert.equal([...local.data.keys()].filter((k) => k.startsWith("tplcard:media:")).length, 1);
    const wa2 = whatsApp({ messages: [refuse()] });
    const out = await sendTemplateCardJob(q.env as never, q.job, local, { fetchImpl: wa2.fetchImpl });
    assert.equal(out.sent, true);
    assert.equal(out.header, "banner");
    assert.equal(wa2.posts().length, 2);
    assert.equal([...local.data.keys()].filter((k) => k.startsWith("tplcard:media:")).length, 0);
  });

  await check("owner switch: Off, Owner only or On only; every change is logged; preview needs no customer data", async () => {
    const store = memoryKv();
    const env = { TRACKING_STORE: store, OWNER_APPROVAL_WHATSAPP: "07700 900199" };
    const get = await handleOwnerPictureCards(new Request("https://x/owner/whatsapp-centre/picture-cards"), env, "/owner/whatsapp-centre/picture-cards");
    const body = (await get.json()) as any;
    assert.equal(body.settings.mode, "off", "off by default");
    assert.equal(body.kinds.length, 7);
    const bad = await handleOwnerPictureCards(new Request("https://x/", { method: "POST", body: JSON.stringify({ settings: { mode: "everyone" } }) }), env, "/owner/whatsapp-centre/picture-cards");
    assert.equal(bad.status, 400);
    const save = await handleOwnerPictureCards(
      new Request("https://x/", { method: "POST", body: JSON.stringify({ settings: { mode: "owner", kinds: { driver_arrived: false } } }) }),
      env,
      "/owner/whatsapp-centre/picture-cards",
    );
    const saved = (await save.json()) as any;
    assert.equal(saved.settings.mode, "owner");
    assert.match(saved.change, /Off → Owner only; Driver arrived: off/);
    const after = (await (await handleOwnerPictureCards(new Request("https://x/"), env, "/owner/whatsapp-centre/picture-cards")).json()) as any;
    assert.equal(after.audit.length, 1);
    const preview = await handleOwnerPictureCards(new Request("https://x/", { method: "POST", body: JSON.stringify({ kind: "booking_confirmed" }) }), env, "/owner/whatsapp-centre/picture-cards/preview");
    assert.equal(preview.status, 503, "no runner: says so");
  });

  console.log(`\n${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
