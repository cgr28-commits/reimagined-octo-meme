/**
 * Opens the staging pages at iPhone size and uses them as a person would.
 * GLASSES_URL=… ENGINE=webkit npx tsx test/staging/browser.ts
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import * as pw from "playwright";
const BASE = process.env.GLASSES_URL!.replace(/\/$/, "");
const engine = (process.env.ENGINE ?? "chromium") as "chromium" | "webkit";
const out = process.env.SHOTS ?? `staging-shots/${engine}`;
mkdirSync(out, { recursive: true });
const browser = await pw[engine].launch(engine === "chromium" ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
const context = await browser.newContext({ viewport: { width: 390, height: 760 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const problems: string[] = [];
async function open(path: string) {
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`${path}: ${e.message}`));
  page.on("request", (r) => !r.url().startsWith(BASE) && !/^(data|blob|about):/.test(r.url()) && problems.push(`outside request ${r.url()}`));
  await page.goto(BASE + path);
  return page;
}
const shot = (page: pw.Page, name: string) => page.screenshot({ path: `${out}/${name}.png` });

// 1. The staging test: a real server, pairing and permissions.
const page = await open("/glasses/try/");
const glass = page.frameLocator("#glass");
await page.getByText("Opens by itself in about 5 seconds").waitFor();
await shot(page, "staging-0-pairing");
await page.getByText("Paired for the owner.").waitFor({ timeout: 60_000 });
await page.locator("#pairing").waitFor({ state: "hidden" });
await glass.locator("[data-screen=home]").waitFor();
assert.match(await glass.locator("#root").innerText(), /Next collection[\s\S]*confirmed today[\s\S]*Money/);
assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
await shot(page, "staging-1-owner-home");
await page.locator("#pinch").tap();
await glass.locator("[data-screen=journey]").waitFor();
await page.locator('[data-key-press="ArrowRight"]').tap();
await glass.getByText("Passengers", { exact: true }).waitFor();
assert.match(await glass.locator("#root").innerText(), /MAT-0102/);
await shot(page, "staging-2-journey");
await page.locator("#back").tap();
await glass.locator("[data-screen=home]").waitFor();
// A swipe on the picture itself.
const box = (await page.locator("#touch").boundingBox())!;
await page.evaluate(([x, y]) => {
  const t = document.querySelector("#touch")!;
  t.dispatchEvent(new PointerEvent("pointerdown", { clientX: x, clientY: y }));
  t.dispatchEvent(new PointerEvent("pointerup", { clientX: x, clientY: y + 80 }));
}, [box.x + 150, box.y + 100]);
assert.equal(await page.evaluate(() => (document.querySelector("#glass") as HTMLIFrameElement).contentDocument!.activeElement!.getAttribute("data-key")), "today");
console.log("ok   owner pairs, pinches, swipes and goes back");

await page.getByRole("button", { name: "Refresh 20 times" }).tap();
await page.getByText("20 refreshes answered. Extra booking reads: 0.").waitFor();
await page.locator(".facts").scrollIntoViewIfNeeded();
await shot(page, "staging-3-server-reads");
console.log("ok   20 refreshes, no extra booking reads");

await page.locator('[data-act=wear][data-value="sam"]').tap();
await page.getByText("Paired for Sam Sample.").waitFor({ timeout: 60_000 });
await page.evaluate(() => scrollTo(0, 0));
assert.doesNotMatch(await glass.locator("#root").innerText(), /Money|Smart|Urgent/);
await shot(page, "staging-4-driver-home");
console.log("ok   driver sees no owner pages");

await page.locator("[data-act=remove]").first().tap();
await page.getByText("Removed. Those glasses").waitFor();
await page.evaluate(() => { const g = document.querySelector("#glass") as HTMLIFrameElement; g.src = g.src; });
await glass.getByText("Please pair these glasses").or(glass.getByText("These glasses were removed")).waitFor();
assert.doesNotMatch(await glass.locator("#root").innerText(), /Priya/);
await page.evaluate(() => scrollTo(0, 0));
await shot(page, "staging-5-removed");
console.log("ok   removed glasses are locked out");
await page.close();

// 2. The every-feature simulator, hosted.
const sim = await open("/glasses/simulator/");
await sim.locator("#lens [data-screen=home]").waitFor();
await sim.locator("#pinch").tap();
await sim.locator("#lens [data-screen=journey]").waitFor();
await sim.locator("#back").tap();
await sim.getByRole("tab", { name: "Send an alert" }).tap();
await sim.getByRole("button", { name: "Cancellation" }).tap();
await sim.locator("#lens .toast p").waitFor();
assert.equal(await sim.evaluate(() => document.documentElement.scrollWidth), 390);
await shot(sim, "simulator-1-alert");
await sim.getByRole("tab", { name: "What if" }).tap();
await sim.getByRole("button", { name: "No signal" }).tap();
await sim.locator("#lens").getByText(/No connection/).waitFor();
for (const name of ["Smart Journey", "Money", "Flight for Flighty"]) {
  await sim.getByRole("tab", { name: "Screens" }).tap();
  await sim.getByRole("button", { name, exact: true }).tap();
}
await sim.locator("#lens [data-screen=airport]").waitFor();
await shot(sim, "simulator-2-airport");
console.log("ok   hosted simulator works");
assert.deepEqual(problems, []);
await browser.close();
console.log(`staging pages passed in ${engine}`);
