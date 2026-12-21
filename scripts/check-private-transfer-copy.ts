/**
 * C1 + C2 (owner, 21 Dec 2026): private transfer wording on the instant quote result and the
 * event per-person figure. Wording only — the whole-vehicle fare stays the main price.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { eventFareShareLabel } from "../shared/event-fare-share";
import { PRIVATE_TRANSFER_NOTE, PRIVATE_TRANSFER_PRICE_LABEL } from "../src/lib/private-transfer-copy";

assert.equal(PRIVATE_TRANSFER_PRICE_LABEL, "Fixed private transfer price");
assert.equal(PRIVATE_TRANSFER_NOTE, "Your own vehicle. Your party only.");

// C2: even and uneven splits; "About" kept for amounts that don't divide exactly.
assert.equal(eventFareShareLabel(256, { eventTransfer: true, passengers: 4 }), "£64 each for your group of 4");
assert.equal(eventFareShareLabel(255, { eventTransfer: true, passengers: 4 }), "£63.75 each for your group of 4");
assert.equal(eventFareShareLabel(250, { eventTransfer: true, passengers: 3 }), "About £83.33 each for your group of 3");
assert.equal(eventFareShareLabel(100, { eventTransfer: true, passengers: 3 }), "About £33.33 each for your group of 3");
assert.equal(eventFareShareLabel(350, { eventTransfer: true, passengers: 7 }), "£50 each for your group of 7");
// Unchanged rules: only event trips of two or more, never for one passenger or a non-event trip.
assert.equal(eventFareShareLabel(120, { eventTransfer: true, passengers: 1 }), null);
assert.equal(eventFareShareLabel(120, { eventTransfer: false, passengers: 4 }), null);
assert.equal(eventFareShareLabel(120, { eventName: "Concert", passengers: 2 }), "£60 each for your group of 2");
for (const passengers of [2, 3, 4, 5, 6, 7]) {
  const label = eventFareShareLabel(255, { eventTransfer: true, passengers })!;
  assert.doesNotMatch(label, /sharing|per person/);
}

// The Worker keeps an identical copy of the shared module.
assert.equal(
  readFileSync("workers/addresses/shared/event-fare-share.ts", "utf8"),
  readFileSync("shared/event-fare-share.ts", "utf8"),
);

// Instant results use the new label and note; manual/request-quote cards keep their own wording.
const quoteCard = readFileSync("src/components/QuoteCard.tsx", "utf8");
assert.match(quoteCard, /priceLabel=\{PRIVATE_TRANSFER_PRICE_LABEL\}\s+privateTransferNote=\{PRIVATE_TRANSFER_NOTE\}/);
assert.doesNotMatch(quoteCard, /"Your fixed transfer price"/);

// The total stays the primary price: the note and the per-person figure sit after the fare.
const showcase = readFileSync("src/components/QuoteResultShowcase.tsx", "utf8");
const fareAt = showcase.indexOf("{formattedPrice}");
assert.ok(fareAt > 0 && showcase.indexOf("data-private-transfer-note") > fareAt);
assert.ok(showcase.indexOf("data-event-fare-share") > showcase.indexOf("data-private-transfer-note"));

// Phones, tablets and desktop vehicle list: the chosen vehicle carries the label; the others keep "fixed price".
const categories = readFileSync("src/components/QuoteVehicleCategories.tsx", "utf8");
assert.match(categories, /isSelected \? PRIVATE_TRANSFER_PRICE_LABEL : "fixed price"/);
assert.match(categories, /<span data-vehicle-private-note>\{PRIVATE_TRANSFER_NOTE\}<\/span>/);
const css = readFileSync("src/app/globals.css", "utf8");
assert.doesNotMatch(css, /content: "fixed price"/, "the old CSS-only label is gone");

console.log("Private transfer quote wording checks passed.");
