/**
 * Previews of the fare explanation (#1390) for the owner and the independent review. Every message
 * is what the real channel code produced for a fictional customer (scripts/lib/fare-explanation-harness.ts):
 * the WhatsApp payloads, the branded email's own HTML, Olivia's reply and the owner's switch panel.
 *
 *   node scripts/test-safety/run.mjs scripts/build-fare-explanation-preview.tsx --out reports/fare-explanation-1390
 *       writes index.html (one self-contained page) and email.html
 *   ... --screenshots docs/fare-explanation-1390      also saves pictures (needs a Playwright module and Chrome;
 *                                                     PLAYWRIGHT_MODULE and CHROME_PATH may point to them)
 *
 * Fares are the calculator's with the code's default settings, the drive-to-pickup charge on, and the
 * live site's holiday percentages (read 29 Dec 2026). They are not live prices.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { buildSavedQuoteInitialBrandedEmail } from "../shared/saved-quote-branded";
import type { SavedQuoteRecord } from "../shared/saved-quote";
import { handleVoiceQuote } from "../workers/addresses/src/voice-quote";
import { createPricedQuickQuote } from "../workers/addresses/src/quick-quote-handlers";
import { createSavedQuoteHeldPrice, savedQuoteFareExplanation } from "../workers/addresses/src/saved-quote-handlers";
import {
  alex, casey, BFS, channelEnv, CITY_HALL, customerSays, DUB, firstQuotation, installOutsideStandIns, nextFestive, taylor, type Channels, type SentMessage,
} from "./lib/fare-explanation-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

const ROOT = process.cwd();
const dataUri = (file: string, type: string) => `data:${type};base64,${readFileSync(path.join(ROOT, file)).toString("base64")}`;
const BANNER = dataUri("public/whatsapp/header.jpg", "image/jpeg");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const waText = (s: string) => esc(s).replace(/\*([^*\n]+)\*/g, "<b>$1</b>").replace(/https:\/\/\S+/g, (u) => `<span class="lnk">${u.slice(0, 44)}…</span>`).replace(/\n/g, "<br>");

type Example = { id: string; title: string; about: string; html: string };

function chat(turns: Array<{ from: "customer"; text: string } | { from: "us"; messages: SentMessage[] }>): string {
  return `<div class="chat">${turns
    .map((t) =>
      t.from === "customer"
        ? `<div class="msg them">${esc(t.text)}</div>`
        : t.messages
            .map(
              (m) =>
                `<div class="msg us">${m.header ? `<img class="banner" alt="" src="${BANNER}">` : ""}<div class="txt">${waText(m.body)}</div>` +
                `${m.footer ? `<div class="ft">${esc(m.footer)}</div>` : ""}${m.button ? `<div class="btn">${esc(m.button)}</div>` : ""}</div>` +
                `<div class="len">${m.body.length} characters</div>`,
            )
            .join(""),
    )
    .join("")}</div>`;
}

const oneWay = (address: string, date: string, time: string) => ({ pickupAddress: address, dropoffAddress: BFS, airportCode: "BFS" as const, fromAirport: false, outboundDate: date, outboundTime: time });
const envFor = (channels: Channels) => channelEnv({ whenAbove: "omit", dublin: "omit", ...channels }, { driveCharge: true, liveHolidays: true });

async function objection(channels: Channels, phone: string, draft: Parameters<typeof firstQuotation>[2], says = "That's too expensive") {
  const env = await envFor(channels);
  await firstQuotation(env, phone, draft);
  return chat([{ from: "customer", text: says }, { from: "us", messages: await customerSays(env, phone, says) }]);
}

