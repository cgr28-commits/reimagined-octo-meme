# Read-only Facebook connection: set-up guide

**Status:** prepared for Colin on 17 Dec 2026 (evening), for the option he chose: a personal Page key ("option B"). PR #1222 is a draft and everything is switched off.

**Nothing in this guide should be done yet.** Two things come first:

1. Colin's answer on `public_profile` (see "Limits of this kind of key", point 1). Until it is approved the dashboard refuses every key made this way.
2. The independent review of #1222.

## What this connection does

It lets your dashboard *look at* the My Airport Taxi NI Facebook Page: its name, its recent posts and whether the key still works.

It cannot post, schedule, edit or delete anything. It cannot touch posts you've already scheduled on Facebook. It has no advertising, messaging, Instagram or WhatsApp access. Publishing is a later step that needs your separate approval.

Cost: **£0**. Meta doesn't charge for this. The automatic check described below is a handful of small requests a day and sits well inside your existing Cloudflare plan.

## What the dashboard accepts, and nothing else

| Rule | What it means |
| --- | --- |
| Approved permissions | Exactly `pages_show_list` and `pages_read_engagement`. This is a written list in the code, not a filter for "bad" names. A key carrying anything that isn't on the list is refused and never used. |
| One kind of key | Only the Page's own key. A personal-login key or a business key is refused. |
| One Page | The key must belong to the My Airport Taxi NI Page, and Meta must confirm that your login gave the app that Page only: not other Pages, and not "all Pages, including future ones". |
| Reads only | Every request is a read of that one Page. There is no code that can write to Facebook. |

If any rule fails, nothing is read from your Page and the card tells you which rule and why.

## Limits of this kind of key

Please read these before starting. You asked me to confirm them first.

1. **Meta adds a third permission that can't be removed: `public_profile`.** Every key made by logging in to Facebook carries it. It covers the name and profile picture of the login that made the key. The dashboard never asks for either. Because it isn't on your approved list, the dashboard currently **refuses** such a key (picture 7 below). Option B only works if you approve adding `public_profile` to the list. If you'd rather not, the alternative is the business key, which avoids `public_profile` but needs `business_management` instead.
2. **The key depends on your personal Facebook login.** It stops working if you change your Facebook password, remove the app from your Facebook account, lose your admin role on the Page, or if Facebook resets your login for security. Meta doesn't tell anyone when that happens. The automatic check below is there so that you are told.
3. **When it stops, the fix is a new key.** That means repeating Parts 1 and 2 of this guide, about 20 minutes.
4. **No routine renewal is expected.** A key made with the full guide has no end date, and Meta lists both permissions among those that don't expire. Earlier I said access might need renewing about every 90 days. Meta's list doesn't support that, so I've withdrawn it. It can't be proven until a real key has run for a few months, and the automatic check will tell you either way.
5. **Two temporary keys appear on your screen while you make it.** One lasts about an hour, one about 60 days. Neither is stored anywhere. The 60-day one can't be cancelled without also cancelling the Page key, so treat it carefully and let it lapse.
6. **Posts you've scheduled on Facebook probably won't show.** Meta appears to need a publishing permission to list them. The card says so instead of failing.
7. **It isn't the right key for automatic publishing later.** Publishing needs its own permission and your separate approval, and a key tied to one person's login is a weak base for unattended posting. We'll decide the key for publishing at that stage.
8. **The first real key is the first real test.** Everything has been tested against a stand-in for Meta that answers the way Meta's documentation says. If Meta's real answer is different, the key is refused. That is the safe direction, and I'd bring the detail back to you and the reviewer instead of loosening a rule.

## If it stops working: the automatic check

Once the connection is on, Cloudflare checks it for you:

- every 6 hours while it's working, and every hour while it isn't;
- each check is two reads (what the key is, and your Page's name);
- **you get a phone notification and an email when it stops working**, one message when it is working again, and an early warning if a key turns out to have an end date;
- one message per event. No hourly reminders;
- nothing is sent while you're still setting up. Alerts start once the connection has worked for the first time;
- if Meta is simply unreachable, it waits for three failed checks in a row before telling you.

The email goes to the same address as your other dashboard alerts (bookings@). The phone notification needs dashboard notifications switched on, on your iPhone. A message only counts as sent when it is reported delivered. If one doesn't get through it is tried again each hour.

This is what the email says when a password change has cancelled the key:

> **Subject: Facebook connection has stopped working**
>
> Your dashboard's read-only Facebook connection has stopped working. It was checked on 17 December at 17:29.
>
> What the check found: Key not valid. Your Facebook password was changed after the key was made, which cancels it. A new read-only key is needed. (Meta code 190/460)
>
> Your Social Media Centre itself is unaffected: drafts, approvals and the calendar all still work. Nothing is published automatically, and nothing on Facebook has been changed.
>
> What to do: In your dashboard: More → Social Media Centre → Settings → Connections → Check connection. If it still isn't working, make a new key by following the set-up guide: (link to this guide)
>
> You'll get one more message when it is working again.

The dashboard shows it too (pictures 8 and 9 below).

## What you'll need

- A laptop. Meta's developer tools are awkward on a phone.
- Your own Facebook login, the one that manages the Page.
- Your Cloudflare login.
- About 30 minutes.

**The one rule:** the Page key goes from Meta's screen into Cloudflare and nowhere else. Never into chat, email, WhatsApp, Notes or GitHub. I never need to see a key and must not be shown one, so I won't look at your screen during Parts 1 and 2. You can ask me anything as you go, and you can send me a photo of a screen as long as no key is showing.

If you make a mistake, nothing bad happens. The dashboard refuses the key and tells you what to change.

## Which Meta app to use

Your developer account has two apps called **My Airport Taxi NI**, plus "Airport Taxi NI Test", which belongs to WhatsApp testing. I looked at their settings pages on 17 Dec (no keys are shown there) and changed nothing.

| App | State | Use it? |
| --- | --- | --- |
| My Airport Taxi NI, App ID ending **3872** | Never used. Development mode. Both read permissions available. | **Yes.** A key made here starts clean. |
| My Airport Taxi NI, App ID ending **1939** | Used for the earlier connection test. Its permissions page shows a posting permission (`pages_manage_posts`) was used then, so your login gave it more than read-only. Facebook adds old access to every new key, so a key made here would be refused unless that access is removed first. | Not for this. See "Tidying up" at the end. |
| Airport Taxi NI Test | WhatsApp testing. | **No. Leave it alone.** |

## Part 1: Make the key (in Meta's developer tools)

Do these in one sitting. Three long keys appear along the way. I call them key 1, key 2 and the Page key.

1. Open `https://developers.facebook.com/tools/explorer/1828952528073872/`. That address opens Meta's "Graph API Explorer" with the right app already chosen. On the right-hand side, check **Meta App** says My Airport Taxi NI. Both apps have that name, so step 5 is where you confirm it's the right one.
2. Under **User or Page**, choose **User Token**.
   - Do **not** choose "Get Page Access Token". That shortcut can add extra permissions.
3. Under **Permissions**, click **Add a Permission** and tick exactly two: `pages_show_list` and `pages_read_engagement`. They are in the group called "Events Groups Pages".
   - `public_profile` is already listed. That's the one Meta always adds.
   - If anything else is listed, remove it with its ✕ before going on.
4. Click **Generate Access Token**. Facebook opens its own window.
   - Continue as yourself.
   - When it asks which Pages: choose **current Pages only** (not "all current and future Pages") and tick **My Airport Taxi NI** only.
   - Before you confirm, read what it lists. It should mention showing a list of your Pages, reading content posted on the Page, and your name and profile picture. **If it mentions creating or managing posts, comments, ads or messages, press Cancel and tell me.**
   - Confirm. The Explorer now shows **key 1** in the "Access Token" box. It lasts about an hour.
5. Click the small ⓘ beside key 1, then **Open in Access Token Tool**. Check three things on that page:
   - **App ID** ends 3872.
   - **Scopes** lists `pages_show_list`, `pages_read_engagement` and `public_profile`, and nothing else.
   - **Granular scopes** shows one number beside each of the two Page permissions. That number is your **Page ID**. It isn't secret. Write it down and send it to me in chat when you've finished.
6. Scroll to the bottom of that page and click **Extend Access Token**. Facebook asks for your password. A new key appears: **key 2**, good for about 60 days. Copy it.
7. Go back to the Explorer tab. Delete key 1 from the "Access Token" box and paste key 2 in its place.
8. In the address line beside **GET**, replace what's there with your Page ID followed by `?fields=access_token`, for example `123456789?fields=access_token`. Click **Submit**.
   - The answer contains `"access_token": "…"`. The long value between the quote marks is the **Page key**. Copy it, without the quote marks.
   - If you get an error instead, stop and tell me the error number. It contains no key.
9. Check the Page key before storing it. Open `https://developers.facebook.com/tools/debug/accesstoken/`, paste the Page key and click **Debug**. You should see:
   - **Type:** Page.
   - **Page ID:** your Page.
   - **Expires:** Never. If it shows a time or date, step 6 didn't take. Repeat steps 6 to 9.
   - **Scopes:** the same three as before.
10. Keep that tab open and go to Part 2. You also need two values from the app: open `https://developers.facebook.com/apps/1828952528073872/settings/basic/`.
    - **App ID:** the number at the top.
    - **App secret:** click **Show**. Facebook asks for your password again.

## Part 2: Put three values into Cloudflare

Saving a secret makes Cloudflare re-publish the live Worker with the same code and the new setting. So:

0. **Tell me first** ("adding the Facebook key now"). I'll confirm no other deployment is running and record it on #1208.
1. Go to `dash.cloudflare.com` and open your main account, not the one named "My Airport Taxi NI Staging".
2. **Workers & Pages** → `reimagined-octo-meme` → **Settings**.
3. Under **Variables and Secrets** click **Add**.
4. Add these three. For each one choose type **Secret**, type the name exactly and paste the value:

   | Variable name | Value |
   | --- | --- |
   | `SOCIAL_FACEBOOK_PAGE_TOKEN` | the Page key from Part 1, step 8 |
   | `SOCIAL_FACEBOOK_APP_ID` | the App ID |
   | `SOCIAL_FACEBOOK_APP_SECRET` | the App secret |

   Use **Add variable** for the second and third.
5. Click **Deploy**. From then on the values are hidden. Nobody can read them back, including me.
6. Copy any ordinary word so no key is left on your clipboard, and close the Meta tabs. Don't save key 1 or key 2 anywhere.

## Part 3: Switch on and check

With your go-live, I then:

- enter your Page ID and set the connection switch on;
- deploy, coordinated on #1208, and check production before and after.

You can check it yourself at any time. In your dashboard tap **More → Social Media Centre → Settings** and scroll to **Connections**.

The pictures below are the real screens, running against a stand-in for Facebook with a sample Page and sample posts. No real key exists yet.

| 1. More → Social Media Centre | 2. Settings → Connections |
| --- | --- |
| ![The More menu](./social-media-centre/connection-00-more-menu.webp) | ![The Settings screen](./social-media-centre/connection-01-settings-screen.webp) |

| 3. Before you tap | 4. After **Check connection** |
| --- | --- |
| ![Connections card before checking](./social-media-centre/connection-02-not-checked.webp) | ![Connected, read-only](./social-media-centre/connection-04-connected.webp) |

**Show recent Facebook posts** lists what is on your Page now:

![5. Recent posts](./social-media-centre/connection-05-recent-posts.webp)

### What each result means

| It says | Meaning | What to do |
| --- | --- | --- |
| **Connected, read-only** | Working. | Nothing. |
| **Key refused** | The key, or the login behind it, covers more than you approved. The message names the permission, or says the login was given other Pages or all Pages. | Make a new key (Part 1), store it (Part 2). |
| **Permission missing** | One of the two permissions wasn't ticked. | Make a new key with both. |
| **Wrong Page** | The key belongs to a different Page. | Make a new key, choosing My Airport Taxi NI. |
| **Key not valid** | Cancelled, expired, made for a different app, or not a Page key. The message says which. | Make a new key. |
| **Not connected** | The three values aren't in Cloudflare yet. | Part 2. |
| **Off** | The connection hasn't been switched on. | Part 3. |
| **Couldn't check** | Facebook didn't answer. | Try again later. |

A key with a posting permission is refused, and the button for reading posts disappears:

![6. Key refused: posting permission](./social-media-centre/connection-06-key-refused.webp)

A key carrying `public_profile` is refused in the same way until you approve it:

![7. Key refused: public_profile](./social-media-centre/connection-07-public-profile-refused.webp)

When the automatic check has found the key cancelled, the card says why, since when, and that you were told:

![8. Stopped working](./social-media-centre/connection-08-stopped-working.webp)

The Overview shows it as well, with a button to Settings:

![9. Overview notice](./social-media-centre/connection-09-overview-notice.webp)

Until Part 3 is done the card simply says it is off:

![Switched off](./social-media-centre/connection-03-off.webp)

## Looking after the key

- **To cancel it at once:** on Facebook, go to **Settings & privacy → Settings → Business integrations**, find My Airport Taxi NI and remove it. Every key made for that app stops working. Then ask me to switch the connection off, or delete the three secrets in Cloudflare.
- **If a key is ever pasted somewhere it shouldn't be:** cancel it the same way, straight away, and make a new one.
- **If you change your Facebook password:** expect the "stopped working" alert within about 6 hours. Make a new key when it suits you.

## Tidying up (optional, your choice)

The older app, App ID ending 1939, may still have the wider access your login gave it during the earlier test. No key for it is stored in this repository or in the Worker's settings file. You can remove that access in the same place: **Business integrations → My Airport Taxi NI → Remove**. Once the new key exists, two entries with the same name may be listed, so check the date before removing one. I haven't touched it.

## Your Instagram account (@myairporttaxini)

You asked on 17 Dec for your new Instagram account to be added. It is recorded as the business's Instagram account, and the Connections card names it:

- It shows as **Instagram · @myairporttaxini**, with the label **Later**.
- Nothing connects to Instagram, and no Instagram permission is on the approved list.
- Once Facebook is connected, the card also tells you whether your Facebook Page is linked to @myairporttaxini, to a different account, or to none, if Meta reveals it.

Connecting Instagram is a later step with its own approval. Meta will need two things first, both in your own hands:

1. @myairporttaxini set up as a **professional (Business)** account. Personal accounts can't be connected.
2. That account **linked to the My Airport Taxi NI Facebook Page**.

It has not been added to the website or to your Facebook Page. Those are public changes, and the website is under the SEO freeze until the January review.

## What stays exactly as it is

- No publishing, scheduling, editing or deleting. Posts already scheduled on Facebook aren't touched.
- No advertising settings and no spending.
- Instagram is not connected. @myairporttaxini is recorded and marked "Later".
- WhatsApp's own set-up is separate and untouched: different app, different keys, different code.
- The Meta app stays in development mode. No Meta review is requested.

## About the pictures

They come from the dashboard's own code, run in an isolated test with a stand-in for Facebook (iPhone 15 Pro size, Safari's engine; run 50129596770, 43 of 43 browser checks). The alerts behind pictures 8 and 9 were raised by the real automatic check against that stand-in and recorded by the test. Nothing was sent.

