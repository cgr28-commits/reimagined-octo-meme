# Quotation clarity: return journey amounts and the meter estimate (issue #1390)

Owner request, 29 Dec 2026, with the refinement (15:12), the acceptance example (15:23) and the technical
clarification (16:12) posted on the issue. **Status: draft, preview only.** The code in this pull request is read-only
helpers, tests and previews. Nothing is connected to a live quotation, message, email or call, so merging it
changes nothing a customer or Colin sees. Each channel is a separate step that needs his approval.

No price, percentage, eligibility rule, fee, availability rule, approval rule, checkout step, message template,
SEO element or home page element is changed.

## 1. What is here

| File | What it does |
| --- | --- |
| `shared/return-leg-breakdown.ts` | The outbound and return amounts of a return quotation after the existing discount, in whole pennies, adding up to the amount already quoted. Refuses when it cannot be done truthfully. |
| `shared/ni-taxi-meter.ts` | The Northern Ireland maximum-meter tariff, which rate applies at any local date and time, and an estimate for a journey with a lower and a higher scenario. |
| `shared/quote-value-message.ts` | The wording: reassurance first, then the fixed price (with the two journey amounts), then the labelled estimate, then the benefits that apply. WhatsApp, email and phone forms. |
| `shared/quote-clarity.ts` | One function that turns what a quotation already knows into the three things above, so every channel states the same figures. |
| `src/components/QuoteClarity.tsx` | The rows and panels for the website and the owner tools. Not mounted on any page. |
| `scripts/check-return-leg-breakdown.ts`, `check-ni-taxi-meter.ts`, `check-quote-value-message.ts`, `check-quote-clarity-render.ts` | The tests (section 8). |
| `scripts/build-quote-clarity-preview.tsx`, `scripts/lib/quote-clarity-scenarios.ts` | Build the preview pictures below from the real components with fictional data. |

`workers/addresses/shared/` holds the usual synced copies of the four shared files.

## 2. Inventory: every existing quote path

"Journey amounts" means a reliable amount for the outbound journey and for the return journey.

| Path | What a return shows today | Where the price comes from | Journey amounts available? | What showing them would need |
| --- | --- | --- | --- | --- |
| **Website quote results and price details** (`QuoteCard.tsx`, `QuoteFareTrust.tsx`) | "Return journey fare" (both journeys, before discount), "Return Booking Discount", airport charge for each journey, total saving, "Amount payable" | Worker `/quote/calculate` | **Yes.** The reply carries `outboundOneWayBeforeAccessGbp`, `returnOneWayBeforeAccessGbp`, `outboundFixedGbp` and `returnFixedGbp`. The quote card keeps the first two and drops the fixed-cost pair. | Keep the two fixed-cost figures in the card's `serverFareParts`, mount `ReturnJourneyAmounts` under the breakdown |
| **Checkout price breakdown** (`FinalPayableBreakdown`) | The same rows | The same | **Yes**, the same data | The same |
| **Quick Quote, calculator price** (owner tool). The WhatsApp assistant's quotations and Olivia's quotations are Quick Quotes too: all three call `createPricedQuickQuote` | "£X fixed return fare" in the reply or picture; the total on the booking page | The same calculator, through `priceWithMainQuoteTool` | **At pricing time only.** The record stores `quotedAmount`, `calculatedAmount` and the discount fields, not the figures for each journey | Store a small snapshot of the four figures on the record when it is priced (a new optional field) |
| **Quick Quote, owner-typed fare** (`pricingSource: "owner-manual"`) | The total | Colin types it | **No.** A total and nothing else | Total only, or optional owner-typed journey amounts with validation (section 5) |
| **"Send a price"** (`/owner/price`, website requests) | The total with a payment link | Colin types it | **No** | The same |
| **Personal Quote, fixed agreed amount** | The agreed amount, and "You save" against the standard fare when given | Colin | **No** | The same |
| **Personal Quote, live discount** | Priced again by the quote tool on the customer's page, then Colin's discount | Calculator | **Yes** on that page, as on the website. Colin's discount is shared between the journeys like the return discount | As the website |
| **Saved quote** ("Save my quote" email and page) | The total, and the held-price link | Snapshot: `totalAmount`, `returnSavingGbp`, `airportChargesGbp`. The fields `outboundAmount` and `returnAmount` exist, but nothing writes them | **No** | Keep the calculator's figures with the saved quote, or read them from its held Quick Quote once that stores them |
| **Address-to-address personalised quotation** | The quoted price and how long it is valid | Colin | **No** | Total only |
| **Business Class and Golf quotations** | Colin's prices | Colin | **No** (owner prices). Business Class is also outside the meter comparison | Total only |
| **Concerts & Events quotations; Down Royal instant price** | Each journey's own fare, then the return discount on the pair (`returnPairDiscountGbp`, `EventInstantPrice.tsx`) | Calculator, with Colin's control on quotations | **Yes**, before discount | The same helper would give the amounts after discount |
| **WhatsApp price objection** (`whatsapp-quote-bot.ts`) | "Too expensive", first time: the one-time 5% book-now offer. Any other objection: a value reply written by the assistant, with a fixed fallback | n/a | n/a | Decision 7 in section 7. Not changed here |
| **Olivia** (`voice-quote.ts`) | "The fixed price is X pounds for the return journey…" No handling of a price objection exists today | Quick Quote | As Quick Quote | A new spoken line and a prompt change in Fonio, with Colin's approval and no chargeable test calls |
| **Return offer after a one-way booking** | One journey | Calculator | Not a return quotation | Nothing |
| **Owner Dashboard job amounts** (`owner-dashboard-ops.ts`) | Colin only. Uses a stored split when there is one, otherwise halves the fare | Booking record | Internal only | Not changed. Noted because it halves, which is exactly what a customer must not be shown |

