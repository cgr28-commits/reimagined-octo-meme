/**
 * Availability by vehicle: the Availability page and the Home status card in a real browser, at phone and
 * desktop width, against the isolated harness. Checks what is drawn against what the harness says each
 * state should show, and saves the pictures. Never touches the live site or the live Worker: every request
 * that is not for the harness is blocked and counted.
 *
 *   npx tsx scripts/availability-by-vehicle-harness.ts      # in another terminal, then:
 *   AVAILABILITY_OUT=/tmp/availability node scripts/availability-by-vehicle-screens.mjs
 *
 * AVAILABILITY_CHROME=/path/to/chrome uses an installed Chrome. AVAILABILITY_PLAYWRIGHT=/path/to/playwright
 * uses a Playwright installed elsewhere. AVAILABILITY_EXPECT=0 only takes the pictures (for a "before" run
 * against another checkout, which has no rows to check). AVAILABILITY_BEFORE=/dir/of/a/before/run adds the
 * before-and-after sheet. Prints one line per check and exits non-zero if any fails.
 * Chromium only. The engine behind Safari has its own script: availability-by-vehicle-safari-engine.mjs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { faintText } from "./readable-text.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AVAILABILITY_PLAYWRIGHT || "playwright");
const BASE = (process.env.AVAILABILITY_URL || "http://127.0.0.1:8795").replace(/\/+$/, "");
// The browser is told this name is the harness (nothing is looked up outside).
const PAGE = `http://availability-harness.test:${new URL(BASE).port}`;
const OUT = process.env.AVAILABILITY_OUT || "/tmp/availability-by-vehicle";
const EXPECT = process.env.AVAILABILITY_EXPECT !== "0";
const BEFORE = process.env.AVAILABILITY_BEFORE || "";
mkdirSync(`${OUT}/raw`, { recursive: true });

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

const info = await (await fetch(`${BASE}/harness/scenarios`)).json();
const ICON = { available: "🟢", partial: "🟠", unavailable: "🔴", unknown: "⚪", unconfirmed: "⚪" };
const DEVICES = [
  {
    name: "phone",
    label: "iPhone-sized screen (390 px)",
    context: {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    },
  },
  { name: "tablet", label: "Tablet screen (820 px)", context: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true } },
  { name: "desktop", label: "Laptop screen (1280 px)", context: { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 } },
];
const squash = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// The browser's own background calls (updates, sign-in checks) are switched off: only the page is under test.
const browser = await chromium.launch({
  ...(process.env.AVAILABILITY_CHROME ? { executablePath: process.env.AVAILABILITY_CHROME } : {}),
  args: [`--host-resolver-rules=MAP availability-harness.test ${new URL(BASE).hostname}`, "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"],
});
const seen = [];
try {
  for (const device of DEVICES) {
    const context = await browser.newContext(device.context);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors = [];
    const outside = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith(PAGE) || url.startsWith("data:") || url.startsWith("blob:")) return route.continue();
      outside.push(url);
      return route.abort();
    });
    // The invented "now" the blocks were written for. Timers keep running.
    await page.clock.setFixedTime(new Date(info.now));

    for (const scenario of info.scenarios) {
      const tag = `${device.name} · ${scenario.title}`;
      const want = scenario.expected;
      await page.clock.setFixedTime(new Date(scenario.now));

      /* The Availability page. */
      await page.goto(`${PAGE}/?scenario=${scenario.id}`, { waitUntil: "networkidle" });
      const statusCard = page.locator("[data-owner-availability-status]");
      await statusCard.waitFor();
      await page.waitForFunction(() => document.fonts.status === "loaded");
      const state = await statusCard.getAttribute("data-availability-state");
      const headline = squash(await statusCard.locator("p").nth(0).innerText());
      const rows = await page.locator("[data-owner-vehicle-availability] li").evaluateAll((items) =>
        items.map((item) => ({
          key: item.getAttribute("data-vehicle"),
          state: item.getAttribute("data-vehicle-state"),
          text: item.innerText.replace(/\s+/g, " ").trim(),
          overflow: item.scrollWidth - item.clientWidth,
        })),
      );
      const note = squash(await statusCard.innerText());
      const availableNow = page.getByRole("button", { name: "Available now", exact: true });
      const pickedOut = /\bbg-emerald\b/.test((await availableNow.getAttribute("class")) || "");
      seen.push({ device: device.name, scenario: scenario.id, state, headline, rows: rows.map((r) => r.text), availableNowPickedOut: pickedOut });

      if (EXPECT) {
        check(`${tag}: the page is ${want.overall}`, state === want.overall, `data-availability-state="${state}"`);
        check(`${tag}: headline`, headline === `${ICON[want.overall]} ${want.headline}`, headline);
        check(`${tag}: the words are exactly the status, the vehicles and any exceptions`, note.startsWith(`Availability ${ICON[want.overall]} ${want.text}`), note);
        const exceptions = await statusCard.locator("[data-owner-availability-exceptions]").allInnerTexts();
        check(`${tag}: the exceptions section is there only when a pickup can be requested`, squash(exceptions.join(" ")) === want.exceptions && exceptions.length === (want.exceptions ? 1 : 0), squash(exceptions.join(" ")) || "none");
        check(
          want.rows.length ? `${tag}: four rows, each vehicle with its own status and label` : `${tag}: no rows, because nothing is known`,
          rows.length === want.rows.length && rows.every((r, i) => r.key === want.rows[i].key && r.state === want.rows[i].state && r.text === want.rows[i].text),
          rows.map((r) => r.text).join(" | "),
        );
        check(`${tag}: no row is clipped`, rows.every((r) => r.overflow <= 1), rows.map((r) => r.overflow).join(","));
        check(
          `${tag}: Fares & pricing is pointed to only while a 7-Seater or Business Class block runs`,
          /blocks are set in Fares & pricing/.test(note) === (want.vehicleOnlyRestriction && want.overall !== "unconfirmed"),
        );
        check(
          `${tag}: “Available now” is picked out only when his own diary is closed`,
          pickedOut === (want.ownerDiaryState === "unavailable"),
          pickedOut ? "picked out" : "plain",
        );
      }
      if (EXPECT) {
        const read = await page.evaluate(faintText, "[data-owner-availability-status]");
        check(`${tag}: every word can be read against what is behind it`, read.looked >= 3 && !read.faint.length, read.faint.join(", "));
      }
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${tag}: no sideways scrolling`, over <= 1, `overflow ${over}px`);
      const box = await statusCard.boundingBox();
      check(`${tag}: the status card is inside the screen`, !!box && box.x >= 0 && box.x + box.width <= device.context.viewport.width + 1);
      await statusCard.screenshot({ path: `${OUT}/raw/${device.name}-${scenario.id}-status.png` });
      await page.screenshot({ path: `${OUT}/raw/${device.name}-${scenario.id}-page.png` });

      /* The Home status card. */
      await page.goto(`${PAGE}/?scenario=${scenario.id}&view=card`, { waitUntil: "networkidle" });
      const card = page.locator("[data-owner-live-availability]");
      await card.waitFor();
      await page.waitForFunction(() => document.fonts.status === "loaded");
      if (EXPECT) {
        const cardText = squash(await card.innerText()).replace(/^booking status/i, "Booking status");
        check(
          `${tag}: the Jobs card says exactly the same`,
          (await card.getAttribute("data-availability-state")) === want.overall && cardText === `Booking status ${ICON[want.overall]} ${want.text} Open availability`,
          cardText,
        );
        const read = await page.evaluate(faintText, "[data-owner-live-availability]");
        check(`${tag}: every word on the Jobs card can be read`, read.looked >= 3 && !read.faint.length, read.faint.join(", "));
      }
      const cardOver = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${tag}: Home card, no sideways scrolling`, cardOver <= 1, `overflow ${cardOver}px`);
      await card.screenshot({ path: `${OUT}/raw/${device.name}-${scenario.id}-card.png` });
    }

    await page.clock.setFixedTime(new Date(info.now));
    if (EXPECT) {
      /* A change on the Availability page, then the Jobs tab, while the store still returns the copy from before. */
      const read = async (selector) => {
        const box = page.locator(selector);
        await box.waitFor();
        return `${await box.getAttribute("data-availability-state")}: ${squash(await box.innerText()).replace("Booking status ", "").replace("Availability ", "")}`;
      };
      await page.goto(`${PAGE}/?scenario=all-available&view=tabs`, { waitUntil: "networkidle" });
      const before = await read("[data-owner-availability-status]");
      await page.getByRole("button", { name: "Rest of today", exact: true }).click();
      await page.locator('[data-owner-availability-status][data-availability-state="partial"]').waitFor();
      const pressed = info.scenarios.find((scenario) => scenario.id === "rest-of-today").expected.text;
      await page.getByRole("button", { name: "Switch tab" }).click();
      await page.waitForLoadState("networkidle");
      const jobs = await read("[data-owner-live-availability]");
      await page.getByRole("button", { name: "Switch tab" }).click();
      await page.waitForLoadState("networkidle");
      const back = squash(await page.locator("[data-owner-availability-status]").innerText());
      check(`${device.name}: a quick block shows on both tabs at once and is not undone by an older copy`,
        before.startsWith("available") && jobs.startsWith("partial") && jobs.includes(pressed) && back.includes(pressed), jobs);
      // The whole card is still one tap: here on a vehicle's row, not on the words "Open availability".
      await page.getByRole("button", { name: "Switch tab" }).click();
      await page.locator("[data-owner-live-availability]").waitFor();
      const target = await page.locator('[data-owner-live-availability] [data-vehicle="minibus"]').boundingBox();
      await page.mouse.click(target.x + 20, target.y + target.height / 2);
      await page.locator("[data-owner-availability-status]").waitFor();
      check(`${device.name}: a tap anywhere on the Jobs card opens Availability`, true);
    }

    if (EXPECT) {
      /* The minute changes while the page is open, then a block is pressed. It starts in the new minute, so the page must look at the clock again. */
      const start = Date.parse(info.now);
      await page.clock.setFixedTime(new Date(start - 10_000));
      await page.goto(`${PAGE}/?scenario=all-available&view=tabs`, { waitUntil: "networkidle" });
      await page.clock.setFixedTime(new Date(start + 5_000));
      await page.getByRole("button", { name: "Rest of today", exact: true }).click();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(300);
      const atOnce = await page.locator("[data-owner-availability-status]").getAttribute("data-availability-state");
      check(`${device.name}: a block pressed just after the minute changes shows at once`, atOnce === "partial", atOnce);
      await page.clock.setFixedTime(new Date(info.now));

      /* Review, point 1: the Availability page's refresh is still waiting when a block is saved and the Jobs tab opened. */
      const state = (selector) => page.locator(selector).getAttribute("data-availability-state");
      const card = "[data-owner-live-availability]", status = "[data-owner-availability-status]";
      await page.goto(`${PAGE}/?scenario=all-available&view=tabs`, { waitUntil: "networkidle" });
      let release, holding;
      const gate = new Promise((resolve) => { release = resolve; });
      const held = new Promise((resolve) => { holding = resolve; });
      let first = true;
      await page.route("**/owner/smart-ops", async (route) => {
        if (route.request().method() !== "GET" || !first) return route.continue();
        first = false;
        const answer = await route.fetch({ url: `${BASE}/owner/smart-ops` }); // the copy from before the block
        holding();
        await gate;
        return route.fulfill({ response: answer });
      });
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await held;
      await page.getByRole("button", { name: "Rest of today", exact: true }).click();
      await page.locator(`${status}[data-availability-state="partial"]`).waitFor();
      await page.getByRole("button", { name: "Switch tab" }).click();
      await page.locator(card).waitFor();
      release();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(300);
      const onJobs = await state(card);
      await page.getByRole("button", { name: "Switch tab" }).click();
      const onReturn = await state(status);
      await page.waitForLoadState("networkidle");
      check(`${device.name}: an old answer that arrives after a save and a tab change undoes nothing`,
        onJobs === "partial" && onReturn === "partial" && (await state(status)) === "partial", `${onJobs}, ${onReturn}`);
      await page.unroute("**/owner/smart-ops");

      /* Point 2: Fares & pricing stops answering after a good load; the rest carries on. */
      await page.goto(`${PAGE}/?scenario=seven-not-offered`, { waitUntil: "networkidle" });
      await page.route("**/owner/pricing", (route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
      const labels = async (minutes) => {
        await page.clock.setFixedTime(new Date(Date.parse(info.now) + minutes * 60_000));
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await page.waitForLoadState("networkidle");
        await page.waitForTimeout(300);
        const text = squash(await page.locator(status).innerText());
        return { on: /Not offered online/.test(text), note: /Could not load which vehicles/.test(text), state: await state(status) };
      };
      const soon = await labels(5), late = await labels(11);
      check(`${device.name}: labels and any claim about online booking go once Fares & pricing has not answered for ten minutes`,
        soon.on && !soon.note && !late.on && late.note && late.state === "unconfirmed", JSON.stringify({ soon, late }));
      await page.unroute("**/owner/pricing");
      await page.clock.setFixedTime(new Date(info.now));
    }

    check(`${device.name}: nothing outside the harness was contacted`, outside.length === 0, outside.slice(0, 3).join(" "));
    check(`${device.name}: no page errors`, errors.length === 0, errors.slice(0, 2).join(" | "));
    await context.close();
  }

  /* Contact sheets: the saved pictures side by side with captions, drawn by the same browser. */
  const dataUrl = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
  const sheet = async (file, title, note, items, { columns, itemWidth }) => {
    const sheetPage = await browser.newPage({ viewport: { width: columns * (itemWidth + 24) + 24, height: 600 }, deviceScaleFactor: 1 });
    await sheetPage.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;padding:24px 12px 12px;background:#f4f7fa;color:#071c38;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
      h1{margin:0 12px 4px;font-size:22px} p.note{margin:0 12px 16px;font-size:14px;color:#4a5a70}
      .grid{display:grid;grid-template-columns:repeat(${columns},${itemWidth}px);gap:24px;padding:0 12px 12px;align-items:start}
      figure{margin:0} figcaption{font-size:15px;font-weight:700;margin:0 0 8px} figcaption span{display:block;font-weight:400;font-size:13px;color:#4a5a70}
      img{display:block;width:${itemWidth}px;border-radius:14px;box-shadow:0 6px 24px rgba(7,28,56,.18)}
    </style></head><body><h1>${title}</h1><p class="note">${note}</p><div class="grid">${items
      .map((item) => `<figure><figcaption>${item.caption}${item.sub ? `<span>${item.sub}</span>` : ""}</figcaption><img src="${dataUrl(item.file)}" alt=""></figure>`)
      .join("")}</div></body></html>`);
    await sheetPage.waitForFunction(() => [...document.images].every((image) => image.complete));
    await sheetPage.screenshot({ path: `${OUT}/${file}`, fullPage: true });
    await sheetPage.close();
  };
  const standIn = "The real dashboard components, drawn from invented blocks on an invented date (Wed 10 Feb 2027, 10:48). No customer, booking or live setting is shown.";
  const states = (device, kind) => info.scenarios.map((scenario) => ({ caption: scenario.title, file: `${OUT}/raw/${device}-${scenario.id}-${kind}.png` }));
  if (EXPECT) {
    await sheet("phone-all-states.png", "Availability by vehicle: every state on a phone", standIn, states("phone", "status"), { columns: 4, itemWidth: 358 });
    await sheet("desktop-all-states.png", "Availability by vehicle: every state on a laptop", standIn, states("desktop", "status"), { columns: 2, itemWidth: 720 });
    await sheet("home-card-all-states.png", "The Home status card says the same (phone)", standIn, states("phone", "card"), { columns: 4, itemWidth: 358 });
    await sheet(
      "desktop-page.png",
      "The Availability page on a laptop, with the 7-Seater blocked for the day",
      standIn,
      [{ caption: "Laptop (1280 px)", file: `${OUT}/raw/desktop-seven-seater-day-page.png` }],
      { columns: 1, itemWidth: 1180 },
    );
    await sheet(
      "phone-page.png",
      "The Availability page on a phone",
      standIn,
      [
        { caption: "7-Seater blocked for the day", file: `${OUT}/raw/phone-seven-seater-day-page.png` },
        { caption: "Every vehicle blocked", file: `${OUT}/raw/phone-all-blocked-page.png` },
        { caption: "7-Seater switched off online", file: `${OUT}/raw/phone-seven-not-offered-page.png` },
      ],
      { columns: 3, itemWidth: 390 },
    );
    if (BEFORE) {
      const pairs = [["rest-of-today", "“Rest of today” pressed"], ["saved-block-inside", "With a saved block at noon"], ["all-blocked", "Every vehicle blocked"]];
      for (const [device, name, itemWidth] of [["phone", "a phone", 358], ["tablet", "a tablet", 640], ["desktop", "a laptop", 720]]) {
        for (const [kind, what] of [["status", "Availability page"], ["card", "Jobs status card"]]) {
          await sheet(
            `before-and-after-${kind === "card" ? "jobs-card" : "availability"}-${device}.png`,
            `${what} on ${name}: before and after`,
            standIn,
            pairs.flatMap(([id, title]) => [
              { caption: "Before", sub: title, file: `${BEFORE}/raw/${device}-${id}-${kind}.png` },
              { caption: "After", sub: title, file: `${OUT}/raw/${device}-${id}-${kind}.png` },
            ]),
            { columns: 2, itemWidth },
          );
        }
      }
    }
  }
} finally {
  await browser.close();
}

writeFileSync(`${OUT}/raw/seen.json`, JSON.stringify({ now: info.now, componentRoot: info.componentRoot, seen }, null, 2));
const unanswered = await (await fetch(`${BASE}/harness/unanswered`)).json();
check("the harness answered every request the dashboard made", unanswered.paths.length === 0, unanswered.paths.join(" "));
console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll availability-by-vehicle browser checks passed.");
process.exit(failed ? 1 : 0);
