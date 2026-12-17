# Read-only Facebook connection: set-up guide

**Status:** prepared for Colin on 17 Dec 2026. PR #1222 is a draft and switched off. **Nothing in this guide needs doing until #1222 has been reviewed and approved.**

## What this connection does

It lets your dashboard *look at* the My Airport Taxi NI Facebook Page: its name, its recent posts and whether the key is still healthy.

It cannot post, schedule, edit or delete anything, and it cannot touch posts you've already scheduled on Facebook. It has no advertising, messaging, Instagram or WhatsApp access. Publishing is a later step that needs your separate approval.

Cost: **£0**. Meta doesn't charge for this, and nothing runs on a timer. Facebook is only contacted when you tap a button.

## One decision first: which kind of key

A "key" is a long password that Meta issues for one purpose. There are two ways to make one. Both are read-only for your Page.

| | **A. Business key** (recommended) | **B. Personal Page key** |
| --- | --- | --- |
| Made in | Meta Business settings, about 10 minutes | Meta's developer tools, more steps |
| Permissions on the key | `pages_show_list`, `pages_read_engagement` **and `business_management`** | `pages_show_list`, `pages_read_engagement` only |
| Can it post, edit, delete, advertise or message? | No | No |
| Expires? | Never | No end date, but it belongs to your own Facebook login. A password change can cancel it, and Meta may ask you to renew access about every 90 days |
| Needs your extra approval? | Yes, for `business_management` | No |

**Why option A has a third permission.** Meta's documentation says a key made for a business "system user" must also carry `business_management` before it may read a Page. That permission covers the business portfolio's own settings. It is not a publishing permission, but it is more than read-only, so:

- the dashboard **refuses** a key carrying it unless you approve that (it is off by default);
- with your approval it is accepted on a business key only, never on a personal one;
- it never unlocks a publishing, advertising or messaging permission. Those are refused whatever is approved;
- the dashboard never uses it. Every request it makes is a read of your one Page.

**Recommendation: A.** It doesn't expire and doesn't depend on your personal login. What the extra permission can reach is limited to what you give the system user in step 4 (one Page and one app). If you would rather keep to exactly two permissions, choose B and I'll write out its full steps.

Neither route has been tried with a real key yet, because no key exists. The **Check connection** button reports exactly what Meta issued, so any mismatch shows up straight away.

## What you'll need

- A laptop. Meta's Business settings are awkward on a phone.
- Your Facebook login for the business portfolio that owns the Page. Meta asks you to confirm it's you with your passkey (fingerprint, face or screen lock) when you open Business settings.
- Your Cloudflare login.
- About 20 minutes.

**The one rule:** the key goes from Meta's screen into Cloudflare and nowhere else. Never into chat, email, WhatsApp, Notes or GitHub. Claude never needs to see it and must not be shown it.

If you make a mistake with the permissions, nothing bad happens. The dashboard refuses the key and tells you which permission to remove (picture in Part 3).

## Part 1: Create the key in Meta (option A)

1. Go to `business.facebook.com/latest/settings` and confirm it's you when Meta asks. Check the business portfolio shown at the top left is the one that owns the My Airport Taxi NI Page.
2. In the left menu choose **Users → System users**.
   - **If a system user is already listed, stop and tell me its name.** Don't change, rename or remove it. It may be the one WhatsApp uses. Meta allows one ordinary system user and one admin system user on an app like yours, so we may need to decide together how to proceed.
3. Click **Add**. Name it `MATNI dashboard read-only`. Role: **Employee** (not Admin). Create it.
4. Select the new system user and click **Assign assets**.
   - **Pages** → My Airport Taxi NI → Partial access → switch on **Community activity** only. Leave Content, Messages and calls, Ads, Insights, Revenue and Everything off. Meta only lets a key read a Page's posts if its user has at least this task. The key still can't reply to or remove comments, because it won't carry the permission for that.
   - **Apps** → My Airport Taxi NI (the app that is *not* used for WhatsApp) → **Manage app**.
   - Click **Assign assets** to save. Reload the page until the app shows "Full control". Meta says this can take a few minutes.
   - If the Page or the app isn't offered in the list, stop and tell me.
5. Click **Generate token** (some screens say "Generate new token").
   - App: **My Airport Taxi NI**.
   - Token expiration: **Never**.
   - Permissions: tick exactly these three and nothing else:
     - `business_management`
     - `pages_show_list`
     - `pages_read_engagement`
   - Do not tick anything containing `manage_posts`, `manage_engagement`, `publish`, `ads`, `messaging`, `whatsapp` or `instagram`.
   - If one of the three isn't in the list, stop and tell me.
