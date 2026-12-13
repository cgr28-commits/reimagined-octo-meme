/**
 * NFC / QR /tap landing + anonymous tip helpers.
 * Run: npx tsx scripts/check-tap-page.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyConfirmedSumUpTip,
  parseTipAmountGbp,
  planTipCheckout,
  type JourneyTipRecord,
} from "../shared/journey-tip";
import {
  applyTapEvent,
  applyTapTipPaid,
  averageTipGbp,
  buildTapTipReturnUrl,
  emptyTapMetrics,
  isTapEventName,
  TAP_BOOK_HREF,
  TAP_CONTACT_VCARD_HREF,
  TAP_GOOGLE_REVIEW_URL,
  TAP_PUBLIC_URL,
  TAP_TIP_PRESET_AMOUNTS_GBP,
  TAP_TIP_SOURCE,
  TAP_TIP_TOKEN_STRIP_SCRIPT,
  tapWhatsAppHref,
} from "../shared/tap-page";
import { DEFAULT_GOOGLE_REVIEW_URL } from "../shared/google-business-profile";
import { CONTACT_VCARD_PUBLIC_PATH } from "../shared/business-links";
import { BUSINESS_WHATSAPP_DIGITS } from "../shared/business-email";
import { DEFAULT_TAP_WIFI, parseTapWifiSettings } from "../shared/tap-wifi";

const root = process.cwd();
function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

console.log("=== 1. Public URLs and verified contacts ===");
{
  assert.equal(TAP_PUBLIC_URL, "https://www.myairporttaxini.co.uk/tap");
  assert.equal(TAP_GOOGLE_REVIEW_URL, DEFAULT_GOOGLE_REVIEW_URL);
  assert.match(TAP_GOOGLE_REVIEW_URL, /^https:\/\/g\.page\/r\/CbzkRdTv-0hNEBM\/review$/);
  assert.equal(TAP_CONTACT_VCARD_HREF, CONTACT_VCARD_PUBLIC_PATH);
  assert.equal(TAP_BOOK_HREF, "/#quote");
  const wa = tapWhatsAppHref();
  assert.match(wa, new RegExp(`^https://wa\\.me/${BUSINESS_WHATSAPP_DIGITS}\\?text=`));
  assert.match(decodeURIComponent(wa), /Hello My Airport Taxi NI/);
  assert.doesNotMatch(wa, /wa\.me\/belfasttaxi/);
  console.log("OK  review, vCard, book, WhatsApp deep link");
}

console.log("\n=== 2. Tip presets and amount validation ===");
{
  assert.deepEqual([...TAP_TIP_PRESET_AMOUNTS_GBP], [2, 5, 10, 20]);
  for (const amount of TAP_TIP_PRESET_AMOUNTS_GBP) {
    const parsed = parseTipAmountGbp(amount);
    assert.equal(parsed.ok, true);
  }
  assert.equal(parseTipAmountGbp(0).ok, false);
  assert.equal(parseTipAmountGbp(101).ok, false);
  assert.equal(parseTipAmountGbp("7.5").ok, true);
  console.log("OK  £2/£5/£10/£20 + custom bounds reuse journey-tip parser");
}

console.log("\n=== 3. Anonymous tip checkout / settlement / duplicates / failures ===");
{
  const record: JourneyTipRecord = {
    tipToken: "b".repeat(32),
    trackingJobToken: "tap",
    source: TAP_TIP_SOURCE,
    requestedAt: "2026-11-20T12:00:00.000Z",
    status: "requested",
  };
  assert.equal(record.source, "tap");
  assert.equal(planTipCheckout(record, 5), "create");

  const withPending: JourneyTipRecord = {
    ...record,
    pendingCheckoutId: "cs_test_tip",
    pendingAmountGbp: 5,
    pendingCheckoutReference: `tip-${record.tipToken}-1`,
    pendingPaymentUrl: "https://example.test/pay",
  };
  // Same amount while PENDING → reuse existing checkout (no duplicate charge session).
  assert.equal(planTipCheckout(withPending, 5, { paid: false, status: "PENDING" }), "reuse");
  // Different amount while PENDING → block (duplicate / in-progress protection).
  assert.equal(planTipCheckout(withPending, 10, { paid: false, status: "PENDING" }), "in_progress");
  // Cancelled / failed checkout → allow a new create.
  assert.equal(planTipCheckout(withPending, 10, { paid: false, status: "FAILED" }), "create");
  assert.equal(planTipCheckout(withPending, 5, { paid: false, status: "CANCELLED" }), "create");
  assert.equal(planTipCheckout(withPending, 5, { paid: false, status: "EXPIRED" }), "create");

  // Browser return without provider paid:true must not mark tip paid.
  const unpaidReturn = applyConfirmedSumUpTip(
    withPending,
    {
      paid: false,
      checkoutId: "cs_test_tip",
      status: "PENDING",
      checkoutReference: withPending.pendingCheckoutReference,
    },
    "2026-11-20T12:04:00.000Z",
  );
  assert.equal(unpaidReturn.paidNow, false);
  assert.equal(unpaidReturn.record.status, "requested");

  // Wrong checkout id must not settle.
  const wrongId = applyConfirmedSumUpTip(
    withPending,
    {
      paid: true,
      checkoutId: "cs_other",
      amount: 5,
      checkoutReference: withPending.pendingCheckoutReference,
    },
    "2026-11-20T12:04:30.000Z",
  );
  assert.equal(wrongId.paidNow, false);

  const paid = applyConfirmedSumUpTip(
    withPending,
    {
      paid: true,
      checkoutId: "cs_test_tip",
      amount: 5,
      checkoutReference: withPending.pendingCheckoutReference,
    },
    "2026-11-20T12:05:00.000Z",
  );
  assert.equal(paid.paidNow, true);
  assert.equal(paid.record.status, "paid");
  assert.equal(paid.record.amountGbp, 5);
  assert.equal(paid.record.paymentReference, undefined);

  // Second successful webhook / settle cannot replace or double-count money on the record.
  const second = applyConfirmedSumUpTip(
    paid.record,
    {
      paid: true,
      checkoutId: "cs_test_tip_2",
      amount: 20,
      checkoutReference: `tip-${record.tipToken}-2`,
    },
    "2026-11-20T12:06:00.000Z",
  );
  assert.equal(second.paidNow, false);
  assert.equal(second.record.amountGbp, 5);
  assert.equal(planTipCheckout(paid.record, 20, { paid: true, status: "PAID" }), "already_paid");
  console.log("OK  create/reuse/cancel/fail/duplicate settle rules; no booking payment reference");
}

console.log("\n=== 4. Owner metrics: clicks stay separate from completed tips ===");
{
  let metrics = emptyTapMetrics("2026-11-20T12:00:00.000Z");
  metrics = applyTapEvent(metrics, "visit", "2026-11-20T12:00:01.000Z");
  metrics = applyTapEvent(metrics, "review_click", "2026-11-20T12:00:02.000Z");
  metrics = applyTapEvent(metrics, "tip_open", "2026-11-20T12:00:03.000Z");
  metrics = applyTapEvent(metrics, "contact_click", "2026-11-20T12:00:04.000Z");
  metrics = applyTapEvent(metrics, "book_click", "2026-11-20T12:00:05.000Z");
  metrics = applyTapEvent(metrics, "whatsapp_click", "2026-11-20T12:00:06.000Z");
  assert.equal(metrics.visits, 1);
  assert.equal(metrics.reviewClicks, 1);
  assert.equal(metrics.tipOpens, 1);
  assert.equal(metrics.contactClicks, 1);
  assert.equal(metrics.bookClicks, 1);
  assert.equal(metrics.whatsappClicks, 1);
  // Opening the tip UI must not count as a completed tip.
  assert.equal(metrics.tipPaymentsCompleted, 0);
  assert.equal(metrics.tipTotalGbp, 0);
  metrics = applyTapTipPaid(metrics, 10, "2026-11-20T12:01:00.000Z");
  metrics = applyTapTipPaid(metrics, 5, "2026-11-20T12:02:00.000Z");
  assert.equal(metrics.tipPaymentsCompleted, 2);
  assert.equal(metrics.tipTotalGbp, 15);
  assert.equal(metrics.tipAverageGbp, averageTipGbp(15, 2));
  assert.equal(metrics.tipOpens, 1); // unchanged by paid tips
  assert.equal(isTapEventName("visit"), true);
  assert.equal(isTapEventName("paid"), false);
  const panel = read("src/components/OwnerTapScanPanel.tsx");
  assert.match(panel, /Button opens — not verified reviews/);
  assert.match(panel, /Verified payments only/);
  assert.match(panel, /Opened tip panel/);
  console.log("OK  clicks ≠ completed payments; owner copy labels both correctly");
}

console.log("\n=== 5. Return URL + token strip script ===");
{
  const token = "c".repeat(32);
  assert.equal(
    buildTapTipReturnUrl(token),
    `https://www.myairporttaxini.co.uk/tap/?tip=${token}`,
  );
  assert.match(TAP_TIP_TOKEN_STRIP_SCRIPT, /path!=="\/tap"/);
  assert.match(TAP_TIP_TOKEN_STRIP_SCRIPT, /params\.get\("tip"\)/);
  console.log("OK  tip query stripped on /tap before analytics");
}

console.log("\n=== 6. Page + Worker wiring ===");
{
  const page = read("src/app/tap/page.tsx");
  const client = read("src/app/tap/TapPageClient.tsx");
  const layout = read("src/app/layout.tsx");
  const index = read("workers/addresses/src/index.ts");
  const switcher = read("src/components/OwnerDashboardToolSwitcher.tsx");
  const ownerPanel = read("src/components/OwnerTapScanPanel.tsx");
  assert.match(page, /TapPageClient/);
  assert.match(client, /data-tap-page/);
  assert.match(client, /data-tap-action="review"/);
  assert.match(client, /data-tap-action="tip"/);
  assert.match(client, /data-tap-action="contact"/);
  assert.match(client, /data-tap-action="book"/);
  assert.match(client, /data-tap-action="whatsapp"/);
  assert.match(client, /data-tap-tip-confirm/);
  assert.match(client, /TAP_BOOK_HREF/);
  assert.match(client, /from "lucide-react"/);
  assert.match(client, /tap-heading/);
  assert.match(client, /tap-subhead/);
  assert.match(client, /tap-action/);
  assert.match(client, /tap-action-label/);
  assert.match(client, /TAP_SUBHEADING_LINES/);
  assert.doesNotMatch(client, /⭐|💚|📱|🚘|💬/);
  assert.doesNotMatch(client, /\{SITE\.name\}/);
  const tapCss = read("src/app/tap/tap.css");
  assert.match(tapCss, /#ffffff|#FFFFFF/i);
  assert.match(tapCss, /#d1d5db|#D1D5DB/i);
  assert.match(tapCss, /\.tap-action-label/);
  assert.match(tapCss, /#071c38|#071C38/i);
  assert.match(tapCss, /background-color:\s*#071c38/i);
  assert.doesNotMatch(tapCss, /#090b10|#090B10/);
  assert.doesNotMatch(client, /Opens a contact card/);
  assert.doesNotMatch(client, /tap-footer-brand/);
  // Root island must not blanket-set fill (Safari inherits white fill into white buttons).
  assert.doesNotMatch(
    tapCss.replace(/\/\*[\s\S]*?\*\//g, ""),
    /\[data-tap-page\]\s*\{[^}]*-webkit-text-fill-color\s*:\s*#fff/i,
  );
  assert.match(tapCss, /-webkit-text-fill-color:\s*#071c38/i);
  const agents = read("AGENTS.md");
  assert.match(agents, /Visual quality \(standing acceptance requirement\)/);
  assert.match(agents, /-webkit-text-fill-color/);
  assert.match(layout, /TAP_TIP_TOKEN_STRIP_SCRIPT/);
  assert.match(index, /handleTapPublicRequest/);
  assert.match(index, /\/tap\/tip\/checkout/);
  assert.match(index, /\/owner\/tap-metrics/);
  assert.match(switcher, /tap-scan/);
  assert.match(ownerPanel, /data-owner-tap-scan/);
  assert.match(ownerPanel, /Verified payments only/);
  console.log("OK  page, owner panel, Worker routes present");
}

console.log("\n=== 7. Homepage #quote target (Book Again) ===");
{
  const hero = read("src/components/HeroSlideshow.tsx");
  const hashScroll = read("src/components/SiteHashScroll.tsx");
  const siteNav = read("src/lib/site-nav-scroll.ts");
  assert.match(hero, /id="quote"/);
  assert.match(hashScroll, /scheduleSiteNavHeadingScroll/);
  assert.match(siteNav, /href: "\/#quote"/);
  assert.match(siteNav, /navId: "quote"/);
  console.log("OK  /#quote scrolls to instant quote on homepage (incl. mobile nav path)");
}

console.log("\n=== 8. QR + plate assets ===");
{
  for (const rel of [
    "public/tap/qr.svg",
    "public/tap/qr.png",
    "public/tap/headrest-plate-150x100.svg",
    "public/tap/headrest-plate-150x100-print.svg",
    "public/tap/headrest-plate-150x100-preview.png",
    "public/tap/headrest-plate-150x100-trim.pdf",
    "public/tap/headrest-plate-150x100-bleed.pdf",
    "docs/tap-nfc.md",
  ]) {
    assert.equal(existsSync(join(root, rel)), true, `missing ${rel}`);
  }
  const qrSvg = read("public/tap/qr.svg");
  assert.match(qrSvg, /<svg/);
  assert.doesNotMatch(qrSvg, /#2FBF4A|#071C38/);
  const nfc = read("docs/tap-nfc.md");
  assert.match(nfc, /https:\/\/www\.myairporttaxini\.co\.uk\/tap/);
  assert.match(nfc, /NTAG213|NTAG215/);
  console.log("OK  QR, print plate, NFC instructions");
}

console.log("\n=== 9. Guest Wi-Fi settings (no Wi-Fi QR on the page) ===");
{
  assert.equal(DEFAULT_TAP_WIFI.enabled, false);
  assert.equal(DEFAULT_TAP_WIFI.password, "");
  assert.deepEqual(parseTapWifiSettings(DEFAULT_TAP_WIFI), DEFAULT_TAP_WIFI);
  const demo = { enabled: true, ssid: "Example; network", password: "Sample:pass" };
  assert.deepEqual(parseTapWifiSettings(demo), demo);
  assert.equal(parseTapWifiSettings({ ...demo, password: "" }), null);
  assert.equal(parseTapWifiSettings({ ...demo, ssid: "x".repeat(33) }), null);
  assert.equal(parseTapWifiSettings({ ...demo, password: "short" }), null);
  assert.match(read("src/app/tap/TapPageClient.tsx"), /<TapWifiCard/);
  // Owner decision 13 Dec 2026: no Wi-Fi QR — passengers view TAP on the phone they want to connect.
  assert.doesNotMatch(read("src/app/tap/TapWifiCard.tsx"), /qrcode|QrCode|tapWifiQrPayload/);
  // Invitation arrival (owner, 13 Dec 2026): mid-journey welcome only with #wifi AND Guest Wi-Fi on;
  // the QR / NFC visit keeps the standard welcome; every existing button stays.
  {
    const page = read("src/app/tap/TapPageClient.tsx");
    const tapPage = read("shared/tap-page.ts");
    assert.match(tapPage, /TAP_WIFI_ARRIVAL_HEADING = "Sit back, relax & stay connected\."/);
    assert.match(tapPage, /TAP_WIFI_ARRIVAL_SUBHEADING_LINES = \["Enjoy your journey with us\."\]/);
    assert.match(tapPage, /TAP_HEADING = "THANK YOU FOR TRAVELLING WITH US"/, "standard welcome unchanged");
    assert.match(page, /const wifiWelcome = fromWifiInvite && wifiAvailable;/);
    assert.match(page, /\{wifiWelcome \? TAP_WIFI_ARRIVAL_HEADING : TAP_HEADING\}/);
    assert.doesNotMatch(page, /wifiWelcome\s*&&\s*\(?\s*<a|!wifiWelcome\s*&&/, "no button is hidden for invitation arrivals");
  }
  // Email button lands on /tap/#wifi with the Wi-Fi details open.
  assert.match(read("src/app/tap/TapWifiCard.tsx"), /window\.location\.hash !== TAP_WIFI_INVITE_HASH/);
  assert.match(read("shared/tap-page.ts"), /TAP_WIFI_INVITE_HASH = "#wifi"/);
  assert.match(read("src/app/tap/TapWifiCard.tsx"), /id="wifi"/);
  // Owner (13 Dec 2026): never imply Wi-Fi is in every vehicle.
  assert.match(read("src/app/tap/TapWifiCard.tsx"), /selected vehicles only/);
  assert.doesNotMatch(read("src/app/tap/TapWifiCard.tsx"), /every vehicle|all (our )?vehicles|all cars/i);
  assert.match(read("src/components/OwnerTapScanPanel.tsx"), /<OwnerTapWifiSettings/);
  assert.match(read("workers/addresses/src/index.ts"), /\/owner\/tap-wifi/);
  assert.match(read("workers/addresses/src/tap-handlers.ts"), /owner && !ownerAuthorized/);
  // Mobile form rules live in @layer base with !important; the TAP input override must sit in the same
  // layer or the password / custom tip text renders white on a white box.
  const tapCss = read("src/app/tap/tap.css");
  assert.match(tapCss, /@layer base \{[\s\S]*html:root:root\[data-mobile-d3\] main\[data-tap-page\] \.tap-tip-input\.tap-tip-input/);
  console.log("OK  disabled by default; validation, no Wi-Fi QR, owner wiring, readable inputs");
}

console.log("\nAll tap page checks passed.");
