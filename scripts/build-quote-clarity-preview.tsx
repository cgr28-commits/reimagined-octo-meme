/**
 * Builds the #1390 preview pages: the proposed look and wording, from the real components and the
 * real shared modules, with fictional data. For the owner's approval before anything is connected.
 *
 *   npx tsx scripts/build-quote-clarity-preview.tsx                     writes reports/quote-clarity-1390/*.html
 *   npx tsx scripts/build-quote-clarity-preview.tsx --screenshots DIR   also saves pictures (needs Playwright and Chrome)
 *
 * The pages use the site's own stylesheet (compiled here from src/app/globals.css), so colours and
 * spacing are the site's. They are standalone files: not part of the website, not linked from it,
 * never deployed. reports/ is git-ignored. The site's web fonts are not loaded, so the typeface in
 * the pictures is the computer's own sans-serif.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BRAND_EMERALD } from "../shared/business-email";
import { formatGbpFare } from "../shared/website-fare-breakdown";
import {
  renderQuoteValueEmailHtml,
  renderQuoteValueVoice,
  renderQuoteValueWhatsApp,
  type QuoteValueMessage,
} from "../shared/quote-value-message";
import { validateOwnerEnteredLegAmounts } from "../shared/return-leg-breakdown";
import { PromotionalPriceBreakdown } from "../src/components/QuoteFareTrust";
import { OwnerJourneyAmountsNote, QuoteValuePanel, ReturnJourneyAmounts } from "../src/components/QuoteClarity";
import { QUOTE_CLARITY_SCENARIOS as S, scenarioClarity, type QuoteClarityScenario } from "./lib/quote-clarity-scenarios";

// The site's components use the classic JSX transform when run under tsx.
(globalThis as unknown as { React: typeof React }).React = React;

const NAVY = "#071C38";
const GREEN_TEXT = "#16803C";

function Example({ scenario, label, about, children }: { scenario: QuoteClarityScenario; label?: string; about?: string; children: ReactNode }) {
  return (
    <section className="pv-card" data-preview-scenario={scenario.id} data-preview-card={(label ?? scenario.id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}>
      <p className="pv-tag">Fictional example{label ? ` · ${label}` : ""}</p>
      <h2 className="pv-title">{scenario.title}</h2>
      <p className="pv-about">{about ?? scenario.about}</p>
      <ul className="pv-facts">
        {scenario.facts.map((fact) => (
          <li key={fact}>{fact}</li>
        ))}
      </ul>
      {children}
    </section>
  );
}

/** The quote card's price area as it looks on the navy quote design, with the new rows underneath. */
function WebsiteQuoteMock({ scenario }: { scenario: QuoteClarityScenario }) {
  const clarity = scenarioClarity(scenario);
  return (
    <div className="pv-navy">
      <div className="rounded-xl quote-panel px-3.5 py-3">
        <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Your fixed price</p>
        <p className="mt-1 text-3xl font-bold text-white">{formatGbpFare(scenario.input.fixedTotalGbp)}</p>
        <p className="text-xs quote-secondary">Return journey · Saloon · whole vehicle</p>
        {/* The real breakdown component shows the rows itself, as it does in the quote card. */}
        {scenario.breakdown ? <PromotionalPriceBreakdown alwaysShow breakdown={scenario.breakdown} returnJourneyLegs={clarity.legs} /> : null}
      </div>
    </div>
  );
}

function bold(text: string): ReactNode[] {
  return text.split(/(\*[^*\n]+\*)/).map((part, index) =>
    /^\*[^*\n]+\*$/.test(part) ? <strong key={index}>{part.slice(1, -1)}</strong> : <span key={index}>{part}</span>,
  );
}

function WhatsAppMock({ customerSays, reply }: { customerSays?: string; reply: string }) {
  return (
    <div className="pv-chat" data-preview-whatsapp>
      {customerSays ? <div className="pv-bubble pv-bubble-customer">{customerSays}</div> : <div className="pv-chat-note">Sent with the quotation, in the same reply</div>}
      <div className="pv-bubble pv-bubble-us">
        {reply.split("\n").map((line, index) => (
          <p key={index} className={line ? "" : "pv-gap"}>
            {bold(line)}
          </p>
        ))}
      </div>
      <p className="pv-count">{reply.length} characters</p>
    </div>
  );
}

