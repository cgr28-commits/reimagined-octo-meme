# Fonio HTTP tool config (review copy)

**Approved for testing.** Wire these tools on a Fonio **test** assistant. Do not point production phone routing here until Worker deploy + Stripe test-mode checks are approved.

Base URL: `https://reimagined-octo-meme.cgr28.workers.dev`  
Auth header on every tool (once `VOICE_WEBHOOK_SECRET` is set):

```json
{
  "Authorization": "Bearer <VOICE_WEBHOOK_SECRET>",
  "Content-Type": "application/json"
}
```

Execution sentence for every during-call tool:  
`One moment please, I'm just checking that for you.`

---

## 1. Inbound Webhook — before call

- URL: `…/voice/inbound`
- Method: POST
- Body:

```json
{
  "fromNumber": "{{personNumber}}",
  "toNumber": "{{Call: To number}}"
}
```

Speak returned `greeting` **once only** (Europe/London morning/afternoon/evening, including daylight saving, + full business name once).  
`askDateTime` is `"yes"` while an evening, night or weekend surcharge is switched on in the owner dashboard, otherwise `"no"`. Only ask for the date and pickup time when it is `"yes"`; when `"no"` the caller picks them on the booking link (Get Quote still accepts them if the caller volunteers them, and asks for them via `askNext` if the setting changes mid-call). Declare `askDateTime` as a Fonio inbound variable.  
Use `name` / `sayHint` only as guidance. Never invent booking details from inbound context. Do not rebuild or repeat the greeting later in the call.

---

## 2. Address Search — during call

- URL: `…/voice/address-search`
- Method: POST
- When: caller gives a place that is not yet a confirmed Google location (hotel, landmark, village, incomplete address, airport name). **Do not demand a full postcode first** — search first.
- Fonio **template variables** must declare `place_query`, `place_role`, and `placeId` (otherwise the tool sends empty/`{{…}}` placeholders and lookups fail).

```json
{
  "query": "{{place_query}}",
  "role": "{{place_role}}",
  "placeId": "{{placeId}}"
}
```

`role` / `place_role` is `pickup` or `dropoff`. Leave `placeId` empty on the first search.

| `status` | Action |
|----------|--------|
| `confirm` | Speak `say` (brief confirmation). If caller agrees, call again with `placeId` from the response (or pass that `placeId` into Get Quote). |
| `clarify` | Speak `say` (one clarification). Use the matching option’s `placeId` when they choose. |
| `confirmed` | Place locked — use `placeId` + `displayAddress` (or `label`) in Get Quote so hotel/business names are kept. Fall back to `formattedAddress` only if display is empty. |
| `need_more` / `failed` | Speak `say`; ask postcode or Leave Message. Never invent an address. |

Confirm body (after “yes”):

```json
{
  "placeId": "{{placeId}}",
  "role": "{{place_role}}"
}
```

Uses the same server-side `GOOGLE_PLACES_API_KEY` as the website (never expose the key to Fonio).

---

## 3. Get Quote — during call

- URL: `…/voice/quote`
- Method: POST
- When: caller wants a price or to book a transfer **after** pickup/dropoff are confirmed (prefer Address Search first for conversational places)
- Body (custom variables with clear descriptions):

```json
{
  "pickup": "{{pickup}}",
  "dropoff": "{{dropoff}}",
  "pickupPlaceId": "{{pickupPlaceId}}",
  "dropoffPlaceId": "{{dropoffPlaceId}}",
  "date": "{{date}}",
  "time": "{{time}}",
  "passengers": "{{passengers}}",
  "suitcases": "{{suitcases}}",
  "returnJourney": "{{returnJourney}}",
  "returnDate": "{{returnDate}}",
  "returnTime": "{{returnTime}}",
  "flightNumber": "{{flightNumber}}"
}
```

