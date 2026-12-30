# The delayed 10% WhatsApp price offer (issue #1398)

Owner instructions, 30 Dec 2026. **Status: draft. Nothing is merged, deployed, switched on or sent. Both switches are off by default.**

## What the customer sees

1. A normal quotation at the full price, with one Book now button.
2. They say it is too expensive. At once: "I understand. Let me check whether there's any flexibility on that fare."
   This is sent only after a real check has passed.
3. Three minutes later, if everything still holds, one message: 10% off, the original price, the saving, the new price,
   the exact deadline (UK time) and one Book now button.
4. If it can no longer be offered, they are told so once, with the full price that still stands.

A journey that never qualifies gets the usual full-price reply straight away. No check is promised.

## Rules

- One-way Saloon and Estate at the calculator's own price. Never returns, 7 Seater, Business Class, events, prices the owner
  set, special prices, anything already discounted, or a journey the owner confirms first.
- Never for a pickup on 31 December or 1 January. Checked when offered, when sent and at payment.
- Never for Belfast and Dublin, by name, airport or resolved place. That route is #1419's own switch.
- 10% of the vehicle fare only, rounded down to a penny. Tolls, airport and access charges are not discounted.
- Never below the owner's minimum fares. There is no other margin rule in the pricing settings to apply.
- Ends 30 minutes after it is issued, or when the quotation or the minimum notice does, whichever is first. Under 10 minutes
  left: no offer. The payment endpoint enforces it.
- One offer to a customer in 24 hours, and one for any pickup date. Changing a detail never earns another.
- A question, a change, "no thanks", STOP, a team reply or a started payment stops it. "Ok thanks" and reactions do not.
- The full-price quotation is a separate record. It is closed only when the offer has been paid for.

## How it is held together

- `shared/price-offer.ts`: the rules, amounts and words, for #1407 and #1419 to reuse.
- `price-offer-ledger.ts`: one instance of the existing `WhatsAppReplyRunner` Durable Object for each customer. It allows one
  offer and one payment page, and its alarm is the three-minute timer. No new Durable Object class or migration.
- `price-offer.ts`: switches and eligibility (the calculator and the payment step's own availability checks). `price-offer-results.ts`: the owner's figures.
- The due offer is handed to the customer's own reply runner, so it never overlaps a reply.

## Switches (WhatsApp Message Centre → 10% price offer)

- **10% offer**: Off, Owner only, On. While it covers a customer it replaces the instant 5% offer for them.
- **Five-minute reminder**: the existing single quote reminder, after five quiet minutes, in the owner's words. The code's
  default today is 60 minutes, not five as the issue says. The cron runs every five minutes, so it goes after 5 to 10.

Turning a switch off never changes an offer already sent.

## Known limits

- The reminder can tell that a payment page has been opened, not that someone is still filling in the booking form.
- #1409's validity periods are not in this branch. The offer uses whatever deadline the quotation holds.

Check: `npm run test:safe -- scripts/check-price-offer.ts`
