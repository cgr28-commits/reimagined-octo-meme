/** Consent-aware source on existing owner quote alerts; no live calls or raw attribution payloads. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyQuoteAcquisitionSource, normalizeQuoteAcquisitionSource, quoteAcquisitionSourceLabel,
  quoteLandingEvidence, type QuoteAcquisitionSource,
} from "../shared/quote-acquisition-source";
import { buildQuoteLeadFingerprint, buildQuoteLeadMessage, buildQuoteLeadSubject, type QuoteLeadDetails } from "../shared/quote-lead";
import { buildQuoteInterestPushNotice } from "../workers/addresses/src/owner-push";
import { currentQuoteAcquisitionSource } from "../src/lib/quote-acquisition-source";

const cases: [string, QuoteAcquisitionSource][] = [
  ["?gclid=fictional", "google_ads"], ["?gbraid=fictional", "google_ads"], ["?wbraid=fictional", "google_ads"],
  ["?utm_source=google&utm_medium=cpc", "google_ads"], ["?utm_source=FB&utm_medium=paid_social", "facebook_ads"],
  ["?utm_source=instagram&utm_medium=paid-social", "instagram_ads"], ["?utm_source=ig&utm_medium=cpc", "instagram_ads"],
  ["?utm_source=meta&utm_medium=paid_social", "meta_ads"], ["?utm_source=facebook&utm_medium=organic_social", "facebook_organic"],
  ["?utm_source=instagram&utm_medium=social", "instagram_organic"], ["?utm_source=google&utm_medium=organic", "organic_search"],
  ["?utm_source=bing&utm_medium=organic_search", "organic_search"], ["?fbclid=fictional", "direct_unknown"],
  ["?utm_source=facebook", "direct_unknown"], ["?utm_source=instagram", "direct_unknown"],
  ["?utm_medium=paid_social", "direct_unknown"], ["?gclid=fictional&utm_source=instagram&utm_medium=cpc", "direct_unknown"],
  ["?gclid=fictional&utm_source=google&utm_medium=organic", "direct_unknown"], ["?utm_source=somewhere&utm_medium=cpc", "direct_unknown"],
  ["", "direct_unknown"],
];
for (const [search, expected] of cases) {
  assert.equal(classifyQuoteAcquisitionSource({ consented: true, landing: quoteLandingEvidence(search) }), expected, search);
  assert.equal(classifyQuoteAcquisitionSource({ consented: false, landing: quoteLandingEvidence(search) }), "direct_unknown", search);
}
assert.equal(classifyQuoteAcquisitionSource({ consented: true, referrerHost: "www.google.co.uk" }), "organic_search");
assert.equal(classifyQuoteAcquisitionSource({ consented: true, referrerHost: "www.bing.com" }), "organic_search");
assert.equal(classifyQuoteAcquisitionSource({ consented: true, referrerHost: "l.facebook.com" }), "direct_unknown");
assert.equal(classifyQuoteAcquisitionSource({ consented: true, referrerHost: "www.google.co.uk.example.test" }), "direct_unknown");
assert.equal(classifyQuoteAcquisitionSource({ consented: true, referrerHost: "www.google.co.uk", retainedPaidEvidence: true }), "direct_unknown");
assert.equal(classifyQuoteAcquisitionSource({ consented: false, referrerHost: "www.google.co.uk" }), "direct_unknown");
assert.equal(normalizeQuoteAcquisitionSource("facebook_ads\nInjected header"), "direct_unknown");
assert.equal(normalizeQuoteAcquisitionSource("__proto__"), "direct_unknown");
assert.equal(normalizeQuoteAcquisitionSource({}), "direct_unknown");
console.log("PASS explicit paid/organic/unknown, consent denied, referrer whitelist, hostile values and conflicting evidence");

// Browser reader is read-only; no new storage writes, no raw URL/UTM values in alert payload.
const g = globalThis as unknown as { window?: unknown; document?: unknown };
const prior = { window: g.window, document: g.document };
let consent: string | null = "accepted", search = "", marker = "", referrer = "", stored = "";
const origin = "https://www.myairporttaxini.co.uk";
g.window = {
  get __matniLandingSearch() { return marker; },
  get location() { return { search, origin }; },
  localStorage: { getItem: () => consent, setItem: () => { throw new Error("No writes allowed"); } },
  sessionStorage: { getItem: () => stored, setItem: () => { throw new Error("No writes allowed"); } },
};
g.document = { get referrer() { return referrer; }, get cookie() { return ""; } };
try {
  search = "?utm_source=facebook&utm_medium=paid_social";
  assert.equal(currentQuoteAcquisitionSource(), "facebook_ads");
  consent = "rejected"; assert.equal(currentQuoteAcquisitionSource(), "direct_unknown");
  consent = null; assert.equal(currentQuoteAcquisitionSource(), "direct_unknown");
  consent = "accepted"; search = ""; marker = "?utm_source=ig&utm_medium=paid_social";
  assert.equal(currentQuoteAcquisitionSource(), "instagram_ads");
  marker = ""; referrer = origin + "/?utm_source=facebook&utm_medium=paid_social";
  assert.equal(currentQuoteAcquisitionSource(), "facebook_ads");
  referrer = ""; stored = JSON.stringify({ gclid: "fictional-older-click" });
  assert.equal(currentQuoteAcquisitionSource(), "direct_unknown", "old retained ad is not current visit");
  referrer = "https://www.google.co.uk/";
  assert.equal(currentQuoteAcquisitionSource(), "direct_unknown", "don't ignore ambiguous retained paid evidence");
  stored = ""; assert.equal(currentQuoteAcquisitionSource(), "organic_search");
  referrer = "https://l.instagram.com/";
  assert.equal(currentQuoteAcquisitionSource(), "direct_unknown");
} finally {
  g.window = prior.window; g.document = prior.document;
}
console.log("PASS browser accepted, rejected, undecided, landing marker, internal tag navigation, old click and organic referrer");

const quote: QuoteLeadDetails = {
  tripLabel: "To airport", pickupLabel: "Belfast City Hall", dropoffLabel: "Dublin Airport",
  returnJourney: false, passengers: 1, suitcases: 1, vehicle: "Saloon", estimatedPrice: "£250",
  isAirportTrip: true, quoteTransactionId: "quote-fictional-source-test", source: "website",
};
for (const acquisitionSource of Object.keys({
  organic_search: 1, google_ads: 1, facebook_ads: 1, instagram_ads: 1, meta_ads: 1,
  facebook_organic: 1, instagram_organic: 1, direct_unknown: 1,
}) as QuoteAcquisitionSource[]) {
  const details = { ...quote, acquisitionSource };
  const message = buildQuoteLeadMessage(details);
  const push = buildQuoteInterestPushNotice("viewed", details);
  assert.ok(message.includes(`Source: ${quoteAcquisitionSourceLabel(acquisitionSource)}`));
  assert.ok(message.includes("Quote source: Website form"));
  assert.ok(push.body.startsWith(`Source: ${quoteAcquisitionSourceLabel(acquisitionSource)}`));
  assert.ok(push.body.includes("£250"));
  assert.ok(push.body.length <= 160);
  assert.equal(buildQuoteLeadFingerprint(details), buildQuoteLeadFingerprint(quote));
  assert.equal(buildQuoteLeadSubject(details), buildQuoteLeadSubject(quote));
  assert.doesNotMatch(message + push.body, /fake-id|gclid|utm_source|utm_medium|referrer/i);
}
assert.match(buildQuoteLeadMessage(quote), /Source: Direct \/ unknown/);
assert.match(buildQuoteLeadMessage({ ...quote, source: "bot", acquisitionSource: "facebook_ads" }), /Source: Direct \/ unknown/);
const handler = readFileSync("workers/addresses/src/index.ts", "utf8");
assert.match(handler, /acquisitionSource: normalizeQuoteAcquisitionSource\(body.source === "bot" \? undefined : body.acquisitionSource\)/);
const client = readFileSync("src/lib/submit-quote-lead.ts", "utf8");
assert.match(client, /details.source === "bot" \? "direct_unknown" : currentQuoteAcquisitionSource\(\)/);
assert.match(client, /\.\.\.details,\s*acquisitionSource,\s*fingerprint,\s*kind,/);
console.log("PASS owner email and existing push include safe label; unchanged subject, exact dedupe, fare and channel");

async function checkExistingPost() {
  const { submitQuoteLead } = await import("../src/lib/submit-quote-lead");
  const { mockOutside } = await import("./lib/mock-outside");
  let selection: string | null = "accepted";
  const payloads: Record<string, unknown>[] = [];
  const before = { window: g.window, document: g.document };
  g.window = {
    location: { search: "?utm_source=instagram&utm_medium=paid_social&utm_campaign=fictional-campaign", origin, hostname: "www.myairporttaxini.co.uk" },
    localStorage: { getItem: () => selection }, sessionStorage: { getItem: () => null },
  };
  g.document = { referrer: "", cookie: "" };
  const outside = mockOutside({
    "reimagined-octo-meme.cgr28.workers.dev": async request => {
      assert.equal(new URL(request.url).pathname, "/quote-leads");
      payloads.push(await request.json() as Record<string, unknown>);
      return Response.json({ ok: true, recorded: true, emailed: false });
    },
  });
  try {
    await submitQuoteLead(quote);
    selection = "rejected";
    await submitQuoteLead(quote);
    assert.equal(payloads.length, 2, "one existing request per explicit invocation");
    assert.equal(payloads[0]?.acquisitionSource, "instagram_ads");
    assert.equal(payloads[1]?.acquisitionSource, "direct_unknown");
    assert.equal(payloads[0]?.fingerprint, payloads[1]?.fingerprint);
    assert.equal(payloads[0]?.kind, "quote");
    assert.doesNotMatch(JSON.stringify(payloads), /utm_|fictional-campaign|gclid|referrer/);
    console.log("PASS actual existing quote POST: only enum, consent rejection becomes unknown, same dedupe, no extra request");
  } finally {
    outside.restore(); g.window = before.window; g.document = before.document;
  }
}
checkExistingPost().catch(error => { console.error(error); process.exitCode = 1; });
