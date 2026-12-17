# Smart Quote: pricing decisions for the owner

Investigated 17 Dec 2026, separately from the Stage 2 code. **No rule, setting or fare was changed.** Each needs the
owner's own decision. This repository is public, so there are no live fares here; he has the figures privately.

Each option was priced on an offline copy of the real calculator. "Dashboard" options need no code or deployment.

## 1. Ordinary journeys from a listed event venue

**What happens.** A listed event adds its collection rate to every pickup from the venue's name, all day, whatever the trip
is for. Most venues are only visited for events, so it rarely matters. Belfast City Hall, Dublin Castle, Stormont Estate and
Merrion Square are also ordinary pickup points. The first case is City Hall on 22 Dec 2026.

| Option | Effect | Cost |
|---|---|---|
| A. Dashboard: special date rule at 0%, "from" that place, that date | Back to the normal rate. Checked: exactly the ordinary-day fare | None. Real event customers also pay the normal rate |
| B. A "no collection rate" tick on the event listing | Chosen when listing the event | Small pricing change |
| C. Apply the rate only near the event's finish | Most precise | Needs finish times, which no listing has today |

**Suggested:** A for City Hall before 22 Dec. B later if it keeps coming up.

## 2. Event collections after midnight

**What happens.** The rate covers 00:00 to 23:59 on the event date, or past midnight only when a listing has a finish time
earlier than its start. All 63 events listed on 16 Dec end at 23:59, so a 00:30 collection gets the normal rate.

| Option | Effect | Cost |
|---|---|---|
| A. Dashboard: special date rule "from" the venue until 03:00 next day | Checked: 00:30 and 02:59 get the event rate, 03:01 doesn't | One rule per late event |
| B. Add a finish time to the listing | Same, but also changes what customers see on the listing | Per event |
| C. Extend every listed event to 03:00 | All events at once | A pricing rule change. Also raises ordinary late pickups from venues in question 1 |

**Suggested:** A for the big late concerts only. C only after question 1 is settled.

## 3. Drive-to-pickup charge when the drive can't be measured

**What happens.** The website leaves the charge out so a booking is never blocked. The customer pays a little less; nobody is
told. How often it happens is not known: it is only written to the server log (`[positioning] no charge`).

| Option | Effect | Cost |
|---|---|---|
| A. Keep it | No lost bookings, occasional small undercharge | None |
| B. Keep it, and count it in the owner's daily report | Same, and the size of the problem is known | Small change, no fare change |
| C. Try once more, then leave it out | Fewer undercharges | Slightly slower quote when a map service is down |
| D. Refuse the quote | No undercharge | Loses bookings during an outage |

**Suggested:** A now, then B before considering C. The private card already refuses, whatever is chosen here.

## 4. Golf trips with several journeys

**What happens.** Each journey is priced alone. A hotel-to-course trip and its return the same day are two single fares, so
the 5% return discount a website customer would get on that pair is not given.

| Option | Effect | Cost |
|---|---|---|
| A. No discount | Full price for each journey | None |
| B. Treat exact out-and-back pairs as returns | 5% off those pairs only. On the six-journey example, about 3% off the trip | Change to the private card only; website unchanged |
| C. Owner decides per trip, typing his own price | Already possible | None |

**Suggested:** C, with a note on the card. Car and driver are committed all day on these trips, so an automatic discount
may not be wanted.

## 5. The protected panel file

Not a pricing question, but it needs his agreement. `OwnerBespokeRequestsPanel.tsx` is on the list of files whose exact
contents are pinned. Stage 2 adds two lines: an import and one element that shows nothing while the feature is off. The
guard itself is unchanged; only that file's fingerprint was updated.

| Option | Effect |
|---|---|
| A. Agree the new fingerprint | Card appears inside the enquiry |
| B. Leave the file alone | Events, Business Class and golf would need a separate screen |

**Suggested:** A.
