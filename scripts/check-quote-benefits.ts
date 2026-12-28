/**
 * Journey benefits on quotations: one shared source (owner, 19 Dec 2026).
 *
 * Reported: a customer was sent a £54 WhatsApp quotation showing 10 minutes' complimentary waiting.
 * The original quotation was for a home pickup going TO an airport, so 10 minutes was the right
 * allowance. It did, however, offer free cancellation "up to 24 hours before pickup" for a pickup
 * less than 24 hours away, and it did not mention the terminal drop-off that was in the fare. Looking for ways a real airport collection could show
 * 10 minutes found four: airport-to-airport journeys, an airport that the quote's flags do not name
 * (City of Derry), flags pointing the wrong way, and replies written from the chat draft instead of
 * the priced journey. Every one is replayed below. All addresses, dates and times are made up.
 *
 * Run: npx tsx scripts/check-quote-benefits.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getJourneyInclusions } from "../shared/journey-inclusions";
import { buildQuickQuoteWhatsAppReply, type QuickQuoteJourney } from "../shared/quick-quote";
import {
  belfastTerminalAccessAssistantNote,
  formatQuoteBenefitLines,
  freeCancellationClosedAssistantNote,
  quoteAirportNamedBy,
  quoteBenefitsForQuotedJourney,
  quotedJourneyIncludesBelfastTerminalAccess,
  resolveQuoteBenefits,
  type QuoteBenefitsInput,
  type QuotedJourneyFacts,
} from "../shared/quote-benefits";
import { listQuoteAirportVisits, quoteConfidenceInclusionLines, quoteWaitingLines } from "../shared/quote-confidence-inclusions";
import { resolveAirportTransferIntent } from "../shared/airport-transfer-intent";
import { voiceQuoteSay } from "../shared/voice-quote";
import { applyClaudeLedUpdates, buildClaudeLedContext } from "../shared/whatsapp-claude-led";
import {
  buildWhatsAppBookingBenefits,
  buildWhatsAppDiscountOfferReply,
  buildWhatsAppPriceValueReply,
  buildWhatsAppQuoteReply,
  buildWhatsAppSplitQuoteReply,
  decideWhatsAppReply,
  newWhatsAppConversation,
  whatsAppDraftToQuoteBody,
  whatsAppPickupWaiting,
  type WhatsAppQuoteDraft,
} from "../shared/whatsapp-quote-bot";
import { quoteCardBenefitLines } from "../shared/whatsapp-quote-card";
import { buildWhatsAppFollowUpDiscountText, buildWhatsAppFollowUpText } from "../workers/addresses/src/whatsapp-follow-up";

let checks = 0;
function check(name: string, run: () => void) {
  run();
  checks += 1;
  console.log(`OK  ${name}`);
}

// Fictional addresses throughout: no customer details.
const HOME = "12 Example Street, Exampletown";
const HOTEL_IN_TOWN = "Europa Hotel, Great Victoria St, Belfast BT2 7AP";
const BFS = "Belfast International Airport";
const BHD = "Belfast City Airport";
const DUB = "Dublin Airport";
const NOW = new Date("2026-12-07T12:00:00Z");
const lines = (input: QuoteBenefitsInput) => formatQuoteBenefitLines(resolveQuoteBenefits(input));
const text = (input: QuoteBenefitsInput) => lines(input).join("\n");
const far = { hoursUntilPickup: 72 };

/** The journey flags a priced Quick Quote ends up with (parseJourney in quick-quote-handlers.ts). */
function pricedFlags(draft: WhatsAppQuoteDraft): QuotedJourneyFacts {
  const body = whatsAppDraftToQuoteBody(draft, NOW) as Record<string, unknown>;
  const inferred = resolveAirportTransferIntent({
    airportCode: body.airportCode == null ? null : String(body.airportCode),
    fromAirport: typeof body.fromAirport === "boolean" ? body.fromAirport : null,
    pickupAddress: String(body.pickupAddress ?? ""),
    dropoffAddress: String(body.dropoffAddress ?? ""),
  });
  const quickQuoteCode = (value: unknown) => {
    const code = String(value ?? "").trim().toUpperCase();
    return code === "BFS" || code === "BHD" || code === "DUB" ? code : null;
  };
  return {
    pickupAddress: draft.pickupAddress,
    dropoffAddress: draft.dropoffAddress,
    airportCode: quickQuoteCode(inferred?.airportCode) ?? quickQuoteCode(body.airportCode),
    fromAirport: inferred?.fromAirport ?? body.fromAirport === true,
    returnJourney: draft.returnJourney === true,
    outboundDate: draft.outboundDate,
    outboundTime: draft.outboundTime,
  };
}

