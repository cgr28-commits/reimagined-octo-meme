# Google review sequence: screens and messages

Pictures for pull request #1251 (owner brief of 19 Dec 2026). They show the real screens and the
real email builder, run locally against stand-in data. No picture shows a real customer or a real
booking: names are invented and references read `SAMPLE-01` and so on.

Chromium only. Safari on a real iPhone could not be tested in this environment.

| Picture | What it shows |
| --- | --- |
| `01-dashboard-as-live.webp` | Owner Dashboard, More, Google reviews, in the state it goes live in: today's single request still running, both reminders off, booking-form line not on the website. |
| `02-dashboard-switched-on-sample.webp` | The same screen with the staged sequence and both reminders on (sample data). |
| `03-switch-over-and-emergency-stop.webp` | The second tap asked for before switching over or stopping everything, and the pending list. |
| `04-messages-initial-email.webp` | Email 1: editable wording, live preview, and the wording check refusing a star rating. |
| `05-messages-whatsapp-reminder.webp` | The WhatsApp reminder with its banner, and sending it to Meta for approval (the last frame is the local stand-in's answer). |
| `06-messages-final-email.webp` | Email 3, the final reminder. |
| `07-results-sample.webp` | Results with sample data. Clicks are shown as clicks; Google's own count is separate. |
| `08-results-as-live.webp` | Results before anything has been sent. |
| `09-booking-history.webp` | Review history on a booking, and cancelling what remains. |
| `10-customer-review-page.webp` | What a customer sees after tapping a button in a message. |
| `11-customer-emails-laptop.webp`, `12-customer-emails-phone.webp` | The three emails as received. |
| `13-booking-form-line-NOT-LIVE.webp` | The booking-form line (option A). Approved by Colin on 19 Dec 2026 and built into the website, with the privacy paragraph, on every booking form (main form, return booking page, tour form, quotation and personal quote pages). It shows only while the dashboard switch is on. |
| `14-more-menu.webp` | The new row in the mobile dashboard's More menu. |
| `15-saving-and-leaving.webp` | What saves at once and what waits for Save: the confirm before review automation goes off, the bar that stays on screen while edits are unsaved, the question asked before leaving, and a save refused because the settings were changed on another device. |
| `16-reminders-need-the-booking-form-line.webp` | A reminder that is switched on but cannot send yet, the status chip, what the switch-over confirmation says, and the whole-or-half-days rule. |
| `17-undo-and-errors.webp` | "Mark as reviewed" asking first and being taken back, removing a customer's opt-out at their request, and how a failed action is shown. |
| `18-review-page-no-link.webp` | The customer page for "Stop review reminders", after "I've already left a review", and opened with no link details. No offer, video or floating button appears on this page. |
| `19-initial-whatsapp-and-preview-server.webp` | The initial request set to WhatsApp (it goes by email until the booking-form line is live, and cannot be saved with the email fallback off), what switching over would then do, and the preview server, where settings can be looked at but not changed. |

The WhatsApp banner itself is `public/whatsapp/review-header.jpg`.

## Estimated monthly cost

The only new running cost is the WhatsApp reminder, at about 4.9p for each one delivered. Nothing
is bought or subscribed to. These are estimates from the plan, to be checked against the trial.

| Completed bookings a month | WhatsApp reminders, at most | WhatsApp cost, at most | WhatsApp cost, likely | Emails, at most | Other new costs |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 50 | £2.45 | £1.86 | 150 | £0 |
| 100 | 100 | £4.90 | £3.68 | 300 | £0 |
| 250 | 250 | £12.25 | £9.21 | 750 | £0 |
| 500 | 500 | £24.50 | £18.38 | 1,500 | £0 |

What the figures assume:

- Each delivered WhatsApp reminder costs £0.049: Meta's UK marketing rate of £0.0458 plus the
  provider's 7%, before any VAT. A number from another country is charged at that country's rate.
  The figure can be changed in the dashboard (it only feeds the spend estimate).
- "At most" means every booking gets the WhatsApp reminder. "Likely" assumes three in four do,
  because the rest have clicked, opted out, are inside the cooldown or get the email instead. That
  share is an assumption until the trial measures it.
- "Emails, at most" is three per booking, which only happens when the reminder goes by email
  instead of WhatsApp. The existing email allowance covers it.
- While both reminders are off (the state it goes live in) the cost is £0: customers keep getting
  today's single request.

## How a stop works

- Switching review automation off, or pressing the emergency stop, on the Google reviews screen
  cancels what is waiting for good, in both modes. In today's single-request mode the moment of
  the stop is kept: a journey completed before automation is switched back on is never asked
  automatically (its booking says so), and switching back on brings no catch-up. A request can
  still be sent by hand from the booking.
- The older Post-journey card's own switch is unchanged: in today's mode it pauses, as it always
  has. An email already handed to the email service and waiting for a retry is not recalled.
- The do-not-send list applies in both modes from its first entry.
- A customer's "No thanks" on a booking form is kept, and honoured in both modes, also after the
  booking-form line has been switched off again.
- The moment of a stop and the "stop list is in use" mark are kept apart from the settings
  (`review:sequence:not-before`, `review:sequence:store-used`), so saving settings can never
  erase them.

## What the dashboard cannot change

- The WhatsApp reminder's wording. Meta approves the exact words, so a change means a new
  submission to Meta. The email wording is editable in the dashboard.
- Whether the booking-form line is built into the website. That is a website build setting
  (`NEXT_PUBLIC_REVIEW_NOTICE=1` in `deploy-pages.yml`, with `REVIEW_NOTICE_SITE_LIVE` in the Worker),
  approved by Colin on 19 Dec 2026. Showing it is then the dashboard switch.