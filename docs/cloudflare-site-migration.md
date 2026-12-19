# Moving the website from GitHub Pages to Cloudflare: runbook

Status: **stage 1 (staging) only.** Every step marked ⛔ needs Colin's explicit approval. Nothing here
changes DNS, makes the repository private, buys anything or switches production hosting on its own.

## What moves and what doesn't
- **Moves:** the static website (`out/`, the same build `deploy-pages.yml` publishes today).
- **Doesn't move:** the Cloudflare Worker (`reimagined-octo-meme`) behind bookings, payments (Stripe),
  WhatsApp, Fonio, the owner dashboard API and the driver portal. Their addresses don't change, so
  Stripe, Meta and Fonio webhooks need no change.

## Stage 1: staging (approved 19 Dec 2026)
1. Push to `claude/cloudflare-site-staging` (or run "Website staging on Cloudflare"). The workflow
   builds the site, deploys `matni-site-staging` to the **staging account**, owner-only (sign in as
   `owner` with the staging owner key) and noindex, then runs `scripts/check-hosting-parity.mjs`
   against the live site. The summary lists any URL that answers differently.
2. Fix every parity difference before going further. Status codes, redirects, titles, canonicals,
   robots and `<h1>` must match.
3. Owner check on staging: homepage, a quote, the booking form up to the payment page (**stop before
   paying**: staging uses the live booking API), the dashboard sign-in page and the driver page.

## Stage 2: production host alongside (⛔)
1. Deploy the same Worker to the **production** account as `matni-site` with `SITE_STAGING` unset,
   on its workers.dev address only. GitHub Pages keeps serving the live domain.
2. Run the parity check against it (no auth).

## Stage 3: switch the domain (⛔, about 5 minutes, no downtime)
1. A day before: lower the TTL on `www` and the apex record (if not already proxied by Cloudflare).
2. Add `www.myairporttaxini.co.uk` (and the apex redirect) as a Custom Domain / route of `matni-site`.
3. Check straight away: homepage, a transfer page, `/sitemap.xml`, `/robots.txt`, a quote, the booking
   form, the dashboard, the driver page, the events page. `site-watchdog.yml` keeps checking every 15
   minutes.
4. Search Console: inspect the homepage and one transfer page. Watch coverage for 48 hours.
5. Keep GitHub Pages running and untouched until the repository decision.

## Rollback (tested before stage 3)
| Problem | Action | Time |
|---|---|---|
| Anything wrong after the switch | Remove the custom domain / route from `matni-site`, which points `www` back at GitHub Pages (still deployed and unchanged) | Minutes |
| A page differs | Redeploy `matni-site` from the previous commit (`wrangler rollback`), or roll back as above | Minutes |
| Staging misbehaves | Nothing to do for customers: staging is a separate account and owner-only | – |

The rollback is rehearsed on staging first: deploy, roll back with `wrangler rollback`, and confirm the
earlier version answers.

## After the switch
- GitHub Pages stays as the fallback until Colin decides on the repository (private, then a clean new
  one). Making the repository private turns GitHub Pages off, so it comes **after** the switch.
- Before going private: merge the events-feed change and add the `EVENTS_FEED_TOKEN` Worker secret.
