Return-date test on isolated staging, 2026-12-15 (month ends 2026-12-31 and 2027-01-31).

PR #1198: 111 of 111 checks passed. Live code: 10 of 10 known faults reproduced.

| Case | Check on PR #1198 | Result | Detail |
| --- | --- | --- | --- |
| C | starting point for STGRET-C-LIVE: no index, return leg filed on 2026-12-19, booking return 2026-12-21 | pass | index null, leg on 2026-12-19 |
| C | starting point for STGRET-C-FIX: no index, return leg filed on 2026-12-23, booking return 2026-12-24 | pass | index null, leg on 2026-12-23 |
| C | calendar view answers and lists the booking once | pass | HTTP 200, listed 1 |
| C | calendar view finds the return leg (filed on the old date) | pass | return leg found |
| C | rebuilt index lists both legs | pass | index now lists: outbound, return |
| A1 | starting point for STGRET-A1-LIVE | pass | booking 2026-12-27 / return 2026-12-31; return leg on 2026-12-31 |
| A2 | starting point for STGRET-A2-LIVE | pass | booking 2027-01-27 / return 2027-01-31; return leg on 2027-01-31 |
| B | starting point for STGRET-B-LIVE | pass | booking 2026-12-10 / return 2026-12-30; return leg on 2026-12-30 |
| D | starting point for STGRET-D-LIVE | pass | booking 2027-01-14 / return 2027-01-18; return leg on 2027-01-16 |
| A1 | starting point for STGRET-A1-FIX | pass | booking 2026-12-27 / return 2026-12-31; return leg on 2026-12-31 |
| A2 | starting point for STGRET-A2-FIX | pass | booking 2027-01-27 / return 2027-01-31; return leg on 2027-01-31 |
| B | starting point for STGRET-B-FIX | pass | booking 2026-12-10 / return 2026-12-30; return leg on 2026-12-30 |
| D | starting point for STGRET-D-FIX | pass | booking 2027-01-14 / return 2027-01-18; return leg on 2027-01-16 |
| A1 | STGRET-A1-LIVE: the change was accepted | pass | HTTP 200 |
| A2 | STGRET-A2-LIVE: the change was accepted | pass | HTTP 200 |
| B | STGRET-B-LIVE: the change was accepted | pass | HTTP 200 |
| D | STGRET-D-LIVE: the change was accepted | pass | HTTP 200 |
| A1 | STGRET-A1-FIX: the change was accepted | pass | HTTP 200 |
| A2 | STGRET-A2-FIX: the change was accepted | pass | HTTP 200 |
| B | STGRET-B-FIX: the change was accepted | pass | HTTP 200 |
| D | STGRET-D-FIX: the change was accepted | pass | HTTP 200 |
| C | after that, booking history still shows both legs | pass | HTTP 200; return leg found |
| C | STGRET-C-LIVE: booking record unchanged (the calendar view only reads) | pass |  |
| C | STGRET-C-FIX: booking record unchanged (the calendar view only reads) | pass |  |
| A1 | old date 2026-12-31 no longer lists the return leg (stored day list) | pass | listed 0 time(s) |
| A1 | new date 2027-01-04 lists the return leg exactly once (stored day list) | pass | listed 1 time(s) |
| A1 | return leg's own record is on 2027-01-04 at 16:30 | pass | 2027-01-04 16:30, pickupAt 2027-01-04T16:30 |
| A1 | booking's return is 2027-01-04 at 16:30 | pass | 2027-01-04 16:30 |
| A1 | index lists both legs, each once | pass | 2 |
| A1 | outbound leg's driver record unchanged | pass | byte-for-byte identical: yes |
| A1 | booking's outbound date, time, addresses and completion unchanged | pass | {"tripDate":"2026-12-27","tripTime":"09:00","pickupLabel":"1 Staging Street, Belfast","dropoffLabel":"Belfast International Airport","flightNumber":null,"outboundCompletedAt":null} |
| A1 | outbound leg still listed once on 2026-12-27 | pass |  |
| A1 | no payment, price or refund field changed on the booking | pass | fields changed: amendmentHistory, editHistory, lastUpdatedConfirmationAmendmentId, lastUpdatedConfirmationError, manageBookingToken, returnDate, returnTime |
| A1 | booking record changes exactly as on the live code (same fields) | pass | live changed: amendmentHistory, editHistory, lastUpdatedConfirmationAmendmentId, lastUpdatedConfirmationError, manageBookingToken, returnDate, returnTime |
| A1 | Drivers & tracking on 2027-01-04 shows the return journey once (live Worker reading) | pass | HTTP 200, 1 job(s) return 2027-01-04 16:30 |
| A1 | Drivers & tracking on 2026-12-31 no longer shows it (live Worker reading) | pass | HTTP 200, 0 job(s) |
| A1 | calendar day 2026-12-31 no longer shows the booking (live Worker reading) | pass | HTTP 200, listed 0 |
| A1 | calendar day 2027-01-04 shows the booking once, with its return leg (live Worker reading) | pass | HTTP 200, listed 1, return 2027-01-04 |
| A1 | Drivers & tracking on 2027-01-04 shows the return journey once (fix Worker reading) | pass | HTTP 200, 1 job(s) return 2027-01-04 16:30 |
| A1 | Drivers & tracking on 2026-12-31 no longer shows it (fix Worker reading) | pass | HTTP 200, 0 job(s) |
| A1 | calendar day 2026-12-31 no longer shows the booking (fix Worker reading) | pass | HTTP 200, listed 0 |
| A1 | calendar day 2027-01-04 shows the booking once, with its return leg (fix Worker reading) | pass | HTTP 200, listed 1, return 2027-01-04 |
| A1 | Money page lists the booking once; Past jobs does not list it (both journeys are still to come) | pass | Money 1, Past jobs 0 / 0 |
| A1 | history, money, calendar all give the same booking, dates and journey statuses | pass | outbound 2026-12-27 idle, return 2027-01-04 idle |
| A2 | old date 2027-01-31 no longer lists the return leg (stored day list) | pass | listed 0 time(s) |
| A2 | new date 2027-02-04 lists the return leg exactly once (stored day list) | pass | listed 1 time(s) |
| A2 | return leg's own record is on 2027-02-04 at 16:30 | pass | 2027-02-04 16:30, pickupAt 2027-02-04T16:30 |
| A2 | booking's return is 2027-02-04 at 16:30 | pass | 2027-02-04 16:30 |
| A2 | index lists both legs, each once | pass | 2 |
| A2 | outbound leg's driver record unchanged | pass | byte-for-byte identical: yes |
| A2 | booking's outbound date, time, addresses and completion unchanged | pass | {"tripDate":"2027-01-27","tripTime":"09:00","pickupLabel":"1 Staging Street, Belfast","dropoffLabel":"Belfast International Airport","flightNumber":null,"outboundCompletedAt":null} |
| A2 | outbound leg still listed once on 2027-01-27 | pass |  |
| A2 | no payment, price or refund field changed on the booking | pass | fields changed: amendmentHistory, editHistory, lastUpdatedConfirmationAmendmentId, lastUpdatedConfirmationError, manageBookingToken, returnDate, returnTime |
| A2 | booking record changes exactly as on the live code (same fields) | pass | live changed: amendmentHistory, editHistory, lastUpdatedConfirmationAmendmentId, lastUpdatedConfirmationError, manageBookingToken, returnDate, returnTime |
| A2 | Drivers & tracking on 2027-02-04 shows the return journey once (live Worker reading) | pass | HTTP 200, 1 job(s) return 2027-02-04 16:30 |
| A2 | Drivers & tracking on 2027-01-31 no longer shows it (live Worker reading) | pass | HTTP 200, 0 job(s) |
| A2 | calendar day 2027-01-31 no longer shows the booking (live Worker reading) | pass | HTTP 200, listed 0 |
| A2 | calendar day 2027-02-04 shows the booking once, with its return leg (live Worker reading) | pass | HTTP 200, listed 1, return 2027-02-04 |
| A2 | Drivers & tracking on 2027-02-04 shows the return journey once (fix Worker reading) | pass | HTTP 200, 1 job(s) return 2027-02-04 16:30 |
| A2 | Drivers & tracking on 2027-01-31 no longer shows it (fix Worker reading) | pass | HTTP 200, 0 job(s) |
| A2 | calendar day 2027-01-31 no longer shows the booking (fix Worker reading) | pass | HTTP 200, listed 0 |
| A2 | calendar day 2027-02-04 shows the booking once, with its return leg (fix Worker reading) | pass | HTTP 200, listed 1, return 2027-02-04 |
| A2 | Money page lists the booking once; Past jobs does not list it (both journeys are still to come) | pass | Money 1, Past jobs 0 / 0 |
| A2 | history, money, calendar all give the same booking, dates and journey statuses | pass | outbound 2027-01-27 idle, return 2027-02-04 idle |
| B | old date 2026-12-30 no longer lists the return leg (stored day list) | pass | listed 0 time(s) |
| B | new date 2027-01-03 lists the return leg exactly once (stored day list) | pass | listed 1 time(s) |
| B | return leg's own record is on 2027-01-03 at 16:30 | pass | 2027-01-03 16:30, pickupAt 2027-01-03T16:30 |
| B | booking's return is 2027-01-03 at 16:30 | pass | 2027-01-03 16:30 |
| B | index lists both legs, each once | pass | 2 |
| B | outbound leg's driver record unchanged | pass | byte-for-byte identical: yes |
| B | booking's outbound date, time, addresses and completion unchanged | pass | {"tripDate":"2026-12-10","tripTime":"09:00","pickupLabel":"2 Staging Street, Belfast","dropoffLabel":"Dublin Airport","flightNumber":null,"outboundCompletedAt":"2026-12-10T11:00:00Z"} |
| B | outbound leg still listed once on 2026-12-10 | pass |  |
| B | no payment, price or refund field changed on the booking | pass | fields changed: returnDate, returnTime |
| B | Drivers & tracking on 2027-01-03 shows the return journey once (live Worker reading) | pass | HTTP 200, 1 job(s) return 2027-01-03 16:30 |
| B | Drivers & tracking on 2026-12-30 no longer shows it (live Worker reading) | pass | HTTP 200, 0 job(s) |
| B | calendar day 2026-12-30 no longer shows the booking (live Worker reading) | pass | HTTP 200, listed 0 |
| B | calendar day 2027-01-03 shows the booking once, with its return leg (live Worker reading) | pass | HTTP 200, listed 1, return 2027-01-03 |
| B | Drivers & tracking on 2027-01-03 shows the return journey once (fix Worker reading) | pass | HTTP 200, 1 job(s) return 2027-01-03 16:30 |
| B | Drivers & tracking on 2026-12-30 no longer shows it (fix Worker reading) | pass | HTTP 200, 0 job(s) |
| B | calendar day 2026-12-30 no longer shows the booking (fix Worker reading) | pass | HTTP 200, listed 0 |
| B | calendar day 2027-01-03 shows the booking once, with its return leg (fix Worker reading) | pass | HTTP 200, listed 1, return 2027-01-03 |
| B | Money page lists the booking once; Past jobs lists it once | pass | Money 1, Past jobs 1 / 1 |
| B | history, money, pastJobs31, pastJobs120, calendar all give the same booking, dates and journey statuses | pass | outbound 2026-12-10 completed, return 2027-01-03 idle |
| B | outbound journey still shown completed, on its original completion time | pass | completed at 2026-12-10T11:00:00Z |
| D | old date 2027-01-16 no longer lists the return leg (stored day list) | pass | listed 0 time(s) |
| D | new date 2027-01-18 lists the return leg exactly once (stored day list) | pass | listed 1 time(s) |
| D | return leg's own record is on 2027-01-18 at 15:30 | pass | 2027-01-18 15:30, pickupAt 2027-01-18T15:30 |
| D | booking's return is 2027-01-18 at 15:30 | pass | 2027-01-18 15:30 |
| D | index lists both legs, each once | pass | 2 |
| D | outbound leg's driver record unchanged | pass | byte-for-byte identical: yes |
| D | booking's outbound date, time, addresses and completion unchanged | pass | {"tripDate":"2027-01-14","tripTime":"09:00","pickupLabel":"4 Staging Street, Belfast","dropoffLabel":"Belfast International Airport","flightNumber":null,"outboundCompletedAt":null} |
| D | outbound leg still listed once on 2027-01-14 | pass |  |
| D | no payment, price or refund field changed on the booking | pass | fields changed: amendmentHistory, editHistory, lastUpdatedConfirmationAmendmentId, lastUpdatedConfirmationError, manageBookingToken, returnTime |
| D | booking record changes exactly as on the live code (same fields) | pass | live changed: amendmentHistory, editHistory, lastUpdatedConfirmationAmendmentId, lastUpdatedConfirmationError, manageBookingToken, returnTime |
| D | Drivers & tracking on 2027-01-18 shows the return journey once (live Worker reading) | pass | HTTP 200, 1 job(s) return 2027-01-18 15:30 |
| D | Drivers & tracking on 2027-01-16 no longer shows it (live Worker reading) | pass | HTTP 200, 0 job(s) |
| D | calendar day 2027-01-16 no longer shows the booking (live Worker reading) | pass | HTTP 200, listed 0 |
| D | calendar day 2027-01-18 shows the booking once, with its return leg (live Worker reading) | pass | HTTP 200, listed 1, return 2027-01-18 |
| D | Drivers & tracking on 2027-01-18 shows the return journey once (fix Worker reading) | pass | HTTP 200, 1 job(s) return 2027-01-18 15:30 |
| D | Drivers & tracking on 2027-01-16 no longer shows it (fix Worker reading) | pass | HTTP 200, 0 job(s) |
| D | calendar day 2027-01-16 no longer shows the booking (fix Worker reading) | pass | HTTP 200, listed 0 |
| D | calendar day 2027-01-18 shows the booking once, with its return leg (fix Worker reading) | pass | HTTP 200, listed 1, return 2027-01-18 |
| D | Money page lists the booking once; Past jobs does not list it (both journeys are still to come) | pass | Money 1, Past jobs 0 / 0 |
| D | history, money, calendar all give the same booking, dates and journey statuses | pass | outbound 2027-01-14 idle, return 2027-01-18 idle |
| A1 | STGRET-A1-FIX: still exactly one return-leg record after the dashboard's backfill | pass | 2027-01-04 16:30 |
| A2 | STGRET-A2-FIX: still exactly one return-leg record after the dashboard's backfill | pass | 2027-02-04 16:30 |
| B | STGRET-B-FIX: still exactly one return-leg record after the dashboard's backfill | pass | 2027-01-03 16:30 |
| C | STGRET-C-FIX: still exactly one return-leg record after the dashboard's backfill | pass | 2026-12-23 15:00 |
| D | STGRET-D-FIX: still exactly one return-leg record after the dashboard's backfill | pass | 2027-01-18 15:30 |
| CTRL | STGRET-CTRL-RETURN: booking and driver records unchanged | pass |  |
| CTRL | STGRET-CTRL-ONEWAY: booking and driver records unchanged | pass |  |

