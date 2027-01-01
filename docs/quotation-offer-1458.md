# The offer with the quotation: WhatsApp and Olivia (issue #1458)

Owner, 31 Dec 2026, 22:07: "Offer immediately on both". **Status: draft. Nothing is merged, deployed, switched on or sent.**

**Publishing it starts it.** Both WhatsApp switches are already On, so eligible WhatsApp and phone quotations get the offer
from the moment this is live. There is no new switch.

## Which switch decides

| Journey | WhatsApp | Olivia | Percentage |
| --- | --- | --- | --- |
| Belfast ⇄ Dublin, verified | Promo Codes → Belfast ⇄ Dublin offer → WhatsApp and the phone | the same switch | the one set there, 1% to 10% |
| Every other journey | WhatsApp Message Centre → 10% price offer | the same switch | 10% |

- The website's switches never turn it on or off for WhatsApp or the phone.
- How long it lasts, and its smallest fare, are set in the 10% website offer, even while that is off. 30 minutes at most when the pickup is less than 24 hours away.
- **Owner only:** his own WhatsApp number, or his own caller ID if the phone tool sends it. Get Quote does not send caller ID today, so on the phone "Owner only" is the same as off.
- **Option not built:** a separate Olivia switch. It is only needed if he wants the phone and WhatsApp to differ.

## WhatsApp

One message, as now: the picture, the quotation and Book now. The offer is said first: the percentage, original price, saving,
new price and exact deadline. Book now is the offer's own link. The offer is claimed before it is sent.

- Not eligible, or anything unknown: today's quotation, unchanged.
- **"Too expensive" afterwards** brings no check and no second discount.
- **A changed time, party or vehicle** on the same journey (both addresses and the day) keeps the one offer, to the same deadline. The earlier link then says the offer has ended and points to the full price. Not once they have started to pay.
- **Another date or address** is another journey: full price. One offer a customer in 24 hours, or for the same day, as before.
- **WhatsApp refuses it:** the offer is closed and the full-price quotation goes. **No clear answer:** it stands, and nothing else is sent.
- The existing single reminder is for the price they were sent. No extra one.
- New Year's Eve and New Year's Day keep the metered-fare comparison, against the price to pay.

## Olivia

1. **Get Quote** says the full price, the percentage, what they'd pay and how long it lasts once the link is sent. Nothing is claimed: who it is for isn't known yet.
2. **Send Booking Link** claims it for the number or email the caller confirmed, and sends the offer's own link. She then says the deadline.
3. **It can't be given after all** (switched off, already had one, no longer free): nothing is sent. She says so, gives the full price, and asks whether to send that link.

- A corrected number or email takes the same offer over, and the first link stops.
- Before a link is used again, the offers table is asked. If the WhatsApp chat has taken the offer over since, the latest request gets the working link, to the same deadline. If the table can't be read, nothing is sent and she offers to try again.
- **An email with no clear answer** keeps its offer and link. A definite refusal frees it.
- **A booking held on the phone** is one record under one reference. It is at the full price until the offer's link is claimed, then at the offer's, and back again if that isn't sent. If the hold can't be read or updated, no link is sent and she offers to try again. One the owner has marked paid, cancelled or priced himself is never rewritten, and no link goes out for it.
- **Not part of this change:** paying has never closed a phone hold. The paid booking is made under its own reference, and the hold stays "awaiting payment", with or without an offer. That needs its own change to the payment step and its own approval.
- The approved WhatsApp message is unchanged: the price, and how long it is held, with no offer wording, because Meta approved it as a service message. The booking page it opens shows the saving and deadline.
- A promised link sent after the call follows the same rules. If the offer can't be given, the owner is emailed both prices instead.
- While an offer applies, Get Quote leaves out `bookingLink` and `smsText`, which are the full-price ones. Olivia speaks only `say`. **No change is needed in fonio.**
- Phone offers count under WhatsApp in the dashboard's results.

## Unchanged

Fares, minimums, tolls and airport charges, excluded dates, returns and their 5%, the payment step, the one offers table
(no database step), and no added map look-up: the offer is worked out from the one price already made.

## Where

`workers/addresses/src/price-offer.ts` (checks and issuing), `voice-offer.ts` (the phone), `promotional-offer-store.ts`
(`movePromotionalOffer`), `whatsapp-handlers.ts` (`offerWithQuotation`), `shared/whatsapp-quote-card.ts` and
`shared/voice-quote.ts` (words). Checks: `npm run test:safe -- scripts/check-quotation-offer.ts`, and the older two offer checks.