check("the reported £54 quotation, replayed: a home pickup to the airport is a 10-minute pickup", () => {
  // Quoted about 21 hours before the pickup, with the terminal access switch on (made-up date and time).
  const quoted: QuotedJourneyFacts = {
    pickupAddress: HOME,
    dropoffAddress: BFS,
    airportCode: "BFS",
    fromAirport: false,
    returnJourney: false,
    outboundDate: "2026-12-08",
    outboundTime: "09:00",
    terminalAccessIncluded: true,
  };
  assert.deepEqual(formatQuoteBenefitLines(quoteBenefitsForQuotedJourney(quoted, NOW)), [
    "✓ Fixed fare – no extra charge for traffic delays",
    "✓ Pre-booked driver",
    "✓ Terminal drop-off included – no extra airport access fee",
    "✓ 10 minutes' complimentary waiting at your pickup address",
  ]);
  const reply = buildWhatsAppQuoteReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey: quoted, linkHours: 2, now: NOW });
  assert.match(reply, /Your fixed price is \*£54\*/);
  assert.doesNotMatch(reply, /60 minutes|[Ff]light monitoring/, "no airport-collection benefit on a home pickup");
  assert.doesNotMatch(reply, /cancel/i, "the 24-hour window had already closed: free cancellation is not offered");
  // The same journey quoted three days ahead does offer it.
  assert.match(
    buildWhatsAppQuoteReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey: quoted, now: new Date("2026-12-04T12:00:00Z") }),
    /✓ Free cancellation up to 24 hours before collection/,
  );
});

check("the owner's example: a £54 airport collection lists exactly his six benefits", () => {
  assert.deepEqual(
    lines({ pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true, belfastTerminalAccessIncluded: true, ...far }),
    [
      "✓ Fixed fare – no extra charge for traffic delays",
      "✓ Pre-booked driver",
      "✓ Terminal pick-up included – no extra airport access fee",
      "✓ Flight monitoring",
      "✓ Up to 60 minutes' complimentary waiting from landing",
      "✓ Free cancellation up to 24 hours before collection",
    ],
  );
});

check("REGRESSION: an airport collection never shows the 10-minute allowance", () => {
  const collections: Array<[string, QuoteBenefitsInput]> = [
    ["flags and address agree", { pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true }],
    ["airport to airport, flags name only the destination", { pickupAddress: BFS, dropoffAddress: BHD, airportCode: "BHD", fromAirport: false }],
    ["Dublin Airport to Belfast International", { pickupAddress: DUB, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false }],
    ["flags point the wrong way", { pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: false }],
    ["direction flag missing", { pickupAddress: "Belfast International Airport, Airport Rd, Belfast BT29 4AB", dropoffAddress: HOME, airportCode: "BFS" }],
    ["no flags at all (address chosen from a list)", { pickupAddress: "Belfast International Airport, Airport Rd, Belfast BT29 4AB", dropoffAddress: HOME }],
    ["City of Derry Airport (not a Quick Quote airport code)", { pickupAddress: "City of Derry Airport, Airport Road, Eglinton BT47 3GY, UK", dropoffAddress: "1 Example St, Derry BT48 6AA", airportCode: null, fromAirport: true }],
    ["Dublin Airport Terminal 1", { pickupAddress: "Dublin Airport Terminal 1", dropoffAddress: HOME, airportCode: "DUB", fromAirport: true }],
    ["Terminal 2, Dublin Airport", { pickupAddress: "Terminal 2, Dublin Airport", dropoffAddress: HOME }],
    ["George Best Belfast City Airport", { pickupAddress: "George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH, UK", dropoffAddress: HOME, airportCode: "BHD", fromAirport: true }],
    ["flags only, no addresses", { airportCode: "DUB", fromAirport: true }],
    ["airport to airport, both airports named explicitly", { isAirportToAirport: true, pickupAirportCode: "BFS", dropoffAirportCode: "DUB" }],
  ];
  for (const [name, input] of collections) {
    const result = resolveQuoteBenefits({ ...input, ...far });
    assert.equal(result.waiting, "airport", name);
    assert.equal(result.flightMonitoring, true, name);
    const shown = formatQuoteBenefitLines(result).join("\n");
    assert.match(shown, /✓ Up to 60 minutes' complimentary waiting from landing/, name);
    assert.match(shown, /✓ Flight monitoring/, name);
    assert.doesNotMatch(shown, /10 minutes/, `${name}: no 10-minute line`);
  }
});

check("REGRESSION: WhatsApp chats that used to show 10 minutes at an airport now show 60", () => {
  const now = NOW;
  const rules = (message: string) => {
    let conversation = newWhatsAppConversation(now);
    conversation = decideWhatsAppReply(conversation, message, { now }).conversation ?? conversation;
    return conversation.draft;
  };
  const claude = (updates: Parameters<typeof applyClaudeLedUpdates>[1]) => {
    const draft: WhatsAppQuoteDraft = {};
    applyClaudeLedUpdates(draft, updates);
    return draft;
  };
  const drafts: Array<[string, WhatsAppQuoteDraft]> = [
    ["typed: Belfast International to Belfast City airport", rules("Belfast International to Belfast City airport on 5th January at 10am")],
    ["typed: Dublin Airport to Belfast International Airport", rules("Dublin Airport to Belfast International Airport 5th January 10am")],
    ["assistant: Belfast International to Belfast City Airport", claude({ pickup: BFS, dropoff: "George Best Belfast City Airport" })],
    ["assistant: Dublin Airport to Belfast International", claude({ pickup: DUB, dropoff: BFS })],
    ["assistant: Belfast International to Dublin Airport", claude({ pickup: BFS, dropoff: DUB })],
  ];
  for (const [name, draft] of drafts) {
    const priced = pricedFlags(draft);
    // The fault: the flags end up naming only the destination airport, as a drop-off.
    assert.equal(priced.fromAirport, false, `${name}: flags still say drop-off (pricing is not changed here)`);
    assert.equal(whatsAppPickupWaiting(priced, now), "airport", name);
    const reply = buildWhatsAppQuoteReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey: priced, now });
    assert.match(reply, /60 minutes' complimentary waiting from landing/, name);
    assert.doesNotMatch(reply, /10 minutes/, name);
  }
  // City of Derry Airport: the quote carries no airport code at all.
  const derry = pricedFlags(claude({ pickup: "City of Derry Airport", dropoff: "1 Example St, Derry BT48 6AA" }));
  assert.equal(derry.airportCode, null);
  assert.equal(whatsAppPickupWaiting(derry, now), "airport");
  // An address tapped from the list leaves the chat draft without flags: the draft alone now works too.
  const tapped: WhatsAppQuoteDraft = { pickupAddress: "Belfast International Airport, Airport Rd, Belfast BT29 4AB", dropoffAddress: HOME };
  assert.equal(tapped.airportCode, undefined);
  for (const reply of [
    buildWhatsAppDiscountOfferReply({ amountLabel: "£51", bookingUrl: "https://example.test/d", journey: tapped, now }),
    buildWhatsAppPriceValueReply(tapped, now),
  ]) {
    assert.match(reply, /60 minutes/);
    assert.doesNotMatch(reply, /10 minutes/);
  }
});