function EmailMock({ message }: { message: QuoteValueMessage }) {
  const html = renderQuoteValueEmailHtml(message, { navy: NAVY, emeraldText: GREEN_TEXT });
  return (
    <div className="pv-email" data-preview-email>
      <div className="pv-email-head">
        <span style={{ color: BRAND_EMERALD }}>YOUR QUOTATION</span>
        <strong>My Airport Taxi NI</strong>
      </div>
      <div className="pv-email-body" dangerouslySetInnerHTML={{ __html: html }} />
      <div className="pv-email-foot">The section above would sit inside the existing branded quotation email, above its Book now button.</div>
    </div>
  );
}

function VoiceMock({ message }: { message: QuoteValueMessage }) {
  return (
    <div className="pv-voice" data-preview-voice>
      <p className="pv-voice-who">Olivia would say</p>
      <p>{renderQuoteValueVoice(message)}</p>
    </div>
  );
}

function Page({ title, intro, children }: { title: string; intro: string; children: ReactNode }) {
  return (
    <main className="pv-page">
      <header className="pv-header">
        <p className="pv-tag">Preview only · issue #1390 · fictional data · nothing here is live</p>
        <h1>{title}</h1>
        <p>{intro}</p>
      </header>
      <div className="pv-grid">{children}</div>
    </main>
  );
}

const lisburn = scenarioClarity(S.lisburnReturn);
const lisburnDear = scenarioClarity(S.lisburnReturnDear);
const weekend = scenarioClarity(S.weekendReturn);
const dublinReturn = scenarioClarity(S.dublinReturn);
const newYear = scenarioClarity(S.newryNewYear);
const christmasEve = scenarioClarity(S.christmasEveMorning);
const ownerTyped = scenarioClarity(S.ownerTypedReturn);

const PAGES: Array<{ file: string; title: string; node: ReactNode }> = [
  {
    file: "1-return-journey-amounts",
    title: "Return quotations: outbound and return amounts",
    node: (
      <Page
        title="Return quotations: outbound and return amounts"
        intro="Proposed addition to the website's price details. Everything above the line “Your two journeys” is today's breakdown, unchanged. The two new rows always add up to the amount payable."
      >
        <Example scenario={S.lisburnReturn} label="website quote">
          <WebsiteQuoteMock scenario={S.lisburnReturn} />
        </Example>
        <Example scenario={S.dublinReturn} label="website quote">
          <WebsiteQuoteMock scenario={S.dublinReturn} />
        </Example>
        <Example scenario={S.ownerTypedReturn} label="no journey amounts">
          <div className="pv-navy">
            <div className="rounded-xl quote-panel px-3.5 py-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Your fixed price</p>
              <p className="mt-1 text-3xl font-bold text-white">{formatGbpFare(S.ownerTypedReturn.input.fixedTotalGbp)}</p>
              <p className="text-xs quote-secondary">Return journey · both journeys</p>
              <ReturnJourneyAmounts legs={ownerTyped.legs} />
            </div>
          </div>
        </Example>
      </Page>
    ),
  },
  {
    file: "2-owner-tools",
    title: "Owner tools: what the customer will see",
    node: (
      <Page
        title="Owner tools: what the customer will see"
        intro="For Quick Quote and “Send a price”. A price from the calculator carries its journey amounts. A price you type has none, unless you choose to type them and they add up exactly."
      >
        <Example scenario={S.lisburnReturn} label="Quick Quote, calculator price">
          <div className="pv-light">
            <p className="pv-owner-line">Fixed return fare {lisburn.legs?.ok ? lisburn.legs.totalLabel : ""}</p>
            <ReturnJourneyAmounts legs={lisburn.legs} outboundWhen={S.lisburnReturn.outboundWhen} returnWhen={S.lisburnReturn.returnWhen} tone="light" />
          </div>
        </Example>
        <Example scenario={S.ownerTypedReturn} label="typed price, no journey amounts">
          <div className="pv-light">
            <OwnerJourneyAmountsNote totalLabel="£240" entered={validateOwnerEnteredLegAmounts({ totalGbp: 240 })} />
          </div>
        </Example>
        <Example scenario={S.ownerTypedReturn} label="typed price, you add £115 and £125" about="If you choose to type an amount for each journey and they add up to the price exactly, the customer sees them.">
          <div className="pv-light">
            <OwnerJourneyAmountsNote totalLabel="£240" entered={validateOwnerEnteredLegAmounts({ totalGbp: 240, outboundGbp: "115", returnGbp: "125" })} />
          </div>
        </Example>
        <Example scenario={S.ownerTypedReturn} label="typed price, amounts that do not add up" about="Amounts that do not add up to the price are refused, and the customer still sees only the total.">
          <div className="pv-light">
            <OwnerJourneyAmountsNote totalLabel="£240" entered={validateOwnerEnteredLegAmounts({ totalGbp: 240, outboundGbp: "115", returnGbp: "120" })} />
          </div>
        </Example>
      </Page>
    ),
  },
  {
    file: "3-value-message",
    title: "The value message: reassurance first, then the price, then the estimate",
    node: (
      <Page
        title="The value message: reassurance first, then the price, then the estimate"
        intro="The brief reply when a customer says the price is expensive, and the fuller wording that goes with a first quotation on Christmas Eve, Christmas Day, New Year's Eve and New Year's Day. The estimate is given whichever is higher. Sample wording only: nothing is sent."
      >
        <Example scenario={S.lisburnReturn} label="WhatsApp, price objection">
          <WhatsAppMock customerSays="That's a bit expensive" reply={renderQuoteValueWhatsApp(lisburn.message)} />
        </Example>
        <Example scenario={S.lisburnReturnDear} label="WhatsApp, fixed fare above the estimate">
          <WhatsAppMock customerSays="That's too dear for me" reply={renderQuoteValueWhatsApp(lisburnDear.message)} />
        </Example>
        <Example scenario={S.weekendReturn} label="WhatsApp, weekday out and weekend back">
          <WhatsAppMock customerSays="Is that the best you can do?" reply={renderQuoteValueWhatsApp(weekend.message)} />
        </Example>
        <Example scenario={S.dublinReturn} label="WhatsApp, cross-border, no figure">
          <WhatsAppMock customerSays="Seems expensive?" reply={renderQuoteValueWhatsApp(dublinReturn.message)} />
        </Example>
        <Example scenario={S.newryNewYear} label="WhatsApp, with the first quotation">
          <WhatsAppMock reply={renderQuoteValueWhatsApp(newYear.message)} />
        </Example>
        <Example scenario={S.newryNewYear} label="website quote on a festive date">
          <div className="pv-navy">
            <QuoteValuePanel message={newYear.message} />
          </div>
        </Example>
        <Example scenario={S.christmasEveMorning} label="email quotation">
          <EmailMock message={christmasEve.message} />
        </Example>
        <Example scenario={S.lisburnReturn} label="phone, price objection">
          <VoiceMock message={lisburn.message} />
        </Example>
        <Example scenario={S.newryNewYear} label="phone, with the first quotation">
          <VoiceMock message={newYear.message} />
        </Example>
      </Page>
    ),
  },
];

