/**
 * Smart Journey Stage 1c — screenshots of the owner dashboard against the isolated harness.
 * Never touches the live site. Usage:
 *   SJ_URL=http://localhost:3007/sj-review/ SJ_OUT=/tmp/shots SJ_BROWSER=chromium|webkit node scripts/smart-journey-dashboard-screens.mjs
 * Prints one line per check and exits non-zero on any failure.
 */
import { mkdirSync } from "node:fs";

const { chromium, webkit, devices } = await import(process.env.SJ_PLAYWRIGHT || "playwright");
const URL = process.env.SJ_URL || "http://localhost:3007/sj-review/";
const OUT = process.env.SJ_OUT || "/tmp/sj-shots";
const ENGINE = process.env.SJ_BROWSER || "chromium";
mkdirSync(OUT, { recursive: true });

const browserType = ENGINE === "webkit" ? webkit : chromium;
const browser = await browserType.launch();
const results = [];
const check = (name, cond, detail = "") => {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? "OK  " : "FAIL"} [${ENGINE}] ${name}${detail ? ` — ${detail}` : ""}`);
};

async function shot(page, name, full = true) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${OUT}/${ENGINE}-${name}.png`, fullPage: full });
}

async function noHorizontalScroll(page, label) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`${label}: no sideways scrolling`, over <= 1, `overflow ${over}px`);
}