check("a pickup that is not at an airport never shows 60 minutes or flight monitoring", () => {
  const pickups: Array<[string, QuoteBenefitsInput]> = [
    ["home to the airport", { pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false }],
    ["home to Dublin Airport", { pickupAddress: HOME, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false }],
    ["address to address", { pickupAddress: HOME, dropoffAddress: HOTEL_IN_TOWN }],
    ["a hotel beside the airport", { pickupAddress: "Maldron Hotel Belfast International Airport", dropoffAddress: HOME }],
    ["a Dublin Airport hotel", { pickupAddress: "Clayton Hotel Dublin Airport, Stockhole Lane", dropoffAddress: HOME }],
    ["a house in Aldergrove village", { pickupAddress: "12 Example Street, Aldergrove, Crumlin BT29 9ZZ", dropoffAddress: HOME }],
    ["Aldergrove Road", { pickupAddress: "Aldergrove Road, Crumlin", dropoffAddress: HOME }],
    ["an office on Airport Road West", { pickupAddress: "Sydenham Business Park, Airport Road West, Belfast BT3 9ED", dropoffAddress: HOME }],
    ["Belfast City Hall", { pickupAddress: "Belfast City Hall", dropoffAddress: HOME }],
    ["Belfast City Hospital", { pickupAddress: "Belfast City Hospital, Lisburn Rd", dropoffAddress: HOME }],
    ["Belfast Grand Central Station", { pickupAddress: "Belfast Grand Central Station", dropoffAddress: HOME }],
    ["a Dublin city hotel", { pickupAddress: "The Mercantile Hotel, Dame St, Dublin", dropoffAddress: HOME }],
    ["nothing known", {}],
  ];
  for (const [name, input] of pickups) {
    const result = resolveQuoteBenefits({ ...input, ...far });
    assert.equal(result.waiting, "address", name);
    assert.equal(result.flightMonitoring, false, name);
    const shown = formatQuoteBenefitLines(result).join("\n");
    assert.match(shown, /✓ 10 minutes' complimentary waiting at your pickup address/, name);
    assert.doesNotMatch(shown, /60 minutes|[Ff]light/, `${name}: no airport-collection benefit`);
  }
});

check("flags that disagree with the pickup address never produce a specific promise", () => {
  // Flagged as an airport pickup, but the pickup is a hotel in town (a stale or wrong flag).
  const stale = resolveQuoteBenefits({ pickupAddress: HOTEL_IN_TOWN, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true, belfastTerminalAccessIncluded: true, ...far });
  assert.equal(stale.waiting, "unverified");
  assert.equal(stale.flagsDisagree, true);
  assert.equal(stale.flightMonitoring, false);
  const shown = formatQuoteBenefitLines(stale).join("\n");
  assert.match(shown, /✓ Up to 60 minutes' complimentary waiting from landing on airport collections, 10 minutes at other pickups/);
  assert.doesNotMatch(shown, /Flight monitoring|Terminal/, "no airport benefit is claimed for a hotel pickup");
  // Flags point the wrong way: the collection is at the airport (60 minutes), but the terminal
  // access the fare was priced for was a drop-off, so no terminal pick-up is claimed.
  const reversed = resolveQuoteBenefits({ pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: false, belfastTerminalAccessIncluded: true, ...far });
  assert.equal(reversed.waiting, "airport");
  assert.equal(reversed.flagsDisagree, true);
  assert.doesNotMatch(formatQuoteBenefitLines(reversed).join("\n"), /Terminal/);
  // A destination that only carries the airport's name is not a terminal drop-off.
  const hotelDropoff = resolveQuoteBenefits({ pickupAddress: HOME, dropoffAddress: "Maldron Hotel Belfast International Airport", airportCode: "BFS", fromAirport: false, belfastTerminalAccessIncluded: true, ...far });
  assert.equal(hotelDropoff.waiting, "address");
  assert.doesNotMatch(formatQuoteBenefitLines(hotelDropoff).join("\n"), /Terminal|60 minutes/);
  // ...and on a return, the way back from that hotel is not promised airport waiting either.
  assert.equal(
    resolveQuoteBenefits({ pickupAddress: HOME, dropoffAddress: "Maldron Hotel Belfast International Airport", airportCode: "BFS", fromAirport: false, returnJourney: true }).waiting,
    "unverified",
  );
  assert.equal(resolveQuoteBenefits({ pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false }).flagsDisagree, false);
});

check("return journeys show the right allowance for each direction", () => {
  assert.deepEqual(lines({ pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, returnJourney: true, belfastTerminalAccessIncluded: true, ...far }), [
    "✓ Fixed fare – no extra charge for traffic delays",
    "✓ Pre-booked driver",
    "✓ Terminal drop-off and pick-up included – no extra airport access fee",
    "✓ Flight monitoring on your airport collection",
    "✓ Outward journey: 10 minutes' complimentary waiting at your pickup address",
    "✓ Return journey: up to 60 minutes' complimentary waiting from landing",
    "✓ Free cancellation up to 24 hours before collection",
  ]);
  const outFromAirport = text({ pickupAddress: BHD, dropoffAddress: HOME, airportCode: "BHD", fromAirport: true, returnJourney: true, ...far });
  assert.match(outFromAirport, /✓ Outward journey: up to 60 minutes' complimentary waiting from landing\n✓ Return journey: 10 minutes' complimentary waiting at your pickup address/);
  // Airport to airport and back: an airport collection both ways.
  const a2aReturn = resolveQuoteBenefits({ pickupAddress: BFS, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, returnJourney: true, ...far });
  assert.equal(a2aReturn.waiting, "airport");
  assert.doesNotMatch(formatQuoteBenefitLines(a2aReturn).join("\n"), /10 minutes/);
  // An ordinary return has two address pickups.
  assert.equal(resolveQuoteBenefits({ pickupAddress: HOME, dropoffAddress: HOTEL_IN_TOWN, returnJourney: true }).waiting, "address");
});

check("Belfast terminal access follows the dashboard switch and the charge actually quoted", () => {
  const collection = { pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true, ...far };
  assert.doesNotMatch(text(collection), /Terminal/, "switch off and nothing charged: no terminal line");
  assert.match(text({ ...collection, belfastTerminalAccessIncluded: true }), /✓ Terminal pick-up included – no extra airport access fee/);
  assert.match(text({ pickupAddress: HOME, dropoffAddress: BHD, airportCode: "BHD", fromAirport: false, belfastTerminalAccessIncluded: true, ...far }), /✓ Terminal drop-off included – no extra airport access fee/);
  // The owner's price is still to be confirmed: no inclusion is promised.
  assert.doesNotMatch(text({ ...collection, belfastTerminalAccessIncluded: true, priceToBeConfirmed: true }), /Terminal/);
  // From a stored quotation: quoted with the switch on...
  const base: QuotedJourneyFacts = { pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, returnJourney: false };
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, terminalAccessIncluded: true }), true);
  // ...or the access charge is on the quote itself (dashboard amounts, never hard-coded here).
  const fees = { bfsGbp: 5, bhdGbp: 4 };
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, expressDropOffSelected: true, expressDropOffFee: 5, terminalAccessFeesGbp: fees }), true);
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, expressDropOffSelected: true, expressDropOffFee: 7, terminalAccessFeesGbp: { bfsGbp: 7, bhdGbp: 6 } }), true);
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, expressDropOffSelected: false, expressDropOffFee: 0, terminalAccessFeesGbp: fees }), false, "free area chosen");
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess(base), false, "nothing on the quote");
  // A return charged for one direction only is not advertised as included both ways.
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, returnJourney: true, expressDropOffSelected: true, expressDropOffFee: 5, terminalAccessFeesGbp: fees }), false);
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, returnJourney: true, expressDropOffSelected: true, expressDropOffFee: 10, terminalAccessFeesGbp: fees }), true);
  // Dublin and Derry never use the Belfast switch.
  assert.equal(quotedJourneyIncludesBelfastTerminalAccess({ ...base, dropoffAddress: DUB, airportCode: "DUB", expressDropOffSelected: true, expressDropOffFee: 0 }), false);
  // Airport to airport: only the airport the fare was priced for is named.
  assert.deepEqual(
    lines({ pickupAddress: BFS, dropoffAddress: BHD, airportCode: "BHD", fromAirport: false, belfastTerminalAccessIncluded: true, ...far }).filter((line) => /terminal/i.test(line)),
    ["✓ Belfast City Airport terminal drop-off included – no extra airport access fee"],
  );
});