6. Click **Generate token**. Meta shows the key **once**. Copy it and go straight to Part 2.
7. In another tab open `developers.facebook.com` → **My Apps** → My Airport Taxi NI → **App settings → Basic**. You need two values from here:
   - **App ID** (a number).
   - **App secret**: click **Show**. Meta asks you to confirm it's you.
8. Back in Business settings, **Accounts → Pages** → My Airport Taxi NI. Note the **Page ID**, the number under its name. It isn't secret. Send it to me in chat when you've finished.

## Part 2: Put three values into Cloudflare

Saving a secret makes Cloudflare re-publish the live Worker with the same code and the new setting. So:

0. **Tell me first** ("adding the Facebook key now"). I'll confirm no other deployment is running and record it on #1208.
1. Go to `dash.cloudflare.com` and open your main account, not the one named "My Airport Taxi NI Staging".
2. **Workers & Pages** → `reimagined-octo-meme` → **Settings**.
3. Under **Variables and Secrets** click **Add**.
4. Add these three. For each one choose type **Secret**, type the name exactly and paste the value:

   | Variable name | Value |
   | --- | --- |
   | `SOCIAL_FACEBOOK_PAGE_TOKEN` | the key from Part 1, step 6 |
   | `SOCIAL_FACEBOOK_APP_ID` | the App ID |
   | `SOCIAL_FACEBOOK_APP_SECRET` | the App secret |

   Use **Add variable** for the second and third.
5. Click **Deploy**. From then on the values are hidden. Nobody can read them back, including me.
6. Copy any ordinary word so the key is no longer on your clipboard, and close the Meta tab that showed it.

## Part 3: Switch on and check

With your go-live, I then:

- set the connection switch on and enter your Page ID;
- set the approval for `business_management` (option A only);
- deploy, coordinated on #1208, and check production before and after.

You can check it yourself at any time. In your dashboard tap **More → Social Media Centre → Settings** and scroll to **Connections**.

The pictures below are the real screens, running against a stand-in for Facebook with a sample Page and sample posts. No real key exists yet.

| 1. More → Social Media Centre | 2. Settings → Connections |
| --- | --- |
| ![The More menu](./social-media-centre/connection-00-more-menu.webp) | ![The Settings screen](./social-media-centre/connection-01-settings-screen.webp) |

| Before you tap | After **Check connection** |
| --- | --- |
| ![Connections card before checking](./social-media-centre/connection-02-not-checked.webp) | ![Connected, read-only](./social-media-centre/connection-04-connected.webp) |

With a business key (option A) the permissions line also lists `business_management`, and a line underneath says you approved it.

**Show recent Facebook posts** lists what is on your Page now. Facebook doesn't show scheduled posts to a read-only key, and the screen says so:

![Recent posts](./social-media-centre/connection-05-recent-posts.webp)

### What each result means

| It says | Meaning | What to do |
| --- | --- | --- |
| **Connected, read-only** | Working. | Nothing. |
| **Key refused** | The key can do more than read. The message names the permission. | Make a new key without it (Part 1, step 5), store it (Part 2), then revoke the old one. |
| **Permission missing** | One of the read permissions wasn't ticked. | Make a new key with all of them. |
| **Wrong Page** | Meta wouldn't open your Page with this key. | Check Part 1, step 4. |
| **Key not valid** | Revoked, expired, or made for a different app. | Make a new key. |
| **Not connected** | The three values aren't in Cloudflare yet. | Part 2. |
| **Off** | The connection hasn't been switched on. | Part 3. |
| **Couldn't check** | Facebook didn't answer. | Try again later. |

A key with a publishing permission is refused like this, and the button for reading posts disappears:

![Key refused](./social-media-centre/connection-06-key-refused.webp)

Until Part 3 is done it simply says it is off:

![Switched off](./social-media-centre/connection-03-off.webp)

## Looking after the key

- **Renewal:** a business key set to "Never" has nothing to renew. It stops only if you revoke it, remove the system user or remove the app. **Check connection** shows its state, its end date if it has one, and its exact permissions.
- **To cancel it at once:** Business settings → Users → System users → select it → **Revoke tokens**. Then ask me to switch the connection off, or delete the three secrets in Cloudflare.
- **If the key is ever pasted somewhere it shouldn't be:** revoke it straight away and make a new one.

## Your Instagram account (@myairporttaxini)

You asked on 17 Dec for your new Instagram account to be added. It is now recorded as the business's Instagram account, and the Connections card names it:

- It shows as **Instagram · @myairporttaxini**, with the label **Later**.
- Nothing connects to Instagram, and the key in this guide carries no Instagram permission.
- Once Facebook is connected, the card also tells you whether your Facebook Page is linked to @myairporttaxini, to a different account, or to none, if Meta reveals it.

Connecting Instagram is a later step with its own approval. Meta will need two things first, both in your own hands:

1. @myairporttaxini set up as a **professional (Business)** account. Personal accounts can't be connected.
2. That account **linked to the My Airport Taxi NI Facebook Page**.

