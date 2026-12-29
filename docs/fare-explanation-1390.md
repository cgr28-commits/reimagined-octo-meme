# The fare explanation in WhatsApp, email and Olivia (issue #1390)

Owner instruction, 29 Dec 2026. Uses the helpers that went live with #1392 (`docs/quote-clarity-1390.md`).
**Status: draft. Nothing is merged, deployed, switched on or sent. Every switch is off by default.**

## 1. Decision needed before switching on

The recorded choice is to show the meter estimate whichever is higher. With real calculator runs, our fixed fare is
**above** the legal maximum meter fare on most short journeys, and holiday fares widen the gap.

Made-up addresses to Belfast International, Saloon, one way. Code default prices, not the live dashboard's.
Holiday rows use the owner's rule of 18 Dec (double on the four dates).

| From | When | Fixed fare | Meter estimate |
| --- | --- | --- | --- |
| Lisburn | Weekday 9:30am | £46 | £30–£38 |
| Belfast | Weekday 9:30am | £47 | £32–£39 |
| Bangor | Weekday 9:30am | £65 | £55–£63 |
| Newry | Weekday 9:30am | £87 | £84–£91 |
| Lisburn | Christmas Eve 10am (ordinary rate until 2pm) | £92 | £30–£38 |
| Lisburn | Christmas Day 10am | £92 | £59–£76 |
| Belfast | New Year's Day 10am | £94 | £61–£78 |
| Newry | New Year's Day 10am | £174 | £163–£180 |

A first quotation on a festive date goes to every such customer, not only to those who object. The owner panel
therefore has a second choice: **Leave the meter figure out when your fare is higher.** Default: shown (the recorded
choice). When ticked, those customers get the fixed price and the four points, and nothing is said about a meter.
The trade-off: customers then see the comparison only when it does not count against us.

## 2. What each channel does when its switch is on

