# Feasibility: Meta Ray-Ban Display

Checked 15 December 2026 against Meta's developer site and its official toolkit (commit of 14 December 2026). Meta calls features "supported" only for current software, so anything marked *device* still needs trying on real glasses.

**Verdict: suitable for a glanceable, read-only business display. Not suitable as the only way to hear about an urgent alert.**

| Question | Answer | Status |
| --- | --- | --- |
| Display | 600 x 600, one eye, light is added to the view, so black is see-through. 30 updates a second. | Supported |
| Design rules | Dark cards, not bright full backgrounds. Never colour alone. Meta advises against text under 14 px and prefers 18 px or more; this app's smallest is 18 px. | Supported |
| Neural Band and temple touchpad | Swipes arrive as arrow keys, the index pinch as Enter, and Back steps the browser's history (five pages at most). Two quick Backs leave the app. | Supported |
| Typing and dictation | System handwriting, dictation and keyboard open on ordinary text boxes, but **not password boxes**. This app needs no typing: it pairs with a code shown on the glasses. | Supported, not used |
| Sign-in | Ordinary web sessions. Meta says not to keep tokens or personal details in browser storage, so the plan is an HttpOnly cookie. Meta does not document how long the glasses keep cookies. | Supported, lifetime is *device* |
| Connection to our API | Ordinary HTTPS requests over the glasses' Wi-Fi or the phone. | Supported |
| Refreshing | Works while the app is open and visible. Stops when hidden, as Meta requires. | Supported |
| **Notifications** | Meta's Build page (19 September 2026) lists notifications under "not yet supported" for web apps. The newer pages do not add them. | **Unsupported** |
| **Alerts with the app closed** | Not possible from this app. See below. | **Unsupported** |
| Alerts with the app open | A banner plus an Alerts page. | Built |
| Sound | Speech and audio playback exist; left out to avoid sounding alerts beside passengers. | Supported, not used |
| Camera and microphone | Possible only for verified developers or approved apps. This app never asks, and its page policy blocks both. | Not used, blocked |
| Location and speed | Available through the phone with permission. Could pause the screen while driving; needs your approval because it reads location. | Supported, not used |
| Offline | The app itself could open offline. Phase 1 does not store it, and passenger details are never stored. | Supported, left for Stage 4 |
| iPhone | Works with the Meta AI app v272 or later. Glasses need software v125 or later. | Supported |
| UK | On sale from £749 including the Neural Band, since autumn 2026. | Available |
| Private use | Developer Mode in the Meta AI app, then add the app by QR code or address. It shows as unverified. No app review for this route. | Supported |
| Other drivers | Each needs Developer Mode, or the app goes through Meta's review to be released normally. | Supported, decision later |
| Meta's simulator | Official Chrome extension for a computer. Shows the see-through display and sends the same keys. It cannot test real gestures, readability outdoors, or battery. | Supported |
| Battery | Up to 6 hours mixed use for glasses and 18 for the band, by Meta's figures. No figure exists for this app. | *Device* |

## Alerts when the app is closed

1. **iPhone, today.** The Owner Dashboard already notifies the iPhone. That stays the alert you rely on.
2. **WhatsApp to the owner, possible later.** The glasses show incoming WhatsApp messages themselves. The existing WhatsApp account could message the owner for urgent items only. Meta can charge per message, so it is not built, and it needs approval.
3. **iPhone notifications mirrored to the glasses.** Reported in November 2026 as "coming soon" from Meta. If it arrives, the dashboard's existing notifications may appear with no extra work. Do not plan on it.

## Driving

The app is for standing in arrivals or sitting parked. The prototype has a "Paused while driving" page with no passenger details. Nothing switches it on automatically yet, so until a speed check is approved the rule is simply not to use it while driving.

## Sources

Meta: [Web Apps](https://developers.meta.com/wearables/web-apps/), [build](https://wearables.developer.meta.com/docs/develop/webapps/build/), [display](https://wearables.developer.meta.com/docs/develop/webapps/build/display-and-layout/), [input](https://wearables.developer.meta.com/docs/develop/webapps/build/input-and-navigation/), [storage](https://wearables.developer.meta.com/docs/develop/webapps/build/storage-and-offline-support/), [setup](https://wearables.developer.meta.com/docs/develop/webapps/setup), [testing](https://wearables.developer.meta.com/docs/develop/webapps/test/), [FAQ](https://developers.meta.com/wearables/faq/), [toolkit](https://github.com/facebookincubator/meta-wearables-webapp), [UK shop](https://www.meta.com/gb/ai-glasses/meta-ray-ban-display/). Other: [UploadVR on gestures](https://www.uploadvr.com/meta-ray-ban-display-review/), [Hinty on mirrored notifications](https://www.hinty.eu/blog/meta-ray-ban-display-apps).