Existing meter logic: **none**. The words "no meter" appear in marketing copy only.

## 3. How the two journey amounts are worked out

From the calculator's own figures for each journey, never from half of the total:

1. Each journey's vehicle fare before discount is its `…OneWayBeforeAccessGbp` less its fixed costs. This already
   includes that journey's time-of-day pricing and any Estate supplement.
2. The total already quoted, less every fee that is never discounted, is what is left of the two vehicle fares
   after the discount and the whole-pound rounding. That amount is shared between the journeys in proportion to
   their vehicle fares, in whole pennies. An odd penny goes to the journey with the larger remainder, and to the
   outbound journey when they are equal.
3. Each journey then gets its own tolls, parking, airport access and (if bought) Meet & Greet back at full value.

The two amounts always add up to the amount payable, to the penny. The saving stated is the saving the
quotation already shows.

Example (fictional): £38 out and £42 back before discount, 5% return discount £4, £3 terminal access each way,
amount payable £82. Outbound £39.10, return £42.90.

**Nothing is shown** when the figures for each journey are missing (an owner-typed price, an older record), when
one is not a usable amount, or when they do not explain the quoted total to within the whole-pound rounding
(a Business Class minimum, a special price, a total Colin changed by hand). The quotation then says
"£X for both journeys".

Checked against the real calculator: 270 return journeys across the three airports, Saloon and Estate,
weekday and Saturday-night returns, with and without access charges and cross-border tolls. Every one adds up
to the amount the website would charge, and the saving equals the one the existing breakdown shows.

## 4. The meter estimate

**What it is.** The maximum a Class A or Class B taxi may show on its taximeter for the same journey, from the
published tariff. It is not our fare (Class C: agreed before travel), not a competitor's price and not a
promise. The fixed fare is never described as cheaper.

**Reference** (checked 29 Dec 2026; to be checked again before any activation and each January):

- The Taxis (Taximeters, Devices and Maximum Fares) Regulations (Northern Ireland) 2015, S.R. 2015/394:
  regulation 13 (maximum fare), regulation 14 (extra charges), regulation 10 (exemptions) and the Schedule.
  Part 1 of the Schedule as substituted by S.R. 2023/185 from 5 Dec 2023. legislation.gov.uk reports no
  outstanding changes. <https://www.legislation.gov.uk/nisr/2015/394/schedule/1>
- nidirect "Taxi fares": <https://www.nidirect.gov.uk/articles/taxi-fares>
- The fare card PDF named in the issue could not be opened by this session (the site refuses automated
  readers). Its first-mile and extra-mile figures are on the nidirect page and follow from the Schedule; both
  are tested.

| Rate | Applies | Initial fare | Covers | Then 20p for each |
| --- | --- | --- | --- | --- |
| 1 | Monday to Friday, 06:00 to 20:00 | £3.20 | 791.9 yards or 3 min 13 s | 189 yards or 46 s |
| 2 | Monday to Thursday, 20:00 to 06:00 | £4.00 | 800.5 yards or 3 min 14 s | 173.3 yards or 42 s |
| 3 | Friday 20:00 to Monday 06:00, and specified days | £5.00 | 810 yards or 3 min 16 s | 173.3 yards or 42 s |
| 4 | 24 Dec 14:00 to 27 Dec 06:00; 31 Dec 20:00 to 1 Jan 24:00 | £5.80 | 822.1 yards or 2 min 58 s | 97.1 yards or 21 s |

