# Meet & Greet charged on top of the standard quoted fare

Owner instruction, 25 Dec 2026:

> The £15 upgrade should be additional to the standard quoted fare at all three airports. Existing
> airport access, parking and toll charges must remain applicable. The Meet & Greet price must remain
> dashboard-configurable.

## What it replaces

PR #1247 (19 Dec 2026) recorded the rule at the time as "Meet & Greet replaces terminal access and is
never charged on top of it". With the owner switch **Always include Belfast airport access charges**
on (the live setting), the standard fare carries the Terminal Access charge, and choosing Meet & Greet
removes it. The button reads "+£15" and the amount to pay rises by £10 at Belfast International and
£11 at Belfast City. Dublin is already charged the new way.

## Two rules, one calculator

`quoteAirportAccessCharges` in `shared/meet-greet.ts` works every airport access amount out, for the
website, the Worker's payment handler, saved quotes and the owner's quote tools. It knows two rules
for a paid Meet & Greet pickup while the switch is on:

| Rule | A Meet & Greet pickup costs |
|---|---|
| `"replaces-terminal-access"` (19 Dec 2026) | the standard fare, less that pickup's Terminal Access charge, plus the dashboard Meet & Greet price |
| `"on-top"` (25 Dec 2026) | the standard fare plus the dashboard Meet & Greet price |

Both prices are read from the owner dashboard settings; no amount is written into either rule. With
the switch off, at Dublin, and for Business Class (Meet & Greet is part of its fare) the two rules
give the same amounts.

`MEET_GREET_PRICING_RULE` is the rule a price follows when none is named: what the website shows, and
what saved quotes and the owner's quote tools work out.

## Why two steps

The website totals the fare in the customer's browser, and the Worker works the amount out again
before taking payment and refuses a request whose amount differs. The website and the Worker are
published by two separate jobs that finish in either order, and a customer can have a page open
across a release. If the rule simply changed in both at once, a Meet & Greet payment at a Belfast
airport would be refused whenever the page and the Worker were on different sides of the change.

So the paying page says which rule its total follows. A page that totals "on-top" sends
`meetGreetPricing: "on-top-of-terminal-access-v1"` (`MEET_GREET_PRICING_ON_TOP`) with its payment
request; a page that sends nothing totalled the earlier way. The payment handler
(`workers/addresses/src/index.ts`) names the rule from that marker every time and works the amount
out by it. The marker selects a rule, never an amount: each page can only be charged the amount its
own rule gives, and a request for the other rule's amount is refused as any wrong amount is.

**Step 1 (this change): the Worker learns both rules.** `MEET_GREET_PRICING_RULE` stays
`"replaces-terminal-access"` and the website sends no marker, so every price is what it was. A
booking paid "on-top" is stored with both amounts on the visit (`expressFeeGbp` and
`meetGreetFeeGbp`), and confirmation emails, the owner alert and the dashboard show a line for each;
bookings made before have no terminal charge on a Meet & Greet visit and read as before.

**Step 2 (separate change, after step 1 is live): the website switches.** `MEET_GREET_PRICING_RULE`
becomes `"on-top"`, the website sends the marker, and the checkout shows the airport access charge
and Meet & Greet on their own lines. Because the Worker from step 1 already accepts both, step 2 can
go live, and be put back, in either order without a payment being refused.

Once step 2 has been live long enough for open pages to have gone, the earlier rule can be removed.

## Checks

`scripts/check-meet-greet-on-top.ts`: both rules against dashboard prices that are not the built-in
ones, the rule for new prices, 56 quote → payment → booking → email cases through the real handlers
(a page of each kind is charged what it shows and refused the other amount), stored-booking lines,
and the wiring.