It has not been added to the website or to your Facebook Page. Those are public changes, and the website is under the SEO freeze until the January review.

## What stays exactly as it is

- No publishing, scheduling, editing or deleting. Posts already scheduled on Facebook aren't touched.
- No advertising and no spending.
- Instagram is not connected. @myairporttaxini is recorded and marked "Later".
- WhatsApp's own Meta set-up is separate and untouched.
- The Meta app stays in development mode. No Meta review is requested.

## About the pictures

They come from the dashboard's own code, run in an isolated test with a stand-in for Facebook (iPhone 15 Pro size, Safari's engine).

There are no pictures of Meta's or Cloudflare's own screens. Meta asks for your passkey before it shows Business settings, and that is yours alone to give. If a name on Meta's screen doesn't match this guide, stop and send me a photo of the screen, as long as no key is showing.

---

## For reviewers

### Meta requirements

| Question | Answer |
| --- | --- |
| Read permissions | `pages_show_list`, `pages_read_engagement`. |
| `business_management` | Meta's Pages API guide: "If using a business system user in your API requests, the business_management permission is required." Refused by default. Accepted only with `SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE = "1"` and only on a `SYSTEM_USER` key. |
| Refused always | Anything that can change something: `pages_manage_*`, `publish_*`, `ads_*`, messaging, WhatsApp, Instagram publishing. |
| Page task for the system user | Reading a Page's posts needs one of CREATE_CONTENT, MANAGE or MODERATE. The guide uses MODERATE ("Community activity"), which can't create posts. |
| App Review, business verification | Not expected: own Page, own app, Standard Access, development mode. To be confirmed when the real key is checked. |
| System user limit | One system user and one admin system user at this access level. |
| Instagram | Designed in as a second channel. `SOCIAL_INSTAGRAM_USERNAME = "myairporttaxini"` is recorded and compared with the Page's linked account when Meta reveals it; nothing connects. Later it needs a professional account linked to the Page and `instagram_basic`, read-only first. Meta's Instagram guide lists `ads_management` and `ads_read` as also needed when the role on the Page comes through the business portfolio, so the key for Instagram is a separate decision. |

### Where the key lives

Encrypted Cloudflare Worker secrets on the live Worker only: `SOCIAL_FACEBOOK_PAGE_TOKEN`, `SOCIAL_FACEBOOK_APP_ID`, `SOCIAL_FACEBOOK_APP_SECRET`.

- Never in GitHub, a workflow, a log, a PR or the dashboard.
- Secrets survive deploys.
- The staging Worker's forbidden-secret list includes the key and the app secret, and its outbound guard blocks Facebook.
- Every request carries `appsecret_proof`. A system-user key is exchanged for the Page's own key in memory, per request.

### Settings (all in `wrangler.toml`, all off in this PR)

| Setting | Off | On |
| --- | --- | --- |
| `SOCIAL_FACEBOOK_READ` | `"0"`: Meta is never called | `"1"` |
| `SOCIAL_FACEBOOK_PAGE_ID` | empty | the public Page id |
| `SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE` | `"0"`: a key with `business_management` is refused | `"1"`: accepted on a system-user key only |
| `SOCIAL_INSTAGRAM_USERNAME` | — | `"myairporttaxini"`: shown and compared only |

### Code and checks

| Part | File |
| --- | --- |
| Channels (Facebook now, Instagram later), scope rules | `shared/social-channels.ts` |
| Read-only Meta reader | `workers/addresses/src/social-facebook-read.ts` |
| Owner routes `GET /owner/social/connections` and `/owner/social/facebook/posts` | `workers/addresses/src/social-centre.ts` |
| Settings → Connections card | `src/components/social-centre/OwnerSocialCentrePanel.tsx` |
| Checks, 12 tests, no network | `scripts/check-social-facebook-read.ts` (`npm run check:social-facebook-read`) |
| Pictures | `scripts/social-centre/harness.ts` (stand-in for Meta) and `scripts/social-centre/screens-connection.mjs` |

### Sources

- Meta, system-user keys: <https://developers.facebook.com/documentation/facebook-login/guides/access-tokens>
- Meta, Pages API and `business_management` for system users: <https://developers.facebook.com/documentation/pages-api/manage-pages>
- Meta, tasks needed to read a Page's posts: <https://developers.facebook.com/docs/graph-api/reference/page/feed>
- Meta, system user limits by access level: <https://developers.facebook.com/documentation/ads-commerce/marketing-api/get-started/authorization>
- Cloudflare, adding a secret in the dashboard: <https://developers.cloudflare.com/workers/configuration/secrets/>
- Meta, Instagram content publishing requirements: <https://developers.facebook.com/documentation/instagram-platform/content-publishing>