| Channel | When | What |
| --- | --- | --- |
| WhatsApp | "Too expensive" (the existing 5% offer's trigger) | One message, Book now button: the four points, the existing offer sentence word for word, journey amounts of a return, the estimate |
| WhatsApp | "Any discount?", "cheaper elsewhere" where the assistant's rules answer | The same at the quotation's own price, no offer |
| WhatsApp | First quotation, Christmas Eve, Christmas Day, New Year's Eve, New Year's Day | Today's quotation unchanged, then one note with its own Book now button |
| "Quote saved" email | Those four dates, when the price is held | A section under the Book now button |
| Olivia | Those four dates | Added before the booking question |
| Olivia | Caller says it is dear | `priceObjectionSay` in the Get Quote reply. Needs the prompt line in section 5 |
| Owner Quick Quote | Those four dates, WhatsApp fully on | The same note in the copyable reply |

- **Once per quotation.** A second objection gets today's reply.
- **WhatsApp limit.** A message with a button holds 1,024 characters. If needed, only the bank-holiday illustration is dropped.
- **The four points:** 24/7 service, guaranteed collection once confirmed, driver details normally 24 hours before pickup, a fare that does not rise with traffic.
- **Across the border, Business Class, owner-typed prices:** no metered figure.
- **Not included:** the website's own quote page (the instruction names WhatsApp, email and Olivia, and #1388 is changing that card), owner-priced quotation emails, and replies to customers' emails (#1396).

## 3. Out-of-area pickups

"Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any
necessary travel to reach you." Said only when the drive-to-pickup charge really changed the fare: the calculator
prices the journey again without it and compares. The quotation keeps yes or no, never the amount, miles or base.
Never said for a Smart Journey price, a fixed corridor fare, a one-way airport collection, or when both ends are out
of area. No message says a driver is coming from Belfast, because nothing at quotation time establishes that.
The comparison uses the passenger's own road distance only.

## 4. Follow-up audit (report only, nothing changed)

| Follow-up | Timing | Consent and limits | State |
| --- | --- | --- | --- |
| WhatsApp quotation reminder | 60 minutes after the customer's last message, once per quotation | 24-hour window; stopped by opt-out, payment, expiry, a newer quotation, an owner pause or a new message | Live |
| "Your transfer quote is waiting" email | About an hour after contact details are added, once per quote | Marketing consent and unsubscribe link; skipped if booked, paying or under 3 hours away | Live |
| Saved-quote reminder emails, first and final | 24 hours and day 5 | n/a | Off in code. The email promises no follow-ups |
| Dropped-call WhatsApp | A minute after the call | One per number in 24 hours; paid template | Live. Not a quotation follow-up |
| "Your booking isn't finished yet" email | About 10 minutes after an unpaid checkout | Once per checkout | Existing. Not a quotation follow-up |

**There is no second quotation follow-up on any channel, so there is no final one to replace.** The one that fits is
the single WhatsApp reminder: the explanation could replace its "What's included" list with no extra message and no
consent change. Recommendation: not yet. Those customers have not raised price, and on short journeys the figure
counts against us. See how the objection reply performs first. A new third message is not recommended: it would fall
outside the 24-hour window (paid template) or need marketing consent.

## 5. Olivia: proposed prompt line (not live, do not paste before go-live)

Under "Quotation — step 3: Get Quote", after "ok is true":

> - If the caller says the price is too high, too dear or cheaper elsewhere: if Get Quote returned priceObjectionSay, speak it word for word, once, then offer the booking link. If it isn't there, say "I understand. It's a fixed price for the whole car, and it won't go up because of traffic." Never offer a discount, never name another company, and never work out or guess any other figure.

`docs/fonio-receptionist-prompt.md` matches the live assistant, so it is unchanged here. The festive answer adds
about 100 words, some 40 seconds of speech, and calls are charged.

## 6. Previews

Built by `scripts/build-fare-explanation-preview.tsx` from the real channel code with made-up customers. Chrome only:
not checked in Safari, on a real iPhone, or in WhatsApp itself.

| "Too expensive", return from Newry | Fare above the estimate | The same, figure left out |
| --- | --- | --- |
| ![1](fare-explanation-1390/1-objection-out-of-area-return-phone-390.png) | ![2](fare-explanation-1390/2-objection-fare-above-estimate-phone-390.png) | ![3](fare-explanation-1390/3-objection-estimate-left-out-phone-390.png) |

| New Year's Day | Christmas Eve morning | Across the border |
| --- | --- | --- |
| ![4](fare-explanation-1390/4-new-years-day-quotation-phone-390.png) | ![5](fare-explanation-1390/5-christmas-eve-morning-quotation-phone-390.png) | ![6](fare-explanation-1390/6-cross-border-quotation-phone-390.png) |

| Olivia | "Quote saved" email | Owner switches |
| --- | --- | --- |
| ![7](fare-explanation-1390/7-olivia-phone-390.png) | ![8](fare-explanation-1390/8-quote-saved-email-phone-390.png) | ![9](fare-explanation-1390/9-owner-switches-phone-390.png) |

## 7. How it is built

| File | Role |
| --- | --- |
| `shared/fare-explanation.ts` | Stored quotation to explanation, and each channel's wording |
| `shared/fare-explanation-settings.ts`, `workers/addresses/src/fare-explanation.ts` | Switches, change record, figures kept with a quotation |
| `src/components/OwnerFareExplanation.tsx` | WhatsApp Message Centre, Fare explanation |
| `workers/addresses/src/quote-handlers.ts` | One internal yes/no signal: is the drive in the fare. No price changes and nothing in the public reply |
| `scripts/check-fare-explanation.ts` | 20 groups through the real handlers |

While any switch is on, a calculator-priced Quick Quote keeps an internal `fareParts` record. It is never sent to the
browser. Settings that cannot be read count as off.

## 8. Risks

- **"Guaranteed".** The Terms still allow us to cancel a confirmed booking with a full refund, and exclude liability for delays outside our control. The wording is the owner's; the two should be read together before go-live.
- The tariff is statutory and can change. Checked 29 Dec 2026; check again before go-live and each January.
- Merging starts the Worker deployment and the website publish. With the switches off, messages do not change.
- WhatsApp's and the mail apps' own rendering has not been seen.
