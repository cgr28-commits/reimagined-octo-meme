/**
 * "Please check your availability" on the owner's Availability page, in a real browser, against the isolated
 * harness (scripts/availability-by-vehicle-harness.ts, running in another terminal). Invented blocks; the server's
 * answers are given here. Every request that is not for the harness is blocked. Saves pictures to AVAILABILITY_OUT.
 *
 *   node scripts/availability-confirm-screens.mjs
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { faintText } from "./readable-text.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.AVAILABILITY_PLAYWRIGHT || "playwright");
const PAGE = "http://availability-harness.test:8795";
const OUT = process.env.AVAILABILITY_OUT || "/tmp/availability-confirm";
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
const info = await (await fetch("http://127.0.0.1:8795/harness/scenarios")).json();
const NOW = Date.parse(info.now);
const SETTINGS = [["Booking notice", "2 hours"], ["7-Seater notice", "24 hours"], ["Shortest notice for a request", "1 hour"], ["Your time to answer a request", "1 hour"], ["Customer’s time to pay", "60 minutes"], ["Morning start", "07:00"], ["Same-airport gap", "15 minutes"], ["When a time clashes", "Ask you"], ["20% deposit by card", "On"]];
const BLOCK = "Wed 10 Feb 2027 · 12:00 → Wed 10 Feb 2027 · 23:59";
const base = { readyAt: new Date(NOW - 1000).toISOString(), token: "first", blocks: [BLOCK], settings: SETTINGS, missing: [], incomplete: false };
const CASES = {
  offer: { ...base, phase: "offer" },
  waiting: { ...base, phase: "paused", readyAt: new Date(NOW + 90_000).toISOString() },
  lost: { ...base, phase: "paused", blocks: [], missing: [BLOCK], incomplete: true },
};
const DEVICES = [
  { name: "phone", context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
  { name: "tablet", context: { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true } },
  { name: "desktop", context: { viewport: { width: 1280, height: 900 } } },
];
const browser = await chromium.launch({
  ...(process.env.AVAILABILITY_CHROME ? { executablePath: process.env.AVAILABILITY_CHROME } : {}),
  args: ["--host-resolver-rules=MAP availability-harness.test 127.0.0.1", "--disable-background-networking"],
});
/** `server`: what the stand-in server answers next. It can be changed while the page is open. */
async function open(device, server, view = "") {
  const page = await (await browser.newContext(device.context)).newPage();
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.host !== new URL(PAGE).host) return url.protocol === "data:" ? route.continue() : route.abort();
    if (url.pathname === "/owner/booking-settings" && server.settingsFail) return route.fulfill({ status: 503, json: { error: "Not answering" } });
    if (url.pathname !== "/owner/smart-ops") return route.continue();
    if (request.method() === "POST") {
      const sent = request.postDataJSON();
      server.sent.push(sent);
      if (sent.token !== server.review.token) return route.fulfill({ status: 409, json: { error: "Not saved: these settings were changed somewhere else. Refresh the page and try again." } });
      server.review = null;
    } else if (server.smartFail) return route.fulfill({ status: 503, json: { error: "Your availability settings could not be loaded." } });
    const real = await (await fetch(`http://127.0.0.1:8795${url.pathname}`, { headers: { "x-owner-key": "seven-seater-day" } })).json();
    return route.fulfill({ json: { ...real, review: server.reviewFail ? "unavailable" : server.review } });
  });
  await page.clock.setFixedTime(new Date(NOW));
  await page.goto(`${PAGE}/?scenario=seven-seater-day${view}`, { waitUntil: "networkidle" });
  return page;
}
const server = (review) => ({ review, sent: [], settingsFail: false, smartFail: false, reviewFail: false });
/** The page checks again: he comes back to it. */
const comeBack = async (page) => {
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(300);
};
const CARD = "[data-owner-availability-confirm]";
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
try {
  for (const device of DEVICES) {
    for (const [name, given] of Object.entries(CASES)) {
      const answers = server(given);
      const page = await open(device, answers);
      const label = `${device.name}, ${name}`;
      const card = page.locator(CARD);
      await card.waitFor();
      await card.screenshot({ path: `${OUT}/${device.name}-${name}.png` });
      const text = (await card.innerText()).replace(/\s+/g, " ");
      const button = card.getByRole("button");
      check(`${label}: says whether payment is paused`, /Online payment is paused/.test(text) === (given.phase === "paused"));
      check(`${label}: lists every block and setting he confirms`, [...given.blocks, ...given.missing, ...SETTINGS.flat()].every((part) => text.includes(part)));
      check(`${label}: fits the screen`, await fits(page));
      const faint = await page.evaluate(faintText, CARD);
      check(`${label}: easy to read`, faint.looked > 0 && !faint.faint.length, `${faint.looked} pieces of text ${faint.faint.join(", ")}`.trim());
      check(`${label}: cannot be pressed before he ticks`, await button.isDisabled());
      const paused = page.locator("[data-owner-payment-paused]");
      check(`${label}: the status below says so too`, (await paused.count()) === (given.phase === "paused" ? 1 : 0));
      await card.getByRole("checkbox").first().check();
      if (name === "waiting") {
        check(`${label}: nor in the first two minutes`, await button.isDisabled());
        await page.clock.setFixedTime(new Date(NOW + 91_000));
        await comeBack(page);
      }
      if (name === "lost") {
        check(`${label}: nor before he says he has put everything back`, await button.isDisabled());
        await card.getByRole("checkbox").nth(1).check();
      }
      await button.click();
      await card.waitFor({ state: "detached" });
      check(`${label}: sends the list he was shown, and the cards go`, answers.sent.length === 1 && answers.sent[0].token === "first" && answers.sent[0].setAgain === (name === "lost") && (await paused.count()) === 0);
      await page.context().close();
    }
    {
      // Something changes while he is reading: the list changes, and the tick is gone.
      const answers = server(CASES.lost);
      answers.review = { ...base, phase: "paused" };
      const page = await open(device, answers);
      const card = page.locator(CARD);
      const box = card.getByRole("checkbox").first();
      await box.check();
      answers.review = { ...base, phase: "paused", token: "second", blocks: [BLOCK, "Every Monday · 09:00 → 17:00"] };
      await comeBack(page);
      check(`${device.name}, changed while reading: the new list, not ticked`, (await card.innerText()).includes("Every Monday") && !(await box.isChecked()) && (await card.getByRole("button").isDisabled()));
      // It changes again between the last check and his press: refused, and he sees the new list.
      await box.check();
      answers.review = { ...answers.review, token: "third", blocks: [BLOCK] };
      await card.getByRole("button").click();
      await page.getByText("changed somewhere else").waitFor();
      await page.waitForFunction((c) => !document.querySelector(c)?.textContent?.includes("Every Monday"), CARD);
      check(`${device.name}, changed as he presses: refused, new list, not ticked`, !(await box.isChecked()) && answers.review !== null);

      // The next check fails, in each way it can: nothing out of date can be confirmed.
      for (const failure of ["smartFail", "reviewFail"]) {
        await box.check();
        answers[failure] = true;
        await comeBack(page);
        await page.locator("[data-owner-availability-not-current]").waitFor();
        check(`${device.name}, ${failure}: cannot be confirmed`, (await card.getByRole("checkbox").count()) === 0 && (await card.getByRole("button", { name: /right/ }).count()) === 0);
        if (failure === "smartFail") await card.screenshot({ path: `${OUT}/${device.name}-not-current.png` });
        answers[failure] = false;
        await card.getByRole("button", { name: "Check again" }).click();
        await box.waitFor();
        check(`${device.name}, ${failure}: checked again, and not ticked`, !(await box.isChecked()));
      }
      // Only the other part of the page fails: what he confirms does not come from it, and the page says it failed.
      answers.settingsFail = true;
      await comeBack(page);
      await page.getByText("Not answering").first().waitFor();
      const text = (await card.innerText()).replace(/\s+/g, " ");
      check(`${device.name}, the page's own settings fail: the list is still complete and from one answer`, SETTINGS.flat().every((part) => text.includes(part)));
      await box.check();
      await card.getByRole("button").click();
      await card.waitFor({ state: "detached" });
      check(`${device.name}: confirms exactly the last list`, answers.sent.at(-1).token === "third");
      await page.context().close();
    }
    for (const phase of ["paused", "offer"]) {
      // The Jobs tab.
      const page = await open(device, server({ ...base, phase }), "&view=card");
      const card = page.locator("[data-owner-live-availability]");
      await card.waitFor();
      check(`${device.name}, Jobs card, ${phase}: payment paused is said apart from the vehicles`, (await card.locator("[data-owner-payment-paused]").count()) === (phase === "paused" ? 1 : 0) && (await card.locator("[data-owner-vehicle-availability]").count()) === 1 && (await fits(page)));
      const faint = await page.evaluate(faintText, "[data-owner-live-availability]");
      check(`${device.name}, Jobs card, ${phase}: easy to read`, faint.looked > 0 && !faint.faint.length, faint.faint.join(", "));
      if (phase === "paused") await card.screenshot({ path: `${OUT}/${device.name}-jobs-card.png` });
      await page.context().close();
    }
  }
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} failed.` : "\nAll confirmation card checks passed.");
process.exit(failed ? 1 : 0);
