# Flight Tracking (Flighty calendar integration)

Adds each customer's flight to a dedicated Google Calendar, **My Airport Taxi NI – Flight Tracking**, so Flighty (Pro, Calendar Sync) can import it into My Flights. It is **off until switched on** in Owner Dashboard → More → Flight Tracking. The job diary is never written to.

## How it works
- Booking code only flags a booking (`flighttrack:dirty:<ref>`, one caught KV write from `savePaidBookingRecord` and the existing edit/refund hooks). Calendar work runs from the cron (every 5 minutes for flagged bookings, hourly for a full check), never inside a booking, payment or email request.
- Every confirmed paid booking is covered (website, owner/manual, golf, bespoke/personal-quote, event journeys): they all end as paid-booking records. Airport collections only (outbound pickup and return pickup) at BFS, BHD, DUB, LDY, with a valid flight number.
- Flight facts come from the existing AeroDataBox lookup (no new subscription). Only flights arriving within 45 days are looked up; unconfirmed or incomplete data creates no entry (nothing is guessed). Flights close to departure are refreshed every 6 hours (24 hours otherwise); a changed time updates the entry in place.
- One entry per flight number + arrival airport + date. Several bookings share it; it is removed only when the last confirmed booking leaves (cancel, refund, leg cancelled, flight number changed).
- Title `Flight: BA1234 from LHR to BFS`; starts at scheduled departure (so overnight flights land on the departure date) and ends at scheduled arrival. Description: airline, flight number, airports, scheduled times. No names, phone numbers, addresses, booking references or payment details.
- Switching on back-fills all upcoming confirmed bookings. Switching off stops all work and leaves existing entries.

## One-time Google setup
The existing service account (`GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON`, full Calendar scope) is reused. Pick one:
1. **Recommended:** in Google Calendar (colinrice876@gmail.com) create a calendar named exactly `My Airport Taxi NI – Flight Tracking`; Settings → Share with specific people → add the service account email with "Make changes to events"; copy its Calendar ID (Integrate calendar) and set it as the worker variable/secret `FLIGHT_TRACKING_CALENDAR_ID`.
2. **Automatic:** set nothing. On first run the worker creates the calendar and shares it (writer) with `FLIGHT_TRACKING_SHARE_WITH`, or `GOOGLE_CALENDAR_ID` if that is an email. Accept the sharing email. (Not exercised against real Google yet.)

## iPhone / Flighty
Flighty only reads calendars in Apple's Calendar app: add the Google account in Settings → Calendar → Accounts; tick the Flight Tracking calendar at calendar.google.com/calendar/syncselect; Settings → Calendar → Sync = All Events; Flighty → Settings → Calendar Sync → choose it. Keep Flighty's calendar *export* off for this calendar.

## Deleting
Flighty's help pages say it only deletes calendar events it created; they do not say it removes an imported flight when the source event is deleted. Assume it does not: delete cancelled flights in Flighty by hand. This needs a real-device test.

## Test
`npm run check:flighty-calendar`