There are no pictures of Meta's or Cloudflare's own screens, because those screens show keys. If a name on Meta's screen doesn't match this guide, stop and tell me what you see.

---

## For reviewers

### The rules, where they live, and what proves them

| Rule | Enforced in | Checked by |
| --- | --- | --- |
| Explicit approved list: `pages_show_list`, `pages_read_engagement`. `public_profile` is named but **not** approved. | `FACEBOOK_ALLOWED_PERMISSIONS` in `shared/social-channels.ts`; `refusedScopes = scopes not on the list` in `verifyFacebookKey` | 17 extra permissions tried one at a time, including harmless-looking ones and an invented one; a permission present only in `granular_scopes`; the list itself is pinned by a test |
| Page key only | `type !== "PAGE"` refused. The system-user path, the key exchange and `SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE` are removed | USER, SYSTEM_USER, APP and missing types; no request ever asks Meta for a key |
| One Page | `profile_id` must be present and equal to `SOCIAL_FACEBOOK_PAGE_ID`; each Page permission must have a `granular_scopes` entry, and every entry for it must list exactly that Page | other Page, two Pages, "all Pages" (no `target_ids`), no entry, empty list, a second entry naming another Page, numeric ids |
| Reads only, one host | A single `fetch` call site: `GET`, `https://graph.facebook.com`, `redirect: "manual"`, key in the Authorization header, `appsecret_proof` on every call | every recorded request inspected; a 302 answer is treated as a failure |
| No secret leaves | Meta's error text is never passed on, only its error numbers with wording written here; anything in Meta's permission lists that isn't shaped like a permission name is shown as "(unrecognised)" and refused; nothing is logged by the reader | a stand-in error message containing the key and secret never appears in any output, alert, stored record or log line |
| Fail closed | Any rule not confirmed by Meta means "not connected". Nothing is read from the Page | each refusal asserts that only the key check was called |

