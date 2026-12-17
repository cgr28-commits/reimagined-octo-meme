# Smart Quote: pricing decisions for the owner

Investigated 17 Dec 2026, separately from the Stage 2 code. The owner decided all five the same day:

| | Owner's decision | Done |
|---|---|---|
| 1. City Hall | Normal price for collections on 22 Dec 2026 only | **Live.** One 0% rule added in the dashboard. Checked before and after |
| 2. After midnight | Until 03:00, for selected late concerts only | **Live.** He chose seven nights: Garth Brooks 21, 22 and 23 May, Harry Styles 18, 20 and 21 August, Foo Fighters 18 September 2027. Four dashboard rules, checked before and after |
| 3. Drive charge | Keep the website as it is, and count how often it can't be measured | Separate draft, off by default: #1217 |
| 4. Golf | Genuine returns keep the discount; packages are his own price | Already how it works. The card now says so |
| 5. Protected file | Agreed | Recorded beside the fingerprint |

Decisions 1 and 2 changed live settings (the list of event rules only). This repository is public, so there are no live fares here; he has the figures privately.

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

**Setting one up safely** (tested). Start the rule at 00:00 on the concert's own date, end it at 03:00 the next day, and use
the event's own percentage. Three traps:
- **Hours after midnight only:** the rule also charges places with the venue in their name, such as a hotel beside it.
- **Consecutive nights:** a rule for the first night alone takes over the second as well, which then loses its rate after
  03:00. Cover every night, either with a rule each or one rule from the first midnight to 03:00 after the last.
- **After the concert's day ends, its listing expires.** A price worked out after midnight that night then falls back to
  matching words in the address. A rule named "Croke Park" would charge the Croke Park Hotel. The live rules say
  **"Croke Park Stadium"** (an alternate name on the same listing) and "Boucher Road Playing Fields", which no hotel address
  contains. The cost: some prices worked out that late show the normal rate. Nobody is overcharged.

**What was checked for the seven nights.** Every minute of every affected day, for the venues, nearby hotels, shops and
streets, airports and drop-offs, with the listing present and expired: 5.8 million comparisons, no unintended increase. Then on
the live website before and after: only collections from the two venues between midnight and 03:00 changed. 03:01, the
hotel, a shop on Boucher Road, Dublin Airport and trips to the venue did not. The rates on the nights themselves did not.
Any collection from the venue itself in those hours pays the rate, whatever the trip is for.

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
