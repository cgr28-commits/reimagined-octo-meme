/**
 * Social Media Centre, Stage 3 Step 1 — pictures of the read-only Connections card for the set-up guide.
 * Runs against the isolated harness with its STAND-IN for Meta (sample Page, sample key; nothing reaches Facebook).
 *   npx tsx scripts/social-centre/harness.ts out   # then:
 *   SOCIAL_OUT=/tmp/connection-shots node scripts/social-centre/screens-connection.mjs
 * iPhone 15 Pro profile in WebKit (Safari's engine). Exits non-zero if any check fails.
 */
import { mkdirSync } from "node:fs";

const { webkit, devices } = await import(process.env.SOCIAL_PLAYWRIGHT || "playwright");
const BASE = process.env.SOCIAL_URL || "http://localhost:8798";
const OUT = process.env.SOCIAL_OUT || "/tmp/connection-shots";
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
const meta = async (mode) => {
  const r = await fetch(`${BASE}/harness/meta?mode=${mode}`);
  if (!r.ok) throw new Error(`stand-in mode ${mode}: HTTP ${r.status}`);
};

const browser = await webkit.launch();
try {
  const { defaultBrowserType, ...device } = devices["iPhone 15 Pro"];
  void defaultBrowserType;
  const context = await browser.newContext(device);
  const page = await context.newPage();
  const errors = [];
  const outside = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith(BASE) || u.startsWith("data:") || u.startsWith("blob:")) return r.continue();
    outside.push(u);
    return r.abort();
  });
  await page.addInitScript(() => {
    localStorage.setItem("matni-owner-key-remembered", "isolated-harness-owner-key");
    localStorage.setItem("matni-owner-ui", "mobile");
    localStorage.setItem("matni-cookie-consent", "denied");
  });
  await meta("off");
  await page.goto(`${BASE}/owner/`, { waitUntil: "load" });
  const decline = page.getByRole("button", { name: /decline|reject|only necessary/i }).first();
  await decline.waitFor({ timeout: 4000 }).then(() => decline.click()).catch(() => undefined);
  await page.addStyleTag({ content: "footer{display:none!important}" });

  await page.getByRole("button", { name: "More", exact: true }).last().click();
  await page.locator('[data-owner-more="social-media"]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/connection-00-more-menu.png` });
  await page.click('[data-owner-more="social-media"]');
  await page.waitForSelector('[data-social-centre="overview"]');
  await page.click('[data-social-nav="settings"]');
  await page.waitForSelector("[data-social-connections]");

  const card = page.locator("[data-social-connections]");
  const facebook = page.locator('[data-social-connection="facebook"]');
  const shot = async (name) => {
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(700);
    // The card can be taller than a phone screen, so the fixed menu bar and the sticky title bar would sit
    // across the middle of the picture.
    const hideBar = await page.addStyleTag({ content: 'nav,[class*="classicBar"]{visibility:hidden!important}' });
    await card.screenshot({ path: `${OUT}/${name}.png` });
    await hideBar.evaluate((e) => e.remove());
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(`${name}: no sideways scrolling`, over <= 1, `${over}px`);
  };
  const checkConnection = async (expected) => {
    await page.click('[data-social="check-connection"]');
    await page.waitForFunction((label) => document.querySelector('[data-social-connection="facebook"]')?.textContent === label, expected, { timeout: 15000 });
  };

  // Where the card sits: the Settings screen as it opens.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/connection-01-settings-screen.png` });
  check("before checking: Facebook shows Not checked", (await facebook.textContent()) === "Not checked");
  check("before checking: no Facebook posts button", (await page.locator('[data-social="read-facebook"]').count()) === 0);
  await shot("connection-02-not-checked");

  await checkConnection("Off");
  check("switched off: says so plainly", /switched off/.test(await card.textContent()));
  await shot("connection-03-off");

  await meta("connected");
  await checkConnection("Connected, read-only");
  const text = (await card.textContent()).replace(/\s+/g, " ");
  check("connected: Page named, key lifetime and exact permissions shown", /My Airport Taxi NI\. Connected, read-only\./.test(text) && /doesn’t expire/.test(text) && /Permissions: pages_show_list, pages_read_engagement/.test(text), text.slice(0, 200));
  check("connected: Instagram marked for later, with the account named", (await page.locator('[data-social-connection="instagram"]').textContent()) === "Later" && /Instagram · @myairporttaxini/.test(text) && /@myairporttaxini is noted as your Instagram account/.test(text));
  await shot("connection-04-connected");

  await page.click('[data-social="read-facebook"]');
  await page.waitForSelector("[data-social-facebook-posts]");
  const posts = (await page.locator("[data-social-facebook-posts]").textContent()).replace(/\s+/g, " ");
  check("recent posts listed, scheduled posts explained", /Sample post\./.test(posts) && /read-only key/.test(posts), posts.slice(0, 160));
  await shot("connection-05-recent-posts");

  // A key with a publishing permission is refused, and the button to read posts goes away.
  await meta("refused");
  await checkConnection("Key refused");
  check("refused key: reason shown, no read button, earlier posts cleared", /can do more than read \(pages_manage_posts\)/.test(await card.textContent()) && (await page.locator('[data-social="read-facebook"]').count()) === 0 && (await page.locator("[data-social-facebook-posts]").count()) === 0);
  await shot("connection-06-key-refused");

  check("touch targets in the card are at least 44px", await card.locator("button").evaluateAll((els) => els.every((e) => e.getBoundingClientRect().height >= 44)));
  check("no page errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  check("the browser asked nothing of Facebook or Instagram", !outside.some((u) => /facebook|instagram|fbcdn/.test(u)), outside.filter((u) => /facebook|instagram|fbcdn/.test(u)).slice(0, 2).join(" "));
} catch (e) {
  check("run finished", false, String(e).slice(0, 600));
} finally {
  await meta("off").catch(() => undefined);
  await browser.close();
}
console.log(failed ? `\n${failed} connection checks FAILED` : "\nAll connection screen checks passed");
process.exit(failed ? 1 : 0);
