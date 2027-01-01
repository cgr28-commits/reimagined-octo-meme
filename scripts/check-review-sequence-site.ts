/**
 * Google review sequence: the website side (booking-form line, the /review/ page helpers, the
 * dashboard's calls, and the things that keep it switched off until the owner approves go-live).
 * No network: every request is answered by a stand-in here.
 * Run: npx tsx scripts/check-review-sequence-site.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_GOOGLE_REVIEW_URL } from "../shared/google-business-profile";
import { REVIEW_NOTICE_OPT_OUT_LABEL, REVIEW_NOTICE_TEXT, defaultReviewSequenceSettings } from "../shared/review-sequence";
import { shouldHidePublicSalesWidgets } from "../src/lib/owner-portal";
import {
  confirmReviewLinkChoice,
  fetchReviewNoticeConfig,
  forgetReviewNoticeConfig,
  noteReviewNotice,
  recordReviewLinkClick,
  reviewNoticeBuildEnabled,
  safeGoogleReviewUrl,
  setReviewNoticeState,
} from "../src/lib/review-link-api";
import { ReviewApiError, rebaseReviewEdits, reviewApi } from "../src/lib/review-sequence-api";
import { REVIEW_REMINDER_HEADER_URL, reviewReminderTemplateDefinition } from "../workers/addresses/src/review-sequence";

const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown; keepalive: boolean };
let calls: Call[] = [];
let answer: (call: Call) => Response | Promise<Response> = () => new Response("{}", { status: 200 });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const call: Call = {
    url: String(input),
    method: init?.method ?? "GET",
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    keepalive: init?.keepalive === true,
  };
  calls.push(call);
  return answer(call);
}) as typeof fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

let passed = 0;
async function ok(name: string, run: () => void | Promise<void>) {
  calls = [];
  answer = () => json({});
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  process.env.NEXT_PUBLIC_BOOKINGS_API_URL = "https://worker.example/bookings";

  await ok("W1 as shipped: the booking-form line is not built in and asks the server nothing", async () => {
    delete process.env.NEXT_PUBLIC_REVIEW_NOTICE;
    assert.equal(reviewNoticeBuildEnabled(), false);
    assert.equal(await fetchReviewNoticeConfig(), null);
    // Even if something marked the line as shown, a booking records nothing.
    setReviewNoticeState("form", { shown: true, noThanks: true });
    noteReviewNotice("sarah@example.com", "07700 900123");
    await settle();
    assert.equal(calls.length, 0, "no request leaves the page");
    setReviewNoticeState("form", null);
    for (const value of ["0", "true", "yes", " 1"]) {
      process.env.NEXT_PUBLIC_REVIEW_NOTICE = value;
      assert.equal(reviewNoticeBuildEnabled(), false, `"${value}" does not switch it on`);
    }
    delete process.env.NEXT_PUBLIC_REVIEW_NOTICE;
  });

  await ok("W2 built in: one question per page, the line only when the owner has it on", async () => {
    process.env.NEXT_PUBLIC_REVIEW_NOTICE = "1";
    assert.equal(reviewNoticeBuildEnabled(), true);
    answer = () => json({ notice: true, text: REVIEW_NOTICE_TEXT, optOutLabel: REVIEW_NOTICE_OPT_OUT_LABEL });
    const first = await fetchReviewNoticeConfig();
    assert.deepEqual(first, { notice: true, text: REVIEW_NOTICE_TEXT, optOutLabel: REVIEW_NOTICE_OPT_OUT_LABEL });
    // Both booking forms on a page share the one answer.
    assert.deepEqual(await fetchReviewNoticeConfig(), first);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://worker.example/review/config");
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].body, undefined, "nothing about the visitor is sent");
    // The owner has the line off (or the website gate is closed), the answer is damaged, or the
    // server cannot be reached: no line.
    for (const reply of [
      () => json({ notice: false, text: REVIEW_NOTICE_TEXT, optOutLabel: REVIEW_NOTICE_OPT_OUT_LABEL }),
      () => json({ notice: true }),
      () => json({ notice: "yes", text: REVIEW_NOTICE_TEXT, optOutLabel: REVIEW_NOTICE_OPT_OUT_LABEL }),
      () => json({ error: "no" }, 500),
      () => new Response("not json", { status: 200 }),
      () => {
        throw new Error("offline");
      },
    ]) {
      forgetReviewNoticeConfig();
      answer = reply as typeof answer;
      assert.equal(await fetchReviewNoticeConfig(), null);
    }
    forgetReviewNoticeConfig();
    delete process.env.NEXT_PUBLIC_REVIEW_NOTICE;
  });

  await ok("W3 a booking records what the customer saw, and never holds the booking up", async () => {
    process.env.NEXT_PUBLIC_REVIEW_NOTICE = "1";
    // Line not on screen (owner has it off, or the form never reached that step): nothing.
    setReviewNoticeState("form", { shown: false, noThanks: false });
    noteReviewNotice("sarah@example.com", "07700 900123");
    await settle();
    assert.equal(calls.length, 0);
    // Shown, box left alone.
    setReviewNoticeState("form", { shown: true, noThanks: false });
    noteReviewNotice(" sarah@example.com ", " 07700 900123 ");
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://worker.example/review/notice");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, { email: "sarah@example.com", mobile: "07700 900123", noThanks: false });
    assert.equal(calls[0].keepalive, true, "still completes if the page moves on to payment straight away");
    // Shown, "No thanks" ticked.
    setReviewNoticeState("form", { shown: true, noThanks: true });
    noteReviewNotice("sarah@example.com", undefined);
    await settle();
    assert.deepEqual(calls[1].body, { email: "sarah@example.com", mobile: "", noThanks: true });
    // No contact details: nothing to record.
    noteReviewNotice("", "  ");
    await settle();
    assert.equal(calls.length, 2);
    // A failed or refused request is swallowed: the booking carries on.
    answer = () => {
      throw new Error("offline");
    };
    assert.doesNotThrow(() => noteReviewNotice("sarah@example.com", ""));
    await settle();
    answer = () => json({ error: "no" }, 500);
    assert.doesNotThrow(() => noteReviewNotice("sarah@example.com", ""));
    await settle();
    // Two copies of the line on one page (two booking forms): a "No thanks" on either one counts,
    // and one copy leaving the page does not wipe what the other one shows.
    calls = [];
    answer = () => json({});
    setReviewNoticeState("form", { shown: true, noThanks: false });
    setReviewNoticeState("second-form", { shown: true, noThanks: true });
    noteReviewNotice("sarah@example.com", "");
    await settle();
    assert.equal((calls[0].body as { noThanks: boolean }).noThanks, true);
    setReviewNoticeState("second-form", null);
    noteReviewNotice("sarah@example.com", "");
    await settle();
    assert.deepEqual([calls.length, (calls[1].body as { noThanks: boolean }).noThanks], [2, false]);
    setReviewNoticeState("form", null);
    noteReviewNotice("sarah@example.com", "");
    await settle();
    assert.equal(calls.length, 2, "nothing once no copy of the line is on the page");
    delete process.env.NEXT_PUBLIC_REVIEW_NOTICE;
  });

  await ok("W4 a review button can only ever lead to a Google review link", async () => {
    assert.equal(safeGoogleReviewUrl(DEFAULT_GOOGLE_REVIEW_URL), DEFAULT_GOOGLE_REVIEW_URL);
    for (const bad of ["https://evil.example/review", "http://g.page/r/abc/review", "javascript:alert(1)", "//g.page.evil.example/review", "", null, undefined, 7, "https://user:pw@g.page/r/abc/review", "https://g.page/r/abc"]) {
      assert.equal(safeGoogleReviewUrl(bad), DEFAULT_GOOGLE_REVIEW_URL, `refused: ${String(bad)}`);
    }
    // The server's answer is checked again in the browser.
    answer = () => json({ ok: true, url: "https://evil.example/review" });
    assert.equal(await recordReviewLinkClick("AbCdEfGhIjKlMnOpQrStUvWx"), DEFAULT_GOOGLE_REVIEW_URL);
    assert.deepEqual(calls[0].body, { t: "AbCdEfGhIjKlMnOpQrStUvWx" }, "only the random code is sent");
    assert.equal(calls[0].url, "https://worker.example/review/hit");
    // If the tap cannot be recorded the customer still reaches Google.
    answer = () => {
      throw new Error("offline");
    };
    assert.equal(await recordReviewLinkClick("AbCdEfGhIjKlMnOpQrStUvWx"), DEFAULT_GOOGLE_REVIEW_URL);
    answer = () => json({}, 503);
    assert.equal(await recordReviewLinkClick("AbCdEfGhIjKlMnOpQrStUvWx"), DEFAULT_GOOGLE_REVIEW_URL);
  });

  await ok("W5 already-reviewed and stop: done, expired or try again", async () => {
    answer = () => json({ ok: true });
    assert.equal(await confirmReviewLinkChoice("AbCdEfGhIjKlMnOpQrStUvWx", "stop"), "done");
    assert.deepEqual(calls[0].body, { t: "AbCdEfGhIjKlMnOpQrStUvWx", a: "stop" });
    answer = () => json({ ok: false });
    assert.equal(await confirmReviewLinkChoice("AbCdEfGhIjKlMnOpQrStUvWx", "reviewed"), "expired");
    answer = () => {
      throw new Error("offline");
    };
    assert.equal(await confirmReviewLinkChoice("AbCdEfGhIjKlMnOpQrStUvWx", "stop"), "error");
  });

  await ok("W6 dashboard calls: the owner key on every one, plain errors, nothing assumed", async () => {
    answer = () => json({ ok: true });
    await reviewApi.overview(" key-123 ");
    assert.equal(calls[0].url, "https://worker.example/owner/review-sequence");
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].headers["x-owner-key"], "key-123");
    await reviewApi.setEngine("key-123", "sequence");
    assert.deepEqual([calls[1].url, calls[1].method, calls[1].body], ["https://worker.example/owner/review-sequence/engine", "POST", { engine: "sequence" }]);
    await reviewApi.emergencyStop("key-123");
    assert.equal(calls[2].url, "https://worker.example/owner/review-sequence/emergency-stop");
    await reviewApi.report("key-123", { days: 30 });
    assert.equal(calls[3].url, "https://worker.example/owner/review-sequence/report?days=30");
    await reviewApi.report("key-123", { from: "2027-01-01", to: "2027-01-31" });
    assert.equal(calls[4].url, "https://worker.example/owner/review-sequence/report?from=2027-01-01&to=2027-01-31");
    // Sending the reminder to Meta: one confirmed request, and Meta's refusal is shown in its own words.
    answer = () => json({ ok: true, submit: { ok: true, status: "submitted", detail: "Sent to Meta for approval." } });
    assert.equal((await reviewApi.submitTemplate("key-123")).submit.detail, "Sent to Meta for approval.");
    assert.deepEqual([calls[5].url, calls[5].method, calls[5].body], ["https://worker.example/owner/review-sequence/submit-template", "POST", { confirm: true }]);
    for (const call of calls) assert.equal(call.headers["x-owner-key"], "key-123");
    answer = () => json({ error: "The banner picture is not on the website yet. Nothing was sent to Meta." }, 502);
    await assert.rejects(() => reviewApi.submitTemplate("key-123"), /banner picture is not on the website yet/);
    // A save carries the version the screen loaded, never the master switch (which has its own action).
    calls = [];
    answer = () => json({ ok: true });
    const settings = defaultReviewSequenceSettings();
    await reviewApi.save("key-123", { version: "v1", settings, reviewUrl: DEFAULT_GOOGLE_REVIEW_URL });
    assert.deepEqual(Object.keys(calls[0].body as object).sort(), ["reviewUrl", "settings", "version"]);
    await reviewApi.setMaster("key-123", false);
    assert.deepEqual([calls[1].url, calls[1].body], ["https://worker.example/owner/review-sequence/master", { enabled: false }]);
    await reviewApi.markReviewed("key-123", "SAMPLE-1");
    await reviewApi.markReviewed("key-123", "SAMPLE-1", true);
    assert.deepEqual([calls[2].body, calls[3].body], [{ paymentReference: "SAMPLE-1" }, { paymentReference: "SAMPLE-1", undo: true }]);
    await reviewApi.undoOptOut("key-123", "sarah@example.com");
    assert.deepEqual([calls[4].url, calls[4].body], ["https://worker.example/owner/review-sequence/opt-out/undo", { value: "sarah@example.com", confirm: true }]);
    // A save refused because the settings changed elsewhere carries them back, for the screen to show.
    answer = () => json({ ok: false, stale: true, error: "These settings were changed somewhere else", settings, version: "v2" }, 409);
    const refused = await reviewApi.save("key-123", { version: "v1", settings, reviewUrl: "" }).catch((e) => e);
    assert.ok(refused instanceof ReviewApiError);
    assert.deepEqual([refused.payload.stale, refused.payload.version, refused.message], [true, "v2", "These settings were changed somewhere else"]);
    // The server's own message is shown; a dropped connection says nothing was changed.
    answer = () => json({ error: "The first reminder has not had go-live approval yet." }, 409);
    await assert.rejects(() => reviewApi.setEngine("key-123", "sequence"), /has not had go-live approval yet/);
    answer = () => {
      throw new Error("offline");
    };
    await assert.rejects(() => reviewApi.overview("key-123"), /Could not reach the server.*Nothing was changed/);
  });

  await ok("W7 what the owner has approved (go-live 19 Dec 2026; booking-form line 19 Dec 16:24)", () => {
    // 1. Approved 19 Dec 2026: the booking-form line and its privacy paragraph. Set together, in the live
    //    website build and the Worker, and nowhere else (no preview build or other workflow).
    const workflows = readdirSync(join(root, ".github/workflows")).filter((name) => /\.ya?ml$/.test(name)).map((name) => `.github/workflows/${name}`);
    assert.ok(workflows.includes(".github/workflows/deploy-pages.yml") && workflows.includes(".github/workflows/deploy-worker.yml"));
    assert.match(read(".github/workflows/deploy-pages.yml"), /^\s*export NEXT_PUBLIC_REVIEW_NOTICE="1"$/m, "built into the live website");
    const envFiles = readdirSync(root).filter((name) => /^\.env/.test(name));
    for (const file of [...workflows.filter((name) => name !== ".github/workflows/deploy-pages.yml"), "package.json", ...["next.config.ts", "next.config.mjs", "next.config.js"].filter((name) => existsSync(join(root, name))), ...envFiles]) {
      assert.ok(!read(file).includes("NEXT_PUBLIC_REVIEW_NOTICE"), `${file}: the line is switched on in the live website build only`);
      assert.ok(!read(file).includes("REVIEW_NOTICE_SITE_LIVE"), `${file}: the Worker's switch lives in wrangler.toml only`);
    }
    //    The Worker's side of the same switch.
    const wrangler = read("workers/addresses/wrangler.toml");
    assert.match(wrangler, /^REVIEW_NOTICE_SITE_LIVE = "1"$/m, "the Worker knows the line is on the website");
    assert.match(read("workers/addresses/src/review-sequence-routes.ts"), /reviewNoticeOnWebsite\(env\) && settings\.bookingNotice\.enabled/, "the public answer needs both the website and the owner's switch");
    const notice = read("src/components/ReviewRequestNotice.tsx");
    assert.match(notice, /if \(!reviewNoticeBuildEnabled\(\)\) return;/, "the line asks nothing unless built in");
    assert.match(notice, /if \(!config\) return null;/, "and shows nothing unless the owner has it on");
    assert.ok(!notice.includes("quote-secondary"), "wording uses the terms tick box's text style, readable on every surface");
    // 2. The privacy page: paragraph gated by the same switch, and the page dated for it.
    assert.match(read("src/lib/privacy.ts"), /PRIVACY_LAST_UPDATED = "29 December 2026"/, "privacy page carries its latest date");
    const privacyPage = read("src/app/privacy/page.tsx");
    assert.match(privacyPage, /REVIEW_REQUESTS_PRIVACY_LIVE \? \[\.\.\.PRIVACY_SECTIONS, \.\.\.REVIEW_REQUESTS_PRIVACY_SECTIONS\] : PRIVACY_SECTIONS/);
    assert.match(read("src/lib/privacy-review-requests.ts"), /process\.env\.NEXT_PUBLIC_REVIEW_NOTICE === "1"/);
    // 3. Approved (go-live): the three review emails are on the Email Centre's live list, so the dashboard
    //    switches work. Nothing is sent until the owner uses them: the saved defaults are today's single
    //    request, both reminders off, booking-form line off.
    const liveTypes = /EMAIL_CENTRE_LIVE_TYPES\s*=\s*"([^"]*)"/.exec(read("workers/addresses/wrangler.toml"))?.[1] ?? "";
    for (const type of ["review_initial", "review_reminder", "review_final"]) {
      assert.ok(liveTypes.split(",").map((value) => value.trim()).includes(type), `${type} is live`);
    }
    const defaults = defaultReviewSequenceSettings();
    assert.deepEqual([defaults.engine, defaults.stages[2].enabled, defaults.stages[3].enabled, defaults.bookingNotice.enabled], ["legacy", false, false, false]);
    // 4. NOT approved yet: the WhatsApp reminder is not among the templates the existing submission route can send to Meta.
    assert.ok(!read("workers/addresses/src/whatsapp-templates.ts").includes("mat_review_reminder"));
  });

  await ok("W8 the review page stays out of search and is not covered by the cookie pop-up", () => {
    const page = read("src/app/review/page.tsx");
    assert.match(page, /index: false/);
    assert.match(page, /follow: false/);
    assert.match(page, /referrer: "no-referrer"/);
    assert.ok(!read("scripts/generate-sitemap.mjs").includes('"/review'), "not in the sitemap list");
    assert.ok(!/<loc>[^<]*\/review\/?<\/loc>/.test(read("public/sitemap.xml")), "not in the sitemap");
    assert.match(read("src/components/CookieConsent.tsx"), /"\/review"/, "one tap on Stop review reminders, no pop-up in the way");
    const client = read("src/app/review/ReviewLinkClient.tsx");
    assert.match(client, /replaceState/, "the random code is taken off the address bar");
    assert.match(client, /window\.location\.replace\(/, "the review page is not left in the browser's history");
    assert.ok(!client.includes("data-customer-standalone"), "no site-wide standalone overrides");
    // The first thing drawn is the same for every link, so someone who tapped "Stop review
    // reminders" never sees "Taking you to Google". With no link details, nothing opens by itself.
    assert.match(client, /useState<View>\(\{ kind: "loading" \}\)/);
    assert.match(client, /if \(!link\.token\) \{\s*setView\(\{ kind: "plain" \}\);\s*return;/);
    assert.match(client, /sessionStorage/, "a refresh keeps the customer's choice");
    // No offer, pop-up video or floating sales button on this page: a discount beside a review
    // request reads as a reward for reviewing.
    for (const path of ["/review", "/review/"]) assert.equal(shouldHidePublicSalesWidgets(path), true, path);
    assert.equal(shouldHidePublicSalesWidgets("/reviews"), false, "the public reviews page is not affected");
    assert.match(read("src/components/PromoPopup.tsx"), /export function promoExcludedPath[\s\S]{0,200}if \(shouldHidePublicSalesWidgets\(path\)\) return true;/, "the 10% pop-up");
    assert.match(read("src/components/ChristmasWelcome.tsx"), /const excluded = promoExcludedPath\(pathname\);/, "the Christmas welcome video");
    for (const widget of ["src/components/QuoteAssistant.tsx", "src/components/WhatsAppQrLauncher.tsx"]) {
      assert.match(read(widget), /if \(shouldHidePublicSalesWidgets\(pathname\)\) return null;/, widget);
    }
  });

  await ok("W9 every booking form carries the line (owner, 19 Dec 2026: all applicable forms)", () => {
    const quoteCard = read("src/components/QuoteCard.tsx");
    assert.match(quoteCard, /<MarketingOptIn checked=\{marketingOptIn\} onCheckedChange=\{setMarketingOptIn\} \/>\s*\)\}\s*\{isTooSoonCheckout \? null : <ReviewRequestNotice \/>\}/);
    assert.equal(quoteCard.split("noteReviewNotice(").length - 1, 2, "recorded on the pay path and the request path");
    const tourForm = read("src/components/TourBookingForm.tsx");
    assert.equal(tourForm.split("<ReviewRequestNotice />").length - 1, 2, "WhatsApp and email versions of the tour form");
    assert.equal(tourForm.split("noteReviewNotice(").length - 1, 1);
    // The return booking page (/book/?returnOffer=) is the main booking form (QuoteCard), so it carries the line.
    assert.match(read("src/app/book/ReturnOfferBookClient.tsx"), /<QuoteCard/);
    // The two quotation booking pages: the line under the Terms tick, recorded before payment starts.
    for (const rel of ["src/app/book-quote/BookQuoteCustomerClient.tsx", "src/app/personal-quote/PersonalQuoteCustomerClient.tsx"]) {
      const page = read(rel);
      assert.equal(page.match(/<ReviewRequestNotice\b[^>]*\/>/g)?.length, 1, rel);
      assert.equal(page.split("noteReviewNotice(customerEmail, mobileNumber)").length - 1, 1, rel);
      assert.ok(page.indexOf("noteReviewNotice(") < page.indexOf("createPaymentCheckout({"), `${rel}: noted before payment starts`);
    }
    // "No thanks" ticked on the booking details page is still ticked on the 10% offer's booking page (1 Jan 2027).
    assert.match(read("src/app/book-quote/BookQuoteCustomerClient.tsx"), /<ReviewRequestNotice startAsNoThanks=\{broughtAlong\.noReviewRequest\} \/>/);
    assert.match(quoteCard, /noReviewRequest: reviewNoticeFields\(\)\.reviewNotice === "no_thanks"/);
    assert.match(read("src/app/book-quote/BookQuoteCustomerClient.tsx"), /broughtAlong\.noReviewRequest \? \{ reviewNotice: "no_thanks" as const \}/);
    // The choice also travels INSIDE the booking each form sends, so the server records a "No thanks"
    // even if the page's own background save fails (owner, 19 Dec 2026).
    assert.match(read("src/components/QuoteCard.tsx"), /\.\.\.buildMarketingOptInFields\(marketingOptIn\),\s*\.\.\.reviewNoticeFields\(\),/);
    assert.match(read("src/components/TourBookingForm.tsx"), /\.\.\.buildMarketingOptInFields\(marketingOptIn\),\s*\.\.\.reviewNoticeFields\(\),/);
    for (const rel of ["src/app/book-quote/BookQuoteCustomerClient.tsx", "src/app/personal-quote/PersonalQuoteCustomerClient.tsx"]) {
      assert.ok(read(rel).includes("booking: { ...booking, ...reviewNoticeFields() },"), `${rel}: sent with the checkout`);
    }
    const worker = read("workers/addresses/src/index.ts");
    assert.match(worker, /const reviewNoticeChoice = \(body\.booking as Record<string, unknown> \| undefined\)\?\.reviewNotice;/, "read from the checkout's booking");
    assert.equal(worker.split("await recordBookingReviewNotice(").length - 1, 2, "recorded on the checkout and on the booking request");
    assert.match(worker, /retryQueuedBookingReviewNotices\(env\)/, "queued choices retried hourly");
    // The classic bookings card says why a request was deliberately not sent, instead of "Failed".
    assert.match(read("src/components/OwnerPaidBookingsPanel.tsx"), /if \(status === "failed" && lastError\?\.startsWith\("Not sent:"\)\) return lastError;/);
    assert.match(read("workers/addresses/src/review-request-handlers.ts"), /REVIEW_OPTED_OUT_NOTE = "Not sent:/);
    // Every page with the Terms tick box has the line too.
    for (const rel of ["src/components/QuoteCard.tsx", "src/components/TourBookingForm.tsx", "src/app/book-quote/BookQuoteCustomerClient.tsx", "src/app/personal-quote/PersonalQuoteCustomerClient.tsx"]) {
      assert.ok(/<ReviewRequestNotice\b[^>]*\/>/.test(read(rel)) && read(rel).includes("<BookingTermsConsent"), rel);
    }
  });

  await ok("W10 the WhatsApp banner picture exists and is the size WhatsApp expects", () => {
    assert.equal(REVIEW_REMINDER_HEADER_URL, "https://www.myairporttaxini.co.uk/whatsapp/review-header.jpg");
    const header = reviewReminderTemplateDefinition().components.find((component) => component.type === "HEADER") as { format?: string } | undefined;
    assert.equal(header?.format, "IMAGE");
    const file = join(root, "public/whatsapp/review-header.jpg");
    assert.ok(existsSync(file), "public/whatsapp/review-header.jpg");
    assert.ok(statSync(file).size < 5_000_000, "under WhatsApp's 5 MB limit");
    const bytes = readFileSync(file);
    assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xd8], "a JPEG");
    // Width and height from the JPEG's frame header.
    let at = 2;
    let size: [number, number] | null = null;
    while (at < bytes.length - 9 && !size) {
      if (bytes[at] !== 0xff) break;
      const marker = bytes[at + 1];
      const length = bytes.readUInt16BE(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) size = [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
      at += 2 + length;
    }
    assert.deepEqual(size, [1200, 628]);
  });

  await ok("W11 nothing temporary is left in the site", () => {
    assert.ok(!existsSync(join(root, "src/app/zz-review-harness")), "the local preview page is never committed");
    const screen = read("src/components/owner-mobile/OwnerReviewsScreen.tsx");
    assert.ok(!/localhost|127\.0\.0\.1/.test(screen));
    // Colours: the brand's emerald and navy only, never the old bright green.
    for (const rel of ["src/components/owner-mobile/OwnerReviews.module.css", "src/app/review/ReviewLinkClient.tsx", "src/components/ReviewRequestNotice.tsx"]) {
      assert.ok(!/#45d704/i.test(read(rel)), `${rel} does not use the old green`);
    }
  });

  await ok("W12 the dashboard screen: what saves at once, what waits for Save, and what is never lost", () => {
    const screen = read("src/components/owner-mobile/OwnerReviewsScreen.tsx");
    // Review automation is not an edit waiting for Save: it has its own action.
    assert.match(screen, /type Draft = \{ reviewUrl: string; settings: ReviewSequenceSettings \};/);
    assert.match(screen, /<Toggle checked=\{overview\.masterEnabled\} label="Review automation" disabled=\{busy \|\| !overview\.available\} onChange=\{setMaster\} \/>/);
    // A save carries the version the screen loaded.
    assert.match(screen, /reviewApi\.save\(ownerKey, \{ version: overview\.version, settings: draft\.settings, reviewUrl: draft\.reviewUrl \}\)/);
    // Edits waiting for Save are visible wherever the screen is scrolled to, and leaving asks first.
    assert.match(screen, /data-review-unsaved-bar/);
    assert.match(screen, /<Header onBack=\{leave\}/);
    assert.match(screen, /beforeunload/);
    // The buttons that act at once keep any edits still waiting for Save.
    for (const action of ["setMaster(ownerKey, enabled)", "emergencyStop(ownerKey)", "cancelPending(ownerKey)", "submitTemplate(ownerKey)", 'setEngine(ownerKey, "legacy")', 'setEngine(ownerKey, "sequence")']) {
      const at = screen.indexOf(`reviewApi.${action}`);
      assert.ok(at > 0, action);
      assert.match(screen.slice(at - 40, at + 160), /acceptKeepingEdits\(/, `${action} keeps unsaved edits`);
    }
    // The screen never claims a reminder will send while the booking-form line is not live.
    assert.match(screen, /const noticeActive = noticeOnWebsite && overview\.settings\.bookingNotice\.enabled;/);
    assert.match(screen, /On, but cannot send yet/);
    // The build flag is not read here: the server says whether the website shows the line.
    assert.ok(!screen.includes("NEXT_PUBLIC_REVIEW_NOTICE"));
    const history = read("src/components/owner-mobile/OwnerReviewHistory.tsx");
    assert.match(history, /data-review-mark-confirm/, "Mark as reviewed asks first");
    assert.match(history, /data-review-unmark/, "and can be taken back");
  });

  // From the second independent review (19 Dec 2026).
  await ok("W13 the screen after the second review: edits kept field by field, the preview server, the initial request by WhatsApp", () => {
    // Another phone changes the sending hours and switches a reminder on. This screen has one
    // unsaved edit (the cooldown) and presses a button that acts at once. Its draft must take every
    // other value as it now is, so a later Save cannot put the old ones back.
    const d = defaultReviewSequenceSettings();
    const loaded = { reviewUrl: "https://g.page/r/abc/review", settings: d };
    const edited = { reviewUrl: loaded.reviewUrl, settings: { ...structuredClone(d), cooldownDays: 30 } };
    const freshSettings = { ...structuredClone(d), sendFrom: "10:00", updatedAt: "2027-01-12T09:00:00.000Z", engineSince: "2027-01-12T09:00:00.000Z", stages: { ...structuredClone(d.stages), 2: { ...d.stages[2], enabled: true } } };
    const fresh = { reviewUrl: "https://g.page/r/xyz/review", settings: freshSettings };
    const rebased = rebaseReviewEdits(loaded, edited, fresh);
    assert.equal(rebased.settings.cooldownDays, 30, "the edit made here is kept");
    assert.deepEqual(
      [rebased.settings.sendFrom, rebased.settings.stages[2].enabled, rebased.settings.updatedAt, rebased.settings.engineSince, rebased.reviewUrl],
      ["10:00", true, "2027-01-12T09:00:00.000Z", "2027-01-12T09:00:00.000Z", "https://g.page/r/xyz/review"],
      "everything else is as the server now has it",
    );
    // Nothing edited: the fresh settings exactly. A field cleared on screen (a blank number) is an edit and is kept.
    assert.deepEqual(rebaseReviewEdits(loaded, structuredClone(loaded), fresh), fresh);
    const blank = structuredClone(loaded);
    blank.settings.stages[2].delayHours = Number.NaN;
    assert.ok(Number.isNaN(rebaseReviewEdits(loaded, blank, fresh).settings.stages[2].delayHours));
    // Wording edited in one field only: that field is kept, the others follow the server.
    const worded = structuredClone(loaded);
    worded.settings.wording.email[1].closing = "Thanks again.";
    const freshWording = structuredClone(fresh);
    freshWording.settings.wording.email[1].subject = "A new subject saved elsewhere";
    const merged = rebaseReviewEdits(loaded, worded, freshWording).settings.wording.email[1];
    assert.deepEqual([merged.closing, merged.subject], ["Thanks again.", "A new subject saved elsewhere"]);

    const screen = read("src/components/owner-mobile/OwnerReviewsScreen.tsx");
    assert.match(screen, /setDraft\(before && current \? rebaseReviewEdits\(draftOf\(before\), current, draftOf\(next\)\) : draftOf\(next\)\);/);
    // On the preview server the screen can be looked at, and nothing on it changes the live settings.
    assert.match(screen, /data-review-preview-note/);
    assert.match(screen, /not changed: they are changed, and review messages are sent, only on the live system/);
    assert.match(screen, /disabled=\{busy \|\| !overview\.available\}\s+data-review-emergency-stop/);
    // (Third review) Nothing is sent from the preview server either.
    assert.match(screen, /disabled=\{busy \|\| !overview\.available\}\s+data-review-submit-template/);
    assert.match(screen, /disabled=\{busy \|\| dirty \|\| !overview\.emailCentre\.on \|\| !overview\.available\}/);
    assert.match(screen, /!overview\.testWhatsAppReady \|\| !overview\.whatsappTemplatesEnabled \|\| !overview\.available\}/);
    assert.match(screen, /disabled=\{busy \|\| !dirty \|\| anyWordingProblem \|\| anyDelayProblem \|\| Boolean\(initialProblem\) \|\| !overview\.available\} onClick=\{save\} data-review-save/);
    // The initial request set to WhatsApp: the screen says what really happens, and the combination
    // that would leave every customer with nothing cannot be saved.
    assert.match(screen, /data-review-initial-whatsapp/);
    assert.match(screen, /const initialProblem = reviewInitialWhatsAppProblem\(s, noticeOnWebsite && s\.bookingNotice\.enabled\);/);
    assert.match(screen, /The sequence: \{firstRequestText\}, sent between/);
    assert.ok(!screen.includes('? "email" : "WhatsApp message"} first'), "the switch-on confirm no longer promises a WhatsApp that cannot go");
    // A stop from this screen is described as it now works for today's single request too.
    assert.match(screen, /journeys\s+completed before you switch it back on are never asked/);
    assert.match(screen, /journeys completed before then are never asked/);
    // Works on a browser without structuredClone.
    assert.match(screen, /typeof structuredClone === "function" \? structuredClone\(value\) : \(JSON\.parse\(JSON\.stringify\(value\)\) as T\)/);
    assert.equal((screen.match(/structuredClone\(/g) ?? []).length, 1, "used through the one helper only");
    const history = read("src/components/owner-mobile/OwnerReviewHistory.tsx");
    assert.match(history, /data-review-still-reviewed/, "removing the owner's mark says when the customer's own word stays");
  });

  globalThis.fetch = realFetch;
  console.log(`All review sequence site checks passed (${passed}).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