check("Business Class keeps Meet & Greet on airport collections", () => {
  const executive = lines({ pickupAddress: BFS, dropoffAddress: HOME, airportCode: "BFS", fromAirport: true, executive: true, belfastTerminalAccessIncluded: true, ...far });
  assert.ok(executive.includes("✓ Meet & Greet in Arrivals, included with Business Class"));
  assert.ok(!executive.some((line) => /Terminal pick-up/.test(line)), "Meet & Greet already covers the terminal pick-up");
  const executiveReturn = lines({ pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, returnJourney: true, executive: true, belfastTerminalAccessIncluded: true, ...far });
  assert.ok(executiveReturn.includes("✓ Meet & Greet in Arrivals, included with Business Class"));
  assert.ok(executiveReturn.includes("✓ Terminal drop-off included – no extra airport access fee"));
  // No Meet & Greet line when Business Class collects from an address.
  assert.ok(!lines({ pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, executive: true }).some((line) => /Meet & Greet/.test(line)));
  // From a stored quotation, by its vehicle.
  const stored = quoteBenefitsForQuotedJourney({ pickupAddress: DUB, dropoffAddress: HOME, airportCode: "DUB", fromAirport: true, vehicleType: "Business Class" }, NOW);
  assert.ok(stored.benefits.some((benefit) => benefit.id === "meet-greet"));
  assert.ok(!quoteBenefitsForQuotedJourney({ pickupAddress: DUB, dropoffAddress: HOME, airportCode: "DUB", fromAirport: true, vehicleType: "Saloon" }, NOW).benefits.some((benefit) => benefit.id === "meet-greet"));
});

