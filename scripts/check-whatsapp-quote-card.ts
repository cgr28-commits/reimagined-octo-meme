/**
 * The WhatsApp quotation picture and its "Book now" message (owner-approved Design 3).
 * Every journey, person and number here is made up (scripts/fixtures/fictional-customers.ts style).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatQuoteBenefitLines, quoteBenefitsForQuotedJourney } from "../shared/quote-benefits";
import {
  QUOTE_CARD_BODY_MAX,
  QUOTE_CARD_BUTTON_MAX,
  QUOTE_CARD_FOOTER_MAX,
  QUOTE_CARD_HEIGHT,
  QUOTE_CARD_MIN_TEXT,
  QUOTE_CARD_WIDTH,
  buildQuoteCardFacts,
  buildQuoteCardInteractive,
  buildQuoteCardMessageText,
  layoutQuoteCard,
  quoteCardPlaceLabel,
  renderQuoteCardPng,
  type QuoteCardJourney,
} from "../shared/whatsapp-quote-card";
import { sendWhatsAppQuoteCard, whatsAppQuoteCardEnabledFor, whatsAppQuoteCardMode } from "../shared/whatsapp-quote-card-send";
import { QUOTE_CARD_FONT } from "../shared/quote-card-font";

const NOW = new Date("2027-01-05T10:00:00Z");
const BFS = "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB";
const BHD = "George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH";
const DUB = "Dublin Airport, Co. Dublin, Ireland";
const HOME = "12 Example Street, Lisburn BT28 1AA";
const BANNER = "https://www.myairporttaxini.co.uk/whatsapp/header.jpg";
const BOOKING_URL = "https://www.myairporttaxini.co.uk/book-quote/?id=0123456789abcdef0123456789abcdef0123456789abcdef";

const collection: QuoteCardJourney = { pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true, returnJourney: false, outboundDate: "2027-01-12", outboundTime: "14:35", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", terminalAccessIncluded: true };
const dropOff: QuoteCardJourney = { ...collection, pickupAddress: HOME, dropoffAddress: BFS, fromAirport: false, outboundTime: "08:15" };
const ordinary: QuoteCardJourney = { pickupAddress: "27 Example Park, Belfast BT9 6AA", dropoffAddress: "Belfast Grand Central Station, Belfast BT12 5AX", returnJourney: false, outboundDate: "2027-01-12", outboundTime: "18:00", passengers: 1, suitcases: 0, vehicleChoice: "Saloon" };
const dublinReturn: QuoteCardJourney = { pickupAddress: "4 Sample Avenue, Bangor BT20 3AA", dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, returnJourney: true, outboundDate: "2027-02-03", outboundTime: "04:30", returnDate: "2027-02-10", returnTime: "21:40", passengers: 4, suitcases: 4, vehicleChoice: "Estate" };
const longNames: QuoteCardJourney = { pickupAddress: "The Example Country House Hotel and Spa Resort, 100 Sample Road, Enniskillen BT74 6AA", dropoffAddress: BHD, airportCode: "BHD", fromAirport: false, returnJourney: false, outboundDate: "2027-03-21", outboundTime: "05:00", passengers: 6, suitcases: 6, vehicleChoice: "Minibus" };
const veryLong: QuoteCardJourney = { ...longNames, pickupAddress: `${"Example Hall ".repeat(30)}, 1 Sample Street, Omagh BT78 1AA`, dropoffAddress: `${"Sample House ".repeat(30)}, 2 Example Road, Newry BT34 1AA`, airportCode: null, returnJourney: true, returnDate: "2027-03-28", returnTime: "11:00" };
const noDate: QuoteCardJourney = { ...ordinary, outboundDate: "", outboundTime: "" };
const businessClass: QuoteCardJourney = { ...collection, vehicleType: "Business Class" };
const airportToAirport: QuoteCardJourney = { pickupAddress: BFS, dropoffAddress: BHD, airportCode: "BHD", fromAirport: false, returnJourney: false, outboundDate: "2027-01-12", outboundTime: "12:00", passengers: 1, suitcases: 1 };

const SCENARIOS: [string, QuoteCardJourney, string][] = [
  ["airport collection", collection, "£54"],
  ["airport drop-off", dropOff, "£54"],
  ["ordinary journey", ordinary, "£32"],
  ["Dublin return, estate", dublinReturn, "£237.50"],
  ["long hotel name, 7 Seater", longNames, "£1,250"],
  ["very long addresses, return", veryLong, "£1,234.50"],
  ["no date chosen", noDate, "£32"],
  ["Business Class", businessClass, "£120"],
  ["airport to airport", airportToAirport, "£45"],
];

let passed = 0;
async function check(name: string, run: () => void | Promise<void>) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

type Call = { url: string; headers: Record<string, string>; json?: Record<string, unknown>; form?: FormData };
/** A stand-in for the WhatsApp provider. `answers` are given out in order, one per request. */
function fakeProvider(answers: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    calls.push({ url: String(url), headers, ...(typeof init.body === "string" ? { json: JSON.parse(init.body) } : { form: init.body as FormData }) });
    const answer = answers.shift() ?? new Response(JSON.stringify({ error: { message: "unexpected call" } }), { status: 500 });
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const refuse = (status: number) => new Response(JSON.stringify({ error: { message: "refused", code: 131009 } }), { status });
const env = { D360_API_KEY: "test-key", WHATSAPP_QUOTE_CARD: "on" };
const messagesOf = (calls: Call[]) => calls.filter((call) => call.url.endsWith("/messages"));
const input = (journey: QuoteCardJourney, amountLabel = "£54") => ({ amountLabel, journey, now: NOW, linkHours: 24, bookingUrl: BOOKING_URL, staticBannerUrl: BANNER });

async function main() {
  await check("the picture is a 1200 x 628 PNG, small and quick to make", async () => {
    const started = performance.now();
    const png = await renderQuoteCardPng(buildQuoteCardFacts(collection, "£54", NOW));
    const ms = performance.now() - started;
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const view = new DataView(png.buffer, png.byteOffset);
    assert.deepEqual([view.getUint32(16), view.getUint32(20)], [QUOTE_CARD_WIDTH, QUOTE_CARD_HEIGHT]);
    assert.ok(png.length > 20_000 && png.length < 300_000, `size ${png.length}`);
    assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
    const again = await renderQuoteCardPng(buildQuoteCardFacts(collection, "£54", NOW));
    assert.equal(createHash("sha256").update(png).digest("hex"), createHash("sha256").update(again).digest("hex"), "same journey, same picture");
  });

  await check("everything fits: long addresses, returns, every vehicle, big fares, no date", () => {
    for (const [name, journey, amount] of SCENARIOS) {
      const facts = buildQuoteCardFacts(journey, amount, NOW);
      const layout = layoutQuoteCard(facts);
      for (const item of layout.texts) {
        assert.ok(item.width <= item.maxWidth + 0.5, `${name}: "${item.role}" is too wide`);
        if (item.role !== "fare") assert.ok(item.size >= QUOTE_CARD_MIN_TEXT, `${name}: "${item.role}" is drawn at ${item.size}px`);
        const left = item.align === "right" ? item.x - item.width : item.x;
        assert.ok(left >= 40 && left + item.width <= QUOTE_CARD_WIDTH - 40, `${name}: "${item.role}" leaves the picture`);
        assert.ok(item.baseline > item.size * 0.7 && item.baseline < QUOTE_CARD_HEIGHT - 12, `${name}: "${item.role}" baseline`);
      }
      const fare = layout.texts.find((item) => item.role === "fare")!;
      assert.ok(fare.size >= 96, `${name}: the fare stays large (${fare.size}px)`);
      const fareLeft = Math.min(...layout.texts.filter((item) => item.align === "right" && item.role !== "fare-caption").map((item) => item.x - item.width));
      for (const item of layout.texts.filter((entry) => /^(date|time|party)/.test(entry.role))) {
        assert.ok(item.x + item.width <= fareLeft - 30, `${name}: "${item.role}" runs into the fare`);
      }
      const lines = layout.texts.filter((entry) => /^(date|time|party)/.test(entry.role)).sort((a, b) => a.baseline - b.baseline);
      for (let i = 1; i < lines.length; i++) assert.ok(lines[i]!.baseline - lines[i - 1]!.baseline >= lines[i]!.size * 0.98, `${name}: lines overlap`);
      assert.ok(lines.every((line) => line.baseline < 458), `${name}: details stay above the route band`);
      for (const item of layout.texts.filter((entry) => entry.role.startsWith("route"))) assert.ok(item.baseline > 458 + item.size * 0.7, `${name}: route sits in the band`);
    }
  });

  await check("the picture names places at town level: never a house number", () => {
    assert.equal(quoteCardPlaceLabel(HOME), "Lisburn");
    assert.equal(quoteCardPlaceLabel("51 Example Rd, Ballygowan, Newtownards BT23 6AA, UK"), "Ballygowan");
    assert.equal(quoteCardPlaceLabel("Flat 3, 8 Sample Road, Antrim BT41 4AA"), "Antrim");
    assert.equal(quoteCardPlaceLabel("Europa Hotel, Great Victoria Street, Belfast BT2 7AP"), "Europa Hotel");
    assert.equal(quoteCardPlaceLabel(BFS, "BFS"), "Belfast International Airport");
    assert.equal(quoteCardPlaceLabel(BHD, "BHD"), "Belfast City Airport");
    assert.equal(quoteCardPlaceLabel("", null), "Your address");
    for (const [name, journey, amount] of SCENARIOS) {
      const facts = buildQuoteCardFacts(journey, amount, NOW);
      for (const address of [journey.pickupAddress, journey.dropoffAddress]) {
        const houseNumber = /^\s*(\d+[A-Za-z]?)\s/.exec(address ?? "")?.[1];
        if (houseNumber) assert.ok(![facts.from, facts.to].some((label) => new RegExp(`(^|\\s)${houseNumber}(\\s|$)`).test(label)), `${name}: house number in the picture`);
      }
      assert.doesNotMatch(`${facts.from} ${facts.to}`, /\bBT\d{1,2}\s?\d[A-Z]{2}\b/, `${name}: postcode in the picture`);
    }
  });

  await check("a flight landing time is never shown as a collection time, or the other way round", () => {
    const times = (journey: QuoteCardJourney) => layoutQuoteCard(buildQuoteCardFacts(journey, "£54", NOW)).texts.filter((item) => item.role.startsWith("time")).map((item) => item.text);
    assert.deepEqual(times(collection), ["Flight lands 14:35"]);
    assert.deepEqual(times(dropOff), ["Collection 08:15"]);
    assert.deepEqual(times(ordinary), ["Collection 18:00"]);
    assert.deepEqual(times(dublinReturn), ["Collection 04:30", "Flight lands 21:40"]);
    assert.deepEqual(times(airportToAirport), ["Flight lands 12:00"]);
    // Flags that disagree with the addresses: say neither.
    assert.deepEqual(times({ ...collection, pickupAddress: HOME, dropoffAddress: "4 Sample Avenue, Bangor BT20 3AA" }), ["Time 14:35"]);
    const returnText = buildQuoteCardMessageText({ amountLabel: "£237.50", journey: dublinReturn, now: NOW, linkHours: 24 }).body;
    assert.match(returnText, /Out: Wed 3 Feb · Collection 04:30\nBack: Wed 10 Feb · Flight lands 21:40/);
  });

  await check("banner fallback text stands on its own: fare, addresses, date, time, party, vehicle, compact benefits, how to book", () => {
    const text = buildQuoteCardMessageText({ amountLabel: "£54", journey: collection, now: NOW, linkHours: 24 });
    assert.equal(
      text.body,
      [
        "*£54 fixed fare*",
        `From: ${BFS}`,
        `To: ${HOME}`,
        "Tue 12 Jan · Flight lands 14:35",
        "2 passengers · 2 suitcases · Standard Saloon (Sedan)",
        "",
        "*What's included*",
        "✓ Fixed fare – no extra charge for traffic",
        "✓ Pre-booked driver",
        "✓ Live driver updates – on the way & arrived",
        "✓ Terminal pick-up included – no extra airport access fee",
        "✓ Flight monitoring",
        "✓ Up to 60 minutes' free waiting after landing",
        "✓ Complimentary Wi-Fi & phone charging, where available",
        "✓ Free cancellation up to 24 hours before collection",
        "",
        "Need to change anything? Simply reply to this message.",
      ].join("\n"),
    );
    assert.equal(text.footer, "Tap Book now to pay securely. Link valid for 24 hours.");
    assert.equal(text.button, "Book now");
    assert.doesNotMatch(text.body, /https?:\/\//, "the long booking address is behind the button, not in the text");
    for (const [name, journey, amount] of SCENARIOS) {
      const message = buildQuoteCardMessageText({ amountLabel: amount, journey, now: NOW, linkHours: 2, notes: ["⏳ Your pickup is less than 24 hours away."] });
      assert.ok(message.body.length <= QUOTE_CARD_BODY_MAX, `${name}: body is ${message.body.length} characters`);
      assert.ok(message.footer.length <= QUOTE_CARD_FOOTER_MAX && message.button.length <= QUOTE_CARD_BUTTON_MAX, name);
      assert.ok(message.body.startsWith(`*${amount} fixed`), `${name}: fare first`);
      // Every benefit of the shared source is still there (same count, plus the two owner additions).
      const shared = quoteBenefitsForQuotedJourney(journey, NOW).benefits.length;
      assert.equal((message.body.match(/^✓ /gm) ?? []).length, shared + 2, `${name}: benefit count`);
      assert.match(message.footer, /Link valid for 2 hours/);
    }
    const drop = buildQuoteCardMessageText({ amountLabel: "£54", journey: dropOff, now: NOW, linkHours: 24 }).body;
    assert.match(drop, /✓ Terminal drop-off included – no extra airport access fee/);
    assert.match(drop, /✓ 10 minutes' free waiting at pickup/);
    assert.doesNotMatch(drop, /Flight monitoring|60 minutes/);
  });

  await check("with the picture: no fare, date, time, party or vehicle repeated; exact addresses and benefits stay (owner, 20 Dec)", () => {
    const text = buildQuoteCardMessageText({ amountLabel: "£54", journey: collection, now: NOW, linkHours: 24 }, { withPicture: true });
    assert.equal(
      text.body,
      [
        `From: ${BFS}`,
        `To: ${HOME}`,
        "",
        "*What's included*",
        "✓ Fixed fare – no extra charge for traffic",
        "✓ Pre-booked driver",
        "✓ Live driver updates – on the way & arrived",
        "✓ Terminal pick-up included – no extra airport access fee",
        "✓ Flight monitoring",
        "✓ Up to 60 minutes' free waiting after landing",
        "✓ Complimentary Wi-Fi & phone charging, where available",
        "✓ Free cancellation up to 24 hours before collection",
        "",
        "Need to change anything? Simply reply to this message.",
      ].join("\n"),
    );
    assert.doesNotMatch(text.body, /£54|Flight lands|passengers|suitcases|Saloon/);
  });

  await check("the vehicle shown is the one the fare was priced for; none is named when it is unknown", () => {
    const vehicle = (journey: QuoteCardJourney) => buildQuoteCardFacts(journey, "£54", NOW).vehicleLabel;
    assert.equal(vehicle({ ...collection, vehicleChoice: "Saloon", vehicleType: "Minibus" }), "8-Seater Minibus (Passenger Van)");
    assert.equal(vehicle({ ...collection, vehicleChoice: "Saloon", vehicleType: "Estate" }), "Large Luggage Car (Estate)");
    assert.equal(vehicle({ ...collection, vehicleChoice: "Saloon", vehicleType: "Business Class" }), "Business Class (Executive Sedan)");
    assert.equal(vehicle({ ...collection, vehicleChoice: "Minibus", vehicleType: undefined }), "8-Seater Minibus (Passenger Van)");
    assert.equal(vehicle({ ...collection, vehicleChoice: null, vehicleType: undefined }), "");
    const unknown: QuoteCardJourney = { ...collection, vehicleChoice: null, vehicleType: undefined };
    assert.ok(!layoutQuoteCard(buildQuoteCardFacts(unknown, "£54", NOW)).texts.some((item) => item.role === "vehicle"));
    assert.match(buildQuoteCardMessageText({ amountLabel: "£54", journey: unknown, now: NOW, linkHours: 24 }).body, /\n2 passengers · 2 suitcases\n/);
    for (const text of [JSON.stringify(SCENARIOS.map(([, journey, amount]) => buildQuoteCardFacts(journey, amount, NOW)))]) assert.doesNotMatch(text, /mercedes/i);
  });

  await check("free cancellation is not advertised once the deadline has passed", () => {
    const soon = new Date("2027-01-11T20:00:00Z"); // under 24 hours before the 12 Jan 14:35 collection
    assert.doesNotMatch(buildQuoteCardMessageText({ amountLabel: "£54", journey: collection, now: soon, linkHours: 2 }).body, /cancellation/i);
    assert.match(buildQuoteCardMessageText({ amountLabel: "£54", journey: collection, now: NOW, linkHours: 24 }).body, /Free cancellation up to 24 hours before collection/);
  });

  await check("the message is a Book now button message; the picture is referred to by media id, never by link", () => {
    const text = buildQuoteCardMessageText({ amountLabel: "£54", journey: collection, now: NOW, linkHours: 24 });
    const message = buildQuoteCardInteractive({ ...text, url: BOOKING_URL, header: { mediaId: "MEDIA123" } }) as { type: string; interactive: Record<string, any> };
    assert.equal(message.type, "interactive");
    assert.equal(message.interactive.type, "cta_url");
    assert.deepEqual(message.interactive.header, { type: "image", image: { id: "MEDIA123" } });
    assert.deepEqual(message.interactive.action, { name: "cta_url", parameters: { display_text: "Book now", url: BOOKING_URL } });
    assert.equal(JSON.stringify(message).split(BOOKING_URL).length - 1, 1, "the booking address appears once, on the button");
  });

  await check("one upload, one message: picture by id through 360dialog", async () => {
    const provider = fakeProvider([ok({ id: "MEDIA123" }), ok({ messages: [{ id: "wamid.TEST" }] })]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", input(collection), provider.fetchImpl);
    assert.deepEqual([result.sent, result.header, result.safeToFallBack, result.messageId], [true, "picture", false, "wamid.TEST"]);
    assert.equal(provider.calls.length, 2);
    assert.equal(provider.calls[0]!.url, "https://waba-v2.360dialog.io/media");
    assert.equal(provider.calls[0]!.headers["D360-API-KEY"], "test-key");
    const file = provider.calls[0]!.form!.get("file") as File;
    assert.deepEqual([file.name, file.type, provider.calls[0]!.form!.get("messaging_product")], ["quotation.png", "image/png", "whatsapp"]);
    assert.ok(file.size > 20_000);
    const sent = provider.calls[1]!.json as { to: string; interactive: { header: unknown } };
    assert.equal(provider.calls[1]!.url, "https://waba-v2.360dialog.io/messages");
    assert.deepEqual(sent.interactive.header, { type: "image", image: { id: "MEDIA123" } });
    assert.doesNotMatch(JSON.stringify(sent), /"link"/, "no picture address anywhere in the message");
    assert.ok(typeof result.renderMs === "number" && typeof result.uploadMs === "number" && result.pictureBytes === file.size);
    const body = (sent as unknown as { interactive: { body: { text: string } } }).interactive.body.text;
    assert.doesNotMatch(body, /£54|passengers/, "with the picture, the text doesn't repeat the fare or party");
    assert.match(body, /^From: /);
    assert.equal(result.body, body, "the chat record keeps what was actually sent");
  });

  await check("banner fallback carries the full text (fare, date, party), since there is no picture", async () => {
    const provider = fakeProvider([refuse(500), ok({ messages: [{ id: "wamid.TEST" }] })]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", input(collection), provider.fetchImpl);
    assert.equal(result.header, "banner");
    const body = (provider.calls.at(-1)!.json as { interactive: { body: { text: string } } }).interactive.body.text;
    assert.match(body, /^\*£54 fixed fare\*/);
    assert.match(body, /2 passengers/);
  });

  await check("picture cannot be uploaded: the same single message goes with the standard banner", async () => {
    const provider = fakeProvider([refuse(500), ok({ messages: [{ id: "wamid.TEST" }] })]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", input(collection), provider.fetchImpl);
    assert.deepEqual([result.sent, result.header], [true, "banner"]);
    assert.equal(messagesOf(provider.calls).length, 1);
    assert.deepEqual((messagesOf(provider.calls)[0]!.json as any).interactive.header, { type: "image", image: { link: BANNER } });
    assert.match(result.pictureError ?? "", /upload failed/);
  });

  await check("no processing allowance for a picture: no upload at all, the same message with the banner", async () => {
    const provider = fakeProvider([ok({ messages: [{ id: "wamid.TEST" }] })]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", { ...input(collection), picture: false }, provider.fetchImpl);
    assert.deepEqual([result.sent, result.header, result.renderMs, result.pictureBytes], [true, "banner", undefined, undefined]);
    assert.equal(provider.calls.length, 1);
    assert.deepEqual((provider.calls[0]!.json as any).interactive.header, { type: "image", image: { link: BANNER } });
    assert.equal((provider.calls[0]!.json as any).interactive.action.parameters.display_text, "Book now");
  });

  await check("WhatsApp refuses the picture message: once more with the banner, and only one is ever accepted", async () => {
    const provider = fakeProvider([ok({ id: "MEDIA123" }), refuse(400), ok({ messages: [{ id: "wamid.TEST" }] })]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", input(collection), provider.fetchImpl);
    assert.deepEqual([result.sent, result.header, result.safeToFallBack], [true, "banner", false]);
    assert.equal(messagesOf(provider.calls).length, 2);
  });

  await check("refused twice: nothing was delivered, so the ordinary quotation may be sent instead", async () => {
    const provider = fakeProvider([ok({ id: "MEDIA123" }), refuse(400), refuse(400)]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", input(collection), provider.fetchImpl);
    assert.deepEqual([result.sent, result.header, result.safeToFallBack], [false, "none", true]);
  });

  await check("no answer from WhatsApp: it may have arrived, so nothing else is sent (no duplicates)", async () => {
    const provider = fakeProvider([ok({ id: "MEDIA123" }), new Error("network connection lost")]);
    const result = await sendWhatsAppQuoteCard(env, "447700900101", input(collection), provider.fetchImpl);
    assert.deepEqual([result.sent, result.safeToFallBack], [false, false]);
    assert.equal(messagesOf(provider.calls).length, 1, "exactly one attempt");
  });

  await check("no request leaves for anywhere but the WhatsApp provider, and none carries a customer picture address", async () => {
    for (const answers of [[ok({ id: "M1" }), ok({ messages: [{ id: "w" }] })], [refuse(500), ok({ messages: [{ id: "w" }] })], [ok({ id: "M1" }), refuse(400), refuse(400)]]) {
      const provider = fakeProvider(answers);
      await sendWhatsAppQuoteCard(env, "447700900101", input(longNames, "£1,250"), provider.fetchImpl);
      for (const call of provider.calls) {
        assert.ok(call.url.startsWith("https://waba-v2.360dialog.io/"), call.url);
        const links = [...JSON.stringify(call.json ?? {}).matchAll(/"link":"([^"]+)"/g)].map((match) => match[1]);
        assert.ok(links.every((link) => link === BANNER), "only the static brand banner may be linked");
      }
    }
  });

  await check("off unless switched on; test mode reaches only the listed numbers", () => {
    assert.equal(whatsAppQuoteCardMode({}), "off");
    assert.equal(whatsAppQuoteCardEnabledFor({}, "447700900101"), false);
    assert.equal(whatsAppQuoteCardEnabledFor({ WHATSAPP_QUOTE_CARD: "yes" }, "447700900101"), false);
    const test = { WHATSAPP_QUOTE_CARD: "test", WHATSAPP_QUOTE_CARD_TEST_NUMBERS: "07700 900101, +44 7700 900102" };
    assert.equal(whatsAppQuoteCardEnabledFor(test, "447700900101"), true);
    assert.equal(whatsAppQuoteCardEnabledFor(test, "447700900102"), true);
    assert.equal(whatsAppQuoteCardEnabledFor(test, "447700900103"), false);
    assert.equal(whatsAppQuoteCardEnabledFor({ WHATSAPP_QUOTE_CARD: "on" }, "447700900103"), true);
  });

  await check("test mode with a missing, empty or malformed test number stays off for everyone (owner rule, 19 Dec)", () => {
    for (const numbers of [undefined, "", " , ", "abc", "0", "07700", "+44", "12345"]) {
      const env = { WHATSAPP_QUOTE_CARD: "test", WHATSAPP_QUOTE_CARD_TEST_NUMBERS: numbers };
      for (const phone of ["447700900101", "", "0", "44"]) assert.equal(whatsAppQuoteCardEnabledFor(env, phone), false, `${numbers} / ${phone}`);
    }
  });

  await check("production config: a known mode (on since the owner's approval of 20 Dec); a test number is never in the repo", () => {
    const toml = fs.readFileSync(path.join(process.cwd(), "workers/addresses/wrangler.toml"), "utf8");
    const top = toml.split(/^\[env\./m)[0];
    const mode = top.match(/^WHATSAPP_QUOTE_CARD\s*=\s*"([^"]*)"/m)?.[1];
    // Owner approval 20 Dec 2026: on for every customer. Any other value must still be a known mode.
    assert.ok(mode === undefined || mode === "on" || mode === "test" || mode === "off", `WHATSAPP_QUOTE_CARD is "${mode}"`);
    assert.doesNotMatch(top, /^WHATSAPP_QUOTE_CARD_TEST_NUMBERS\s*=/m, "the owner's number must never be written in the public repo");
  });

  await check("wired into the assistant behind the switch, with the no-duplicate rule in place", () => {
    const handlers = fs.readFileSync(path.join(process.cwd(), "workers/addresses/src/whatsapp-handlers.ts"), "utf8");
    assert.match(handlers, /if \(!availability\.requestOnly && whatsAppQuoteCardEnabledFor\(env, phone\)\)/);
    const tail = handlers.slice(handlers.indexOf("if (text && quoteCard) {"));
    assert.ok(tail.indexOf("if (card.sent) {") < tail.indexOf("if (!card.safeToFallBack) {"));
    assert.ok(tail.indexOf("if (!card.safeToFallBack) {") < tail.indexOf("if (text) await reply("), "the ordinary quotation is reached only after the refusal check");
    // The picture is drawn only inside the reply runner (long allowance), never in the webhook's own request.
    assert.match(handlers, /picture: options\.insideReplyRunner === true,/);
    const runner = fs.readFileSync(path.join(process.cwd(), "workers/addresses/src/whatsapp-reply-runner.ts"), "utf8");
    // Webhooks run in the runner with the picture allowed; so do quote reminders the cron hands over (20 Dec 2026).
    assert.match(runner, /const job: unknown = JSON\.parse\(raw\);/);
    assert.match(runner, /else await processWhatsAppWebhook\(job, this\.env, \{ insideReplyRunner: true \}\)/);
    assert.match(runner, /if \(isWhatsAppFollowUpJob\(job\)\) await sendWhatsAppFollowUpNow\(this\.env, job\.record, \{ picture: true \}\)/);
    assert.match(handlers, /const work = processWhatsAppWebhook\(payload, env\)\.catch/, "the webhook's own request never asks for a picture");
    const wrangler = fs.readFileSync(path.join(process.cwd(), "workers/addresses/wrangler.toml"), "utf8");
    // Owner approval 20 Dec 2026: on for every customer, with the banner and text quotation as fallbacks.
    assert.match(wrangler, /WHATSAPP_QUOTE_CARD\s*=\s*"(on|test|off)"/, "the switch is a known mode");
  });

  await check("place names with accents and punctuation have glyphs in both weights", () => {
    for (const weight of [600, 800] as const) {
      for (const ch of "Dún Laoghaire · O'Neill's & Co. (Áras) – £1,234.50 é É í ó ú") assert.ok(QUOTE_CARD_FONT[weight].glyphs[ch], `Manrope ${weight} lacks "${ch}"`);
    }
  });

  console.log(`\n${passed} WhatsApp quotation picture checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
