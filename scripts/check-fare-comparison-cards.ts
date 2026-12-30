/**
 * The fare comparison on the WhatsApp quotation picture, in its caption and in the "Quote saved" email (issue #1416).
 *
 *   npm run test:safe -- scripts/check-fare-comparison-cards.ts
 *
 * The channels themselves (switches, eligibility, sending, refusals) are in check-fare-explanation.ts. This checks what
 * is drawn and written: nothing cut, nothing missing, one source for every channel. Fictional customers, nothing sent.
 */
import assert from "node:assert/strict";
import type { FareComparisonCard, FareComparisonEmailBox, QuoteCardFareComparison } from "../shared/fare-comparison-card";
import { renderBrandedEmail } from "../shared/branded-email-template";
import { buildFareComparisonCard, buildFareExplanationEmailBox, buildQuoteCardFareComparison, buildWebsiteFareComparison, explainQuickQuote } from "../shared/fare-explanation";
import { layoutQuoteCard, QUOTE_CARD_ADDRESSES_SHORTENED, buildQuoteCardFacts, buildQuoteCardMessageText, quoteCardFooter, quoteCardValidUntil, renderQuoteCardPng, QUOTE_CARD_FOOTER_MAX, QUOTE_CARD_MIN_TEXT, QUOTE_CARD_WIDTH, type QuoteCardJourney } from "../shared/whatsapp-quote-card";
import { sendWhatsAppQuoteCard } from "../shared/whatsapp-quote-card-send";
import { alex, BFS, channelEnv, CITY_HALL, DUB, firstQuotation, installOutsideStandIns, nextFestive, outbox, quoteRecordFor, taylor } from "./lib/fare-explanation-harness";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};
let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

const DUBLIN: FareComparisonCard = { label: "Illustrative NI metered fare", range: "£360–£377", basis: "New Year’s Day tariff · 0–30 min waiting", notes: ["NI tariff illustration only, not a cross-border fare.", "Excludes tolls and airport charges."] };
const LOCAL: FareComparisonCard = { label: "Estimated NI metered fare", range: "£59–£76", basis: "Christmas Eve tariff · 0–30 min waiting", notes: ["Excludes tolls and airport charges."] };
const extra = (comparison: FareComparisonCard | null, more: Partial<QuoteCardFareComparison> = {}): QuoteCardFareComparison =>
  ({ comparison, legs: "", points: ["24/7 service · guaranteed collection once confirmed"], driverDetails: "contact details normally 24 hours before pickup", note: "", expiresAt: "2026-12-31T14:30:00Z", ...more });
const oneWay: QuoteCardJourney = { pickupAddress: CITY_HALL, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, returnJourney: false, outboundDate: "2027-01-01", outboundTime: "12:00", passengers: 2, suitcases: 2, vehicleType: "Saloon" };
const back: QuoteCardJourney = { ...oneWay, returnJourney: true, returnDate: "2027-01-04", returnTime: "14:00" };
const BAND_TOP = 458;
const NOW = new Date("2026-12-30T12:00:00Z");
const BOOKING_URL = "https://www.myairporttaxini.co.uk/book-quote/?id=0123456789abcdef0123456789abcdef0123456789abcdef";