check("Dublin Airport: parking and tolls on collections, tolls on departures", () => {
  assert.ok(lines({ pickupAddress: DUB, dropoffAddress: HOME, airportCode: "DUB", fromAirport: true, ...far }).includes("✓ Dublin Airport pick-up parking and road tolls included – no extra charge"));
  const departure = lines({ pickupAddress: HOME, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, ...far });
  assert.ok(departure.includes("✓ Road tolls to Dublin Airport included – no extra charge"));
  assert.ok(!departure.some((line) => /parking/i.test(line)), "no parking benefit on a departure");
  assert.ok(lines({ pickupAddress: HOME, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, returnJourney: true, ...far }).includes("✓ Dublin Airport pick-up parking and road tolls included – no extra charge"));
  // The Belfast switch makes no difference at Dublin, and no "terminal" wording is used there.
  assert.ok(!lines({ pickupAddress: DUB, dropoffAddress: HOME, airportCode: "DUB", fromAirport: true, belfastTerminalAccessIncluded: true }).some((line) => /Terminal/.test(line)));
  // Other cross-border journeys: only when the quote carries a tolls amount.
  assert.ok(lines({ pickupAddress: HOME, dropoffAddress: "1 Example St, Dundalk", tollsGbp: 4 }).includes("✓ Cross-border road tolls included – no extra charge"));
  assert.ok(!lines({ pickupAddress: HOME, dropoffAddress: "1 Example St, Dundalk", tollsGbp: 0 }).some((line) => /toll/i.test(line)));
  // City of Derry Airport charges are in the fare when the quote is flagged for it (the website).
  assert.ok(lines({ pickupAddress: "City of Derry Airport", dropoffAddress: HOME, airportCode: "LDY", fromAirport: true }).includes("✓ City of Derry Airport pick-up included – no extra airport access fee"));
});

check("free cancellation is only offered while the 24-hour window is open", () => {
  const journey = { pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false };
  const offered = (hoursUntilPickup: number | null) => /Free cancellation/.test(text({ ...journey, hoursUntilPickup }));
  assert.equal(offered(null), true, "date and time not chosen yet");
  assert.equal(offered(72), true);
  assert.equal(offered(24), true);
  assert.equal(offered(23.9), false);
  assert.equal(offered(2), false);
  assert.equal(offered(-5), false, "a pickup time already past");
  assert.equal(resolveQuoteBenefits({ ...journey, hoursUntilPickup: 2 }).freeCancellationAvailable, false);
});