Pass `pickupPlaceId` / `dropoffPlaceId` from Address Search whenever available, with the confirmed `displayAddress` (hotel/business + street) as `pickup` / `dropoff` — not street-only `formattedAddress`.  
When `ok` is true, speak only `say` (that is the fare).  
When `ok` is false, **do not quote a fare**. Follow `askNext` / `missing`, `unavailable`, `needsClearerAddress`, `toolFailed`, or `say` — never invent or reuse a previous amount.

---

## 4. Send Booking Link — during call

- URL: `…/voice/send-link`
- Method: POST

```json
{
  "quoteId": "{{quoteId}}",
  "mobile": "{{mobile}}",
  "email": "{{email}}",
  "name": "{{name}}",
  "channel": "{{channel}}"
}
```

`channel` is `sms` (UK 07 only), `whatsapp` (UK or international with country code), or `email`. Omit only if they have no preference (WhatsApp first; UK SMS fallback; otherwise offer email).

Fonio template variables: `quoteId`, `mobile`, `email`, `name`, `channel`.

After a successful send (owner, 14 Dec 2026), tool `say` ends "Could you check it's come through?" — speak it and wait briefly (about 15–20 seconds in all). `notYetSay` is for "not yet" (once only); `afterReceiptSay` (next step + "anything else?") once they have it; `stayOnLineAsk` only if they want to book there and then. If it hasn't arrived: check the number or email once; if it was wrong, send to the corrected one; if it was right, offer the other channel — never the same thing to the same recipient twice. Never say sent unless the tool returned ok.

Message status fields (use accurate customer wording):

