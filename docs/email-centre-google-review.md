# Google review email via the Email Centre — operating notes

Owner brought the review email forward from stage 6 (7 Dec 2026). PR #1126.

## What the owner sees

| Situation | Booking dashboard ("Review request") | Email Centre (More → Email Centre) |
| --- | --- | --- |
| Waiting for the 2-hour delay | Scheduled for <time> | nothing yet |
| Handed over, outcome not confirmed (held by the sending allowance, or the service did not answer) | With the Email Centre — check its delivery status there before resending | Queued (held) / Sending / Uncertain / Needs review |
| Accepted by the email service | Sent | Accepted, then Delivered (or Bounced) |
| Refused by the email service | Failed | Failed |

While a review email is with the Email Centre the booking shows no "Email Review Request" button,
and the server refuses a manual send for it. The Email Centre is the place to check delivery and,
if it failed, to retry it safely (the same email, never a second copy).

## Switch NEW review emails back to the old sender

Remove `google_review` from `EMAIL_CENTRE_LIVE_TYPES` in `workers/addresses/wrangler.toml` and
deploy the worker. New review emails then use the existing sender exactly as before.

This does **not** touch review emails already in the Email Centre: anything held there (for example
for the daily sending allowance) is still sent when the allowance resets.

## Pause review emails ALREADY queued in the Email Centre

There is no per-type pause in the Email Centre today.

- **Built-in limit:** a review email is never sent more than 24 hours after it fell due. Anything
  still held past that point is marked Skipped, never sent late.
- **`EMAIL_CENTRE_ENABLED = "0"`** stops every queued Email Centre email from sending, but it applies
  to every type: Golf, Business Class and Events acknowledgements move back to their old sender too.
  Use it only as an emergency stop.
- A per-type hold switch (for example `EMAIL_CENTRE_HOLD_TYPES = "google_review"`, which would keep
  queued review emails held while everything else carries on) is not built. It needs the owner's
  approval as a separate PR.