### The automatic check

| Question | Answer |
| --- | --- |
| Where | `workers/addresses/src/social-connection-watch.ts`, called from the Worker's `scheduled` handler on the existing hourly trigger (`30 * * * *`). One line and one import added to `index.ts`. |
| Inert unless | `SOCIAL_CENTRE_ENABLED = "1"`, the `SOCIAL_CENTRE` binding exists, and `SOCIAL_FACEBOOK_READ = "1"`. It does not run on staging (`scheduled` returns early there). |
| What it calls | `facebookConnectionStatus` in the reader, so every rule above applies. Two `GET`s per check. |
| State | One record, `connection-health:facebook`, in the Social Centre Durable Object. The decision to alert is made inside the object, one request at a time. |
| Alerts | Phone notification (`notifyOwnerPush`, `ignorePrefs`, as the live-site check does) and email (`trySendOwnerOperationalEmail`). Once per event. |
| Delivery | A channel counts only when it reports delivery. Failed channels are retried hourly: the email until delivered (24 tries at most), the notification three times. A claim step stops two overlapping runs both sending. |
| Not alerted | Before the connection has worked once; Meta unreachable fewer than three checks in a row; a recovery when the "stopped" alert never reached the owner. |
| `GET /owner/social/connections` | Reads the record for the card. It stores nothing and alerts nobody. |

