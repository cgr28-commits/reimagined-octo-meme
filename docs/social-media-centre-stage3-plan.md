# Social Media Centre — Stage 3 plan (Facebook management)

Status: **plan only, for Colin's approval.** Nothing in this plan has been built, connected, published or paid for.
No Meta permission has been changed. Prepared 17 Dec 2026 for PR #1203; coordinated through issue #1208.

## 1. What Stage 3 adds

| Goal | How |
| --- | --- |
| Create, edit, approve and schedule posts | Already in Stage 2 (drafts, one-version approval, calendar). Stage 3 adds the Facebook connection. |
| Automatic publishing of approved posts | Cloudflare sends each approved post at its planned minute (see §3). Only posts Colin has approved, only while the master switch is on. |
| Reschedule and cancel | Moving or cancelling a post in the calendar changes Cloudflare's timer. Nothing waits on Facebook's own scheduler, so a cancel is instant and certain. |
| Branded images, captions, hashtags | Stage 2 pictures and caption rules, unchanged. |
| Published posts and performance | Read back from Facebook after each post, plus a daily insights read. |
| Success and failure notices | An Owner Dashboard notice for every post, and an email to bookings@ when a post fails or needs attention. |
| Duplicate prevention | One send per approved version, recorded before sending. An unclear reply from Facebook is never retried blindly; it is checked against the Page first. |
| Emergency stop | One switch in Settings stops all publishing at once. A second, server-side switch (`SOCIAL_PUBLISHING_ENABLED`) can only be turned on by a deploy. |

## 2. What Meta requires (researched 17 Dec 2026)

- **Permissions.** Publishing and scheduling as the Page uses `pages_manage_posts`, which depends on
  `pages_read_engagement` and `pages_show_list`. Performance figures need `read_insights`. Nothing else.
- **Scheduling on Facebook itself** is possible (`published=false` with `scheduled_publish_time`), but only
  between 10 minutes and 30 days ahead, and a scheduled fare post would keep its price while it waits.
  That's why §3 keeps the timer in Cloudflare.
- **App Review and business verification.** Meta requires App Review (Advanced Access) and business
  verification for apps used on *other people's* Pages. An app used only by its own admin on its own Page
  normally runs on Standard Access. **Not yet proven for this Page:** that is the purpose of the one approved
  test post (step 3 below).
- **Development mode.** Stage 1 kept the existing My Airport Taxi NI Meta app in development mode. Meta's
  documentation says content made by an app in development mode is visible **only to people with a role on
  the app**. Real publishing therefore needs the app switched to Live mode. That is a Meta setting change and
  needs Colin's approval. Going Live asks for a privacy policy link, an app icon and a category; the website's
  existing privacy page can be used.
- **Access key.** A Business Manager "system user" key limited to this one Page does not expire, and is
  harder to invalidate than a personal key. That is the recommended choice. A Page key made from a long-lived
  personal key also has no expiry date, but it stops if Colin's Facebook password or role changes.
  **Correction, 17 Dec (evening):** Meta's Pages API guide says a system-user key must also carry
  `business_management`. That is more than read-only.
  **Decision, 17 Dec (18:06):** Colin chose the personal Page key for the read-only connection, with exactly
  `pages_show_list` and `pages_read_engagement`. PR #1222 now accepts only that kind of key and refuses a
  system-user key outright. Its limits, and the automatic check that tells Colin when it stops working, are in
  [`social-media-centre-facebook-connection.md`](./social-media-centre-facebook-connection.md).
  **For publishing (not approved, not built):** the key is a separate decision at that stage. A personal Page
  key would need `pages_manage_posts` added by Colin's own login and would stop posting whenever his password
  changes. A system-user key avoids that but needs `business_management`. Either way the approved list in
  `shared/social-channels.ts` only changes with Colin's approval, one permission at a time.
- **Instagram (later).** Needs an Instagram professional account linked to the Facebook Page, plus
  `instagram_basic` and `instagram_content_publish`. The limit is 50 posts in 24 hours. Pictures must be at a
  public web address when sent; the Worker can serve each approved picture for that minute.
