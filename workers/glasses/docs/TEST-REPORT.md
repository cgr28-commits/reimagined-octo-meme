# Test report, Phase 1

15 December 2026. Invented data only. Chrome for Testing 158 on Linux.

| Check | Result |
| --- | --- |
| Type check | Pass |
| Rules and security tests (`npm test`) | 18 of 18 |
| Browser tests (`npm run test:browser`) | 6 of 6, 37 screenshots, each looked at |
| **Meta's official automated gate** (`check-webapp.mjs`, toolkit of 14 Dec 2026) | Pass, no failures or warnings, all 16 shared display checks |
| Start-up, Meta's slow-device profile, 10 runs each | First visit 2.0 s, later visits 1.0 s (Meta's targets: 5 s and 2 s) |
| Download | 67 KB in 5 requests (limits: 300 KB, 15 requests) |
| Existing files changed | 0 |
| Existing site checks, 15 run | 14 pass. `check-owner-dashboard-today-sections` fails in the same way on `main` without this work |
| Full website build | Passes, 228 pages, no glasses code, sitemap entry or robots line. Google Fonts cannot be reached from the test machine, so stand-in font files were used |
| Same tests against open PR #1195's shared code | Type check and 18 of 18 |

## Security tests cover

Every setting starts off; malformed settings fall back to off. Pairing codes expire, work once and are useless without the device's secret. Secrets are stored hashed. Switching off, removing a driver, removing glasses, 72 idle hours and 30 days each end access. Drivers receive only their own jobs, and no fare, payment reference, phone number, email, money, alerts or Smart Journey data. The privacy switches remove data at the server. Booking text cannot run as code. The app makes no request outside its own address. Status changes are locked even with Read only switched off; when unlocked for tests, a step needs the right driver, order, status and confirmation, and a repeat counts once.

These test the rules as code in a browser. They are not a test of a deployed server, because there is none yet.

## Faults found and fixed

- Opening a page at a particular tab jumped back to the first tab. Seen in the screenshots; the tests now check it.
- Pages with nothing to select left the next swipe nowhere to go.
- The money total took about half a second per refresh; now about 2 ms with matching totals.

## Not tested

| Item | Why |
| --- | --- |
| Meta's simulator browser extension | Could not be installed on the test machine. Meta's gate above runs the same shared checks. Try the extension on a laptop (README). |
| Safari on a real iPhone (the simulator page) | No Safari here; phone size tested in Chrome only |

## Needs real glasses

Reading it in bright daylight and at night. Neural Band accuracy, including gloves and a hand on luggage. Whether a sign-in survives restarting the glasses. Battery over a working day. Behaviour when the phone loses signal in a terminal. How quickly the app reopens. Whether Back, pressed twice, leaves the app as Meta describes. Comfort while talking to a passenger.

## Screens

![Every screen](screens/all-screens.webp)