"Or part thereof" in every case. The card's "first mile" (£4.40, £5.20, £6.20, £7.80) and "each extra mile"
figures follow from these. A very short journey costs the initial fare, not the first-mile figure.

**Rules built in**

- **Which rate.** From each journey's own pickup date and time in UK local time, including clock changes. A
  period includes its first minute and excludes its last: 06:00 is the day rate, 20:00 the night rate.
- **Rate 4 only inside its published hours.** Christmas Eve before 2pm and New Year's Eve before 8pm use the
  ordinary rate for that moment.
- **Specified days** (Rate 3 from 8pm the day before to 6am the day after): St Patrick's Day, Good Friday,
  Easter Monday, May Day, the Spring Bank Holiday, 12 July and the Summer Bank Holiday.
- **Other bank holidays** (New Year's Day's own following morning; substitute days such as Monday 28 Dec 2026)
  are covered by the Schedule only as days "designated by Royal Proclamation". Whether a given substitute day
  counts is **not verified**, so the estimate covers both the ordinary rate and Rate 3 and never assumes the
  higher one.
- **A journey that reaches a change of rate** (for example 7.40pm on a Thursday) covers both rates: the lower
  scenario at the lower rate, the higher at the higher. The Regulations as read do not say which rate a
  taximeter uses when the change comes mid-journey, and this needs no assumption about it.
- **Airport collections** can start up to our 60-minute waiting allowance after the landing time, so that hour
  is included when deciding which rates the journey could fall under.
- **Lower and higher scenario.** No stationary time, and 15 minutes of it (configurable; the owner's example
  uses 30). Stationary time and distance feed one counter, so time is not counted twice.
- **Like-for-like charges.** The tolls and airport charges in our quoted fare for that journey are added to
  both ends of the estimate (a metered taxi may add them at cost, regulation 14(2)(b)), and the meter's £1
  charge for each passenger after the fourth (regulation 14(2)(a)). Meet & Greet is not added.
- **Distance** is the passenger's journey by road from the existing quote, never empty running.
- **Rounding.** Both ends are rounded *down* to whole pounds, so the estimate is never overstated.

**When no figure is given**

| Case | Why |
| --- | --- |
| No route distance, no driving time, or no date and time | Nothing reliable to work from |
| Request-only journeys | No price is shown at all until Colin approves a quotation |
| Business Class | Executive services are exempt from the meter, so there is nothing like-for-like |
| A journey that starts in the Republic of Ireland | Its taxis have their own tariff, in euro. Not estimated |
| A journey from Northern Ireland into the Republic | Neither the NI tariff's application across the border nor like-for-like tolls can be established (clarification, 29 Dec) |
| A place that cannot safely be put in Northern Ireland or the Republic | No guess is made |
| More than 8 passengers | Outside a taxi's capacity |

The per-journey amounts and the reassurance never depend on the estimate: they are sent whether or not a
figure can be given.

**Cross-border journeys have no figure by default.** A labelled illustration exists in the code for a journey
that starts in Northern Ireland ("For illustration only: if the Northern Ireland maximum meter tariff applied to
the whole journey…", with the limit stated in the same paragraph: not confirmed to apply across the border, so
not a competing fare). It is switched off and is not in the previews; it would only be used by Colin's explicit
choice (decision 5).

**The 98-mile fixture from the issue is a regression test.** By the Schedule's increments a synthetic 98 miles
at Rate 4 is exactly £359.40 for the distance (£5.80 + 20p × 1,768), the figure given in the clarification.
Thirty minutes stationary adds 86 increments, £17.20: £376.60. Inside Northern Ireland that is shown as
"around £359–£376". The card-based approximation in the issue (£357.00) is within £3 of the statutory figure.
The example's £4 toll is its own fictional input, not a verified toll; where it is used (the switched-off
illustration) it is the charge already in the quoted fare, added once.

## 5. The value message

Order, in every channel: **reassurance, the fixed price, the estimate (when one can be supported), what the
fare covers and the benefits that apply.**

> Book with confidence. Once your booking is confirmed, your driver is arranged for your agreed pickup, day or
> night. We normally send your driver's contact details 24 hours before pickup, and your agreed fare stays fixed
> regardless of traffic.

- Inside 24 hours of pickup the middle sentence becomes "We send your driver's contact details as soon as your
  driver is assigned".
- The benefits come from `shared/quote-benefits.ts`, the one source every channel already uses: terminal
  access, Dublin parking and tolls, flight monitoring and waiting only where they apply to this journey, and
  free cancellation only while the 24-hour window is open. "Live driver updates – on the way & arrived" is the
  line the WhatsApp quotation already carries. No Wi-Fi or charging claim, no claim about every vehicle.
