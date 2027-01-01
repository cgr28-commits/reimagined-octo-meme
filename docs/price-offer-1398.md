# The 10% WhatsApp and phone offer (issues #1398 and #1458)

**Since #1458 the offer goes with the quotation itself, on WhatsApp and from Olivia: see
[quotation-offer-1458.md](./quotation-offer-1458.md).** What follows is the offer promised after "too expensive". It still
answers checks already promised, and a full-price quotation whose journey can have an offer after all (sent before the switch
was on, or when the offer could not be made).

Owner instructions, 30 Dec 2026, with his 16:53 correction. **Status: draft, stacked on #1423. Nothing is merged, deployed,
migrated, switched on or sent. Both switches are off by default.**

## What the customer sees

1. A normal quotation at the full price, with one Book now button.
2. They say it is too expensive. At once: "I understand. Let me check whether there's any flexibility on that fare."
   This is sent only after a real check has passed.
3. Three minutes later, if everything still holds, one message: 10% off the vehicle fare, the original price, the saving, the
   new price, the exact deadline (UK time) and one Book now button.
4. If it can no longer be offered, they are told so once, with the full price that still stands.

A journey that never qualifies gets the usual full-price reply straight away. No check is promised.

## One record for both channels

Offers are claimed, held for payment and marked as used only by #1423's service and its `promotional_offers` table
(migration 0010). WhatsApp has no record of its own. One offer for a journey from either channel, one for a customer in 24
hours or for the same day, and one payment page. The rules, amounts, deadline, journey match and Belfast and Dublin test are #1423's
`shared/promotional-offer.ts`.

What is WhatsApp's own: `price-offer.ts` (switches, checks, issuing), `price-offer-timer.ts` (the three-minute wait, nothing
else) and `shared/price-offer.ts` (timing and words).

Without the table, `SAVED_QUOTE_OFFER_HASH_SECRET` (the offer's own key, shared with the website offer) or the timer, there is no offer and no promise, even with the switch on.

## Rules

- One-way Saloon and Estate at the calculator's own price. Never returns, 7 Seater, Business Class, events, prices the owner
  set, special prices, anything already reduced, or a journey the owner confirms first.
- **New Year's Eve and New Year's Day are included**, at the normal holiday price. The owner's other promo code exclusion dates
  stay excluded.
- Greater Belfast and Dublin only by its own switch and percentage (docs/belfast-dublin-offer-1419.md). Never when an end can't be placed.
- 10% of the vehicle fare only, part-pennies dropped. Never below the owner's minimum fares (except on his own Belfast city centre prices, which stand in their place), or his own floor for offers.
- 24 hours at most (owner, 31 Dec 2026; 30 minutes before), as set for the website offer. 30 minutes at most when the pickup is less than 24 hours away. Sooner when the quotation or online booking ends. Under five minutes left: no offer.
- It must be booked with the WhatsApp number it was sent to, for the date and time quoted.
- A changed journey, "no thanks", STOP, a team reply or a started payment stops it.
- **A promised check is always answered (#1455).** "Ok thanks", reactions, "?", "any update?" and confirming the same date or
  time never stop it, put it back or bring it forward. A chase before it is due is told once that it is still being checked.
- **A refusal or another detail wins over anything else in the message.** "Too expensive, no thanks" is a refusal. A date, time or
  number that is not exactly the quoted one ("same day, half ten") ends the check, understood or not, until they confirm the
  quoted journey or object again.
- **WhatsApp refuses the answer:** still owed, tried twice more a minute apart, then given on their next message. Never resent
  after an unclear result.
- **Another question** ("is wifi included?") is answered first. The promised answer waits for five quiet minutes, or goes as
  soon as they chase it.
- **No discount after all:** they are told so once. The full price is named only while it can still be booked.
- **More than ten minutes late** without being chased: no offer, and they are told so. If they are chasing it, it is checked there and then.
- **Every WhatsApp offer switched off** in the three minutes: nothing is sent unasked. If they chase, they are told there is no reduction.
- The full-price reminder never goes while a check is unanswered, nor after the answer.
- If the timer can't reach the chat it tries again, five times in all. After that their next message, or the quote reminder, answers it.

## Switches (WhatsApp Message Centre → 10% price offer)

- **10% offer**: Off, Owner only, On. While it covers a customer it replaces the instant 5% offer for them.
- **Five-minute reminder**: the existing single quote reminder, after five quiet minutes, in the owner's words. The code's
  default today is 60 minutes. The cron runs every five minutes, so it goes after 5 to 10.

## Privacy and limits

- The table holds keyed hashes of the contact and journey, never a name, address or number. Withdrawn offers go after a day,
  unused ones 90 days after they end, and used ones lose their hashes after a year.
- The three-minute timer holds the WhatsApp number until it fires, then deletes it.
- **The same person on two journeys:** an email address on the website and a number on WhatsApp can't be matched, so they could
  have one offer for each journey.
- **What counts as one journey:** both exact addresses and the date, never the time, vehicle or passengers. An address is an
  airport, an Eircode, a named hotel, or a house or flat number with a postcode or a position. Neighbours are told apart.
- **An address without its house number gets no offer** on either channel, unless it is an airport, a hotel, a public building (such as City Hall) with its full postcode, or another named building with its road and full postcode. The full price stays open.
- **One address, one offer a day:** two people in one house, or two guests of one hotel, going to the same place on the same
  day share one offer, even at different times.
- **A flat number left out** can't be noticed when the house number is there, so it reads as another address.
- The reminder can tell that a payment page was opened, not that someone is still filling in the booking form.

Checks: `npm run test:safe -- scripts/check-price-offer.ts` and `scripts/check-website-saved-quote-offer.ts`
