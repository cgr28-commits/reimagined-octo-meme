# Private preview: owner guide

The preview is a **private test copy** of the Concerts & Events pages, the artist / tour pages and
the Event / Business Class request service.

- It runs in your separate **"My Airport Taxi NI Staging"** Cloudflare account, with its own storage.
- It cannot take real money, email real customers or your bookings mailbox, or touch live bookings.
- The live website, live Worker and live storage are not involved.

It is deployed from the development branch by the GitHub workflow
**Deploy Bespoke Preview (isolated account)**. You do not need to run any commands.

## Where secrets go

**Never paste a key into chat, email, a commit or a document.** Keys go in one place only:

1. GitHub → this repository → **Settings** → **Secrets and variables** → **Actions**.
2. Under **Repository secrets**, press **New repository secret**.
3. Type the name exactly as written below, paste the value, press **Add secret**.

GitHub never shows a saved secret again. To change one, open it and press **Update secret**.
After adding or changing a secret, run the workflow again (see "Run it" below).

No GitHub protection rule needs changing for any of this.

## What is already set (checked 8 Dec 2026)

| Item | State |
|---|---|
| `BESPOKE_PREVIEW_OWNER_KEY` | Set. You sign in to the preview Owner Dashboard with it |
| `BESPOKE_PREVIEW_TESTER_EMAIL` | Set. The only inbox the preview may email, and the only customer who can pay |
| Stripe test keys on the preview Worker | Present, from your earlier payment staging |
| Stripe webhook for the preview Worker | **Not set.** Test payments confirm when the customer's page returns, but Stripe's own confirmation is not tested yet |
| `BESPOKE_PREVIEW_STRIPE_…` secrets in GitHub | Not set |

## 1. Preview Owner Dashboard key

Only needed if you want to replace the key.

1. Make a new passphrase of **24 or more characters** in your password manager. It must not be
   your live owner key or driver key: the deploy refuses those.
2. Save it as the repository secret `BESPOKE_PREVIEW_OWNER_KEY`.
3. Run the workflow again. Open the preview with your private link, go to `/owner/`, and sign in
   with the new key.

## 2. Stripe test keys

Use a Stripe **sandbox**. Its keys start with `pk_test_` and `sk_test_` and cannot move money.
The deploy stops if a key is not a test key, and your live Stripe keys are never copied to the preview.

1. In the Stripe Dashboard, open the **account picker** and choose **Sandboxes**. Open the sandbox
   you want the preview to use, or create one (for example "Website preview").
2. Inside the sandbox, go to **Developers → API keys**.
3. Copy the **Publishable key** (`pk_test_…`) and save it as `BESPOKE_PREVIEW_STRIPE_PUBLISHABLE_KEY`.
4. Reveal and copy the **Secret key** (`sk_test_…`) and save it as `BESPOKE_PREVIEW_STRIPE_SECRET_KEY`.
   Use the sandbox's standard secret key, not a restricted key.
5. Run the workflow again.

That is all. On that run the deploy:

- puts the two test keys on the preview Worker;
- creates the sandbox webhook for the preview Worker by itself and stores its signing secret
  straight on the preview Worker (it is never printed or shown);
- skips the older "stripe-sandbox" step, so no approval is asked for.

Stripe's menu names change from time to time. If a label differs, look for "Sandboxes" in the
account picker and "API keys" in the developer area of that sandbox.

### Setting the webhook by hand instead (optional)

Only if you prefer to create it yourself. It must be in the **same sandbox** as the two keys.

1. In the sandbox, open **Workbench → Webhooks** and press **Create new destination**.
2. Choose **Events on your account**, select these four events, then **Continue**:
   `checkout.session.completed`, `checkout.session.expired`,
   `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`.
3. Choose **Webhook**. Endpoint URL:
   `https://reimagined-octo-meme-bespoke-preview.my-airport-taxi-ni-staging.workers.dev/payments/stripe-webhook`
4. Press **Create destination**, then **Reveal** the signing secret (`whsec_…`).
5. Save it as `BESPOKE_PREVIEW_STRIPE_WEBHOOK_SECRET` and run the workflow again.

## 3. Optional: real test emails

`BESPOKE_PREVIEW_RESEND_API_KEY`: a separate Resend key with **Sending access** only. With it the
preview sends its test emails to the tester inbox. Every other address stays blocked.

## Run it

GitHub → **Actions** → **Deploy Bespoke Preview (isolated account)** → **Run workflow** → choose the
development branch → **Run workflow**.

Two tick boxes are for Concerts & Events:

- **Events: after deploying, run one booking through the Stripe SANDBOX**: deploys, then runs the
  sandbox journey below.
- **Events: run the sandbox booking on the preview as it is now**: runs the journey without deploying.

## The sandbox journey

One real booking through the Stripe sandbox, run by GitHub on a test machine:

1. A Concerts & Events request: to the event at 18:30, collection at 00:45 the next day, to a
   different address. The customer is your tester inbox.
2. Your manual quotation (£185), issued with the preview owner key.
3. Checkout, then payment with **Stripe's published test card** on the real card page.
4. Checks: booking confirmed; one payment; one booking reference; two driver jobs, the collection
   dated the following day, each with its own route; repeating the page check changes nothing.
5. With a webhook set: the customer closes the browser straight after paying, and the booking must
   confirm from Stripe's webhook alone; Stripe's own log must show the event delivered; Stripe then
   re-sends the same event twice and nothing changes; three forged webhooks (wrong, missing and
   day-old signatures) are refused; and the totals are exactly one payment, one booking, two driver
   jobs and one confirmation email.

It refuses to start unless the Worker is the preview Worker with Stripe test keys. It prints no
key, address, link or token. The result is a table at the top of the workflow run. Each run leaves
one test request ("Sandbox journey test …") in the preview dashboard and sends its test emails to
the tester inbox.

### Testing by hand

1. Open the preview with your private link and send a request from the Concerts & Events form,
   using the tester inbox as the email address.
2. In the preview Owner Dashboard → More → Concerts & Events · Business Class, open the request and
   send a quotation.
3. Open the quotation from the email in the same browser, accept and pay with the test card
   `4242 4242 4242 4242`, any future expiry date, any three-digit security code. Never a real card.
4. The dashboard shows the booking as Confirmed, with a "Journeys" section listing each driver job.

Other Stripe test cards: declined `4000 0000 0000 0002`; 3-D Secure `4000 0025 0000 3155`.

## Things to know

- **Private link:** the website only opens through your private link. The link sets a cookie on that
  browser for 30 days. Open quotation emails in the same browser (Safari on your iPhone).
- **Bot check:** the preview uses Cloudflare's always-pass test widget, so it shows "Success" without
  a challenge. The live site uses its own real widget.
- **Address suggestions** use your existing Google Places key, stored as a secret on the preview Worker.
- **Refunds** cannot be tried on the preview: the refund screen needs a setting the preview is
  deliberately not given. Cancelling and refunding a two-journey booking is covered by the automated
  checks (`npm run check:event-journeys`).
- **To remove the preview:** delete the Worker `reimagined-octo-meme-bespoke-preview`, the Pages project
  `matni-bespoke-preview` and the two KV namespaces named `matni-bespoke-preview-…` in the Staging account.

## Going live is separate

Nothing here switches anything on for the public. That needs your explicit approval. The switches
are listed in `docs/events-activation-and-publishing.md`.