const PREVIEW_CSS = `
  :root { --font-manrope: "Helvetica Neue", Arial, sans-serif; --font-cormorant: Georgia, serif; }
  html { background: #eef1f5; scrollbar-width: none; }
  ::-webkit-scrollbar { display: none; }
  body { margin: 0; background: #eef1f5; color: ${NAVY}; font-family: var(--font-manrope); }
  .pv-page { max-width: 1320px; margin: 0 auto; padding: 20px 16px 40px; }
  .pv-header h1 { margin: 6px 0 8px; font-size: 26px; line-height: 1.2; font-weight: 800; color: ${NAVY}; text-wrap: balance; }
  .pv-header p { margin: 0; max-width: 70ch; font-size: 15px; line-height: 1.55; color: #334155; }
  .pv-page p.pv-tag { margin: 0; max-width: none; font-size: 11px; line-height: 1.5; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${GREEN_TEXT}; }
  .pv-grid { display: grid; gap: 16px; margin-top: 18px; grid-template-columns: minmax(0, 1fr); align-items: start; }
  @media (min-width: 760px) { .pv-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (min-width: 1200px) { .pv-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  .pv-card { background: #fff; border: 1px solid #d9e0ea; border-radius: 16px; padding: 16px; }
  .pv-title { margin: 4px 0 6px; font-size: 17px; line-height: 1.3; font-weight: 800; color: ${NAVY}; text-wrap: balance; }
  .pv-about { margin: 0 0 8px; font-size: 14px; line-height: 1.5; color: #334155; }
  .pv-facts { margin: 0 0 14px; padding-left: 18px; font-size: 12.5px; line-height: 1.5; color: #5b6b80; }
  .pv-navy { background: #0a2448; border-radius: 14px; padding: 14px; }
  .pv-light { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 14px; }
  .pv-owner-line { margin: 0; font-size: 15px; font-weight: 800; color: ${NAVY}; }
  .pv-chat { background: #e9e4dc; border-radius: 14px; padding: 12px; }
  .pv-chat-note { margin: 0 auto 8px; width: fit-content; padding: 3px 10px; border-radius: 999px; background: #fff8; font-size: 11px; color: #475569; }
  .pv-bubble { max-width: 92%; padding: 8px 10px; border-radius: 10px; font-size: 14px; line-height: 1.45; color: #111b21; box-shadow: 0 1px 1px #0002; overflow-wrap: anywhere; }
  .pv-bubble p { margin: 0; }
  .pv-bubble .pv-gap { height: 10px; }
  .pv-bubble-customer { margin: 0 0 8px auto; width: fit-content; background: #d9fdd3; }
  .pv-bubble-us { background: #fff; }
  .pv-count { margin: 6px 2px 0; font-size: 11px; color: #5b6b80; text-align: right; }
  .pv-email { border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #fff; }
  .pv-email-head { display: flex; flex-direction: column; gap: 4px; background: ${NAVY}; padding: 16px 18px; color: #fff; font-size: 12px; letter-spacing: 0.1em; }
  .pv-email-head strong { font-size: 18px; letter-spacing: 0; }
  .pv-email-body { padding: 18px 18px 4px; }
  .pv-email-foot { padding: 10px 18px 14px; font-size: 12px; color: #5b6b80; border-top: 1px solid #e2e8f0; }
  .pv-voice { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 14px; font-size: 15px; line-height: 1.6; color: #1e293b; }
  .pv-voice p { margin: 0; }
  .pv-voice-who { margin-bottom: 6px !important; font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${GREEN_TEXT}; }
`;

