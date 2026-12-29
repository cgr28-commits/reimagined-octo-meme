/**
 * Belfast–Dublin pilot card: the emergency stop in a real browser at phone width, against the isolated harness.
 * Never touches the live site or the live Worker: every request that is not for the harness is blocked and counted.
 *
 *   npx tsx scripts/pilot-stop-card-harness.ts      # in another terminal, then:
 *   PILOT_CARD_OUT=/tmp/pilot-card node scripts/pilot-stop-card-screens.mjs
 *
 * PILOT_CARD_BROWSER=chromium|webkit (default chromium). PILOT_CARD_CHROME=/path/to/chrome uses an installed Chrome.
 * PILOT_CARD_PLAYWRIGHT=/path/to/playwright-core uses a Playwright installed elsewhere.
 * Prints one line per check and exits non-zero if any fails.
 */
import { mkdirSync } from "node:fs";

const { chromium, webkit, devices } = await import(process.env.PILOT_CARD_PLAYWRIGHT || "playwright");
const BASE = (process.env.PILOT_CARD_URL || "http://127.0.0.1:8797").replace(/\/+$/, "");
const OUT = process.env.PILOT_CARD_OUT || "/tmp/pilot-card";
const ENGINE = process.env.PILOT_CARD_BROWSER === "webkit" ? "webkit" : "chromium";
mkdirSync(OUT, { recursive: true });

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
const harness = async (path) => {
  const r = await fetch(`${BASE}/harness/${path}`);
  if (!r.ok) throw new Error(`harness ${path}: HTTP ${r.status}`);
  return r.json();
};