check("nothing is ever described as fast track, priority or security", () => {
  const ends = [HOME, HOTEL_IN_TOWN, BFS, BHD, DUB, "City of Derry Airport", ""];
  let combinations = 0;
  for (const pickupAddress of ends) {
    for (const dropoffAddress of ends) {
      for (const airportCode of [null, "BFS", "BHD", "DUB", "LDY"]) {
        for (const fromAirport of [true, false]) {
          for (const returnJourney of [true, false]) {
            for (const flags of [{ belfastTerminalAccessIncluded: true, executive: true }, { belfastTerminalAccessIncluded: true }, {}]) {
              const shown = text({ pickupAddress, dropoffAddress, airportCode, fromAirport, returnJourney, tollsGbp: 4, ...flags, ...far });
              assert.doesNotMatch(shown, /fast[\s-]?track|priority|security|skip the queue|express lane/i);
              assert.doesNotMatch(shown, /high[\s-]?spec/i);
              assert.equal((shown.match(/Fixed fare/g) ?? []).length, 1);
              combinations += 1;
            }
          }
        }
      }
    }
  }
  assert.ok(combinations > 2000);
});

check("which addresses are an airport", () => {
  const airports: Array<[string, string]> = [
    [BFS, "BFS"],
    ["Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK", "BFS"],
    ["Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB", "BFS"],
    ["Long Stay Car Park, Belfast International Airport", "BFS"],
    ["Aldergrove Airport", "BFS"],
    ["bfs", "BFS"],
    [BHD, "BHD"],
    ["George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH, UK", "BHD"],
    ["George Best Airport", "BHD"],
    ["Arrivals, Belfast City Airport", "BHD"],
    [DUB, "DUB"],
    ["Dublin Airport Terminal 2", "DUB"],
    ["Terminal 1, Dublin Airport, Co. Dublin, Ireland", "DUB"],
    ["Dublin T2", "DUB"],
    ["City of Derry Airport, Airport Road, Eglinton BT47 3GY, UK", "LDY"],
  ];
  for (const [address, code] of airports) assert.equal(quoteAirportNamedBy(address), code, address);
  for (const address of [
    "",
    HOME,
    HOTEL_IN_TOWN,
    "Maldron Hotel Belfast International Airport",
    "Premier Inn Dublin Airport",
    "George Best Hotel, Donegall Square",
    "12 Example Street, Aldergrove, Crumlin BT29 9ZZ",
    "5 Aldergrove Road, Crumlin",
    "Belfast City Hall",
    "Belfast City Centre",
    "Dublin",
    "Dublin Port",
    "London City Airport",
  ]) {
    assert.equal(quoteAirportNamedBy(address), null, address || "(empty)");
  }
});

check("every WhatsApp quotation message lists the same benefits for the same journey", () => {
  const journey: QuickQuoteJourney = {
    pickupAddress: BFS,
    dropoffAddress: HOME,
    airportCode: "BFS",
    fromAirport: true,
    returnJourney: false,
    outboundDate: "2026-12-28",
    outboundTime: "14:30",
    passengers: 2,
    suitcases: 2,
    terminalAccessIncluded: true,
  };
  const expected = formatQuoteBenefitLines(quoteBenefitsForQuotedJourney(journey, NOW));
  assert.equal(expected.length, 6);
  const block = expected.join("\n");
  assert.equal(buildWhatsAppBookingBenefits(journey, NOW), `*What's included:*\n${block}`);
  const messages = {
    "automatic quote": buildWhatsAppQuoteReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey, now: NOW }),
    "request-only quote": buildWhatsAppQuoteReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey, requestOnly: true, now: NOW }),
    "two one-way prices": buildWhatsAppSplitQuoteReply({ legs: [{ leg: "outbound", amountLabel: "£54", bookingUrl: "https://example.test/a", sevenSeater: false, linkHours: 24 }, { leg: "return", amountLabel: "£90", bookingUrl: "https://example.test/b", sevenSeater: true, linkHours: 24 }], journey, now: NOW }),
    "5% book-now offer": buildWhatsAppDiscountOfferReply({ amountLabel: "£51", bookingUrl: "https://example.test/d", journey, now: NOW }),
    "manual quotation (Quick Quote)": buildQuickQuoteWhatsAppReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey, now: NOW }),
  };
  for (const [name, message] of Object.entries(messages)) assert.ok(message.includes(block), `${name} carries the shared list`);
  // The reminder repeats only what the fare contains at the airport.
  const record = { phone: "1", quoteId: "q", amountLabel: "£54", bookingUrl: "https://example.test/q", dueAt: "", lastCustomerAt: "" };
  // The reminder (20 Dec 2026) carries the quotation's own "What's included" list, from the same source.
  const reminder = buildWhatsAppFollowUpText(record, { journey, now: NOW });
  assert.match(reminder, /Your fixed fare is \*£54\*\./);
  assert.ok(reminder.includes(quoteCardBenefitLines(quoteBenefitsForQuotedJourney(journey, NOW)).join("\n")), "reminder carries the shared list");
  assert.match(reminder, /✓ Terminal pick-up included – no extra airport access fee/);
  assert.doesNotMatch(buildWhatsAppFollowUpText(record), /✓/, "no journey, no claim");
  // Sentences (price objection, 5% reminder) state the same facts.
  assert.match(buildWhatsAppPriceValueReply(journey, NOW), /Terminal pick-up included – no extra airport access fee\. We monitor your flight, and up to \*60 minutes' waiting time\* from landing is included\. You can cancel up to 24 hours before pickup/);
  assert.match(buildWhatsAppFollowUpDiscountText(record, { amountLabel: "£51", bookingUrl: "https://example.test/d", journey, now: NOW }), /flight monitoring with up to 60 minutes' waiting from landing and free cancellation up to 24 hours before pickup/);
  // Inside the 24-hour window none of them offers free cancellation.
  const soon = new Date("2026-12-28T09:00:00Z");
  for (const message of [
    buildWhatsAppQuoteReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey, now: soon }),
    buildWhatsAppDiscountOfferReply({ amountLabel: "£51", bookingUrl: "https://example.test/d", journey, now: soon }),
    buildQuickQuoteWhatsAppReply({ amountLabel: "£54", bookingUrl: "https://example.test/q", journey, now: soon }),
    buildWhatsAppPriceValueReply(journey, soon),
    buildWhatsAppFollowUpDiscountText(record, { amountLabel: "£51", bookingUrl: "https://example.test/d", journey, now: soon }),
  ]) {
    assert.doesNotMatch(message, /cancel/i);
  }
  // A manual quotation without its journey claims nothing (older callers).
  assert.doesNotMatch(buildQuickQuoteWhatsAppReply({ amountLabel: "£54", bookingUrl: "https://example.test/q" }), /included|minutes/);
});