async function run(profileName, context) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(URL, { waitUntil: "networkidle" });
  const decline = page.getByRole("button", { name: /decline all/i });
  if (await decline.isVisible().catch(() => false)) await decline.click();
  const P = (n) => `${profileName}-${n}`;

  // 1. Off by default.
  await page.getByText("Smart Journey is off").waitFor();
  check(`${profileName}: starts switched off`, await page.getByText("Smart Journey is off").isVisible());
  await shot(page, P("01-off"), false);
  await page.click('[data-sj="turn-on"]');
  await page.getByRole("tab", { name: "Diary" }).waitFor();

  // 2. Day view, 15 December (the Armagh day).
  for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Next day" }).click();
  await page.getByText("Where the car is going").waitFor();
  await page.waitForLoadState("networkidle");
  await page.getByText(/Whitecross area/).first().waitFor({ timeout: 20000 });
  check(`${profileName}: 15 Dec shows the Armagh job (same sample on every screen)`, (await page.locator("text=MAT-SJH-ARMAGH").count()) > 0);
  check(`${profileName}: planned vs latest safe arrival shown with the 30-min margin`, (await page.getByText(/latest safe arrival 07:30 \(keeps the 30-min margin before the 08:00 pickup\)/).count()) > 0);
  check(`${profileName}: provisional drives are amber, not green`, (await page.getByText("Provisional · only if the job is confirmed").count()) > 0);
  check(`${profileName}: personal commitment shows its end time (19:00–21:00)`, (await page.getByText("19:00–21:00").count()) > 0);
  check(`${profileName}: empty miles split (passengers / provisional / not for passengers)`, (await page.getByText(/could carry passengers/).count()) > 0);
  await noHorizontalScroll(page, `${profileName} day`);
  await shot(page, P("02-day-15dec"));

  // 3. Route sketch + change plan on the first empty drive.
  await page.locator('[data-sj="route-sketch"]').first().click();
  await page.locator('[data-sj="change-plan"]').first().click();
  await page.getByText(/Road route sketch|Straight-line estimate/).first().waitFor({ timeout: 20000 });
  check(`${profileName}: route sketch drawn (${(await page.getByText("Road route sketch").count()) ? "real road shape" : "straight-line estimate"})`, true);
  await shot(page, P("03-sketch-and-plan"));

  // 4. Week view.
  await page.getByRole("tab", { name: "Week" }).click();
  await page.getByText("Week at a glance").waitFor();
  await page.waitForLoadState("networkidle");
  check(`${profileName}: Thursday says "No passenger jobs" rather than "Nothing planned"`, (await page.getByText(/No passenger jobs · \d+ empty drive/).count()) > 0);
  await noHorizontalScroll(page, `${profileName} week`);
  await shot(page, P("04-week"));

  // 5. 16 December: blocked time + school run.
  await page.getByRole("button", { name: /Open Wednesday 16 December/ }).click();
  await page.getByText("Where the car is going").waitFor();
  await page.waitForLoadState("networkidle");
  check(`${profileName}: blocked Availability time shown as Unavailable`, (await page.locator("text=Blocked in Availability").count()) > 0);
  await shot(page, P("05-day-16dec"));

  // 6. Check an enquiry: Belfast → Newry, 15 Dec 06:30.
  await page.getByRole("tab", { name: "Check" }).click();
  const pickup = page.getByLabel("Passenger pickup");
  await pickup.fill("Belf");
  await page.getByRole("button", { name: /Belfast city centre/ }).first().click();
  await page.getByLabel("Passenger drop-off").fill("New");
  await page.getByRole("button", { name: /Newry/ }).first().click();
  await page.locator('input[type="date"]').first().fill("2026-12-15");
  await page.locator('input[type="time"]').first().fill("06:30");
  await page.click('[data-sj="check"]');
  await page.getByText(/Extra miles/).first().waitFor({ timeout: 20000 });
  check(`${profileName}: enquiry shows extra miles, driving, waiting and spare`, (await page.getByText("Extra driving").count()) > 0 && (await page.getByText(/Spare after/).count()) > 0);
  await noHorizontalScroll(page, `${profileName} check`);
  await shot(page, P("06-check-result"));
  // Airport collection: the landing time is not the collection time.
  await page.getByRole("button", { name: "Change" }).first().click();
  await page.getByRole("button", { name: "Belfast International" }).first().click();
  await page.locator('input[type="time"]').first().fill("13:30");
  check(`${profileName}: airport enquiry separates landing time from collection time`, (await page.getByText("Flight landing time").count()) > 0 && (await page.getByText(/not the collection time\. Collection is planned for about 14:00/).count()) > 0);
  await shot(page, P("06b-airport-landing"), false);

  // 7. Saved opportunities (one still fits, one changed).
  await page.getByRole("tab", { name: "Saved" }).click();
  await page.getByText("Still fits").first().waitFor();
  check(`${profileName}: saved list shows a changed opportunity with the reason`, (await page.getByText(/has been rescheduled/).count()) > 0);
  check(`${profileName}: saved keeps the Good/Possible rating beside the status`, (await page.getByText(/^(Possible|Good fit)$/).count()) > 0);
  check(`${profileName}: changed opportunity shows "When saved" figures apart from "Now"`, (await page.getByText("When saved").count()) > 0 && (await page.getByText("Now", { exact: true }).count()) > 0);
  await shot(page, P("07-saved"));

  // 8. Journeys list + add form with the availability warning.
  await page.getByRole("tab", { name: "Journeys" }).click();
  await page.locator('[data-sj="add-journey"]').waitFor();
  await shot(page, P("08-journeys"));
  await page.click('[data-sj="add-journey"]');
  check(`${profileName}: add form warns to block Availability separately`, await page.getByText(/block that time in Availability as well/).isVisible());
  await page.getByRole("radio", { name: "Personal" }).click();
  check(`${profileName}: personal journeys ask when you're free again`, await page.getByText("Free again at").isVisible());
  await page.getByRole("switch", { name: "Repeats every week" }).click();
  await shot(page, P("09-add-journey"));
  await page.getByRole("button", { name: "Cancel" }).last().click();

  // 9. Settings.
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByText("Airports").waitFor();
  await shot(page, P("10-settings"));

  check(`${profileName}: no page errors`, errors.length === 0, errors.join(" | "));
  await page.close();
}

const profiles = [
  ["iphone15", ENGINE === "webkit" ? devices["iPhone 15"] : { viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
  ["iphoneSE", ENGINE === "webkit" ? devices["iPhone SE"] : { viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
  ["desktop", { viewport: { width: 1366, height: 900 }, deviceScaleFactor: 1 }],
];
const only = process.env.SJ_PROFILES?.split(",");
for (const [name, opts] of profiles) {
  if (only && !only.includes(name)) continue;
  // Each profile starts from a fresh harness state for the off switch.
  if (process.env.SJ_RESET_URL) await fetch(process.env.SJ_RESET_URL, { method: "POST" }).catch(() => undefined);
  const context = await browser.newContext({ ...opts, timezoneId: "Europe/London", locale: "en-GB" });
  try {
    await run(name, context);
  } catch (e) {
    check(`${name}: walkthrough completed`, false, String(e).split("\n")[0]);
  }
  await context.close();
}
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} dashboard checks passed (${ENGINE}).`);
process.exit(failed.length ? 1 : 0);
