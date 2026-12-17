# Social Media Centre — Stage 3 Step 1: read-only Facebook connection

Approved by Colin on 17 Dec 2026. **Read-only.** The dashboard can look at the My Airport Taxi NI Facebook Page
(name, recent posts and, if Meta allows, scheduled posts) but has no way to post, edit, delete, advertise or
message. Publishing is a later, separately approved step.

## What Meta requires for this step

| Question | Answer |
| --- | --- |
| Permissions | `pages_show_list` and `pages_read_engagement` only. A key that carries any permission that can change something (`pages_manage_*`, `publish_*`, `ads_*`, messaging, `business_management`, WhatsApp) is **refused and never used**. |
| App Review | Not needed. The app is used only by its own admin on its own Page, so Meta's Standard Access is enough. |
| Business verification | Not needed for Standard Access. |
| Development mode | Fine for reading. Only publishing would need Live mode, and that's a later approval. |
| Instagram | Not connected. The design already treats Instagram as a second channel. The screen shows whether an Instagram professional account is linked to the Page whenever Meta reveals it. Connecting it later needs `instagram_basic`, read-only first. |

## Key renewal

- **Recommended: a business "system user" key.** Meta lets you set it to never expire, and it isn't tied to
  Colin's personal Facebook login, so a password change won't break it. Meta allows one standard system user
  without verification.
- **Alternative: a Page key** made from Colin's own long-lived login. It has no expiry date either, but it stops
  working if his password or Page role changes. Meta may also ask for the data access to be renewed (usually
  every 90 days) by logging in again.
- The dashboard's **Settings → Connections → Check connection** shows:
  - whether the key is still valid;
  - its expiry date, if any;
  - Meta's data-access renewal date;
  - its exact permissions.

## Costs

None. Meta charges nothing for reading Page data. The checks run inside the existing Cloudflare Worker, and
only when Colin taps **Check connection** or **Show recent Facebook posts**. There's no timer and no subscription.

## Where the key lives

Only as encrypted Cloudflare Worker secrets on the live Worker (`reimagined-octo-meme`):

| Secret | What |
| --- | --- |
| `SOCIAL_FACEBOOK_PAGE_TOKEN` | the read-only key |
| `SOCIAL_FACEBOOK_APP_ID` | the My Airport Taxi NI Meta app's id (the app that isn't used for WhatsApp) |
| `SOCIAL_FACEBOOK_APP_SECRET` | that app's secret; used so Meta can prove every request came from us (`appsecret_proof`) |

Rules:
- The key is never in GitHub, a workflow, a log, a PR or the dashboard.
- Secrets survive deploys.
- The staging Worker refuses to hold the key or the app secret, and its outbound guard blocks Facebook.
- WhatsApp's own Meta settings are separate and untouched.

## Switching on (after the PR is approved and merged)

1. **Colin, in Meta Business Suite** (about 15 minutes):
   1. Business settings → **Users → System users** → *Add*.
   2. Give the system user the My Airport Taxi NI **Page** with the narrowest access offered (view content, view insights).
   3. *Generate new token* for the My Airport Taxi NI app. Tick **only** `pages_show_list` and `pages_read_engagement`. Expiry: *Never*.
2. **Colin, in Cloudflare** (Workers → `reimagined-octo-meme` → Settings → Variables and Secrets → *Add*, type
   **Secret**): paste the three values above. Nobody else, including Claude, sees them.
3. **Claude**, after Colin's go-live:
   - set `SOCIAL_FACEBOOK_READ = "1"` and `SOCIAL_FACEBOOK_PAGE_ID` (the public Page id);
   - deploy;
   - tap **Check connection** from Colin's browser and confirm **Connected, read-only** with exactly the two permissions.

**Rollback:** set `SOCIAL_FACEBOOK_READ = "0"`, or delete the secret in Cloudflare. Removing the system user in Meta
cancels the key everywhere.

## Code

| Part | File |
| --- | --- |
| Channels (Facebook now, Instagram later), scope rules | `shared/social-channels.ts` |
| Read-only Meta reader | `workers/addresses/src/social-facebook-read.ts` |
| Owner routes `GET /owner/social/connections` and `/owner/social/facebook/posts` | `workers/addresses/src/social-centre.ts` |
| Settings → Connections card | `src/components/social-centre/OwnerSocialCentrePanel.tsx` |
| Checks | `scripts/check-social-facebook-read.ts` (`npm run check:social-facebook-read`) |