- No discount, no deadline and no "book now" pressure is added by this message.
- **When it is used:** as the reply to a customer who says the price is expensive; and with the first quotation
  when a journey date is Christmas Eve, Christmas Day, New Year's Eve or New Year's Day (no extra follow-up
  message is created). It uses whatever permission the existing quotation already needs.
- **When the fixed fare is above the top of the estimate** the estimate is left out by default (decision 3). The
  fixed fare is shown either way.
- **An owner-typed return price** shows "£X for both journeys". Journey amounts Colin chooses to type are shown
  only when both are real amounts that add up to the price exactly; otherwise he sees why not and the customer
  still sees only the total.

## 6. Previews (fictional data)

Built by `npx tsx scripts/build-quote-clarity-preview.tsx --screenshots docs/quote-clarity-1390` from the real
components and the site's own stylesheet. The site's web fonts are not loaded in these standalone pages, so the
typeface is the computer's own. Chrome only: not checked in Safari or on a real iPhone. The rows have not been
seen inside the live quote card; that is part of connecting them.

**Website price details.** Everything above "Your two journeys" is today's breakdown, unchanged.

| Phone | Tablet | Desktop |
| --- | --- | --- |
| ![Phone](quote-clarity-1390/1-return-journey-amounts-phone-390.png) | ![Tablet](quote-clarity-1390/1-return-journey-amounts-tablet-820.png) | ![Desktop](quote-clarity-1390/1-return-journey-amounts-desktop-1440.png) |

**Owner tools: what the customer will see.**

| Phone | Tablet | Desktop |
| --- | --- | --- |
| ![Phone](quote-clarity-1390/2-owner-tools-phone-390.png) | ![Tablet](quote-clarity-1390/2-owner-tools-tablet-820.png) | ![Desktop](quote-clarity-1390/2-owner-tools-desktop-1440.png) |

**The value message** (sample wording in mocks; nothing is sent).

| WhatsApp, price objection | WhatsApp, estimate left out | WhatsApp, cross-border: no figure | WhatsApp, with the first quotation |
| --- | --- | --- | --- |
| ![1](quote-clarity-1390/3-value-message-whatsapp-price-objection-phone-390.png) | ![2](quote-clarity-1390/3-value-message-whatsapp-estimate-left-out-phone-390.png) | ![3](quote-clarity-1390/3-value-message-whatsapp-cross-border-no-figure-phone-390.png) | ![4](quote-clarity-1390/3-value-message-whatsapp-with-the-first-quotation-phone-390.png) |

| Website quote on a festive date | Email quotation | Phone, price objection | Phone, with the first quotation |
| --- | --- | --- | --- |
| ![5](quote-clarity-1390/3-value-message-website-quote-on-a-festive-date-phone-390.png) | ![6](quote-clarity-1390/3-value-message-email-quotation-phone-390.png) | ![7](quote-clarity-1390/3-value-message-phone-price-objection-phone-390.png) | ![8](quote-clarity-1390/3-value-message-phone-with-the-first-quotation-phone-390.png) |

All eight on one page: [desktop](quote-clarity-1390/3-value-message-desktop-1440.png).

## 7. Decisions for Colin

1. **The two journey rows.** Approve the look and the wording "Your two journeys · after your 5% return
   discount"? Amounts are shown to the penny (£39.10 and £42.90 for an £82 total), because that is what adds up.
2. **Driver details wording.** The reassurance says "We normally send your driver's contact details 24 hours
   before pickup" (your wording). The system today sends driver details when the assigned driver accepts the
   job, and the existing emails say "closer to the pickup time". Keep your wording, or use the existing one?
3. **When our fixed fare is above the estimate.** Default: leave the estimate out and send the rest. The other
   choice is to state it anyway. Either way nothing says we are cheaper.
4. **Delay allowance.** 0 to 15 minutes by default. Your example used 0 to 30. One figure for every journey,
   or a longer one for long journeys?
5. **Cross-border journeys.** No figure, as the clarification on the issue asks. Your Belfast to Dublin
   example would therefore go out with the reassurance and the fixed price only. The labelled illustration can
   be switched on if you want it; it is built and tested, but off.
6. **The bank-holiday rate as a baseline.** The estimate uses the rate that really applies at the journey time.
   A second line can add "at the weekend and bank-holiday rate (Rate 3) the same estimate would be £X; that rate
   does not apply at your journey times". Off by default. Do you want it?
