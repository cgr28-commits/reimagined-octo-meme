# Irish meter illustration for Belfast ⇄ Dublin (issue #1427)

Owner request, 30 Dec 2026. **Draft. Off by default. Nothing is merged, deployed, switched on or sent.**

## What it is

The Republic of Ireland's maximum taxi meter rates applied to the passenger's whole Belfast and Dublin route, shown
with our fixed fare, in euro only. The Northern Ireland meter is the large figure and this is the smaller one under it (owner, 30 Dec 2026). With the Northern Ireland one off or left out, it takes that place. Pounds are worked out only for "If lower" and are not shown. It is an illustration: not a legal tariff for a journey across the
border (the Order covers journeys "in the State"), not another firm's quotation, and not a statement about licensing.

It appears only where the existing comparison may: the same channels, switches, dates and eligibility, and the same
check that a journey is Belfast to Dublin or back, city or airport. No new message or route.

## The setting

WhatsApp Message Centre → Fare explanation → **Belfast ⇄ Dublin: Irish meter illustration**.

| Choice | Effect |
| --- | --- |
| Off (default) | Every channel is exactly as before |
| If lower (recommended) | Shown only when the whole fixed fare is below the lowest pound figure. No usable exchange rate: not shown |
| Always | Shown either way. Needs no exchange rate |

It and the Northern Ireland illustration do not affect each other. A dashboard page opened before the choice existed
leaves it as saved.

## The tariff (checked 30 Dec 2026)

S.I. No. 479 of 2024, in force since 1 Dec 2024. Each unit is 20c. Changeover speed 21.2 km/h.

| | Standard | Premium | Special |
| --- | --- | --- | --- |
| Initial charge (500 m or 84.9 s) | €4.40 | €5.40 | €5.40 |
| Tariff A unit | 151.5 m or 25.7 s, 96 units | 110.5 m or 18.8 s, 132 units | none |
| Tariff B unit | 116.3 m or 19.7 s | 90.9 m or 15.4 s | 90.9 m or 15.4 s throughout |
| When | 8am to 8pm, Monday to Saturday | nights, Sundays, public holidays | midnight to 4am Saturday and Sunday; 24 Dec 8pm to 26 Dec 8am; 31 Dec 8pm to 1 Jan 8am |

Sources: [the Order](https://www.irishstatutebook.ie/eli/2024/si/479/made/en/print),
[NTA technical guidelines](https://www.nationaltransport.ie/wp-content/uploads/2026/11/New-National-Maximum-Taxi-Fare-2024-Technical-Guidelines-Applicable-from-01-December-2024-Updated.pdf),
[Transport for Ireland](https://www.transportforireland.ie/fares/taxi-fares/).

- **Lower end:** distance only, at the lowest rate the journey could fall under. **Higher end:** the highest rate, with 30
  minutes standing still. Moving time is never counted as well as distance. Both ends are rounded down.
- **Each unit is charged as it starts.** The Order gives the running totals that way (€4.40 to €4.60) but has no "or part
  thereof" wording, so this is our reading. The most it can matter is 20c a journey.
- **Left out, and said to be:** booking fee, further passengers, tolls, airport charges.
- **No figure** without a date, time and measured route; when distance and driving time contradict each other; or outside
  the NTA calendar held here (1 Dec 2026 to 3 Jan 2028).

**Yearly review, each December, and whenever the NTA announces new maximum fares:** check the Order, then update
`IRISH_METER_RATES` and `IRISH_METER_CALENDAR` in `shared/irish-taxi-meter.ts` and the tables in the check. A new
Order before the calendar ends is not noticed automatically: switch the setting off until the rates are updated.

## The exchange rate

The [ECB's euro reference rate](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html),
from its free daily feed. The hourly job asks at most eight times a day, only while the setting is on. No quotation waits
for it. A rate more than seven days old, or not believable, is not used. The ECB publishes these rates for information only.

## WhatsApp's 1,024 characters

With both illustrations on, the limits of the two are said once under them, and the picture shows the Northern Ireland
figure. If that doesn't fit with the addresses whole, both are given in fewer words. If that doesn't fit either (the longest, such as
Dublin Airport returns), the message is the one sent today, with the Northern Ireland figure only. It is never shortened and never becomes two messages because of the Irish figure.

## Checks

`npm run test:safe -- scripts/check-irish-meter-comparison.ts`, plus the browser checks for the website box, the email and the
owner panel.