- **Reporting metrics are changing.** Meta removed the "impressions" metrics (Nov 2025) in favour of "views",
  and has announced further removals of reach metrics. Reports will use the current view metrics and show "not
  available" rather than fail if Meta removes another one.

## 3. How publishing will work

1. Colin approves an exact version (Stage 2). Any later edit cancels the approval.
2. At the planned minute, a Cloudflare timer (the Social Centre's own storage, no new cron) wakes the post.
3. Checks, in order:
   - master switch on;
   - server switch on;
   - approval still matches the text;
   - every content rule passes;
   - for fare posts, the live website quote is fetched again and must equal the approved price.
   
   **Any failure: the post is held, not sent, and Colin is told why.**
4. Send record saved **before** sending (post id + version). If one already exists, nothing is sent.
5. Send to the Page. Clear success: read the post back from Facebook and mark it "Published".
   Unclear reply (time-out, network): look for the post on the Page for up to 10 minutes; if it is not found,
   hold it as "Needs attention". It is never re-sent automatically.
6. Notice in the dashboard; email on failure or "Needs attention".

## 4. Reporting

- Per post: views, reactions, comments, shares and link clicks.
- Website visits, quote requests and paid bookings from Facebook: each linked post carries
  `utm_source=facebook&utm_medium=social&utm_campaign=<post id>`. The quote and booking records would need to
  keep that tag. **This touches the booking flow, so it is a separate approval, and is proposed only after the
  5 Jan Belfast–Dublin launch.** Posts that use the Page button instead of a link can't be attributed.
- Revenue: paid bookings carrying a Facebook tag, from the existing booking records (read-only).
- Weekly summary: best posts by enquiries and bookings first, views second, with recommendations.

## 5. Recommended content

Ideas are suggested from existing website data only:
- services (airport transfers, Business Class, golf, tours);
- upcoming events and concerts from the weekly events page;
- seasonal dates;
- Belfast and Dublin airport transfers.

Each idea is a draft for approval, never posted directly. Rules that cannot be switched off:
- no invented prices, availability, reviews or promotions;
- fares only from the live website quote, rechecked at sending;
- reviews only when marked genuine;
- no guest Wi-Fi;
- no personal name;
- existing branding;
- nothing that changes the website, so the SEO freeze is respected.

## 6. Costs

| Item | Cost |
| --- | --- |
| Meta Graph API (publishing, scheduling, insights) | No fee |
| Meta app Live mode, Standard Access | No fee |
| Cloudflare (timers, storage, one quote per fare post) | Within the current plan; expected £0 extra |
| Subscriptions / third-party schedulers | None needed |
| Optional AI-written caption suggestions | Not proposed; would be usage-based and need separate approval |

## 7. Steps and estimated effort

| Step | What | Colin's part | Build time |
| --- | --- | --- | --- |
| 0 | Merge Stage 2 with both switches off | Approve merge | — |
| 1 | Read-only connection: confirm the Page, read published posts, automatic check with an alert if it stops working (PR #1222) | Approve; about 30 minutes in Meta's developer tools to make the Page key, following the set-up guide; key entered as a Cloudflare secret (never in GitHub) | Built, in review |
| 2 | Publishing engine (§3) with both stop switches, duplicate guard and read-back. Tested on staging against a stand-in for Facebook | — | 3–4 days |
| 3 | One approved public test post; app switched to Live mode | Approve the post text and the Live-mode change | Same day |
| 4 | Success and failure notices | — | 1 day |
| 5 | Performance reports (views, engagement, best posts) | — | 2 days |
| 6 | Visit, quote and booking attribution | Separate approval (booking flow) | 2–3 days |
| 7 | Content recommendations | — | 2 days |
| Later | Instagram | Approve account and linking first | 2–3 days |

Smart Journey comes first: the 21 Dec review, the 22 Dec protection trial and the 5 Jan pilot launch. Stage 3
work fits around those and pauses on those dates. Steps 1–5 could be ready for approval in mid-January;
attribution follows the pilot launch.

## 8. Credentials

- The Page key lives only as an encrypted Cloudflare Worker secret (`SOCIAL_FACEBOOK_PAGE_TOKEN`, with the app's
  secret in `SOCIAL_FACEBOOK_APP_SECRET`), entered by Colin in Cloudflare. It is never written to the repository,
  a workflow, a log, a PR or the dashboard. The app's id is public and fixed in the code.
- The dashboard shows the connection's state, the Page name, the permissions on the key, its end date if it has
  one, and the automatic check's last result. It never shows a key.
- The staging Worker never receives it. Its outbound guard already blocks Facebook.
- WhatsApp's separate Meta integration is not touched.

## 9. What the read-only step leaves ready for later

Nothing below is built or switched on. It records how Step 1 was shaped so the later steps don't need it rebuilt.

**Facebook publishing (needs its own approval):**
- **Permissions are an explicit list** (`FACEBOOK_ALLOWED_PERMISSIONS`). Publishing would add one line,
  `pages_manage_posts`, with Colin's approval and its date beside it. A test pins the list, so it can't grow
  unnoticed.
- **So are the app and the requests.** `FACEBOOK_APP_ID` names the one app, and `FACEBOOK_APPROVED_READS` the
  only things that may be asked of Meta. Publishing would need its own approved list of writes, in its own
  module.
- **The key check runs before every use**, so a publishing key that had gained or lost a permission would be
  refused before anything was sent.
- **The automatic check and its alerts** (phone notification and email, once per event, retried until
  delivered) will watch a publishing key in the same way. It already proves a published post can be read and
  warns 14 days before the earlier of the key's end date and Meta's data-access deadline. The same delivery code can carry "post published",
  "post failed" and "needs attention" notices.
- **The reader stays read-only.** Publishing would be a separate module with its own switch
  (`SOCIAL_PUBLISHING_ENABLED`), so switching publishing off can never depend on code that also reads.
- **Which key publishes** is undecided. See "Access key" in section 2.

**Instagram (needs its own approval):**
- The channel is already described next to Facebook (`SOCIAL_CHANNELS.instagram`, not connectable), and the
  Connections card already has its row. `@myairporttaxini` is recorded.
- Once Facebook is connected, the card reports whether the Page is linked to `@myairporttaxini`, when Meta
  reveals it. That is the first thing Instagram needs.
- Colin's part, when he wants it: make `@myairporttaxini` a professional (Business) account and link it to the
  Facebook Page.
- Then, read-only first: `instagram_basic` added to the approved list. Publishing later:
  `instagram_content_publish`. Each is its own approval.

## 10. Limitations

- Meta can change permissions, review rules or metrics with little notice. Reports degrade to
  "not available" rather than failing.
- Insights arrive with a delay of several hours, and reach figures are estimates.
- If Cloudflare is unavailable at a planned minute, the post goes when it recovers, or is held if more than
  an hour late.
- Attribution covers linked posts only.
- Instagram cannot post a picture that is not at a public address, and Reels and Stories are out of scope.

## 11. Decisions for Colin

- [x] Merge Stage 2 with both switches off (approved and done 17 Dec, #1203), then the owner-only dashboard (#1221)
- [x] Step 1, read-only connection: approved 17 Dec with a personal Page key carrying only `pages_show_list` and
      `pages_read_engagement` (PR #1222, draft until its safeguards are independently reviewed)
- [x] `public_profile`, which Meta adds to every key made by logging in: approved 17 Dec (19:15) as allowed but
      not required. Colin's personal profile is never retrieved, stored or displayed; only the separate,
      never-used Meta app is accepted; Instagram stays disconnected
- [x] 17 Dec (19:18): the automatic check must prove a published post can be read and warn before Meta's
      data-access deadline, without scheduled posts, Instagram or any added permission
- [x] 17 Dec (19:52), after the independent review: merge and deploy #1222 with the Facebook connection switched
      off; zero published posts is a warning, not healthy; the read-only Instagram-linked question stays
- [ ] Make the key with the guide, one step at a time, and store it in Cloudflare
- [ ] Separate approval before the real connection is switched on
- [ ] Later, separately: the publishing permission and key; Live mode plus one public test post; attribution in
      the booking flow; Instagram