async function main() {
  await check("the picture: both prices whole, label and limits always with the figure, everything inside its space", async () => {
    const cases: Array<[string, QuoteCardJourney, string, FareComparisonCard]> = [
      ["one way", oneWay, "£283", DUBLIN],
      ["return", back, "£492", { ...DUBLIN, label: `${DUBLIN.label}, both journeys`, basis: "Rate 1 out and Rate 4 back · 0–30 min waiting each way" }],
      ["Northern Ireland", { ...oneWay, pickupAddress: alex.address, dropoffAddress: BFS, airportCode: "BFS" }, "£55", LOCAL],
      ["our fare higher", oneWay, "£492", { ...DUBLIN, range: "£401–£417" }],
      ["our fare equal", oneWay, "£360", DUBLIN],
      ["long amounts", back, "£1,234.50", { ...DUBLIN, range: "£1,204–£1,268" }],
      ["a flight, long place name", { ...oneWay, pickupAddress: DUB, dropoffAddress: "The Example Country House Hotel and Spa Resort, 100 Sample Road, Belfast BT1 1AA", fromAirport: true }, "£284", DUBLIN],
    ];
    for (const [name, journey, fare, comparison] of cases) {
      const { texts, tiles } = layoutQuoteCard({ ...buildQuoteCardFacts(journey, fare, NOW), comparison });
      assert.equal(tiles?.length, 2, `${name}: the comparison picture`);
      const drawn = new Map(texts.map((t) => [t.role, t]));
      assert.equal(drawn.get("fare")!.text, fare, name);
      assert.equal(drawn.get("meter-range")!.text, comparison.range, name);
      assert.equal(drawn.get("meter-label")!.text, comparison.label.replace(", both journeys", ""), name);
      const words = texts.map((t) => t.text).join("\n");
      assert.ok(words.includes(comparison.basis), name);
      for (const note of comparison.notes) assert.ok(words.includes(note.replace(/\.$/, "")), `${name}: ${note}`);
      for (const t of texts) {
        assert.ok(t.size >= QUOTE_CARD_MIN_TEXT, `${name}: ${t.role} ${t.size}`);
        if (!t.role.startsWith("route")) assert.doesNotMatch(t.text, /…/, `${name}: ${t.role}`);
        assert.ok(t.width <= t.maxWidth, `${name}: ${t.role} is ${t.width} of ${t.maxWidth}`);
        const left = t.align === "right" ? t.x - t.width : t.x;
        assert.ok(left >= 56 && left + t.width <= QUOTE_CARD_WIDTH - 56, `${name}: ${t.role}`);
        if (!t.role.startsWith("route")) assert.ok(t.baseline + t.size * 0.25 <= BAND_TOP, `${name}: ${t.role} runs into the route`);
      }
      // Lines never touch: each starts below the last.
      const under = texts.filter((t) => t.role.startsWith("under-"));
      const tileEnd = tiles![0]!.y + tiles![0]!.height;
      under.forEach((t, i) => assert.ok(t.baseline - t.size * 0.74 >= (i ? under[i - 1]!.baseline + t.size * 0.1 : tileEnd), `${name}: line ${i}`));
      assert.ok(drawn.get("when-1")!.baseline + 10 <= tiles![0]!.y, name);
      const png = await renderQuoteCardPng({ ...buildQuoteCardFacts(journey, fare, NOW), comparison });
      assert.deepEqual([...png.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      assert.ok(png.length < 500_000, `${name}: ${png.length} bytes`);
    }
  });

  await check("words that would have to be cut: the ordinary picture instead, never half a comparison", () => {
    const facts = buildQuoteCardFacts(oneWay, "£283", NOW);
    const ordinary = layoutQuoteCard(facts);
    assert.equal(ordinary.tiles, undefined);
    for (const comparison of [
      { ...DUBLIN, basis: "Rate 1 to Rate 4, as your journey is close to a change of rate · 0–30 min waiting each way" },
      { ...DUBLIN, notes: [...DUBLIN.notes, "Includes the meter’s £1 for each passenger after the fourth."] },
      { ...DUBLIN, range: "£1,000,204–£1,000,268" },
    ]) assert.deepEqual(layoutQuoteCard({ ...facts, comparison }), ordinary, comparison.basis);
    assert.deepEqual(layoutQuoteCard({ ...facts, comparison: null }), ordinary);
  });

  await check("the caption: price, figure, tariff, limits, both addresses and the stored expiry, with or without the picture", () => {
    for (const [journey, comparison] of [[oneWay, DUBLIN], [back, { ...DUBLIN, label: `${DUBLIN.label}, both journeys` }]] as const) {
      const input = { amountLabel: "£283", journey, now: NOW, linkHours: 24, fareComparison: extra(comparison, journey === back ? { legs: "Outbound £140; return £143." } : {}) };
      const text = buildQuoteCardMessageText(input);
      assert.deepEqual(buildQuoteCardMessageText(input, { withPicture: true }), text, "the picture is never the only place a figure is given");
      assert.equal(text.fareComparison, true);
      for (const words of [`*£283 fixed ${journey === back ? "return " : ""}fare*`, `${comparison.label}:\n*£360–£377*\n${comparison.basis}\n${comparison.notes.join(" ")}`, `From: ${CITY_HALL}\nTo: ${DUB}`, "Fri 1 Jan · Collection 12:00", "2 passengers · 2 suitcases · Standard Saloon (Sedan)"]) assert.ok(text.body.includes(words), words);
      if (journey === back) assert.ok(text.body.includes("*£283 fixed return fare*\nOutbound £140; return £143.\n") && text.body.includes("Back: Mon 4 Jan · Flight lands 14:00"));
      assert.equal(text.footer, "Tap Book now to pay securely. Valid until Thu 31 Dec 14:30.");
      assert.equal(text.button, "Book now");
      assert.doesNotMatch(text.body, /cheaper|sav(?:e|ing)|24-hour|24 hours\./i);
    }
    // Without the comparison input it is the ordinary quotation, untouched.
    assert.equal(buildQuoteCardMessageText({ amountLabel: "£283", journey: oneWay, now: NOW, linkHours: 24 }).fareComparison, undefined);
  });

  await check("WhatsApp's 1,024 characters: addresses shorten first; the price, range, limits and dates are never cut; past that, no comparison here", () => {
    const long = (n: number) => `${"Example Hall ".repeat(n).trim()}, 1 Sample Street, Belfast BT1 1AA`;
    const whole = extra({ ...DUBLIN, label: `${DUBLIN.label}, both journeys` }, { legs: "Outbound £140; return £143.", note: "Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any necessary travel to reach you." });
    let without = 0;
    for (const n of [1, 4, 8, 12, 20, 40]) for (const notes of [[], ["⏳ Your pickup is less than 24 hours away and availability changes quickly, so this price is held for 2 hours.\n\n"]]) {
      const text = buildQuoteCardMessageText({ amountLabel: "£1,234.50", journey: { ...back, pickupAddress: long(n), dropoffAddress: `Dublin Airport, ${"Example Terminal ".repeat(n).trim()}, Co. Dublin, Ireland` }, now: NOW, linkHours: 24, notes, fareComparison: whole });
      assert.ok(text.body.length <= 1024, `${n}: ${text.body.length}`);
      assert.equal(text.footer, "Tap Book now to pay securely. Valid until Thu 31 Dec 14:30.", "the stored expiry, with or without the comparison");
      assert.equal(text.body.includes(QUOTE_CARD_ADDRESSES_SHORTENED), !text.body.includes(`From: ${long(n)}\n`), `${n}: a shortened address always says so`);
      if (!text.fareComparison) { without += 1; assert.doesNotMatch(text.body, /metered|£360/); assert.ok(text.body.includes("*£1,234.50 fixed return fare*")); continue; }
      for (const words of ["*£1,234.50 fixed return fare*", "*£360–£377*", "not a cross-border fare. Excludes tolls and airport charges.", "Out: Fri 1 Jan · Collection 12:00", "Back: Mon 4 Jan · Flight lands 14:00", "any necessary travel to reach you.", "✓ 24/7 service · guaranteed collection once confirmed"]) assert.ok(text.body.includes(words), `${n}: ${words}`);
    }
    assert.ok(without > 0, "the longest case is covered");
  });

  await check("the expiry is the stored one, in UK time, and always fits WhatsApp's line", () => {
    assert.equal(quoteCardValidUntil("2026-12-31T14:30:00Z"), "Thu 31 Dec 14:30");
    assert.equal(quoteCardValidUntil("2027-07-01T23:30:00Z"), "Fri 2 Jul 00:30", "summer time, past midnight");
    for (const none of [null, undefined, "", "soon"]) assert.equal(quoteCardValidUntil(none), null);
    assert.equal(quoteCardFooter(null, 2), "Tap Book now to pay securely. Link valid for 2 hours.");
    assert.equal(quoteCardFooter(null, 1), "Tap Book now to pay securely. Link valid for 1 hour.");
    assert.equal(quoteCardFooter(null, 0), "Tap Book now to pay securely.");
    for (let day = 0; day < 366; day += 1) assert.ok(quoteCardFooter(new Date(Date.UTC(2027, 0, 1 + day, 23, 59)).toISOString(), 24).length <= QUOTE_CARD_FOOTER_MAX);
  });

  await check("sending: the drawn picture and the caption agree, and a caption without the comparison never goes under a picture with it", async () => {
    const run = async (journey: QuoteCardJourney, answers: number[], festive = true) => {
      const sent: Array<Record<string, any>> = [];
      const pictures: number[] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        if (String(url).endsWith("/media")) { pictures.push(((init.body as FormData).get("file") as Blob).size); return new Response(JSON.stringify({ id: "media-1" })); }
        sent.push(JSON.parse(String(init.body)));
        const status = answers.shift() ?? 200;
        if (status === 0) throw new Error("socket closed");
        if (status === -1) return new Response(JSON.stringify({ messages: [] })); // accepted, without saying which message
        return new Response(JSON.stringify(status === 200 ? { messages: [{ id: "wamid.1" }] } : { error: { message: "refused" } }), { status });
      }) as typeof fetch;
      const result = await sendWhatsAppQuoteCard({ D360_API_KEY: "test-key" }, alex.whatsappId, { amountLabel: "£283", journey, now: NOW, linkHours: 24, bookingUrl: BOOKING_URL, staticBannerUrl: "https://www.myairporttaxini.co.uk/whatsapp/header.jpg", ...(festive ? { fareComparison: extra(DUBLIN) } : {}) }, fetchImpl);
      return { sent, pictures, result };
    };
    const ok = await run(oneWay, []);
    assert.equal(ok.sent.length, 1, "one message");
    assert.equal(ok.result.fareComparison, true);
    assert.equal(ok.sent[0]!.interactive.header.image.id, "media-1");
    const bigger = (await renderQuoteCardPng({ ...buildQuoteCardFacts(oneWay, "£283", NOW), comparison: DUBLIN })).length;
    assert.deepEqual(ok.pictures, [bigger], "the comparison picture is the one uploaded");
    // The picture refused: the banner, with the very same words.
    const banner = await run(oneWay, [400]);
    assert.equal(banner.sent.length, 2);
    assert.equal(banner.sent[1]!.interactive.body.text, banner.sent[0]!.interactive.body.text);
    assert.match(banner.sent[1]!.interactive.body.text, /£360–£377/);
    // Unclear answers: asked once in that form, never another form, reported as unconfirmed. A definite refusal is the only way on.
    for (const unclear of [500, 502, 503, 504, 408, 499, 0, -1]) {
      const one = await run(oneWay, [unclear]);
      assert.deepEqual([one.sent.length, one.result.sent, one.result.safeToFallBack, one.result.unconfirmed], [1, false, false, true], `${unclear}`);
      const two = await run(oneWay, [400, unclear]);
      assert.deepEqual([two.sent.length, two.result.sent, two.result.safeToFallBack, two.result.unconfirmed], [2, false, false, true], `400 then ${unclear}`);
    }
    for (const refusal of [400, 401, 403, 404, 413, 415, 422, 429]) {
      const both = await run(oneWay, [refusal, refusal]);
      assert.deepEqual([both.sent.length, both.result.safeToFallBack, both.result.unconfirmed], [2, true, undefined], `${refusal}`);
    }
    // Too long for the comparison: still a festive quotation, so still asked for once.
    const long = await run({ ...back, pickupAddress: `${"Example Hall ".repeat(40).trim()}, Belfast BT1 1AA`, dropoffAddress: `${"Example Terminal ".repeat(40).trim()}, Co. Dublin` }, [503]);
    assert.deepEqual([long.sent.length, long.result.unconfirmed], [1, true]);
    // Any other quotation keeps today's rule: a busy service is asked again.
    const ordinary = await run(oneWay, [503], false);
    assert.deepEqual([ordinary.sent.length, ordinary.result.sent], [2, true]);
  });

  await check("one source: WhatsApp, the email and the website give the same figure and limits for the same quotation; nothing is sent by building them", async () => {
    const env = await channelEnv({ whatsapp: "on" }, { driveCharge: true, liveHolidays: true });
    for (const draft of [
      { pickupAddress: CITY_HALL, dropoffAddress: DUB, airportCode: "DUB" as const, fromAirport: false, outboundDate: nextFestive("01-01"), outboundTime: "12:00" },
      { pickupAddress: DUB, dropoffAddress: CITY_HALL, airportCode: "DUB" as const, fromAirport: true, outboundDate: nextFestive("12-25"), outboundTime: "12:00" },
      { pickupAddress: taylor.address, dropoffAddress: BFS, airportCode: "BFS" as const, fromAirport: false, outboundDate: nextFestive("01-01"), outboundTime: "09:00" },
    ]) {
      const messages = await firstQuotation(env, alex.whatsappId, draft);
      assert.equal(messages.length, 1);
      const record = await quoteRecordFor(env, messages[0]!.url!);
      const explanation = explainQuickQuote(record, "festive_quotation", { basis: "instant", whenAbove: "show", dublin: "show" })!;
      const before = outbox.length;
      const card = buildFareComparisonCard(explanation)!;
      const box = buildFareExplanationEmailBox(explanation);
      const site = buildWebsiteFareComparison(explanation, { totalGbp: record.quotedAmount, validUntil: record.expiresAt! })!;
      assert.deepEqual(box.comparison, card);
      assert.deepEqual(buildQuoteCardFareComparison(explanation, record.expiresAt).comparison, card);
      assert.deepEqual([site.label, site.range, site.basis, site.notes], [card.label, card.range, card.basis, card.notes]);
      assert.equal(box.fixedFareLabel, record.quotedAmountLabel);
      for (const words of [card.label, `*${card.range}*`, card.basis, ...card.notes]) assert.ok(messages[0]!.body.includes(words), words);
      assert.equal(outbox.length, before);
    }
  });

  await check("the email box: real text in both versions, no picture needed, nothing unescaped, and no trace of it in any other email", () => {
    const spec = { subject: "Test", eyebrow: "Saved quote", headline: "Hi Alex", paragraphs: ["Thanks."], button: { label: "Book now at £283", url: BOOKING_URL } };
    const box: FareComparisonEmailBox = { title: "Fixed fare vs metered fare", fixedFareLabel: "£283", comparison: DUBLIN, details: ["Outbound £140; return £143."], points: ["24/7 service · guaranteed collection once confirmed", "No extra charge for traffic"] };
    const plain = renderBrandedEmail(spec);
    const mail = renderBrandedEmail({ ...spec, fareComparison: box });
    const html = mail.html.slice(mail.html.indexOf(">Fixed fare vs metered fare<"), mail.html.indexOf("Kind regards"));
    const read = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    for (const words of ["Your fixed fare £283", "Illustrative NI metered fare £360–£377", "New Year’s Day tariff · 0–30 min waiting", "Excludes tolls and airport charges.", "Outbound £140 ; return £143 .", "24/7 service · guaranteed collection once confirmed"]) assert.ok(read.includes(words), `${words} in ${read}`);
    assert.match(read, /not a cross-border fare \.|not a cross-border fare\./);
    assert.doesNotMatch(html, /<img|<a |background-image|<style/);
    assert.equal(mail.html.match(/Book now/g)!.length, plain.html.match(/Book now/g)!.length, "one Book now button");
    assert.ok(mail.text.includes("Fixed fare vs metered fare\nYour fixed fare: £283\nIllustrative NI metered fare: £360–£377\nNew Year’s Day tariff · 0–30 min waiting\nNI tariff illustration only, not a cross-border fare.\nExcludes tolls and airport charges.\nOutbound £140; return £143.\n✓ 24/7 service"));
    // Without a figure: the short points, and nothing about a meter.
    const none = renderBrandedEmail({ ...spec, fareComparison: { ...box, title: "Book with confidence", comparison: null, details: [] } });
    assert.doesNotMatch(none.html + none.text, /meter|tariff/i);
    assert.match(none.text, /Book with confidence\n✓ 24\/7 service/);
    const odd = renderBrandedEmail({ ...spec, fareComparison: { ...box, details: ['<script>"x"</script>'] } });
    assert.doesNotMatch(odd.html, /<script/);
    assert.equal(renderBrandedEmail({ ...spec, fareComparison: undefined }).html, plain.html);
  });

  realLog(`\nFare comparison cards: all ${groups} groups passed.`);
}
main().catch((error) => { console.error(error); process.exit(1); });