async function compileSiteCss(root: string): Promise<string> {
  const { default: postcss } = await import("postcss");
  const { default: tailwind } = await import("@tailwindcss/postcss");
  const from = path.join(root, "src/app/globals.css");
  return (await postcss([tailwind()]).process(readFileSync(from, "utf8"), { from })).css;
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const root = process.cwd();
  const out = path.resolve(root, option("--out") ?? "reports/quote-clarity-1390");
  const shots = option("--screenshots");
  mkdirSync(out, { recursive: true });
  const siteCss = await compileSiteCss(root);
  const files: string[] = [];
  for (const page of PAGES) {
    const html =
      `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="robots" content="noindex, nofollow"><title>${page.title} (preview, #1390)</title><style>${siteCss}</style><style>${PREVIEW_CSS}</style></head>` +
      `<body>${renderToStaticMarkup(page.node)}</body></html>`;
    const file = path.join(out, `${page.file}.html`);
    writeFileSync(file, html);
    files.push(file);
    console.log(`wrote ${path.relative(root, file)} (${Math.round(html.length / 1024)} KB)`);
  }
  if (!shots) return;
  // Pictures for the pull request: website and owner previews on a phone, a tablet and a desktop; wording on a phone and a desktop.
  const { chromium } = await import("playwright");
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
  const dir = path.resolve(root, shots);
  mkdirSync(dir, { recursive: true });
  // Flat interface pictures compress well with a colour palette; without sharp the full PNG is kept.
  const save = async (name: string, shot: Buffer) => {
    const small = await import("sharp").then(({ default: sharp }) => sharp(shot).png({ palette: true, quality: 90, effort: 9 }).toBuffer()).catch(() => shot);
    writeFileSync(path.join(dir, name), small);
    console.log(`saved ${path.join(shots, name)} (${Math.round(small.length / 1024)} KB)`);
  };
  try {
    for (const [index, file] of files.entries()) {
      const wording = index === 2;
      for (const width of wording ? [390, 1440] : [390, 820, 1440]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: width === 390 ? 2 : 1 });
        const page = await context.newPage();
        await page.goto(`file://${file}`);
        const size = width === 390 ? "phone-390" : width === 820 ? "tablet-820" : "desktop-1440";
        if (await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)) {
          throw new Error(`${PAGES[index]!.file} overflows sideways at ${width}px`);
        }
        if (wording && width === 390) {
          // The wording page is very long on a phone: one picture for each example instead.
          for (const card of await page.locator("[data-preview-card]").all()) {
            await save(`${PAGES[index]!.file}-${await card.getAttribute("data-preview-card")}-${size}.png`, await card.screenshot({ type: "png" }));
          }
        } else {
          await save(`${PAGES[index]!.file}-${size}.png`, await page.screenshot({ fullPage: true, type: "png" }));
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