check("website, emails and the phone assistant agree with the shared source on waiting", () => {
  const journeys: Array<{ pickup: string; dropoff: string; code: "BFS" | "BHD" | "DUB" | null; from: boolean; ret: boolean }> = [];
  for (const code of ["BFS", "BHD", "DUB"] as const) {
    const airport = code === "BFS" ? BFS : code === "BHD" ? BHD : DUB;
    for (const ret of [false, true]) {
      journeys.push({ pickup: airport, dropoff: HOME, code, from: true, ret });
      journeys.push({ pickup: HOME, dropoff: airport, code, from: false, ret });
    }
  }
  journeys.push({ pickup: HOME, dropoff: HOTEL_IN_TOWN, code: null, from: false, ret: false });
  for (const j of journeys) {
    const name = `${j.pickup} → ${j.dropoff}${j.ret ? " (return)" : ""}`;
    const shared = resolveQuoteBenefits({ pickupAddress: j.pickup, dropoffAddress: j.dropoff, airportCode: j.code, fromAirport: j.from, returnJourney: j.ret, belfastTerminalAccessIncluded: true });
    const sharedText = formatQuoteBenefitLines(shared).join("\n");
    const has = (value: string, minutes: number) => new RegExp(`\\b${minutes} min`).test(value);
    // Website "Book with confidence".
    const visits = listQuoteAirportVisits({ airportCode: j.code, fromAirport: j.from, returnJourney: j.ret });
    const website = quoteWaitingLines({ visits, returnJourney: j.ret }).map((line) => line.text).join("\n");
    assert.equal(has(website, 60), has(sharedText, 60), `${name}: website 60 minutes`);
    assert.equal(has(website, 10), has(sharedText, 10), `${name}: website 10 minutes`);
    const websiteInclusions = quoteConfidenceInclusionLines({ visits, belfastTerminalAlwaysIncluded: true, executive: false, requestOnly: false, tollsGbp: 0 });
    assert.equal(
      websiteInclusions.some((line) => (line.icon === "pickup" || line.icon === "dropoff") && /Belfast (International|City Airport) terminal/.test(line.text)),
      shared.benefits.some((benefit) => benefit.id === "terminal-access"),
      `${name}: Belfast terminal access shown in both or neither`,
    );
    assert.equal(
      websiteInclusions.some((line) => line.icon === "tolls"),
      shared.benefits.some((benefit) => benefit.id === "dublin-airport"),
      `${name}: Dublin parking and tolls shown in both or neither`,
    );
    // Emails ("Includes" list): 60 minutes only on a leg that collects at the airport.
    const email = getJourneyInclusions({ pickupIsAirport: Boolean(j.code) && j.from, dropoffIsAirport: Boolean(j.code) && !j.from, airportCode: j.code, returnJourney: j.ret });
    assert.equal(email.bullets.some((line) => /60 minutes/.test(line)), shared.flightMonitoring, `${name}: email 60 minutes`);
    // Phone assistant.
    const spoken = voiceQuoteSay({ amount: 54, draft: { pickupAddress: j.pickup, dropoffAddress: j.dropoff, airportCode: j.code, fromAirport: j.from, returnJourney: j.ret, passengers: 2, suitcases: 2 }, requestOnly: false, shortNotice: false });
    assert.equal(has(spoken, 60) || /60 minutes/.test(spoken), has(sharedText, 60), `${name}: phone 60 minutes`);
    assert.equal(/10 minutes/.test(spoken), has(sharedText, 10), `${name}: phone 10 minutes`);
  }
});

