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
| `13-booking-form-line-NOT-LIVE.webp` | The booking-form line (option A). **Not on the website.** It is built in only when Colin approves the wording and the privacy paragraph. |
| `14-more-menu.webp` | The new row in the mobile dashboard's More menu. |

The WhatsApp banner itself is `public/whatsapp/review-header.jpg`.
