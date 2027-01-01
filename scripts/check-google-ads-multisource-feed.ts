/**
 * Google Ads multi-source conversions file (owner decision, 5 Dec 2026).
 * Run: npx tsx scripts/check-google-ads-multisource-feed.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MULTISOURCE_FEED_HEADERS,
  buildMultisourceCsv,
  multisourceRows,
  multisourceTransactionId,
  multisourceValueGbp,
  updateMultisourceLedger,
  type MultisourceFeedRecord,
} from "../shared/google-ads-multisource-feed";
import {
  handleMultisourceFeed,
  handleOwnerMultisourceFeed,
  isMultisourceFeedPath,
  ownerMultisourceAction,
} from "../workers/addresses/src/google-ads-multisource-feed";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const START = "2026-12-06T00:00:00.000Z";
const GCLID = "Cj0KCQiA_test_gclid_123";
const GBRAID = "0AAAAA_test_gbraid_456";
const WBRAID = "Cl0KCQiA_test_wbraid_789";

function rec(over: Partial<MultisourceFeedRecord> = {}): MultisourceFeedRecord {
  return {
    paymentReference: "matni-1796000000000-aaaaaaaaaaaa",
    customerReference: "MAT-4827",
    checkoutId: "cs_live_abc123",
    createdAt: "2026-12-10T09:30:00.000Z",
    status: "confirmed",
    amount: 63,
    currency: "GBP",
    onlineAmountPaid: 63,
    attribution: { gclid: GCLID },
    ...over,
  } as MultisourceFeedRecord;
}
const opts = (over: Partial<{ startIso: string | null; ledger: Record<string, { firstListedAt: string; lastValue: number }> }> = {}) => ({
  nowMs: NOW,
  startIso: START,
  ledger: {},
  ...over,
});

let n = 0;
function check(label: string, fn: () => void | Promise<void>) {
  return Promise.resolve(fn()).then(() => {
    n += 1;
    console.log(`OK  ${label}`);
  });
}

async function main() {
  await check("transaction ID is the MAT booking reference, exactly as the website tag sends it", () => {
    assert.equal(multisourceTransactionId(rec()), "MAT-4827");
    assert.equal(multisourceTransactionId(rec({ customerReference: undefined })), "matni-1796000000000-aaaaaaaaaaaa");
    const finalize = readFileSync("workers/addresses/src/finalize-paid-checkout.ts", "utf8");
    assert.match(finalize, /const bookingReference = input\.customerReference\?\.trim\(\) \|\| paymentReference;/);
    assert.match(finalize, /transactionId: bookingReference,/);
  });

  await check("GCLID, GBRAID and WBRAID are all supported; bookings without a GCLID are included", () => {
    const rows = multisourceRows(
      [
        rec(),
        rec({ customerReference: "MAT-1", attribution: { gbraid: GBRAID } }),
        rec({ customerReference: "MAT-2", attribution: { wbraid: WBRAID } }),
      ],
      opts(),
    );
    assert.deepEqual(rows.map((r) => [r.transactionId, r.gclid, r.gbraid, r.wbraid]).sort((a, b) => a[0].localeCompare(b[0])), [
      ["MAT-1", "", GBRAID, ""],
      ["MAT-2", "", "", WBRAID],
      ["MAT-4827", GCLID, "", ""],
    ]);
  });

  await check("only consented, click-attributed, Stripe-verified live payments", () => {
    const excluded = [
      rec({ attribution: { ad_click: "google" } }), // no click ID (consent not given)
      rec({ attribution: undefined }),
      rec({ googleAdsPaidConversionStatus: "skipped_no_consent" }),
      rec({ checkoutId: "sumup-checkout-123" }), // not Stripe
      rec({ checkoutId: "cs_test_sandbox" }), // sandbox payment
      rec({ isRefundTest: true }),
      rec({ isAmendmentTestFixture: true }),
      rec({ status: "awaiting_payment" as never }),
      rec({ attribution: { gclid: "bad id!" } }),
    ];
    for (const r of excluded) assert.equal(multisourceRows([r], opts()).length, 0, JSON.stringify(r));
  });

  await check("no rows until the owner sets a start date; nothing paid before it (no historical import)", () => {
    assert.equal(multisourceRows([rec()], opts({ startIso: null })).length, 0);
    assert.equal(multisourceRows([rec({ createdAt: "2026-12-05T23:59:59.000Z" })], opts()).length, 0);
    assert.equal(multisourceRows([rec({ createdAt: "2026-12-06T00:00:00.000Z" })], opts()).length, 1);
  });

  await check("55-day window (Google applies value updates up to 55 days back)", () => {
    const old = rec({ createdAt: new Date(NOW - 56 * 86_400_000).toISOString() });
    const inside = rec({ createdAt: new Date(NOW - 54 * 86_400_000).toISOString() });
    assert.equal(multisourceRows([old], opts({ startIso: "2026-01-01T00:00:00.000Z" })).length, 0);
    assert.equal(multisourceRows([inside], opts({ startIso: "2026-01-01T00:00:00.000Z" })).length, 1);
  });

  await check("values in pounds GBP from the verified online payment; partial refunds lower it", () => {
    assert.equal(multisourceValueGbp(rec()), 63);
    assert.equal(multisourceValueGbp(rec({ onlineAmountPaid: 127.25, amount: 127.25 })), 127.25);
    assert.equal(multisourceValueGbp(rec({ amountRefunded: 13.5 })), 49.5);
    assert.equal(multisourceValueGbp(rec({ onlineAmountPaid: 15, amount: 68 })), 15, "deposit bookings: money actually paid online");
    const [row] = multisourceRows([rec({ status: "partially_refunded", amountRefunded: 20 })], opts());
    assert.equal(row.value, 43);
    const csv = buildMultisourceCsv([row]);
    assert.match(csv, /,43\.00,GBP,/);
    assert.doesNotMatch(csv, /4300/, "never pence");
  });

  await check("cancellations and full refunds: value 0 only for a booking already listed; never a new conversion", () => {
    const cancelled = rec({ status: "cancelled", cancelledAt: "2026-12-11T10:00:00.000Z", operationalStatus: "cancelled" });
    const refunded = rec({ status: "refunded", paymentStatus: "fully_refunded", amountRefunded: 63 });
    for (const r of [cancelled, refunded]) {
      assert.equal(multisourceRows([r], opts()).length, 0, "never listed before → omitted");
      const [row] = multisourceRows([r], opts({ ledger: { "MAT-4827": { firstListedAt: "2026-12-10T12:00:00Z", lastValue: 63 } } }));
      assert.equal(row.value, 0, "listed before → corrected to 0");
    }
  });

  await check("repeated daily files list each booking once, with the same transaction ID", () => {
    const rows = multisourceRows([rec(), rec(), rec({ paymentReference: "other" })], opts());
    assert.equal(rows.length, 1);
    const ledger1 = updateMultisourceLedger({}, rows, "2026-12-10T12:00:00Z");
    const ledger2 = updateMultisourceLedger(ledger1, rows, "2026-12-11T12:00:00Z");
    assert.equal(ledger2["MAT-4827"].firstListedAt, "2026-12-10T12:00:00Z");
    assert.equal(ledger2["MAT-4827"].lastValue, 63);
  });

  await check("CSV: fixed headers, consent columns, no personal data, formula-safe", () => {
    const csv = buildMultisourceCsv(multisourceRows([rec()], opts()));
    const [header] = csv.split("\r\n");
    assert.equal(header, MULTISOURCE_FEED_HEADERS.join(","));
    assert.match(csv, /MAT-4827,2026-12-10 09:30:00\+0000,63\.00,GBP,Cj0KCQiA_test_gclid_123,,,Granted,Granted/);
    assert.doesNotMatch(header, /email|phone|name|address|ip/i);
    assert.equal(buildMultisourceCsv([{ transactionId: "=SUM(A1)", conversionTime: "x", value: 1, currency: "GBP", gclid: "", gbraid: "", wbraid: "" }]).split("\r\n")[1].startsWith("'=SUM"), true);
  });

  // Handlers with an in-memory store.
  const data = new Map<string, string>();
  const store = {
    async get(k: string, t?: string) {
      const v = data.get(k);
      return v == null ? null : t === "json" ? JSON.parse(v) : v;
    },
    async put(k: string, v: string) {
      data.set(k, v);
    },
    async delete(k: string) {
      data.delete(k);
    },
    async list() {
      return { keys: [], list_complete: true };
    },
  } as unknown as KVNamespace;
  const env = { OWNER_ACCESS_KEY: "owner-key-test", TRACKING_STORE: store } as never;

  await check("routes: separate address from the existing PAID BOOKING-SERVER file; owner routes recognised", () => {
    assert.equal(isMultisourceFeedPath("/ads/paid-bookings-multisource.csv"), true);
    assert.equal(isMultisourceFeedPath("/ads/paid-bookings.csv"), false);
    assert.equal(ownerMultisourceAction("/owner/ads-msc-feed"), "view");
    assert.equal(ownerMultisourceAction("/api/owner/ads-msc-feed/start"), "start");
    assert.equal(ownerMultisourceAction("/owner/ads-feed"), null);
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(index, /url\.pathname === "\/ads\/paid-bookings\.csv"/, "existing file route unchanged");
    const existing = readFileSync("shared/google-ads-offline-feed.ts", "utf8");
    assert.match(existing, /export const OFFLINE_FEED_CONVERSION_NAME = "PAID BOOKING-SERVER";/);
    assert.match(existing, /export const OFFLINE_FEED_LOOKBACK_DAYS = 60;/);
  });

  await check("file needs its own username and password; never indexed or cached", async () => {
    const noAuth = await handleMultisourceFeed(new Request("https://w.example/ads/paid-bookings-multisource.csv"), env);
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get("X-Robots-Tag") ?? "", /noindex/);
    const unauthorisedOwner = await handleOwnerMultisourceFeed(new Request("https://w.example/owner/ads-msc-feed"), env, null, "view");
    assert.equal(unauthorisedOwner.status, 401, "owner-only");
    const view = (await (
      await handleOwnerMultisourceFeed(new Request("https://w.example/owner/ads-msc-feed", { headers: { "X-Owner-Key": "owner-key-test" } }), env, null, "view")
    ).json()) as { username: string; password: string; startDate: string | null; url: string };
    assert.equal(view.username, "googleads-msc");
    assert.equal(view.startDate, null, "off until the owner sets a start date");
    assert.ok(view.password.length >= 24);
    const wrong = await handleMultisourceFeed(
      new Request("https://w.example/ads/paid-bookings-multisource.csv", { headers: { Authorization: `Basic ${btoa("googleads-msc:wrong")}` } }),
      env,
    );
    assert.equal(wrong.status, 401);
    const ok = await handleMultisourceFeed(
      new Request("https://w.example/ads/paid-bookings-multisource.csv", { headers: { Authorization: `Basic ${btoa(`googleads-msc:${view.password}`)}` } }),
      env,
    );
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("Cache-Control") ?? "", /no-store/);
    assert.match(ok.headers.get("X-Robots-Tag") ?? "", /noindex/);
    assert.equal((await ok.text()).trim(), MULTISOURCE_FEED_HEADERS.join(","), "header only before a start date");
    const badStart = await handleOwnerMultisourceFeed(
      new Request("https://w.example/owner/ads-msc-feed/start", { method: "POST", headers: { "X-Owner-Key": "owner-key-test" }, body: JSON.stringify({ start: "soon" }) }),
      env,
      null,
      "start",
    );
    assert.equal(badStart.status, 400);
  });

  const src = readFileSync("shared/google-ads-multisource-feed.ts", "utf8") + readFileSync("workers/addresses/src/google-ads-multisource-feed.ts", "utf8");
  await check("no customer email, phone or address is read or exported; no Google Ads API call", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /customerEmail|mobileNumber|customerName|pickupLabel|dropoffLabel/);
    assert.doesNotMatch(code, /googleads\.googleapis\.com|fetch\(/);
  });

  console.log(`\n${n} multi-source feed checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