### Settings (all in `wrangler.toml`, all off in this PR)

| Setting | Off | On |
| --- | --- | --- |
| `SOCIAL_FACEBOOK_READ` | `"0"`: Meta is never called, the automatic check does nothing | `"1"` |
| `SOCIAL_FACEBOOK_PAGE_ID` | empty | the public Page id |
| `SOCIAL_INSTAGRAM_USERNAME` | n/a | `"myairporttaxini"`: shown and compared only |

Secrets, on the live Worker only: `SOCIAL_FACEBOOK_PAGE_TOKEN`, `SOCIAL_FACEBOOK_APP_ID`, `SOCIAL_FACEBOOK_APP_SECRET`. Never in GitHub, a workflow, a log, a PR or the dashboard. The staging Worker's forbidden-secret list includes the key and the app secret, and its outbound guard blocks Facebook.

### Not yet proven with a real key

No real key exists, so these rest on Meta's documentation and a stand-in:

1. That Meta's answer for a **Page** key includes `granular_scopes` with `target_ids`. Meta documents the field and shows it for a user key. If it is absent the key is refused.
2. That the Page's `published_posts` can be read with these two permissions. If not, the connection still shows as connected and the posts button reports Meta's error number.
3. What happens at Meta's data-access date (about 90 days after the login). Meta lists both permissions as non-expiring. The card shows the date without relying on it.
4. That the Graph API Explorer will issue a key for the never-used app without further set-up. If it won't, step 4 of Part 1 fails at once and nothing has been stored.
5. Whether scheduled posts are visible.

### Code and checks

| Part | File |
| --- | --- |
| Approved list, channel descriptions, alert rules (pure functions) | `shared/social-channels.ts` |
| Read-only Meta reader | `workers/addresses/src/social-facebook-read.ts` |
| Automatic check and alert delivery | `workers/addresses/src/social-connection-watch.ts` |
| The check's record | `workers/addresses/src/social-centre-do.ts` (`health-*` requests) |
| Owner routes `GET /owner/social/connections` and `/owner/social/facebook/posts` | `workers/addresses/src/social-centre.ts` |
| Connections card and Overview notice | `src/components/social-centre/OwnerSocialCentrePanel.tsx` |
| Checks, 26 tests, no network | `scripts/check-social-facebook-read.ts` (`npm run check:social-facebook-read`) |
| Pictures and browser checks | `scripts/social-centre/harness.ts` (stand-in for Meta) and `scripts/social-centre/screens-connection.mjs` |

### Sources

- Meta, what a key check returns (`profile_id`, `scopes`, `granular_scopes`): <https://developers.facebook.com/docs/graph-api/reference/debug_token/>
- Meta, long-lived keys and Page keys with no end date: <https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived>
- Meta, user, Page and system-user keys: <https://developers.facebook.com/docs/facebook-login/guides/access-tokens>
- Meta, sample key check showing `public_profile` and granular scopes; "Facebook will not notify you that an access token has become invalid": <https://developers.facebook.com/docs/facebook-login/guides/access-tokens/debugging>
- Meta, error numbers (190 and its sub-numbers 458, 459, 460, 463, 464, 467, 492): <https://developers.facebook.com/docs/graph-api/guides/error-handling>
- Meta, making and extending a key in the Graph API Explorer: <https://developers.facebook.com/docs/marketing-apis/overview/authentication>
- Meta, Pages API and `business_management` for system users: <https://developers.facebook.com/documentation/pages-api/manage-pages>
- Meta, tasks needed to read a Page's posts: <https://developers.facebook.com/docs/graph-api/reference/page/feed>
- Cloudflare, adding a secret in the dashboard: <https://developers.cloudflare.com/workers/configuration/secrets/>