| `messageStatus` | Meaning | What to say |
|-----------------|---------|-------------|
| `generated` | Link/SMS text prepared; not yet handed to the carrier | Speak `say` (“I'm sending it now”). If `sendBySms`, run Fonio Send SMS with `smsText`. Do **not** claim the text arrived. |
| `accepted` | API accepted the message for sending | Speak `say` or, after SMS, `sayAfterSmsAccepted`. Do **not** claim handset delivery. |
| `delivered` | Handset delivery confirmed (only if the tool returns this) | Only then say the message was delivered. |

Do not read internal driver-assignment rules to the caller — speak only tool `say` fields.  
The booking URL is our genuine `/book-quote/?id=…` link; customers pay via Stripe Checkout. Never invent payment URLs or collect card details on the call.

---

## 5. Provisional Booking — during call

- URL: `…/voice/provisional-booking`
- Method: POST

```json
{
  "quoteId": "{{quoteId}}",
  "name": "{{name}}",
  "email": "{{email}}",
  "mobile": "{{mobile}}",
  "termsAccepted": "yes"
}
```

Only after Get Quote succeeded and the caller agreed to terms. Never mark paid.

---

## 6. Booking Lookup — during call

- URL: `…/voice/booking`
- Method: POST

```json
{
  "reference": "{{reference}}",
  "mobile": "{{mobile}}"
}
```

---

## 7. Booking Link (Manage Booking) — during call

- URL: `…/voice/booking-link`
- Method: POST

```json
{
  "reference": "{{reference}}",
  "mobile": "{{mobile}}"
}
```

SMS fallback same as Send Booking Link (`sendBySms` + `smsText`).

---

## 8. Leave Message — during call

- URL: `…/voice/message`
- Method: POST

```json
{
  "name": "{{name}}",
  "mobile": "{{mobile}}",
  "message": "{{message}}",
  "urgent": "{{urgent}}",
  "pickup": "{{pickup}}",
  "destination": "{{destination}}"
}
```

Use for tool failures, out-of-hours, unclear journeys, callbacks and urgent escalation.
Always fill `name`, `mobile` (confirmed number or caller ID) and `message` (journey, date, time,
passengers). Without a mobile the Worker answers `ok: false` and nothing is saved — the
receptionist must never say the message was passed on in that case (15 Nov 2026 call).

---

## 8b. Send Quote Form — during call (added 15 Nov 2026)

- URL: `…/voice/quote-form`
- Method: POST (same auth header as the other voice tools)
- When: Olivia can't pin down an address after asking once for the street or postcode.
- Sends the caller our WhatsApp quote form (the same Flow the WhatsApp assistant uses); they
  tap their addresses, date, time and bags, and the fixed price comes back in WhatsApp.

```json
{
  "mobile": "{{mobile}}",
  "pickup": "{{pickup}}",
  "dropoff": "{{dropoff}}"
}
```

Reply: `{ ok, sent, say }`. `sent: false` happens when WhatsApp refuses a form to a number that
hasn't messaged us in the last 24 hours; `say` then asks for the postcode instead.

---

## 8x. Recipient checks on every sending tool (added 14 Dec 2026, owner-approved)

Send Website Link, Send Quote Form and Send Booking Link check who they send to themselves
(`workers/addresses/src/voice-recipient.ts`), instead of relying on the prompt. Each body also carries:

```json
{
  "callerNumber": "{{personNumber}}",
  "numberSource": "{{numberSource}}",
  "confirmToken": "{{confirmToken}}",
  "readBackAnswer": "{{readBackAnswer}}",
  "conversationId": "{{conversationId}}"
}
```

- `callerNumber` is read only from fonio's `{{personNumber}}`. No other field (`fromNumber`, `phone`, …) is
  ever treated as caller ID, and it is not an AI-filled variable.
- The second request must carry `readBackAnswer: "yes"` with the token to send. `"no"` cancels that
  confirmation immediately; the token can never be used again. A new read-back in the same call
  (`conversationId`) cancels any earlier pending one.
- Read-backs are digit by digit in natural groups: "0 7 7 0 0, 9 0 0, 3 2 1"; Irish
  "plus 3 5 3, 8 3, 0 0 0, 0 1 2 3". City of Derry Airport confirms the airport itself, never its
  Viewpoint or car park.

- `callerNumber` is fonio's own caller ID: the AI cannot set it. "The mobile you're calling from"
  sends straight away only if it is a real UK, Irish or international mobile and equals `mobile`.
  If it is missing, withheld, a landline or invalid, the tool replies `callerIdUnavailable` and
  asks for their WhatsApp number.
- Any other mobile, and every email: the first request sends **nothing**. It returns
  `needsConfirmation: true`, a read-back in `say` ("Just to check, that's 0 7 7 0 0, 9 0 0, 3 2 1 — is that
  right?", emails spelled out) and a one-time `confirmToken` (15 minutes). The caller hears the
  read-back. Only on yes does the AI call again with the same details and that `confirmToken`.
  A token only works for the number or email it was issued for, and only once.
- Never sent: landlines, our own numbers (028 9602 2952, 07549 815538, 0333 057 0487), numbers
  that are too short or long, unfilled placeholders, badly formed emails.

---

## 8c. Send Website Link — during call (added 14 Dec 2026)

- URL: `…/voice/website-link`
- Method: POST (same auth header as the other voice tools)
- When: the caller **agrees** to get our website link, with no price needed first. Use it when an
  address can't be placed and the WhatsApp form wasn't sent or isn't wanted, or when the caller
  would rather get their price online.
- WhatsApp uses the approved `mat_call_followup` template (button "Get my price" →
  `https://www.myairporttaxini.co.uk/?src=call#quote`), so it works for callers who have never
  messaged us. It shares the after-call follow-up's once-a-day key and marks the number, so the
  caller doesn't get the same link twice. Email sends the same link. Never sent by text.
- Limits: once a day per WhatsApp number and per email address, and at most 20 sends an hour in
  total (the `/voice/*` routes are only locked when `VOICE_WEBHOOK_SECRET` is set). Over a limit
  nothing is sent and `say` reads out the website address instead.

```json
{
  "channel": "{{channel}}",
  "mobile": "{{mobile}}",
  "email": "{{email}}",
  "name": "{{name}}",
  "pickup": "{{pickup}}",
  "dropoff": "{{dropoff}}"
}
```

- `channel`: `whatsapp` or `email`.
- Reply: `{ ok, sent, channel, say }`. Speak `say`. `ok: false` with `missing: ["mobile"]` or
  `["email"]` asks for that one detail; with `whatsappFailed` it offers email or the website address.

---

## 9. After Call — after conversation

- URL: `…/voice/call-ended`
- Method: POST

```json
{
  "fromNumber": "{{personNumber}}",
  "conversationId": "{{conversationId}}",
  "summary": "{{summary}}",
  "followUpConsent": "{{followup_consent}}",
  "bookingLinkSent": "{{booking_link_sent}}",
  "existingBooking": "{{existing_booking}}",
  "name": "{{name}}",
  "pickup": "{{pickup}}",
  "destination": "{{destination}}",
  "quoteId": "{{quoteId}}",
  "bookingReference": "{{bookingReference}}",
  "doNotContact": "{{do_not_contact}}",
  "receiptConfirmed": "{{receipt_confirmed}}",
  "quoteOutcome": "{{quote_outcome}}"
}
```

`quote_outcome` (extraction field, added 27 Dec 2026, **not live until Colin approves the fonio change**): `out_of_area` if Get Quote answered `outOfArea` on this call (its reply carries `quoteOutcome: "out_of_area"`), otherwise blank. After Call then logs the call as an out-of-area ring-back and sends no WhatsApp follow-up. A `quoteId` from a later real price on the call, an existing booking or a do-not-contact request always wins.

Limits (checked in the fonio app on 27 Dec 2026): fonio's system variables are the caller's number, the agent's number, the time and the channel. **There is no call ID shared by Get Quote and After Call** (`{{conversationId}}` above is not a system variable, and the live After Call sends none). So nothing is carried between the two tools by phone number. After Call decides from this call's own fields: `quote_outcome`, then `quote_fail_reason`, then the pickup and destination as heard (a postcode decides). If none of them shows out of area, the call is counted unsuccessful and gets the normal follow-up, as before. In the daily counts, repeat After Call events are merged by `conversationId` when one is sent. Without one, rows are merged only when they have the same last 4 digits, the same enquiry and the same outcome within 2 minutes.

Extraction fields (14 Dec 2026): `do_not_contact` — yes if the caller said not to send them anything, or that they don't use WhatsApp (then no WhatsApp follow-up); `receipt_confirmed` — yes if the caller confirmed on the call that the link or form arrived, no if they said it hadn't, otherwise not_asked. Follow-ups go to UK (07) and Irish (08) mobiles, one per number per 24 hours; `GET …/owner/voice-calls` also returns `followUps` with WhatsApp's real delivery status (accepted / sent / delivered / read / failed, last 4 digits only).

Owner review: `GET …/owner/voice-calls` with `X-Owner-Key`.

---

## Approval gate

1. Deploy Worker with these routes (PR).  
2. Set `VOICE_WEBHOOK_SECRET` in GitHub Actions / Cloudflare.  
3. Get written approval.  
4. Paste prompt from `docs/fonio-receptionist-prompt.md`.  
5. Create/update HTTP tools as above.  
6. Real test call to a non-customer mobile before public routing.

---

## After-call text (fonio Send SMS, added 15 Nov 2026)

Second fonio **SMS** integration (Abilities → Send SMS): Run **After the conversation**, Send **Only if…**
"the caller's number is a UK mobile, the call was about a new price or booking, and they did not get a
booking link on the call". To: **The caller**. From: `MyAirportNI`. Fixed message:

> My Airport Taxi NI: thanks for calling. Get your fixed price and book here: https://www.myairporttaxini.co.uk/?src=call#quote

Runs alongside the Worker's WhatsApp follow-up (`mat_call_followup`, `/voice/call-ended`), owner chose "both".
fonio plan: 50 SMS/month included; extra 50 for £9.

---

## Address guards and missed-quote alert (owner, 14 Dec 2026)

Address Search (`/voice/address-search`) now enforces these itself:
- A bare "Dublin" (also "to Dublin", "Dublin please", "Dublin city") returns `status: "clarify"`,
  `dublinChoice: true`, `say: "Is that Dublin Airport or Dublin city centre?"`, `dublinAirportPlaceId`
  and `ifCityCentre` (ask for the hotel or street). Never a Google list.
- The caller's house number and full postcode are never swapped: matches with another house number
  or another postcode are dropped. If nothing is left: `ok: false`, `status: "not_found"`, `offerForm: true`.
- House number + full postcode, street not found: if a street in that postcode sounds like what the
  caller said, returns `status: "confirm"` with `say: "Is that 26 Brookvale Manor, Aghalee?"` and
  `callerHouseNumberKept: true`. If Google has no place for that number, the `placeId` is
  `hn|<number>|<nearby Google placeId>`: Address Search (confirm) and Get Quote price from the nearby
  place in the same street and postcode, but every label keeps the caller's number.
- `place_id` is accepted as well as `placeId` when confirming.

After Call (`/voice/call-ended`): a new enquiry that ended with no `quoteId`, no booking link and a
pickup or destination sends one owner push (category "calls", sent even if that category is off):
"No price given — ring back <number>", with the journey, any `journeyDate` / `journeyTime`, and
the reason (`quoteFailReason`, otherwise fonio's `summary`). The reply includes `ownerAlerted`.
Check: `scripts/check-voice-address-guards.ts`.

### General address recognition (owner, 14 Dec 2026, PR #1190)
Address Search uses one rule set for every spoken address (`shared/voice-address-resolve.ts`):
- Spoken postcodes are collapsed before searching ("B T 6 7, 9 Z Z" → "BT67 9ZZ"); UK postcodes and Eircodes are both read.
- The caller's house number (and flat number) is kept. A result with another number is never read out; when only the street or a neighbouring house is known, the caller's number is carried on it (`hn|<number>|<placeId>`).
- A postcode / Eircode / town the caller gave must match. Small spelling slips are allowed ("Glengormly", "Carrickfergas"), and villages shown under their Royal Mail post town are accepted (Portadown → Craigavon, Comber → Newtownards).
- Misheard street names match by sound only inside the caller's own postcode or town ("Brookdown Manor, Aghalee" → Brookvale Manor). Road / Street / Drive / Avenue / Upper are different streets.
- A business or side street that only lists the street in its address is never used to place a house.
- Up to three follow-up look-ups (street + postcode, street + town, postcode); then `not_found` + `offerForm`.
- Hotels and landmarks: the place whose own name is what the caller said is preferred over bars, car parks or shops inside it ("Titanic Hotel Belfast", "SSE Arena"). Places at an airport ("Clayton Hotel Dublin Airport", "… car park") are not swapped for the terminal.
- Every result is a question ("Is that …?"); nothing is accepted without the caller's yes.
Booking link not delivered (owner, 14 Dec 2026): `/voice/send-link` records each failed attempt for the quote (WhatsApp or email didn't send, unusable number or email, link unavailable) and each success. At After Call, if the caller accepted the link, an attempt failed and nothing succeeded before the call ended, the owner gets one immediate push: "Booking link not delivered — ring back <number>" with journey, date/time, quoted price and why. Never for price-only calls, declined links, "book later", or a read-back still awaiting the caller's yes. One per quote and per call (`voice:link-delivery-alerted:*`). Check: `scripts/check-voice-link-delivery-alert.ts`.

Checks: `scripts/check-voice-address-corpus.ts` replays 76 real look-ups recorded from the booking server (`scripts/fixtures/voice-address-live.json`); `scripts/check-voice-missed-quote-alert.ts` sends fonio's After Call body and decrypts the owner's push.
