/**
 * Browser checks on the two production builds. Run `npm run build && npm run build:simulator` first.
 * Screenshots go to docs/screens (600 × 600, the real display size, black = see-through).
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { chromium, type Page } from "playwright";
import sharp from "sharp";

const root = join(import.meta.dirname, "../..");
const out = join(root, "docs/screens");
mkdirSync(out, { recursive: true });
const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png" };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url!, "http://x").pathname)).replace(/^\/glasses/, "/dist").replace(/^\/sim/, "/dist-simulator");
  if (path === "/favicon.ico") return void res.writeHead(204).end();
  try {
    const file = readFileSync(join(root, path.endsWith("/") ? `${path}index.html` : path));
    res.writeHead(200, { "content-type": types[extname(path)] ?? "text/html" }).end(file);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise<void>((r) => server.listen(0, r));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const executablePath = process.env.CHROME_PATH;

const launch = (args: string[] = []) => chromium.launch({ executablePath, args: ["--no-sandbox", ...args] });
let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  await run();
  passed++;
  console.log(`ok   ${name}`);
}
type Demo = { jump(s: object[]): void; wear(k: string): Promise<void>; refresh(): void; press(k: string): void; state(): { screen: { name: string; tab?: string }; quiet: string | null; mode: { name: string; reason?: string } }; server: Record<string, never> & { connection: string; practiceMode: boolean; settings: object; advance(m: number): void; addAlert(k: string): void; updateSettings(p: object): void; data: { journeys: Record<string, unknown>[] }; store: { devices: Map<string, { revokedAt: number | null }> }; wouldHaveSent: string[] } };
const inPage = <T>(page: Page, fn: (d: Demo) => T) => page.evaluate(`(${fn.toString()})(window.glassesDemo)`) as Promise<Awaited<T>>;
const lensText = (page: Page) => page.locator("#lens, #root").first().innerText();

async function open(browser: Awaited<ReturnType<typeof launch>>, path: string) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("request", (r) => !r.url().startsWith(origin) && !r.url().startsWith("data:") && problems.push(`outside request: ${r.url()}`));
  await page.goto(origin + path);
  await page.locator("[data-screen=home]").waitFor();
  return { page, problems };
}

/** Nothing cut off, nothing tiny, and at least one control to land on. */
async function layout(page: Page, name: string) {
  const faults = await page.evaluate(() => {
    const lens = document.querySelector<HTMLElement>(".lens")!;
    const scale = lens.getBoundingClientRect().width / 600;
    const box = lens.getBoundingClientRect();
    const found: string[] = [];
    for (const el of lens.querySelectorAll<HTMLElement>("*")) {
      if (el.closest("svg, .sr") || !el.getClientRects().length) continue;
      const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
      if (own && parseFloat(getComputedStyle(el).fontSize) < 18) found.push(`small text: ${el.textContent}`);
      const r = el.getBoundingClientRect();
      if (own && (r.right > box.right + 1 || r.left < box.left - 1)) found.push(`off the side: ${el.textContent}`);
      if (own && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline") found.push(`cut off: ${el.textContent}`);
    }
    const panel = lens.querySelector<HTMLElement>(".panel");
    if (panel && panel.scrollHeight > panel.clientHeight + 1) found.push(`page needs scrolling by ${panel.scrollHeight - panel.clientHeight}px`);
    for (const b of lens.querySelectorAll<HTMLElement>("button")) if (b.offsetHeight < 64 * 1) found.push(`short control: ${b.textContent} ${b.offsetHeight}`);
    if (!lens.querySelector("button:not([disabled])")) found.push("no control");
    void scale;
    return found;
  });
  assert.deepEqual(faults, [], `${name}: ${faults.join("; ")}`);
}

const shots: string[] = [];
async function shoot(page: Page, name: string) {
  await layout(page, name);
  const raw = await page.locator(".lens").screenshot();
  await sharp(raw).resize(600, 600).webp({ quality: 88 }).toFile(join(out, `${name}.webp`));
  shots.push(name);
}

const browser = await launch();

await check("every screen fits, is readable and is captured", async () => {
  const { page, problems } = await open(browser, "/sim/");
  await page.addStyleTag({ content: ".view,.world{width:600px!important;max-width:none!important;border-radius:0!important}.scene{display:none}.stage-inner{grid-template-columns:600px 1fr!important}" });
  await page.waitForTimeout(200);
  const at = async (name: string, stack: object[]) => {
    await page.evaluate((s) => (window as unknown as { glassesDemo: Demo }).glassesDemo.jump(s), stack);
    const tab = (stack.at(-1) as { tab?: string } | undefined)?.tab;
    if (tab) assert.equal(await page.locator('.lens [aria-selected="true"]').getAttribute("data-tab"), tab);
    await shoot(page, name);
  };
  await at("owner-01-home", []);
  await at("owner-02-today", [{ name: "today" }]);
  for (const t of ["route", "details", "notes", "steps"]) await at(`owner-03-journey-${t}`, [{ name: "journey", id: "j2", tab: t }]);
  await at("owner-04-airports", [{ name: "airports" }]);
  for (const t of ["flight", "passenger", "meet"]) await at(`owner-05-airport-${t}`, [{ name: "airport", id: "j2", tab: t }]);
  for (const j of ["j3", "j4", "j5", "j6", "j8"]) for (const t of ["route", "details", "notes"]) { await page.evaluate(([id, tab]) => (window as unknown as { glassesDemo: Demo }).glassesDemo.jump([{ name: "journey", id, tab }]), [j, t]); if (j !== "j6") await layout(page, `${j} ${t}`); }
  await at("owner-06-alerts", [{ name: "alerts" }]);
  await at("owner-07-alert", [{ name: "alerts" }, { name: "alert", id: "a1" }]);
  await at("owner-08-smart", [{ name: "smart" }]);
  for (const t of ["journey", "miles", "fare"]) await at(`owner-09-match-${t}`, [{ name: "match", id: "m1", tab: t }]);
  await at("owner-09-match-no-fare", [{ name: "match", id: "m2", tab: "fare" }]);
  await at("owner-09-match-provisional", [{ name: "match", id: "m3", tab: "journey" }]);
  for (const t of ["today", "period", "owed"]) await at(`owner-10-money-${t}`, [{ name: "money", tab: t }]);

  for (const kind of ["booking", "short_notice", "cancellation", "failed_booking", "failed_payment", "olivia", "golf", "business_class", "customer"]) {
    await page.evaluate((k) => { const d = (window as unknown as { glassesDemo: Demo }).glassesDemo; d.jump([]); d.server.addAlert(k); d.refresh(); }, kind);
    await page.locator(".toast p").waitFor();
    if (kind === "olivia") {
      await page.locator(".toast").getByText(/^Phone quote missed/).waitFor();
      await shoot(page, "state-new-alert");
    }
  }
  await page.waitForTimeout(400);
  const ids = await inPage(page, (d) => (d.server.data as unknown as { alerts: { id: string }[] }).alerts.map((a) => a.id));
  for (const id of ids) { await page.evaluate((i) => (window as unknown as { glassesDemo: Demo }).glassesDemo.jump([{ name: "alerts" }, { name: "alert", id: i }]), id); await layout(page, `alert ${id}`); }
  await page.waitForTimeout(10_200);

  await inPage(page, (d) => { d.jump([]); d.server.connection = "offline"; d.refresh(); });
  await page.getByText(/No connection, showing/).waitFor();
  await shoot(page, "state-offline");
  await inPage(page, (d) => { d.server.connection = "server_error"; d.refresh(); });
  await page.getByText(/Not updating, showing/).waitFor();
  await inPage(page, (d) => { d.server.connection = "partial"; d.refresh(); });
  await page.getByText(/^Updated/).waitFor();
  await at("state-money-failed", [{ name: "money" }]);
  assert.doesNotMatch(await lensText(page), /£0/);
  await inPage(page, (d) => { d.server.connection = "good"; d.refresh(); });
  await page.waitForTimeout(300);
  await page.click("[data-tab-to=whatif]");
  await page.click("[for=t-driving], [data-toggle=driving]");
  await shoot(page, "state-driving");
  await page.click("[data-toggle=driving]");
  await shoot(page, "state-details-hidden");
  assert.doesNotMatch(await lensText(page), /Marcus|Holywood|£/);

  await inPage(page, (d) => d.wear("new"));
  await page.locator("[data-screen=denied]").waitFor();
  await page.locator("[data-newcode]").click();
  await page.locator(".code").waitFor();
  await shoot(page, "state-pairing");

  // The cancellation above removed one of Sam's jobs, so start the driver pages from fresh data.
  await page.reload();
  await page.locator("[data-screen=home]").waitFor();
  await page.addStyleTag({ content: ".view,.world{width:600px!important;max-width:none!important;border-radius:0!important}.scene{display:none}.stage-inner{grid-template-columns:600px 1fr!important}" });
  await inPage(page, (d) => d.wear("sam"));
  await page.locator("[data-screen=home]").waitFor();
  await page.waitForTimeout(200);
  await at("driver-01-home", []);
  await at("driver-02-today", [{ name: "today" }]);
  for (const t of ["route", "details", "notes", "steps"]) await at(`driver-03-journey-${t}`, [{ name: "journey", id: "j3", tab: t }]);
  await at("driver-04-airport", [{ name: "airport", id: "j4", tab: "flight" }]);
  await inPage(page, (d) => { d.server.practiceMode = true; d.server.updateSettings({ readOnly: false }); d.refresh(); });
  await page.waitForTimeout(300);
  await at("driver-05-steps-unlocked-demo", [{ name: "journey", id: "j3", tab: "steps" }]);
  await page.evaluate(() => (document.querySelector(".lens .primary") as HTMLElement).click());
  await shoot(page, "driver-06-confirm");
  assert.equal(await page.evaluate(() => (document.querySelector(".lens [data-first]") as HTMLElement).textContent), "No, not yet");
  await page.waitForTimeout(900);
  await page.evaluate(() => { const y = document.querySelector(".lens [data-confirm]") as HTMLElement; y.click(); y.click(); });
  await page.getByText("Updated", { exact: true }).waitFor();
  await shoot(page, "driver-07-updated");
  assert.equal(await inPage(page, (d) => d.server.wouldHaveSent.length), 1, "two quick pinches must count once");
  assert.deepEqual(problems, []);
  await page.close();
});

await check("a driver's glasses never receive owner information", async () => {
  const { page } = await open(browser, "/sim/");
  for (const who of ["sam", "alex"]) {
    await page.evaluate((w) => (window as unknown as { glassesDemo: Demo }).glassesDemo.wear(w), who);
    await page.locator("[data-screen=home]").waitFor();
    for (const s of ["alerts", "smart", "money"]) {
      await page.evaluate((n) => (window as unknown as { glassesDemo: Demo }).glassesDemo.jump([{ name: n }]), s);
      assert.match(await lensText(page), /Owner only/);
    }
  }
  await page.close();
});

await check("removing lost glasses clears them on the next request", async () => {
  const { page } = await open(browser, "/sim/");
  await inPage(page, (d) => d.jump([{ name: "journey", id: "j2" }]));
  assert.match(await lensText(page), /Marcus/);
  await inPage(page, (d) => { for (const x of d.server.store.devices.values()) x.revokedAt = 1; d.refresh(); });
  await page.locator("[data-screen=denied]").waitFor();
  assert.doesNotMatch(await page.locator(".lens").innerHTML(), /Marcus|Holywood/);
  await page.close();
});

await check("booking text cannot become page code", async () => {
  const { page } = await open(browser, "/sim/");
  await inPage(page, (d) => {
    Object.assign(d.server.data.journeys[1], { customerName: `<img src=x onerror="window.hacked=1">`, notes: `"><script>window.hacked=1</script>` });
    d.refresh();
  });
  await page.waitForTimeout(300);
  for (const tab of ["route", "notes"]) {
    await page.evaluate((t) => (window as unknown as { glassesDemo: Demo }).glassesDemo.jump([{ name: "journey", id: "j2", tab: t }]), tab);
    assert.equal(await page.evaluate(() => document.querySelectorAll(".lens img, .lens script").length), 0);
  }
  assert.equal(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked), undefined);
  await page.close();
});