const browser = await (ENGINE === "webkit" ? webkit : chromium).launch(process.env.PILOT_CARD_CHROME && ENGINE === "chromium" ? { executablePath: process.env.PILOT_CARD_CHROME } : {});
try {
  const { defaultBrowserType, ...device } = devices["iPhone 15 Pro"];
  void defaultBrowserType;
  const context = await browser.newContext(device);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const outside = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith(BASE) || u.startsWith("data:") || u.startsWith("blob:")) return r.continue();
    outside.push(u);
    return r.abort();
  });

  const card = page.locator('[data-sj="corridor-pilot"]');
  const part = (name) => card.locator(`[data-sj="${name}"]`);
  const open = async () => {
    await page.goto(`${BASE}/`, { waitUntil: "load" });
    await part("pilot-toggle").waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-sj="pilot-toggle"]')?.hasAttribute("disabled"));
  };
  const status = async () => (await card.locator('[data-sj="pilot-toggle"]').locator("xpath=preceding-sibling::span").innerText()).replace(/\s+/g, " ").trim();
  const shot = async (name) => {
    await page.waitForTimeout(250);
    await card.screenshot({ path: `${OUT}/${ENGINE}-${name}.png` });
  };
  const noSideways = async (label) => {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`${label}: no sideways scrolling at phone width`, over <= 1, `overflow ${over}px`);
  };
  const tall = async (name, label) => {
    const box = await part(name).boundingBox();
    check(`${label}: the button is big enough to tap (44 px or more)`, !!box && box.height >= 44, `${box ? Math.round(box.height) : "?"}px high`);
  };
  const pressStop = async () => {
    await part("pilot-stop-ask").click();
    await part("pilot-stop").waitFor();
    await part("pilot-stop").click();
  };

  // 1. Live: no stop, the hint says which control is instant.
  await harness("reset");
  await open();
  check("Live: the card says the pilot is On and shows no stop notice", /\bOn$/.test(await status()) && (await part("pilot-stop-on").count()) === 0, await status());
  check("Live: the card says the emergency stop works everywhere at once, and that the other switches can take up to a minute", /works everywhere at once/.test(await part("pilot-stop-hint").innerText()) && /up to a minute/.test(await part("pilot-stop-hint").innerText()));
  await tall("pilot-stop-ask", "Emergency stop");
  await noSideways("Live");
  await shot("1-live");

  // 2. Stop: two taps (ask, then confirm); confirmed by the ledger.
  await part("pilot-stop-ask").click();
  check("Emergency stop asks to be confirmed before it does anything", (await part("pilot-stop").innerText()).trim() === "Confirm emergency stop" && (await harness("state")).ledgerStopped === false);
  await tall("pilot-stop", "Confirm emergency stop");
  await part("pilot-stop").click();
  await part("pilot-stop-on").waitFor();
  const stopped = await harness("state");
  check("Stopped: the card says the stop is ON everywhere, and the ledger holds it", /ON everywhere/.test(await part("pilot-stop-on").innerText()) && stopped.ledgerStopped === true && stopped.settingsCopyStopped === true);
  check("Stopped: the card says unpaid discounted pages are closed and confirmed bookings and payments being made are honoured", /unpaid discounted payment pages are closed. Bookings already confirmed and payments already being made are honoured/.test(await part("pilot-stop-on").innerText()));
  check("Stopped: the pilot reads Stopped and the button becomes Lift emergency stop", /Stopped$/.test(await status()) && (await part("pilot-resume").innerText()).trim() === "Lift emergency stop", await status());
  await tall("pilot-resume", "Lift emergency stop");
  await noSideways("Stopped");
  await shot("2-stopped");
  await open();
  check("Stopped: opening the dashboard again shows the stop", /ON everywhere/.test(await part("pilot-stop-on").innerText()));

  // 3. A lift that cannot be stored lifts nothing, and says so beside the button.
  await harness("ledger?mode=down");
  await part("pilot-resume").click();
  await part("pilot-stop-error").waitFor();
  check("Lift not stored: the card says it is still on, beside the button", /could not be lifted just now\. It is still on\. Try again\./.test(await part("pilot-stop-error").innerText()));
  await part("pilot-stop-unreadable").waitFor();
  check("Lift not stored: the card says the stop cannot be checked and fares are refused meanwhile", /showing as on/.test(await part("pilot-stop-unreadable").innerText()) && /refused until it can be/.test(await part("pilot-stop-unreadable").innerText()));
  await noSideways("Lift not stored");
  await shot("3-lift-not-stored");
  await harness("ledger?mode=up");
  check("Lift not stored: nothing was lifted", (await harness("state")).ledgerStopped === true);

  // 4. The lift, pressed again with the ledger back.
  await part("pilot-resume").click();
  await part("pilot-stop-ask").waitFor();
  const lifted = await harness("state");
  check("Lifted: the stop notice and the error are gone and the pilot reads On again", (await part("pilot-stop-on").count()) === 0 && (await part("pilot-stop-error").count()) === 0 && /\bOn$/.test(await status()) && lifted.ledgerStopped === false && lifted.settingsCopyStopped === false, await status());
  await shot("4-lifted");

  // 5. A lift still on its way to this location (its settings copy still says "stopped").
  await harness("copy?stopped=1");
  await open();
  await part("pilot-stop-lifting").waitFor();
  check("Lift on its way: the card says the stop is still showing here although lifted centrally, with no alarm", /lifted centrally/.test(await part("pilot-stop-lifting").innerText()) && /up to a minute/.test(await part("pilot-stop-lifting").innerText()) && (await part("pilot-stop-on").count()) === 0);
  await noSideways("Lift on its way");
  await shot("5-lift-on-its-way");
  await part("pilot-resume").click();
  await part("pilot-stop-ask").waitFor();
  check("Lift on its way: pressing Lift again clears it", (await part("pilot-stop-lifting").count()) === 0 && (await harness("state")).settingsCopyStopped === false);

  // 6. A stop that cannot be confirmed: said plainly, beside the button, and the button stays ready to press again.
  await harness("ledger?mode=down");
  await pressStop();
  await part("pilot-stop-error").waitFor();
  check("Stop not confirmed: the card says it could NOT be confirmed and to press again", /could NOT be confirmed\. Press it again now\./.test(await part("pilot-stop-error").innerText()));
  check("Stop not confirmed: the card does not claim the stop is on, and the Confirm button is still there", (await part("pilot-stop-on").count()) === 0 && (await part("pilot-stop").count()) === 1 && (await part("pilot-stop").innerText()).trim() === "Confirm emergency stop");
  check("Stop not confirmed: the card says fares are refused while the stop cannot be checked, and the pilot reads Paused", /refused until it can be/.test(await part("pilot-stop-unreadable").innerText()) && /Paused$/.test(await status()), await status());
  const errorBox = await part("pilot-stop-error").boundingBox();
  const buttonBox = await part("pilot-stop").boundingBox();
  check("Stop not confirmed: the message is directly under the button, on screen without scrolling the card", !!errorBox && !!buttonBox && errorBox.y >= buttonBox.y && errorBox.y - (buttonBox.y + buttonBox.height) < 60, errorBox && buttonBox ? `${Math.round(errorBox.y - (buttonBox.y + buttonBox.height))}px below` : "?");
  await noSideways("Stop not confirmed");
  await shot("6-stop-not-confirmed");
  await harness("ledger?mode=up");
  check("Stop not confirmed: nothing was changed", (await harness("state")).ledgerStopped === false && (await harness("state")).settingsCopyStopped === false);
  await part("pilot-stop").click();
  await part("pilot-stop-on").waitFor();
  check("Pressed again with the ledger back: confirmed, and the earlier message is gone", /ON everywhere/.test(await part("pilot-stop-on").innerText()) && (await part("pilot-stop-error").count()) === 0 && (await harness("state")).ledgerStopped === true);
  await shot("7-confirmed-on-second-press");

  // 7. A short hiccup is retried without troubling the owner.
  await part("pilot-resume").click();
  await part("pilot-stop-ask").waitFor();
  await harness("fail-next?n=2");
  await pressStop();
  await part("pilot-stop-on").waitFor();
  check("A short hiccup (two failed tries): the stop is stored on the third and the owner sees no error", (await part("pilot-stop-error").count()) === 0 && (await harness("state")).ledgerStopped === true);

  check("No page errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  check("Nothing outside the isolated harness was requested", outside.length === 0, outside.slice(0, 2).join(" | "));
  await context.close();
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} check(s) FAILED` : `\nAll pilot card checks passed (${ENGINE}, iPhone 15 Pro size). Pictures in ${OUT}`);
process.exit(failed ? 1 : 0);
