/**
 * Golf Ads isolation (master implementation plan, section 6): the existing tracking,
 * pricing, payment and request files must stay byte-for-byte as they were at the
 * rollback point (rollback/pre-golf-2026-12-06, commit 9c68622), and golf code must
 * never send an airport conversion ("Paid Booking", "Request quote", "Booking Request
 * Submitted") or enter the daily Google Ads booking file.
 *
 * If the owner later approves a change to one of these files for another project,
 * update its hash here in that project's PR (never in a golf PR).
 * Run: npx tsx scripts/check-golf-ads-isolation.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { offlineFeedRows } from "../shared/google-ads-offline-feed";

const PROTECTED: Array<[string, string]> = [
  ["src/lib/google-ads.ts", "990646c38dbf50db2a1d77ea55ff311708de2312d71fbec355a6745060a57d96"],
  ["src/lib/google-ads-client.ts", "e1c3ae942f42cbf87f5c51128e57cd502164ef9ed81c97909181e694f7c721a9"],
  ["src/components/GoogleAdsConversion.tsx", "a4adf7d8ce72a98691af268fccf372d6c534a2c68e2c985a4a95d05b710676da"],
    // Owner-approved 9 Dec 2026 (PR #1154, confirmation display): one added line, requestSummaryFormat: true,
  // which only keeps the old wording of the on-screen request summary. No tracking, conversion, pricing or payment code.
  // Smart Journey Stage 2c: the confirmation page names a chosen Smart Journey fare (no change otherwise).
  // Owner-approved 1 Jan 2027 (invoice parking and toll rows; draft, go-live needs Colin's separate approval): passes the
  // booking's own journey, booking time and server-confirmed total to the invoice row formatter. No tracking, conversion, pricing or payment code.
  ["src/app/booking-confirmed/BookingConfirmedClient.tsx", "b3135ff49e2a26d396d9ec75a63622940e4060e5dfd19e262d2fa96cec7f08c2"],
  ["shared/google-ads-offline-feed.ts", "aea9c5c5c7aff480248f7bb205008fb68c0ab60864c104c417618f873e9c84cf"],
  ["shared/google-ads-click-conversions.ts", "7e430e808f86cbbba8514160749eb9c63a26a3a447f7f540ea800155f2ba3fc1"],
  ["workers/addresses/src/paid-booking-ads-conversion.ts", "c782679765678b99b592d459d4b49309a346553088968c01e563600c23f46e7d"],
  ["workers/addresses/src/google-ads-offline-feed.ts", "b6a70ec0d6786d4d98e604c451d742f53385895bcb65633936822a6c295f35b2"],
  ["src/lib/ads-attribution.ts", "81c0addbb7007a631340cf602f3511405e6ade8070459c3df8c6b9972c1d30a4"],
  ["shared/ads-attribution.ts", "5266ee43ec2816f38ac04aace72ae03a6b69906363d493475464d5945e232715"],
  // Owner-approved 9 Dec 2026 (Meet & Greet checkout, flat £15, quote scroll): UI and state only in this file.
  // The diff contains no tracking, attribution, conversion, Save My Quote or golf changes.
  // Owner-approved 12 Dec 2026 (phone return quotes: fare box keeps its space while a new vehicle's fare loads):
  // display only. No tracking, attribution, conversion, pricing, payment, Save My Quote or golf changes.
  // Owner-approved 14 Dec 2026 (Smart Journey Stage 2c, staging only until activated): QuoteCard shows an
  // optional Smart Journey fare beside the normal quote (off unless the server allows offers); finalisation
  // confirms the shared reservation once per payment; Stripe sessions can be given a 30-minute life when
  // reservations are enforced. No Ads, golf or tracking code changed; check-smart-journey-stage2c asserts it.
  // Owner-approved 18 Dec 2026 (Festive and St Patrick's Day pricing notices, #1230 and follow-up #1232): two
  // imports and <FestivePricingNotice /> elements (full notice under each fare layout: price panel, result card
  // holidayNote slot, under the selected vehicle card on phones; short reminder on the booking summary). Display only: no tracking,
  // attribution, conversion, pricing, payment or golf changes; scripts/check-festive-pricing-notice.ts asserts it.
  // Owner request 19 Dec 2026 ("Always include Belfast airport access charges" switch, off by default; go-live
  // needs Colin's approval): two props on <TerminalAccessOptions> so the free Long Stay choice is hidden and the
  // terminal charge shown as included when the switch is on. No tracking, attribution, conversion, payment or golf
  // changes; scripts/check-terminal-access-always-included.ts asserts the wiring.
  // Owner request 19 Dec 2026 ("I want it to look right for the customer", return-offer price breakdown; go-live
  // needs Colin's approval): the phone "Price details" sheet line reads "Return journey saving" without a percentage. Label
  // text only: no tracking, attribution, conversion, pricing, payment or golf changes.
  // Owner request 19 Dec 2026 (5 percent return-offer page on phones, PR #1254; go-live approved by Colin): the
  // return page uses the homepage-style quote on phones/tablets, so HomepageQuoteFields gets lockedJourney/
  // lockedAddresses for a return offer (addresses hidden only when both are confirmed and complete), Save my quote
  // is hidden for a return offer, and the heading stays "Get Your Fixed Quote". Display only: no tracking,
  // attribution, conversion, pricing, payment or golf changes.
  // Owner request 19 Dec 2026 (Book with confidence inclusions): journey inclusion lines (terminal pick-up /
  // drop-off, Dublin parking and tolls) passed to <QuoteVehicleCategories>, and on phones the included list,
  // Book with confidence and expected demand moved under the selected vehicle; waiting time moved into Book with confidence and the duplicate free-cancellation lines dropped there; the same on the desktop homepage (useDesktopWide). Wording and layout only: no
  // tracking, attribution, conversion, pricing, payment or golf changes; check-quote-confidence-inclusions asserts it.
  // Owner decision 19 Dec 2026 (Google review sequence, his option A: a review line with a "No thanks" box on
  // the booking forms; not built into the site until he approves the wording, NEXT_PUBLIC_REVIEW_NOTICE): two
  // imports, <ReviewRequestNotice /> under the marketing tick box, and two noteReviewNotice(...) calls that do
  // nothing unless that line was on the customer's screen. No tracking, attribution, conversion, pricing,
  // payment or golf changes; scripts/check-review-sequence-site.ts asserts the wiring.
  // Owner approval 19 Dec 2026 (#1260): the line goes live, and its choice also travels inside the booking
  // (one ...reviewNoticeFields() in buildConfirmedBookingDetails, one import) so a "No thanks" cannot be
  // lost. No tracking, attribution, conversion, pricing, payment or golf changes.
  // Owner approval 21 Dec 2026 (#1290, private transfer wording C1): the instant price label becomes
  // PRIVATE_TRANSFER_PRICE_LABEL and one privateTransferNote prop is passed to QuoteResultShowcase (one import).
  // Wording only. No tracking, attribution, conversion, pricing, payment or golf changes.
  // Owner approval 22 Dec 2026 (#1308, Smart Journey fare on the quote screen): the server's signed Smart Journey
  // offer is shown before Book and carried, once chosen, through every total to payment (the amount sent is the
  // server-checked fare, as before). Back from a payment page offers that same page again (same journey, and for a
  // Smart Journey page the same fare and time, within its 30-minute window), and the payment buttons work again after
  // the browser's back-forward cache. No tracking, attribution, conversion, pricing rule or golf changes;
  // scripts/check-smart-journey-offer-browser.mjs and check-open-checkout-journey assert it.
  // Owner request 23 Dec 2026 (taken collection time; go-live approved by Colin 23 Dec): the message names the next time the
  // whole booking fits and its button opens the outward or return time box. No Ads, golf, tracking or fare code changed;
  // scripts/check-choose-another-time-browser.mjs asserts it.
  // Owner request 25 Dec 2026 ("can we make it less jumpy", the booking bar on the phone and tablet quote screen;
  // go-live needs Colin's approval): the fare already held for a newly picked vehicle is restored before the screen
  // is drawn (a small useLayoutEffect added ahead of the displayed-fare effect, which is itself unchanged, so the
  // price and button no longer flash "Calculating…" on each change of vehicle), the bar carries
  // data-d2-sticky-state for its stylesheet, and the Save my quote row keeps its
  // place, invisible and switched off, while there is no price to save. Display only: the same fares, requests and
  // save-quote handler; no tracking, attribution, conversion, pricing, payment or golf changes;
  // scripts/check-quote-vehicle-fare-refresh.ts asserts it.
  // Owner instruction 25 Dec 2026 (Meet & Greet charged on top of the standard quoted fare; prepared for review, merge
  // needs Colin's approval): the checkout summary shows the airport charge and Meet & Greet on a line each, and the
  // access summary text names both amounts. Display only: the amounts come from the shared calculator
  // (shared/meet-greet.ts). No Ads, golf, tracking or payment code changed; scripts/check-meet-greet-on-top.ts asserts it.
  // Owner, 27 Dec 2026: Dublin physical lead-time safety signal; prevents the short-notice UI
  // exemption from overriding a hard positioning refusal. No pricing/payment/Ads/tracking changes.
  // #1359: explicit verified later-pickup search only; retain every payment gate.
  // Owner, 27 Dec 2026: saved-quote result/checkout labels and hints only; saving, booking, and tracking unchanged.
  // #1390, 29 Dec 2026 (integrated draft; the owner's go-ahead for the draft is recorded in the notes on PR #1392, and
  // merging needs his separate approval): a return quote's breakdown shows the outbound and return amounts under
  // "Amount payable". The card keeps the two fixed-cost figures the quote service already returns, works the two
  // amounts out once (src/lib/website-return-legs.ts) and passes them to the breakdown in four places. Display only:
  // 22 added lines, none removed; no price, tracking, attribution, conversion, payment, Save My Quote or golf changes;
  // scripts/check-website-return-legs.ts asserts where the rows are used.
  // #1405, 30 Dec 2026 (draft; merging needs the owner's separate approval): the festive "Fixed fare vs metered fare"
  // box under the selected vehicle. The card asks the quote service for it, keeps it with the fare it came with and
  // shows it only beside that exact total. Display only, off by default; no price, tracking, attribution, conversion,
  // payment, Save My Quote or golf change; scripts/check-website-fare-comparison.ts and its browser check assert it.
  // #1407, 30 Dec 2026 (draft; merging needs the owner's separate approval): the optional 10% saved-quote offer, off by
  // default. The card asks the quote service for it, shows it only beside that exact ordinary price, opens its own
  // email / WhatsApp picker, and once claimed shows the server's offer price on this screen and sends Continue to that
  // quotation's own booking page. The card works out no price and its payment step is unchanged. No tracking,
  // attribution, conversion or golf change; scripts/check-website-saved-quote-offer.ts and its browser check assert it.
  // #1419 (owner, 30 Dec 2026): that offer's row in the price summary names its own percentage, not always "10%".
  // Owner, 30 Dec 2026 (#1395; draft, merging needs his separate approval): vehicle names, the 8-passenger minibus limit
  // (eight is always a request) and "From" prices on request-only cards. No fare, tracking, attribution, conversion,
  // payment or golf change; scripts/check-vehicle-names-8-seater.ts asserts it.
  // #1451, 31 Dec 2026 (draft; merging needs the owner's separate approval): when the quote service says a journey leaves
  // the island of Ireland, or that an address needs confirming, the card shows that reason in place of "couldn't load your price" and offers no retry for
  // that journey. No price, tracking, attribution, conversion, payment, Save My Quote or golf change;
  // scripts/check-ireland-only-quotes.ts asserts it.
  // Owner, 31 Dec 2026 (#1454, #1448; draft, merging needs his separate approval): the customer chooses the vehicle, so
  // nothing is preselected and booking, saving and the offer wait for a choice; the private-party line is removed. No
  // fare, tracking, attribution, conversion, payment or golf change; scripts/check-vehicle-choice-browser.mjs asserts it.
  // #1454, second part (owner, 1 Jan 2027: "I don’t think the site should show a price unless the customer selects a vehicle";
  // draft, merging needs his separate approval): no price on the vehicle cards, the offer and fare comparison move into the
  // desktop price panel, and the starting price shows only for the chosen request-only vehicle. Where figures are shown, not
  // what they are: no fare, tracking, attribution, conversion, payment or golf change; check-vehicle-choice-browser.mjs.
  // #1319 (owner, 23 Dec 2026, refreshed 1 Jan 2027; merging needs his separate approval): the Smart Journey buttons show the
  // full amount to pay, airport services included, and the panel is not shown beside a claimed
  // 10% price. No Ads, golf, tracking or fare code changed; check-smart-journey-offer-browser.mjs asserts it.
  // Owner request 1 Jan 2027 (the 10% saved-quote offer also on the booking details page, and nothing said to be reserved
  // before payment; draft, merging needs his separate approval): where the existing offer is shown and how it is carried
  // on, plus one sentence. No fare, eligibility, tracking, conversion, payment or golf change; the booking-details
  // checks in check-website-saved-quote-offer-browser.mjs cover it. Same draft, same day: the owner's "Claim your 10% discount"
  // wording, and a second link to that same picker in the phone and tablet bar.
  ["src/components/QuoteCard.tsx", "12cdccd59b67c4ec3a8eadece5702b999c4306578013c6a5af582451dc6828ce"],
  // Email migration stage 3 (owner order, 8 Dec 2026: branded paid confirmations): one routing hook
  // around the existing customer confirmation send, plus two imports. No tracking, pricing,
  // payment or Ads code changed; scripts/check-paid-confirmation.ts asserts the hook.
  // Owner-approved 14 Dec 2026 (Smart Journey Stage 2c, staging only until activated): QuoteCard shows an
  // optional Smart Journey fare beside the normal quote (off unless the server allows offers); finalisation
  // confirms the shared reservation once per payment; Stripe sessions can be given a 30-minute life when
  // reservations are enforced. No Ads, golf or tracking code changed; check-smart-journey-stage2c asserts it.
  ["workers/addresses/src/finalize-paid-checkout.ts", "70cf5e82dd62b806dc21f4e0fa43726c42cc675b571e8baa733aeafcf9934f40"],
  ["workers/addresses/src/payment-provider.ts", "077b5d8e0e49edaf7a285a919349047c426320420af37ecbeebbcc7cab605a47"],
  // Owner, 30 Dec 2026 (#1395; draft, merging needs his separate approval): vehicle names, the 8-passenger minibus limit
  // (eight is always a request) and "From" prices on request-only cards. No fare, tracking, attribution, conversion,
  // payment or golf change; scripts/check-vehicle-names-8-seater.ts asserts it.
  ["src/components/BespokeRequestForm.tsx", "a97145ab01079bf27dd3537287d7181dba42c52923b8e1b6a892f679370b701b"],
  ["src/lib/bespoke-public.ts", "fa155eca678960162304bc80c5447bc13ff7f3c2e9524595b319e01e8856d923"],
  // Owner-approved 7 Dec 2026 (Concerts & Events rename): one fallback label only.
  // Events project, 8 Dec 2026 (separate driver jobs per journey): two added lines only, an
  // import and one <OwnerEventJourneys /> element. Display-only; that component renders nothing
  // for golf and Business Class requests. No tracking, pricing, payment or Ads code. This is the
  // only pinned file the Events project changes; scripts/check-event-journeys.ts asserts the hook.
  // Owner-approved 16 Dec 2026 (duplicate quotation fix): the action runner blocks a second tap while a
  // request is in flight, and an identical quotation that is still open is only sent again after a
  // second confirmation. No tracking, pricing, payment or Ads code; scripts/check-duplicate-quote-autoreply.ts.
  // Smart Quote Stage 2 (owner approved building it as a draft, 16 Dec 2026, and agreed
  // to this two-line change, 17 Dec 2026; merge still needs his approval):
  // two added lines only, an import and one <OwnerFareRecommendation /> element, which shows nothing while the
  // Worker switch is off. No tracking, pricing, payment or Ads code; scripts/check-fare-recommendation.ts.
  // Smart Quote into the quotation (owner's brief, 18 Dec 2026): the Costs and quotation form can take the
  // recommended fare and explanation on his press, and shows the email before sending. The same send action,
  // duplicate protection and email; nothing new while the switch is off except the preview step.
  // No tracking, pricing, payment or Ads code; scripts/check-smart-quote-quotation.ts and the browser review.
  // After sending (owner's request, 18 Dec 2026): the form forgets the fare it used once the quotation is accepted,
  // and notes beside the quotation when the recommended fare has since moved. Display only.
  ["src/components/OwnerBespokeRequestsPanel.tsx", "9bc08c16bd80ffc9277190bc730f9a7e53f34aa515969d686b354c74786356a9"],
  // tracking-store.ts carries two owner-approved changes, and the fingerprint covers both:
  // - Unsuccessful pickups (#1195, live): isTrackingJobCancelled() also skips a leg closed as an
  //   unsuccessful pickup, so it gets no reviews or reminders.
  // - Booking lookup fix (#1196, draft awaiting owner approval; fingerprint approved 15 Dec): adds
  //   sharedTrackingSearch and lets findTrackingJobsByPaymentReference take it. Same search window and
  //   matching. Merged with main on 16 Dec: the file is main's plus exactly #1196's 27-line change.
  // No Ads, attribution, conversion, pricing or payment code changed by either.
  ["workers/addresses/src/tracking-store.ts", "974c1ea02e6ad5de9a1b50915fa4fbf00b8bddbfe00fffd34c5fb568fd640e4d"],
  ["shared/bfs-minimum-fare.ts", "cc7b6cb3e7db82bccd336c44edb78a29065c67e20d59a7feeb2ecb9f7622f6a5"],
  ["shared/corridor-fares.ts", "55c5e8c79e2bcf38360389ff17ed03d80efcf68bc5c471910c6101d8cf3c8129"],
  // Smart Journey Phase 0 safety fix (owner instruction, 12 Dec 2026; awaiting his review of the PR):
  // a cheaper time is no longer suggested for an airport collection (its time is the flight
  // arrival time), and an applied discount now reports which empty leg it fills, for the owner's
  // records. The 25% discount, the £185 floor and every fare calculation are unchanged;
  // scripts/check-phase0-airport-time-safety.ts and check-empty-run-pricing.ts assert both.
  ["shared/empty-run-pricing.ts", "4a282d304861934fe86fde54a98b8b681e0e9fe2786e3ddf7afc41611af588ad"],
  ["shared/night-weekend-surcharge.ts", "486ef945dd1a473dfb256b1008bd2ad3130dcf8d9961bfe52cd722bc681e6e3d"],
  ["shared/open-website-payment-fares.ts", "5462889a6c52db7056a977f9324b1a7dbbca824bba3dc5768024921ab9250004"],
  // Owner request 19 Dec 2026 (same switch): adds terminalAccess.alwaysIncluded (stored only when on, so saved
  // settings are unchanged while off) and its change-history row. No other pricing value or rule changed.
  // Owner request 30 Dec 2026 (Belfast city centre ↔ Belfast City Airport price; go-live needs Colin's approval): adds
  // the cityCentreFare setting, off by default, and its change-history rows. No other pricing value or rule changed;
  // scripts/check-city-centre-fare.ts asserts that every fare is identical while it is off.
  // Owner request 31 Dec 2026 (the same for Belfast International, £57; go-live needs Colin's approval): adds the
  // bfsCityCentreFare setting, off by default, and its change-history rows. Same check, same assertion.
  // Owner, 30 Dec 2026 (#1395; draft, merging needs his separate approval): vehicle names, the 8-passenger minibus limit
  // (eight is always a request) and "From" prices on request-only cards. No fare, tracking, attribution, conversion,
  // payment or golf change; scripts/check-vehicle-names-8-seater.ts asserts it.
  ["shared/owner-pricing-config.ts", "2c1fad73c805ffa6556c3d881ffe04f0af1a3120a08362136348cd60a4317edf"],
  ["shared/postcode-pricing.ts", "80722a0448d1560d33fcf9187254d8e70f2a045119fe1bc5531fc48bdfae593e"],
  // Owner request 20 Dec 2026 (pricing investigation, go-live needs Colin's approval): a 0% special-date rule
  // (his "City Hall normal price" rule for 22 Dec) is no longer skipped, so it can lift the Christmas rate.
  // No Ads, golf or tracking code changed; scripts/check-special-date-fares.ts asserts the behaviour.
  ["shared/special-date-fares.ts", "63f7664ca7809cdbb056d88c671911444e6564445f6d25bd2a5cdbd9df08df74"],
  ["shared/universal-distance-pricing.ts", "62b7e5fdef40f0f875417304f746fdc25cd6986fd931ea088585316ed5352716"],
  ["shared/website-fare-breakdown.ts", "d91f577b9e9965be3e2b1765ad67d41b7c1c3c656b5b37bdade5e3f121bd8a47"],
    // Owner-approved 9 Dec 2026 (PR #1154, confirmation display): customer invoice row formatters only
  // (no Evening/Night/Weekend row, Meet & Greet once after Journey fare, two-decimal amounts).
  // No fare calculation, payment or Ads code changed; scripts/check-no-surcharge-in-confirmation.ts asserts the rows.
  // Owner request 19 Dec 2026 (return-offer price breakdown; go-live needs Colin's approval): the invoice row label
  // "Return journey saving 5%" becomes "Return journey saving". Label text only: amounts and fare calculation unchanged.
  // Owner-approved 1 Jan 2027 (invoice parking and toll rows; draft, go-live needs Colin's separate approval): customer
  // invoice rows name the Dublin / Derry airport charges in force when the customer booked, only when they explain the
  // amount paid to the penny. Display only: no fare, payment, stored booking or Ads change.
  ["shared/website-promo-pricing.ts", "89d438cf3e7efdfef7411b1f75078fb9bdea9c55c3a5ae8aa36717171bb7bc78"],
  // Owner-approved 14 Dec 2026 (Smart Journey Stage 2c, staging only until activated): QuoteCard shows an
  // optional Smart Journey fare beside the normal quote (off unless the server allows offers); finalisation
  // confirms the shared reservation once per payment; Stripe sessions can be given a 30-minute life when
  // reservations are enforced. No Ads, golf or tracking code changed; check-smart-journey-stage2c asserts it.
  ["shared/stripe-payments.ts", "514b8868335765168f69aa19ac2afc1954d862f3527dbdaf15e404c4be74839d"],
];

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

check("protected tracking, pricing, payment and request files are unchanged", () => {
  const changed = PROTECTED.filter(([file, hash]) => createHash("sha256").update(readFileSync(file)).digest("hex") !== hash).map(([f]) => f);
  assert.deepEqual(changed, [], `changed: ${changed.join(", ")}`);
});

const GOLF_FILES = [
  "src/lib/golf-tracking.ts",
  "src/lib/golf-referral.ts",
  "src/lib/golf-api.ts",
  "src/components/golf/GolfEnquiryForm.tsx",
  "src/components/OwnerGolfEnquiriesPanel.tsx",
  "src/app/golf-transfers-northern-ireland/page.tsx",
  "workers/addresses/src/golf-booking.ts",
  "shared/golf-enquiry.ts",
  "shared/whatsapp-golf.ts",
];

check("golf code never calls an airport conversion", () => {
  for (const file of GOLF_FILES) {
    const src = readFileSync(file, "utf8");
    for (const banned of [
      "trackRequestQuoteConversion",
      "trackPurchaseConversion",
      "trackBookingRequestConversion",
      "GoogleAdsConversion",
      "purchaseSendTo",
      "quoteSendTo",
      "bookingRequestSendTo",
      "DEFAULT_PURCHASE_CONVERSION_LABEL",
      "DEFAULT_QUOTE_CONVERSION_LABEL",
      "uploadPaidBookingConversion",
      "GOOGLE_ADS_DIRECT_UPLOAD",
    ]) {
      assert.ok(!src.includes(banned), `${file} uses ${banned}`);
    }
  }
});

check("golf conversions: only the two golf labels, only from the browser, never from the webhook", () => {
  const tracking = readFileSync("src/lib/golf-tracking.ts", "utf8");
  assert.ok(tracking.includes("NEXT_PUBLIC_GOOGLE_ADS_GOLF_ENQUIRY_LABEL") && tracking.includes("NEXT_PUBLIC_GOOGLE_ADS_GOLF_BOOKING_LABEL"));
  assert.ok(tracking.includes("hasMarketingCookieConsent()"), "consent required");
  assert.ok(tracking.includes("LIVE_HOSTS"), "never on a preview host");
  const payment = readFileSync("workers/addresses/src/bespoke-payment.ts", "utf8") + readFileSync("workers/addresses/src/golf-booking.ts", "utf8");
  assert.ok(!payment.includes("system_claim_golf_conversion"), "the payment/webhook path never claims a conversion");
  const handlers = readFileSync("workers/addresses/src/bespoke-quote-handlers.ts", "utf8");
  const claims = handlers.match(/system_claim_golf_conversion/g) ?? [];
  assert.equal(claims.length, 2, "claimed only in the enquiry response and the customer's payment-status page");
});

check("the daily Google Ads booking file never lists a golf booking", () => {
  const base = {
    amount: 860,
    currency: "GBP",
    amountPaidLabel: "£860.00",
    customerName: "Golfer",
    customerEmail: "g@example.com",
    mobileNumber: "+12125550147",
    returnJourney: false,
    tripDate: "2027-06-10",
    tripTime: "08:40",
    calendarEventIds: [],
    status: "confirmed" as const,
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    bookingType: "bespoke" as const,
    bespokeQuoteReference: "MATNI-BQ-270101-ABCDEF",
    checkoutId: "cs_live_1",
  };
  const rows = offlineFeedRows([
    { ...base, paymentReference: "pi_golf", tripLabel: "Golf transfer 1 of 6", pickupLabel: "Dublin Airport", dropoffLabel: "Hotel", golfJourneyNumber: 1, golfJourneyCount: 6 },
    { ...base, amount: 0, paymentReference: "pi_golf-J02", tripLabel: "Golf transfer 2 of 6", pickupLabel: "Hotel", dropoffLabel: "Course", golfJourneyNumber: 2, golfJourneyCount: 6, golfMasterPaymentReference: "pi_golf" },
  ] as never);
  assert.equal(rows.length, 0, "no click id is ever stored on a golf booking record");
});

console.log(`\n${passed} golf Ads isolation checks passed`);