async function examples(): Promise<{ list: Example[]; email: string }> {
  const weekday = standardFareTestDate(20, "09:30");
  const later = standardFareTestDate(27, "12:00");
  const list: Example[] = [];
  const add = (id: string, title: string, about: string, html: string) => list.push({ id, title, about, html });

  add("1-objection-out-of-area-return", "“Too expensive”, a return from Newry", "The existing 5% offer, word for word, with the reasons beside it. The fare includes the drive to Newry, so it says the service is based in Belfast. The estimate is for the customer's own journey only.",
    await objection({ whatsapp: "on" }, taylor.whatsappId, { ...oneWay(taylor.address, weekday, "09:30"), returnJourney: true, returnDate: later, returnTime: "21:15" }));
  add("2-objection-fare-above-estimate", "“Too expensive”, a short journey: the fare is above the estimate", "Not the owner's choice, for comparison only: what a customer would see with the box unticked.",
    await objection({ whatsapp: "on", whenAbove: "show" }, alex.whatsappId, oneWay(alex.address, weekday, "09:30")));
  add("3-objection-estimate-left-out", "The same reply as it will go: the meter figure left out", "The fixed price, the offer and the four points stay. Nothing is said about a meter.",
    await objection({ whatsapp: "on", whenAbove: "omit" }, alex.whatsappId, oneWay(alex.address, weekday, "09:30")));

  const festive = async (phone: string, draft: Parameters<typeof firstQuotation>[2]) => chat([{ from: "us", messages: await firstQuotation(await envFor({ whatsapp: "on" }), phone, draft) }]);
  add("4-new-years-day-quotation", "First quotation for New Year's Day", "The usual quotation, unchanged, then one short note with its own Book now button. The Christmas and New Year meter rate applies, and the fare is not above it, so the figure is shown.",
    await festive(taylor.whatsappId, oneWay(taylor.address, nextFestive("01-01"), "11:00")));
  add("5-christmas-eve-morning-quotation", "First quotation for Christmas Eve, 10am, a short journey", "The ordinary meter rate still applies in the morning and the fare is above it, so nothing is said about a meter.",
    await festive(alex.whatsappId, oneWay(alex.address, nextFestive("12-24"), "10:00")));
  const toDublin = { pickupAddress: CITY_HALL, dropoffAddress: DUB, airportCode: "DUB" as const, fromAirport: false, outboundDate: nextFestive("01-01"), outboundTime: "09:00" };
  const fromDublin = { pickupAddress: DUB, dropoffAddress: CITY_HALL, airportCode: "DUB" as const, fromAirport: true, outboundDate: weekday, outboundTime: "09:30" };
  add("6-dublin-as-it-will-go", "Belfast to Dublin Airport, “any discount?”, Dublin set to “If lower” (the default)", "The fare is above the illustration, so nothing is said about a meter.",
    await objection({ whatsapp: "on" }, alex.whatsappId, { ...toDublin, outboundDate: weekday, outboundTime: "09:30" }, "Any discount?"));
  add("6a-belfast-to-dublin", "Belfast to Dublin Airport, New Year's Day, Dublin set to “Always”", "Northern Ireland rates over the whole route, said not to be an actual Irish or cross-border fare.",
    await chat([{ from: "us", messages: await firstQuotation(await envFor({ whatsapp: "on", dublin: "show" }), alex.whatsappId, toDublin) }]));
  add("6b-dublin-to-belfast", "Dublin Airport to Belfast, “any discount?”, Dublin set to “Always”", "The same illustration in the other direction, at the weekday rate.",
    await objection({ whatsapp: "on", dublin: "show" }, casey.whatsappId, fromDublin, "Any discount?"));

  // "Quote saved" email, New Year's Day.
  const env = await envFor({ email: "on" });
  const date = nextFestive("01-01");
  const body = { pickupAddress: taylor.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, journeyMode: "one-way", outboundDate: date, outboundTime: "11:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", expressDropOffSelected: false };
  const quote = await createPricedQuickQuote(body, env as never, { createdByOwner: false });
  if (!quote.ok) throw new Error("no price");
  const journey = { pickupLabel: taylor.address, dropoffLabel: BFS, airportCode: "BFS", isFromAirport: false, returnJourney: false, tripDate: date, tripTime: "11:00", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)" };
  const heldPrice = await createSavedQuoteHeldPrice(env as never, journey as never, { totalAmount: quote.record.quotedAmount, amountLabel: quote.record.quotedAmountLabel } as never, 7);
  const record = {
    token: "t".repeat(40), reference: "SQ-TEST01", status: "saved", customerName: taylor.name, customerEmail: taylor.email,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    journey, pricing: { totalAmount: heldPrice!.amount, currency: "GBP", amountLabel: heldPrice!.amountLabel }, heldPrice,
  } as unknown as SavedQuoteRecord;
  const now = new Date();
  const email = buildSavedQuoteInitialBrandedEmail(record, { now, fareExplanation: await savedQuoteFareExplanation(env as never, record, now) }).html
    .replace(/https:\/\/www\.myairporttaxini\.co\.uk\/email\/header-navy\.png/g, dataUri("public/email/header-navy.png", "image/png"))
    .replace(/https:\/\/www\.myairporttaxini\.co\.uk\/email\/payment-methods\.png/g, dataUri("public/email/payment-methods.png", "image/png"));

  // Olivia.
  const ask = async (date: string, time: string, pickup: string) => {
    const response = await handleVoiceQuote(
      new Request("https://internal.invalid/voice/quote", { method: "POST", body: JSON.stringify({ pickup, dropoff: "Belfast International Airport", date, time, passengers: 2, suitcases: 2 }) }),
      (await envFor({ phone: "on" })) as never,
    );
    return (await response.json()) as { say: string; priceObjectionSay: string };
  };
  const spoken = (who: string, text: string) => `<div class="voice"><b>${who}</b><p>${esc(text)}</p></div>`;
  const newry = await ask(weekday, "09:30", taylor.address);
  const newYear = await ask(nextFestive("01-01"), "11:00", taylor.address);
  add("7-olivia", "Olivia (phone)", "Only once her switch is on. The answer to an objection also needs the proposed line in her Fonio prompt.",
    spoken("Caller: “That's a bit dear.” Olivia:", newry.priceObjectionSay) + spoken("First price for New Year's Day. Olivia:", newYear.say));
  const olivia = async (pickup: string, dropoff: string) => {
    const response = await handleVoiceQuote(
      new Request("https://internal.invalid/voice/quote", { method: "POST", body: JSON.stringify({ pickup, dropoff, date: weekday, time: "09:30", passengers: 2, suitcases: 2 }) }),
      (await envFor({ phone: "on", dublin: "show" })) as never,
    );
    return ((await response.json()) as { priceObjectionSay: string }).priceObjectionSay;
  };
  add("7a-olivia-dublin", "Olivia, Belfast and Dublin, set to “Always”", "Set to “If lower” (the default) she leaves the meter part out when the fare is higher.",
    spoken("Belfast to Dublin Airport. Caller: “That's dear.” Olivia:", await olivia(CITY_HALL, "Dublin Airport")) + spoken("Dublin Airport to Belfast. Olivia:", await olivia("Dublin Airport", CITY_HALL)));
  return { list, email };
}