7. **Price objections on WhatsApp.** Today the first "too expensive" gets the one-time 5% book-now offer. This
   message offers no discount. Options: (a) keep the offer as it is and add this message's reassurance to it;
   (b) send this message first and keep the 5% offer for a second objection; (c) this message only. The 5% rule
   is not touched by this pull request.
8. **Length.** The WhatsApp reply runs to 900 to 1,600 characters. The benefits list is already in the
   quotation above it; leaving it out of the objection reply would shorten it by about a third.
9. **Owner-typed prices.** Total only (default), or optional boxes to type each journey's amount?
10. **Substitute bank holidays.** Leave them as "both rates covered", or ask the Department for Infrastructure
    how taximeters treat them?
11. **Which channel first**, if you approve the previews.

## 8. What connecting each channel needs (each a separate approval)

| Step | Code | Settings, templates and deployments |
| --- | --- | --- |
| Website price details rows | Two extra figures kept in the quote card, `ReturnJourneyAmounts` mounted under the breakdown, behind a switch that starts off. Overlaps open drafts #1301 and #1319, which edit the same two files | Website build only. Full browser suite on phone, tablet, desktop and Safari's engine |
| Quick Quote, WhatsApp quotation, Olivia | A snapshot of the four figures stored on the Quick Quote when it is priced | Worker deployment. No Meta template: replies in the customer's own conversation are free-form. The quotation's text is limited to 1,024 characters, so a festive-date comparison would go as one text bubble directly under the quotation in the same reply. Olivia needs a prompt change pasted into Fonio by Colin; no chargeable test calls |
| Price-objection reply | The assistant is given the finished wording; it never works out a figure | Worker deployment. Decision 7 first |
| Quotation and saved-quote emails | A section in the existing branded template | Colin's approval of the rendered email. No new sender, no new template type |
| Owner-typed journey amounts | Two optional boxes in Quick Quote and "Send a price", stored with the quote | Worker and website |

**Automatic deployment to flag:** merging any change under `shared/` starts the "Deploy Worker" workflow (its
path filter covers `shared/**`). The new modules are not imported by the Worker, so the deployed code would not
change in behaviour, but a deployment would still run. Merging also starts the usual GitHub Pages build.

## 9. Tests

All four run behind the test safety guard, with fictional customers and no outside call.

- `check-return-leg-breakdown.ts`: equal and different journeys, tolls and access kept in full, odd-penny
  allocation, no discount, an extra owner discount, Meet & Greet on one journey, missing and inconsistent
  figures, pence-preserved totals, owner-typed amounts, and 270 journeys through the real calculator.
- `check-ni-taxi-meter.ts`: the tariff against the Schedule, the fare card's figures, short journeys, waiting
  time without double counting, a higher rate never cheaper, every boundary of the ordinary week, Rate 4's
  hours, named and unverified special days, rate changes mid-journey, journeys after midnight, airport
  collections, both clock changes, every "no figure" case, cross-border (no figure by default), the Rate 3
  illustration, mixed-date returns, rounding, the 98-mile fixture (£359.40) and the owner's example.
- `check-quote-value-message.ts`: order in every channel, each price wording, the estimate's wording, no
  "cheaper" and no unsupported promise, fixed fare above and below the estimate, request-only, Business Class,
  the four festive dates, a festive journey inside Northern Ireland, cross-border quotations with no figure, a
  return with one journey that cannot be estimated, benefits by journey, short notice, WhatsApp, email and
  phone forms, Northern Ireland or Republic, and that no live code uses the new modules.
- `check-quote-clarity-render.ts`: the components as rendered HTML, the scenarios' own consistency, and that
  no page mounts them.

## 10. Gaps and risks

- Nothing is connected, so there is no staging or live verification to report.
- The tariff is statutory and can change. `NI_TAXI_METER_REFERENCE` records the version and the date checked.
- Not established: how the NI meter applies to a journey that leaves Northern Ireland; which rate applies when
  the tariff changes mid-journey; how substitute bank holidays are treated. Cross-border journeys therefore get
  no figure, and the other two are covered by range.
- The airport charge added to both sides is the amount in our own quoted fare. What a metered taxi would
  actually pay at the airport is not verified separately; the wording says "the same £X … as your quote".
- The estimate uses the quote's road distance and normal driving time, not a taximeter's own measurement.
- The preview pictures use fictional fares chosen to show each case. Where a real fixed fare sits against the
  estimate depends on the journey, the date and the current dashboard pricing (decision 3).
- On main, `workers/addresses/shared/quote-confidence-inclusions.ts` differs from `shared/`. Not caused by this
  work and not touched here; the Worker build syncs the folder itself.
