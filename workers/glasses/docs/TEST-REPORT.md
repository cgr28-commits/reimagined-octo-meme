# Test report, Stages 1 to 4

15 December 2026. Invented bookings only.

## On the staging server

Run by GitHub against the deployed address after every change ([workflow](../../../.github/workflows/glasses-staging.yml)).

| Check | Result |
| --- | --- |
| Server tests: pairing, sessions, removal, owner and driver permissions, refused changes | 14 of 14 |
| iPhone-size page, Chromium | 5 of 5 |
| iPhone-size page, WebKit (Safari's engine, on Linux, not a real iPhone) | 5 of 5 |
| 69 refreshes from three pairs | 1 journey read and 1 money read, 116 store reads in all |
| Isolation: staging account only, no live store, email, payment or website address | Pass |

![The staging page at iPhone size](screens/staging-iphone.webp)

GitHub's own copies of these pictures are attached to each workflow run. The ones above are the same code run on the development machine.

## On the development machine

| Check | Result |
| --- | --- |
| Type check | Pass |
| Rules, reader and security tests (`npm test`) | 24 of 24 |
| Glasses screens (`npm run test:browser`) | 6 of 6, 37 screenshots, each looked at |
| **Meta's official automated gate** (`check-webapp.mjs`, toolkit of 14 Dec 2026) | Pass, no failures or warnings |
| Start-up, Meta's slow-device profile, 10 runs each (Phase 1 build) | First visit 2.0 s, later visits 1.0 s (Meta's targets: 5 s and 2 s) |
| Existing files changed | 0 |
| Existing site checks, 15 run (Phase 1) | 14 pass. `check-owner-dashboard-today-sections` fails in the same way on `main` without this work |
| Full website build (Phase 1) | Passes, with no glasses code, sitemap entry or robots line. Stand-in font files were used |

## Security tests cover

Every setting starts off; malformed settings fall back to off. Pairing codes expire, work once and are useless without the device's secret. Secrets are stored hashed. Switching off, removing a driver, removing glasses, 72 idle hours and 30 days each end access. Drivers receive only their own jobs, and no fare, payment reference, phone number, email, money, alerts or Smart Journey data. The privacy switches remove data at the server. Booking text cannot run as code. The app makes no request outside its own address. Status changes are locked even with Read only switched off; when unlocked for tests, a step needs the right driver, order, status and confirmation, and a repeat counts once.

The staging tests repeat the main ones over the internet: cookies that page scripts cannot read, a code that works only for the pair that showed it, one test room unable to open another, requests from other sites refused, and code guessing stopped.

## Faults found and fixed

- Opening a page at a particular tab jumped back to the first tab. Seen in the screenshots; the tests now check it.
- Pages with nothing to select left the next swipe nowhere to go.
- The money total took about half a second per refresh; now about 2 ms with matching totals.
- Selected tabs used dark lettering, which is see-through on this display and faded against a bright scene. They now use white on deep green.
- The invented staging day ran short late in the evening and failed a check. It is now tested at every hour.

## Not tested

| Item | Why |
| --- | --- |
| Meta's simulator browser extension | Could not be installed on the test machine. Meta's gate above runs the same shared checks. Try the extension on a laptop (README). |
| A real iPhone | Tested in Safari's engine on Linux, which is close but not the same |
| Mirrored iPhone notifications | Needs a real pair (see feasibility) |
| Real bookings | Not approved, not connected |

## Needs real glasses

Reading it in bright daylight and at night. Neural Band accuracy, including gloves and a hand on luggage. Whether a sign-in survives restarting the glasses. Battery over a working day. Behaviour when the phone loses signal in a terminal. How quickly the app reopens. Whether Back, pressed twice, leaves the app as Meta describes. Comfort while talking to a passenger.

## Screens

![Every screen](screens/all-screens.webp)