/** The real app page with the keys the glasses send, and history.back() for the Back gesture. */
async function walk(page: Page) {
  const key = (k: string) => page.keyboard.press(k);
  const screen = () => page.locator("[data-screen]").getAttribute("data-screen");
  const focused = () => page.evaluate(() => (document.activeElement as HTMLElement).dataset.key);
  assert.equal(await focused(), "next");
  await key("ArrowDown");
  assert.equal(await focused(), "today");
  await key("Enter");
  assert.equal(await screen(), "today");
  // Lands on the next job, not on one already done.
  assert.equal(await focused(), "journey-j2");
  await key("Enter");
  assert.equal(await screen(), "journey");
  await key("ArrowRight");
  assert.match(await lensText(page), /DEMO-102/);
  await key("ArrowRight");
  assert.match(await lensText(page), /child seat/);
  await page.goBack();
  assert.equal(await screen(), "today", "changing page inside a journey must not add a Back step");
  assert.equal(await focused(), "journey-j2");
  await page.goBack();
  assert.equal(await screen(), "home");
  assert.equal(await focused(), "today");
  await key("ArrowDown");
  await key("ArrowRight");
  assert.equal(await focused(), "alerts");
  await key("Enter");
  assert.equal(await screen(), "alerts");
  await page.goBack();
  assert.equal(await focused(), "alerts");
}
await check("swipe, pinch and Back work through the whole route", async () => {
  const { page, problems } = await open(browser, "/glasses/");
  await walk(page);
  assert.deepEqual(problems, []);
  await page.close();
});
await browser.close();

await check("the same route works with Chromium's own spatial navigation switched on", async () => {
  const spatial = await launch(["--enable-spatial-navigation"]);
  const { page } = await open(spatial, "/glasses/");
  await walk(page);
  await spatial.close();
});

server.close();
// One sheet of every screen, for the pull request.
const size = 300, cols = 6, gap = 12;
const tiles = await Promise.all(shots.map((s) => sharp(join(out, `${s}.webp`)).resize(size, size).toBuffer()));
const rowsN = Math.ceil(tiles.length / cols);
await sharp({ create: { width: cols * (size + gap) + gap, height: rowsN * (size + gap) + gap, channels: 3, background: "#3a4654" } })
  .composite(tiles.map((input, i) => ({ input, left: gap + (i % cols) * (size + gap), top: gap + Math.floor(i / cols) * (size + gap) })))
  .webp({ quality: 85 }).toFile(join(out, "all-screens.webp"));
console.log(`${passed} browser checks passed, ${shots.length} screenshots`);
