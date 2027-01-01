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

## Stage 2: production copy alongside (done 19 Dec 2026, prepare-only approval)
- `site-production-cloudflare.yml` (run on demand) takes the **exact files of the latest GitHub Pages
  deploy from main** and serves them from `matni-site` in the main account, on its workers.dev address
  only. That address is owner-only and noindex (the Worker locks every `*.workers.dev` host).
- Checks on every run: 401 without sign-in; parity with the live site (373 URLs, 0 differences on
  19 Dec); and `check-cloudflare-copy-browser.mjs`, a desktop + mobile browser run where the browser asks
  for www.myairporttaxini.co.uk and is answered from the Cloudflare copy, so origin, Google key referrer
  and API allowed-origin are exactly as after the switch. Real address search and real fares from the live
  API; booking form reached with fictional details, stopped before payment; owner dashboard, contact page,
  WhatsApp link, 301s. Every write (bookings, checkout, messages, Ads conversions, fraud events) is
  blocked and never sent.

## Stage 3: switch the domain (approved by Colin for Monday 21 Dec 2026, with conditions)
Colin's conditions: GoDaddy stays the registrar; export and back up every DNS record first; verify MX,
SPF, DKIM and DMARC; check DNSSEC before the nameserver change; SSL certificate active before any web
traffic moves; events-feed token set; latest site changes in the copy; quiet booking period; other
deployments paused (hold on #1208); GitHub Pages kept as the fallback; no staging password or noindex on
the real domain. After: all 373 URLs again, quotes, booking forms, Stripe, WhatsApp, email in and out,
Ads tracking, dashboard, mobile; 24 hours of monitoring and real cost figures before the repo goes private.
No new spending without his approval.

Checked 19 Dec: **DNSSEC is off** (no DS record at Nominet), so nothing needs disabling before the
nameserver change. Public records seen: apex A ×4 (GitHub Pages), `www` CNAME `cgr28-commits.github.io`,
MX `smtp.secureserver.net` (0) and `mailstore1.secureserver.net` (10), SPF
`v=spf1 include:secureserver.net -all`, DMARC `p=reject`, Resend DKIM `resend._domainkey`, and the
`send` subdomain MX to Amazon SES (Resend). The full list comes from GoDaddy's export on the day.
The domain's DNS is at **GoDaddy** (`ns63/ns64.domaincontrol.com`). A Worker can only take the domain
once the zone is on Cloudflare (free plan, no cost).
1. **Add the zone to Cloudflare (free)** in the main account. Cloudflare imports the DNS records.
   Compare every record with GoDaddy's export before going further, especially email: MX
   (`smtp.secureserver.net`, `mailstore1.secureserver.net`), SPF, DKIM/DMARC and any Resend, Google or
   Titan verification records. All records **DNS only (grey cloud)** to start, `www` still a CNAME to
   `cgr28-commits.github.io`. At this point nothing changes for customers or email.
2. **Colin changes the nameservers at GoDaddy** to the two Cloudflare gives. Usually active within an
   hour or two (can take up to 24 h); the site and email keep working throughout because the records are
   identical.
3. **The switch (about 5 minutes):** attach `www.myairporttaxini.co.uk` as a Custom Domain of
   `matni-site`, plus a redirect from the bare domain to `www` exactly as today. Then remove the
   workers.dev lock for the real domain only (already automatic: the lock applies to `*.workers.dev`).
4. Check straight away: the browser check against the real domain, parity, a quote, the booking form,
   dashboard, driver page, events; `site-watchdog.yml` every 15 minutes; Search Console inspect the
   homepage and one transfer page; watch coverage for 48 hours.
5. From the switch on, `deploy-pages.yml` also publishes the same files to `matni-site` on every push to
   main (added in the switch PR), and GitHub Pages stays deployed as the fallback.

## Rollback (tested before stage 3)
| Problem | Action | Time |
|---|---|---|
| Anything wrong after the switch | Remove the Custom Domain from `matni-site` and set `www` back to the CNAME `cgr28-commits.github.io` in Cloudflare DNS (GitHub Pages is still deployed and unchanged) | Minutes |
| Problem with the zone itself (email, a missing record) | Fix the record in Cloudflare; as a last resort Colin sets GoDaddy's nameservers back | Minutes to hours |
| A page differs | Redeploy `matni-site` from the previous commit (`wrangler rollback`), or roll back as above | Minutes |
| Staging misbehaves | Nothing to do for customers: staging is a separate account and owner-only | – |

Rehearsed on staging 19 Dec 2026 (run with `rehearse_rollback`): deployed version B, rolled back to A with
`wrangler rollback`, A answered again in **9 seconds**, site 200 afterwards.

## After the switch
- GitHub Pages stays as the fallback until Colin decides on the repository (private, then a clean new
  one). Making the repository private turns GitHub Pages off, so it comes **after** the switch.
- Before going private: merge the events-feed change and add the `EVENTS_FEED_TOKEN` Worker secret.