| Case | Live code today | Seen | Detail |
| --- | --- | --- | --- |
| C | calendar view rebuilds the index with the outbound leg only | yes | HTTP 200; index now lists: outbound; return leg on the calendar: missing |
| C | after that, booking history no longer shows the return leg | yes | HTTP 200; return leg missing |
| A1 | return leg's driver record stays on 2026-12-31 | yes | record on 2026-12-31; old day lists it 1 time(s), new day 0 |
| A1 | Drivers & tracking still shows it on 2026-12-31 and not on 2027-01-04 | yes | 2026-12-31: 1 job(s); 2027-01-04: 0 job(s) |
| A2 | return leg's driver record stays on 2027-01-31 | yes | record on 2027-01-31; old day lists it 1 time(s), new day 0 |
| A2 | Drivers & tracking still shows it on 2027-01-31 and not on 2027-02-04 | yes | 2027-01-31: 1 job(s); 2027-02-04: 0 job(s) |
| B | return-leg card edit overwrites the booking's outbound date | yes | booking outbound date 2026-12-10 -> 2027-01-03; return date stays 2026-12-30 |
| B | and the booking's outbound addresses | yes | pickup "2 Staging Street, Belfast" -> "Dublin Airport" |
| D | return leg's driver record stays on 2027-01-16 | yes | record on 2027-01-16; old day lists it 1 time(s), new day 0 |
| D | Drivers & tracking still shows it on 2027-01-16 and not on 2027-01-18 | yes | 2027-01-16: 1 job(s); 2027-01-18: 0 job(s) |

- STGRET-B-LIVE after the live-code change: Past jobs lists it 0 time(s) with outbound date -; Money lists it 1 time(s) with outbound date 2027-01-03.
- STGRET-C-LIVE (changed on the live code) ends with 2 return-leg records: 2026-12-19 15:00; 2026-12-21 15:00.