/** The real owner panel, with a stand-in for the Worker that remembers what is saved in this page only. */
async function ownerPanelScript(): Promise<string> {
  const result = await build({
    stdin: {
      resolveDir: ROOT,
      loader: "tsx",
      contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { OwnerFareExplanation } from "./src/components/OwnerFareExplanation";
        let settings = { whatsapp: "off", email: "off", phone: "off", whenAbove: "omit", dublin: "omit", updatedAt: null };
        window.fetch = async (_url, init) => {
          if (init && init.method === "POST") settings = { ...settings, ...JSON.parse(init.body).settings };
          // Answers as the Worker does: a save is confirmed with ok and the settings now held.
          return new Response(JSON.stringify({ ok: true, settings, ownerReady: true, audit: [], change: "Preview only: nothing was saved" }), { headers: { "Content-Type": "application/json" } });
        };
        createRoot(document.getElementById("owner-panel")).render(<OwnerFareExplanation ownerKey="preview" />);`,
    },
    bundle: true, write: false, minify: true, format: "iife", jsx: "automatic", alias: { "@": path.join(ROOT, "src") },
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_BOOKINGS_API_URL": '""', "process.env.NEXT_PUBLIC_ADDRESSES_API_URL": '""', "process.env": "{}" },
  });
  return result.outputFiles[0]!.text;
}

const CSS = `
  *{box-sizing:border-box} body{margin:0;background:#EEF2F6;color:#071C38;font:16px/1.5 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
  main{max-width:1180px;margin:0 auto;padding:20px 14px 60px} h1{font-size:26px;line-height:1.2;margin:4px 0 8px} h2{font-size:18px;line-height:1.3;margin:0 0 4px}
  .tag{font-size:12px;font-weight:700;color:#16803C} .lead{max-width:70ch;margin:0 0 20px;color:#334155}
  .grid{display:grid;gap:18px;grid-template-columns:minmax(0,1fr)} @media(min-width:900px){.grid{grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}}
  .card{background:#fff;border:1px solid #D9E1EA;border-radius:14px;padding:16px} .card>p{margin:0 0 12px;font-size:14px;color:#475569}
  .chat{background:#E6DED4;border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px;max-width:420px}
  .msg{border-radius:10px;font-size:15px;line-height:1.42;overflow-wrap:anywhere;max-width:92%} .them{align-self:flex-start;background:#fff;padding:8px 11px}
  .us{align-self:flex-end;background:#DCF7D3;overflow:hidden} .us .txt{padding:9px 11px} .us .banner{display:block;width:100%} .us .ft{padding:0 11px 9px;font-size:13px;color:#5A6B5A}
  .us .btn{border-top:1px solid #BFE3B4;padding:11px;text-align:center;font-weight:700;color:#0B6BCB} .lnk{color:#0B6BCB} .len{align-self:flex-end;font-size:11px;color:#6B6255}
  .voice{background:#F6F8FA;border:1px solid #D9E1EA;border-radius:12px;padding:12px;margin-bottom:10px;font-size:15px} .voice p{margin:6px 0 0}
  @media (max-width:330px){main,.card,.chat{padding-left:4px!important;padding-right:4px!important} .msg{max-width:94%!important}}
  iframe{width:100%;height:1500px;border:1px solid #D9E1EA;border-radius:12px;background:#071C38} .navy{background:#071C38;border-radius:14px;padding:14px;color:#fff}
`;

async function siteCss(): Promise<string> {
  const { default: postcss } = await import("postcss");
  const { default: tailwind } = await import("@tailwindcss/postcss");
  const from = path.join(ROOT, "src/app/globals.css");
  return (await postcss([tailwind()]).process(readFileSync(from, "utf8"), { from })).css;
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const out = path.resolve(ROOT, option("--out") ?? "reports/fare-explanation-1390");
  mkdirSync(out, { recursive: true });
  // Tools first: the stand-ins below refuse every outside request.
  const [panel, css] = [await ownerPanelScript(), await siteCss()];
  installOutsideStandIns();
  const log = console.log;
  console.log = () => {};
  const { list, email } = await examples();
  console.log = log;
  const card = (id: string, title: string, about: string, html: string) => `<section class="card" data-shot="${id}"><h2>${esc(title)}</h2><p>${esc(about)}</p>${html}</section>`;
  const page = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Fare explanation previews</title><style>${css}</style><style>${CSS}</style></head><body><main>
    <span class="tag">Preview, issue #1390. Made-up customers. Nothing here is live.</span><h1>The fare explanation in each channel</h1>
    <p class="lead">Every message below was produced by the real channel code for a made-up customer. Fares use the code's default settings with the drive-to-pickup charge on and the live site's holiday percentages, so they are not live prices.</p>
    <div class="grid">${list.map((e) => card(e.id, e.title, e.about, e.html)).join("")}
    ${card("8-quote-saved-email", "“Quote saved” email, New Year's Day", "The existing email. The new section sits under the Book now button, so the button does not move.", `<iframe title="Quote saved email" srcdoc="${email.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe>`)}
    ${card("9-owner-switches", "Owner Dashboard: WhatsApp Message Centre, Fare explanation", "The real panel. It works here, but saves nothing.", `<div class="navy"><div id="owner-panel"></div></div>`)}</div></main>
    <script>${panel.replace(/<\/script/g, "<\\/script")}</script></body></html>`;
  writeFileSync(path.join(out, "index.html"), page);
  writeFileSync(path.join(out, "email.html"), email);
  log(`wrote ${path.relative(ROOT, out)}/index.html (${Math.round(page.length / 1024)} KB) and email.html`);

  const shots = option("--screenshots");
  if (!shots) return;
  const { chromium } = (await import(process.env.PLAYWRIGHT_MODULE ?? "playwright")) as { chromium: { launch(o: object): Promise<PreviewBrowser> } };
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
  const dir = path.resolve(ROOT, shots);
  mkdirSync(dir, { recursive: true });
  const save = async (name: string, shot: Buffer) => {
    const small = await import("sharp").then(({ default: sharp }) => sharp(shot).png({ palette: true, quality: 90, effort: 9 }).toBuffer()).catch(() => shot);
    writeFileSync(path.join(dir, name), small);
    log(`saved ${path.join(shots, name)} (${Math.round(small.length / 1024)} KB)`);
  };
  try {
    const phone = await browser.newPage({ viewport: { width: 390, height: 900 }, deviceScaleFactor: 2 });
    await phone.goto(`file://${path.join(out, "index.html")}`);
    await phone.waitForSelector("[data-fare-explanation-mode='phone-off']:not([disabled])");
    if (await phone.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)) throw new Error("overflows sideways at 390px");
    await checkAmountsStayWhole(browser, [path.join(out, "index.html"), path.join(out, "email.html")], log);
    for (const example of [...list.map((e) => e.id), "9-owner-switches"]) await save(`${example}-phone-390.png`, await phone.locator(`[data-shot='${example}']`).screenshot());
    for (const [size, width] of [["phone-390", 390], ["desktop-900", 900]] as const) {
      const mail = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: width === 390 ? 2 : 1 });
      await mail.goto(`file://${path.join(out, "email.html")}`);
      await save(`8-quote-saved-email-${size}.png`, await mail.screenshot({ fullPage: true }));
    }
  } finally {
    await browser.close();
  }
}

/** Every amount and range sits on one line, measured in the browser: phone to desktop, larger text, and longer amounts. */
async function checkAmountsStayWhole(browser: PreviewBrowser, files: string[], log: typeof console.log) {
  const measure = () => {
    const split: string[] = [];
    let seen = 0;
    // In the email only this section: the rest is the shared template (its amounts are #1394).
    const title = [...document.querySelectorAll("p,div,h2,h3,td")].find((el) => el.children.length === 0 && /^your fixed fare explained$/i.test(el.textContent?.trim() ?? ""));
    const walk = document.createTreeWalker(title?.parentElement ?? document.body, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      if (/SCRIPT|STYLE/.test(node.parentElement?.tagName ?? "")) continue;
      for (const m of (node.textContent ?? "").matchAll(/£\d[\d,]*(?:\.\d{2})?(?:–£\d[\d,]*(?:\.\d{2})?)?/g)) {
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
        if (!lines.size) continue;
        seen += 1;
        const box = range.getBoundingClientRect();
        if (lines.size > 1 || box.right > document.documentElement.clientWidth) split.push(m[0]);
      }
    }
    return { seen, split };
  };
  const lengthen = () => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      if (!/SCRIPT|STYLE/.test(node.parentElement?.tagName ?? "")) node.textContent = (node.textContent ?? "").replace(/£\d+–£\d+/g, "£1,234–£1,299").replace(/£\d{2,3}(?:\.\d{2})?(?![\d,–])/g, "£1,234.56");
    }
  };
  let total = 0;
  for (const file of files) for (const width of [320, 390, 768, 1280]) for (const zoom of [1, 1.5]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(`file://${file}`);
    if (zoom !== 1) await page.evaluate(() => { document.documentElement.style.setProperty("zoom", "1.5"); });
    for (const long of [false, true]) {
      if (long) await page.evaluate(lengthen);
      const { seen, split } = await page.evaluate(measure);
      total += seen;
      if (!seen || split.length) throw new Error(`${path.basename(file)} at ${width}px, text ${zoom * 100}%${long ? ", long amounts" : ""}: ${seen} amounts, split: ${split.join(" ")}`);
    }
  }
  log(`amounts on one line: ${total} measured, none split`);
}

type PreviewPage = {
  goto(url: string): Promise<unknown>;
  waitForSelector(selector: string): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  locator(selector: string): { screenshot(): Promise<Buffer> };
  screenshot(options: object): Promise<Buffer>;
};
type PreviewBrowser = { newPage(options: object): Promise<PreviewPage>; close(): Promise<void> };

main().catch((error) => { console.error(error); process.exit(1); });
