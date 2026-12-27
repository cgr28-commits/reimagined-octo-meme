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
const record = (complete) => ({ updatedAt: complete ? "2027-02-10T09:00:00.000Z" : "1970-01-01T00:00:00.000Z", complete });
const base = { readyAt: new Date(NOW - 1000).toISOString(), records: { "smart-ops:state": record(true), "booking:settings": record(true) }, missing: [] };
const CASES = {
  "first-stage": { ...base, paymentPaused: false },
  waiting: { ...base, paymentPaused: true, readyAt: new Date(NOW + 90_000).toISOString() },
  "blocks-missing": { ...base, paymentPaused: true, records: { ...base.records, "smart-ops:state": record(false) }, missing: ["Wed 10 Feb 2027 · 12:00 → Wed 10 Feb 2027 · 23:59"] },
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
try {
  for (const device of DEVICES)
    for (const [name, given] of Object.entries(CASES)) {
      const page = await (await browser.newContext(device.context)).newPage();
      let confirmation = given;
      const sent = [];
      await page.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.host !== new URL(PAGE).host) return url.protocol === "data:" ? route.continue() : route.abort();
        if (url.pathname !== "/owner/smart-ops") return route.continue();
        const real = await (await fetch(`http://127.0.0.1:8795${url.pathname}`, { headers: { "x-owner-key": "seven-seater-day" } })).json();
        if (request.method() === "POST") {
          sent.push(request.postDataJSON());
          confirmation = null;
        }
        return route.fulfill({ json: { ...real, confirmation } });
      });
      await page.clock.setFixedTime(new Date(NOW));
      await page.goto(`${PAGE}/?scenario=seven-seater-day`, { waitUntil: "networkidle" });
      const card = page.locator("[data-owner-availability-confirm]");
      const label = `${device.name}, ${name}`;
      await card.waitFor();
      const button = card.getByRole("button");
      await card.screenshot({ path: `${OUT}/${device.name}-${name}.png` });
      const text = (await card.innerText()).replace(/\s+/g, " ");
      check(`${label}: says whether payment is paused`, /Online payment is paused/.test(text) === given.paymentPaused);
      check(`${label}: names the block that is gone`, !given.missing.length || given.missing.every((m) => text.includes(m)));
      check(`${label}: fits the screen`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      const faint = await page.evaluate(faintText, "[data-owner-availability-confirm]");
      check(`${label}: easy to read`, faint.looked > 0 && !faint.faint.length, `${faint.looked} pieces of text ${faint.faint.join(", ")}`.trim());
      check(`${label}: cannot be pressed before he ticks`, await button.isDisabled());
      await card.getByRole("checkbox").check();
      if (name === "waiting") {
        check(`${label}: nor in the first two minutes`, await button.isDisabled());
        await page.clock.setFixedTime(new Date(NOW + 91_000));
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await page.waitForFunction(() => !document.querySelector("[data-owner-availability-confirm] button")?.disabled);
      }
      await button.click();
      await card.waitFor({ state: "detached" });
      check(`${label}: sends what he was shown, and the card goes`, sent.length === 1 && sent[0].action === "confirm_availability" && sent[0].shown["booking:settings"] === base.records["booking:settings"].updatedAt);
      await page.context().close();
    }
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} failed.` : "\nAll confirmation card checks passed.");
process.exit(failed ? 1 : 0);