check("the Worker writes every WhatsApp quotation from the priced journey", () => {
  const handlers = readFileSync("workers/addresses/src/whatsapp-handlers.ts", "utf8");
  assert.match(handlers, /journey: pickQuotedJourneyFacts\(pricedJourney\)/, "automatic quote");
  assert.match(handlers, /buildWhatsAppDiscountOfferReply\(\{ \.\.\.offer, previousAmountLabel, journey: offer\.journey \}\)/, "5% offer");
  assert.match(handlers, /const words = \{ journey: quote\.journey, expiresAt: quote\.expiresAt, now \};/, "reminder: the stored quotation");
  assert.match(handlers, /buildWhatsAppFollowUpCardText\(record, words, withPicture\)/, "reminder (picture message)");
  assert.match(handlers, /buildWhatsAppFollowUpText\(record, words\)/, "reminder (text)");
  assert.doesNotMatch(handlers, /buildWhatsAppDiscountOfferReply\([^)]*journey: conversation\.draft/, "never the chat draft's own flags");
  const quickQuote = readFileSync("workers/addresses/src/quick-quote-handlers.ts", "utf8");
  assert.match(quickQuote, /buildQuickQuoteWhatsAppReply\(\{\s*journey: record\.journey,/, "manual quotation");
  // One source: the WhatsApp module holds no benefit wording of its own.
  const bot = readFileSync("shared/whatsapp-quote-bot.ts", "utf8");
  assert.match(bot, /formatQuoteBenefitLines\(quoteBenefitsForQuotedJourney\(journey, now\)\)/);
  assert.doesNotMatch(bot, /✅ Fixed price|🚘 Pre-booked driver|Cancel up to 24 hours before pickup for a full refund`/);
});

check("the WhatsApp assistant is told what the prices include right now", () => {
  const conversation = { ...newWhatsAppConversation(NOW), draft: { pickupAddress: HOME, dropoffAddress: BFS, airportCode: "BFS" as const, fromAirport: false, outboundDate: "2026-12-08", outboundTime: "09:00" } };
  const context = (belfastTerminalAccessIncluded: boolean, now: Date) =>
    buildClaudeLedContext({ conversation, message: "is the drop off at the terminal included?", belfastTerminalAccessIncluded, now });
  // Dashboard switch on: terminal access is in every price; switch off: it is an optional extra.
  assert.match(context(true, NOW), /Belfast airport terminal access: included in the prices we send .*no extra airport access fee/);
  assert.match(context(false, NOW), /Belfast airport terminal access: optional, not included in the prices we send/);
  assert.doesNotMatch(context(true, NOW), /optional, not included/);
  assert.equal(belfastTerminalAccessAssistantNote(undefined), belfastTerminalAccessAssistantNote(false), "unknown is treated as not included");
  // Pickup 21 hours away: the assistant is told free cancellation is closed; three days out it is not.
  assert.match(context(true, NOW), /Cancellation: this pickup is less than 24 hours away.*Do not offer or mention free cancellation/);
  assert.doesNotMatch(context(true, new Date("2026-12-04T12:00:00Z")), /Cancellation:/);
  assert.equal(freeCancellationClosedAssistantNote({}, NOW), "", "no date yet: nothing to say");
  // The fixed instructions no longer state one answer whatever the switch says, and both assistants get the note.
  for (const file of ["workers/addresses/src/whatsapp-claude-led.ts", "workers/addresses/src/whatsapp-ai.ts"]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /the context says whether it is included in the prices we send at the moment/, file);
    assert.match(source, /never call it fast track or priority security/, file);
    assert.doesNotMatch(source, /Express terminal access[^.]*is optional,? (?:and )?not included/, file);
  }
  const handlers = readFileSync("workers/addresses/src/whatsapp-handlers.ts", "utf8");
  assert.equal((handlers.match(/belfastTerminalAccessIncluded: await whatsAppBelfastTerminalAccessIncluded\(store\)/g) ?? []).length, 2);
  assert.match(handlers, /isTerminalAccessAlwaysIncluded\(\(await getOwnerPricingSettings\(store\)\)\.terminalAccess\)/);
  assert.match(readFileSync("workers/addresses/src/whatsapp-ai.ts", "utf8"), /belfastTerminalAccessAssistantNote\(context\.belfastTerminalAccessIncluded\)/);
});

console.log(`\n${checks} quotation benefit checks passed`);
