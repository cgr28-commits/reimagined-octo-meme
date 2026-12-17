/** Walks the owner's iPhone checks on the finished test site. BROWSER=webkit|chromium PT_SITE PT_KEY [PLAYWRIGHT_PATH] [SHOTS] */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
let pw = await import(process.env.PLAYWRIGHT_PATH || "playwright");
pw = pw.default ?? pw;
const engine = process.env.BROWSER === "webkit" ? "webkit" : "chromium";
const shots = process.env.SHOTS || `shots/${engine}`;
mkdirSync(shots, { recursive: true });
const browser = await pw[engine].launch(process.env.CHROME ? { executablePath: process.env.CHROME, args: ["--no-sandbox"] } : {});
const context = await browser.newContext(pw.devices["iPhone 15"]);
const page = await context.newPage();
page.setDefaultTimeout(60_000);
const start = `${process.env.PT_SITE}/phone-test/`;
let n = 0;
const shot = async (name, el) => { n += 1; await (el ?? page).screenshot({ path: `${shots}/${n}-${name}.png` }); };
const ok = (name) => console.log(`ok - [${engine}] ${name}`);
const fits = async (what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${what} is wider than the phone`);
const dashboard = async (tool) => {
  await page.goto(start);
  await page.getByText("Open the test dashboard").click();
  await page.waitForURL(/\/owner\b/);
  await page.getByText("Accept all", { exact: false }).first().click({ timeout: 3000 }).catch(() => {});
  await page.getByRole("button", { name: tool }).first().click();
};
const flip = async (name) => { const b = page.getByRole("button", { name }); const was = await b.getAttribute("aria-pressed"); await b.click(); await page.waitForFunction(([l, w]) => document.querySelector(`[aria-label="${l}"]`).getAttribute("aria-pressed") !== w, [name, was]); };
try {
  await page.goto(`${start}`);
  await page.getByText("Open the full link").waitFor();
  ok("without the full link there is no way in");
  await page.goto(`about:blank`);
  await page.goto(`${start}#k=${process.env.PT_KEY}`);
  await page.getByText("Open the test dashboard").waitFor();
  assert.ok(!page.url().includes(process.env.PT_KEY), "the key leaves the address bar");
  await fits("start page");
  await shot("start");
  ok("the link signs in");

  await dashboard(/^Enquiries/);
  await page.getByText("Sample Airport Trip").first().waitFor();
  await fits("Enquiries");
  await shot("enquiries");
  ok("enquiries open on the real dashboard");
  const card = (ref) => page.locator(`[data-fare-recommendation="${ref}"]`);
  for (let i = 0; i < 3; i += 1) { await page.getByRole("button", { name: "Work out recommended fare" }).first().click(); await page.waitForTimeout(2500); }
  await card("MATNI-9001").getByText("How it was worked out").waitFor();
  await shot("airport-trip", card("MATNI-9001"));
  await card("MATNI-9002").getByText("How it was worked out").click();
  assert.match(await card("MATNI-9002").innerText(), /25% event collection rate|25% rate was added[\s\S]*/);
  await shot("late-concert", card("MATNI-9002"));
  assert.match(await card("MATNI-9003").innerText(), /drive from home couldn.t be measured/);
  await shot("no-route", card("MATNI-9003"));
  await fits("Enquiries with fares");
  ok("airport trip priced, late concert at 25% and questioned, no route refused");
  const compare = page.locator("[data-fare-check]");
  await compare.getByRole("button", { name: "Run the check" }).click();
  await compare.getByRole("status").waitFor({ timeout: 120_000 });
  console.log(`     ${await compare.getByRole("status").innerText()}`);
  await shot("comparison", compare);
  await fits("comparison");
  assert.match(await compare.getByRole("status").innerText(), /^Check passed\s+13 matched · 0 failed · 2 not compared/, (await compare.innerText()).slice(0, 1500));
  ok("comparison panel: all 13 saloon and estate trips match, none failed, 2 quoted by hand");
  await page.getByText("Quote stats & booking journey").click();
  const box = page.locator("[data-drive-charge-misses]");
  await box.waitFor();
  assert.match(await box.innerText(), /3\s*price checks[\s\S]*7\s*price checks/);
  await shot("counter", box);
  ok("counter shows 3 and 7");

  await dashboard(/Event & Business Class/);
  await page.getByText("Concert S.").first().waitFor();
  await page.getByText("Concert S.").first().click();
  await page.locator("[data-fare-recommendation]").first().waitFor();
  await fits("Event enquiry");
  await shot("event", page.locator("[data-fare-recommendation]").first());
  ok("event enquiry has its fare box");

  await dashboard(/Golf enquiries/);
  await page.getByText("Golf S.").first().click();
  const golf = page.locator("[data-fare-recommendation]").first();
  await golf.locator("select[id$=-vehicle]").selectOption("estate");
  await golf.getByRole("button", { name: "Work out the fare" }).click();
  await golf.getByText("How it was worked out").waitFor();
  await fits("Golf enquiry");
  await shot("golf", golf);
  ok("golf trip priced");

  await page.goto(start);
  await page.getByText("Open it in the new phone layout").click();
  await page.getByText("Website requests & quotes").click();
  await page.getByText("Sample Airport Trip").first().waitFor();
  await page.getByRole("button", { name: "Work out recommended fare" }).first().waitFor();
  await fits("new phone layout");
  await shot("new-layout");
  ok("new phone layout reaches the same cards");

  await page.goto(start);
  await page.getByText("Open the test dashboard").waitFor();
  await flip("Recommended fares");
  await flip("Drive-to-pickup counter");
  await dashboard(/Event & Business Class/);
  await page.getByText("Concert S.").first().click();
  await page.waitForTimeout(4000);
  assert.equal(await page.locator("[data-fare-recommendation]").count(), 0);
  await dashboard(/^Enquiries/);
  await page.getByText("Quote stats & booking journey").click();
  await page.getByText("This counter is switched off").waitFor();
  await shot("counter-off", box);
  ok("each switch works: no fare box, and the counter says it is off");
  await page.goto(start);
  await page.getByText("Open the test dashboard").waitFor();
  await flip("Recommended fares");
  await flip("Drive-to-pickup counter");
} catch (e) {
  await shot("failed");
  console.error(String(e.message).slice(0, 900));
  process.exitCode = 1;
} finally { await browser.close(); }
