/**
 * Social Media Centre, Stage 3 Step 1 — pictures of the read-only Connections card for the set-up guide.
 * Runs against the isolated harness with its STAND-IN for Meta (sample Page, sample key; nothing reaches Facebook,
 * and the alerts the automatic check raises are recorded by the harness, not sent).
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
const harness = async (path) => {
  const r = await fetch(`${BASE}/harness/${path}`);
  if (!r.ok) throw new Error(`harness ${path}: HTTP ${r.status}`);
  return r.json();
};
const meta = (mode) => harness(`meta?mode=${mode}`);
/** One run of the automatic check, as if it had happened that many hours ago. */
const watch = (hoursAgo) => harness(`watch?hoursAgo=${hoursAgo}`);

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
  const openCentre = async () => {
    await page.goto(`${BASE}/owner/`, { waitUntil: "load" });
    const decline = page.getByRole("button", { name: /decline|reject|only necessary/i }).first();
    await decline.waitFor({ timeout: 4000 }).then(() => decline.click()).catch(() => undefined);
    await page.addStyleTag({ content: "footer{display:none!important}" });
    await page.getByRole("button", { name: "More", exact: true }).last().click();
    await page.locator('[data-owner-more="social-media"]').scrollIntoViewIfNeeded();
  };
  await meta("off");
  await openCentre();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/connection-00-more-menu.png` });
  await page.click('[data-owner-more="social-media"]');
  await page.waitForSelector('[data-social-centre="overview"]');
  check("overview: no connection notice while nothing is wrong", (await page.locator("[data-social-connection-notice]").count()) === 0);
  check("overview: says plainly that the Centre can’t post", /Automatic publishing is off\. This Centre can’t post to Facebook/.test((await page.locator('[data-social-centre="overview"]').textContent()).replace(/\s+/g, " ")));
  await page.click('[data-social-nav="settings"]');
  await page.waitForSelector("[data-social-connections]");

  const card = page.locator("[data-social-connections]");
  const facebook = page.locator('[data-social-connection="facebook"]');
  const cardText = async () => (await card.textContent()).replace(/\s+/g, " ");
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
    // The label can be the same before and after (two refused keys in a row), so wait for the request itself.
    const [answer] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/owner/social/connections"), { timeout: 15000 }), page.click('[data-social="check-connection"]')]);
    check(`check connection answered (${expected})`, answer.status() === 200, `HTTP ${answer.status()}`);
    await page.waitForFunction((label) => document.querySelector('[data-social-connection="facebook"]')?.textContent === label, expected, { timeout: 15000 });
  };
  const APPROVED = /Approved for this connection: pages_show_list, pages_read_engagement\. A key carrying anything else is refused\./;

  // Where the card sits: the Settings screen as it opens.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/connection-01-settings-screen.png` });
  check("before checking: Facebook shows Not checked", (await facebook.textContent()) === "Not checked");
  check("before checking: no Facebook posts button", (await page.locator('[data-social="read-facebook"]').count()) === 0);
  check("the approved list is shown on the card", APPROVED.test(await cardText()));
  await shot("connection-02-not-checked");

  await checkConnection("Off");
  let text = await cardText();
  check("switched off: says so plainly, and that the automatic check starts with the connection", /switched off/.test(text) && /Automatic check\s*Starts when the connection is switched on/.test(text), text.slice(0, 320));
  check("switched off: the automatic check does nothing", (await watch(0)).result.outcome === "off");
  await shot("connection-03-off");

  // First-time set-up, before the connection has ever worked: what a key made by logging in to Facebook looks like
  // until public_profile is approved.
  await meta("login-extra");
  await checkConnection("Key refused");
  text = await cardText();
  check("public_profile: refused, and the card explains what it is", /This key carries public_profile, which Meta adds to every key made by logging in to Facebook\. It isn’t on your approved list/.test(text) && (await page.locator('[data-social="read-facebook"]').count()) === 0, text.slice(0, 260));
  check("before the first automatic check: the card says when it will run", /Automatic check\s*The first check runs within the hour\./.test(text), text.slice(260, 620));
  await shot("connection-07-public-profile-refused");

  // A key with a posting permission is refused in the same way.
  await meta("refused");
  await checkConnection("Key refused");
  text = await cardText();
  const refusedWords = /This key carries pages_manage_posts, which isn’t on your approved list \(pages_show_list, pages_read_engagement\), so the key is not used\./;
  check("posting permission: refused with the reason, no read button", refusedWords.test(text) && (await page.locator('[data-social="read-facebook"]').count()) === 0, text.slice(0, 260));
  await shot("connection-06-key-refused");

  // Connected. The automatic check ran 9 hours ago and found it working.
  await meta("connected");
  check("automatic check: first run finds it working and alerts nobody", JSON.stringify((await watch(9)).result) === JSON.stringify({ outcome: "checked", state: "connected", alert: null }));
  await checkConnection("Connected, read-only");
  text = await cardText();
  check("connected: Page named, limited to this one Page", /My Airport Taxi NI\. Connected, read-only\. Meta confirms the key is limited to this one Page\./.test(text), text.slice(0, 200));
  check("connected: key lifetime and exactly what the key carries", /Key: no end date/.test(text) && /On this key: pages_show_list, pages_read_engagement/.test(text) && APPROVED.test(text));
  check("connected: automatic check shown, with where the alert goes", /Automatic check\s*Last ran \d{1,2} \w+ at \d\d:\d\d: Connected, read-only\. Checked every 6 hours\./.test(text) && /If it stops working you get a phone notification and an email to bookings@myairporttaxini\.co\.uk\./.test(text), text.slice(200, 560));
  check("connected: Instagram marked for later, with the account named", (await page.locator('[data-social-connection="instagram"]').textContent()) === "Later" && /Instagram · @myairporttaxini/.test(text) && /@myairporttaxini is noted as your Instagram account/.test(text));
  await shot("connection-04-connected");

  await page.click('[data-social="read-facebook"]');
  await page.waitForSelector("[data-social-facebook-posts]");
  const posts = (await page.locator("[data-social-facebook-posts]").textContent()).replace(/\s+/g, " ");
  check("recent posts listed, scheduled posts explained", /Sample post\./.test(posts) && /read-only key/.test(posts), posts.slice(0, 160));
  await shot("connection-05-recent-posts");

  // If a later check refuses the key, posts read earlier are cleared from the screen and the read button goes.
  await meta("refused");
  await checkConnection("Key refused");
  check("refused after being connected: earlier posts cleared, no read button", refusedWords.test(await cardText()) && (await page.locator('[data-social="read-facebook"]').count()) === 0 && (await page.locator("[data-social-facebook-posts]").count()) === 0);

  // The key is cancelled (here: a password change). The automatic check found it three hours ago and raised one alert.
  await meta("cancelled");
  const found = (await watch(3)).result;
  check("automatic check: finds the cancelled key and raises one alert on both channels", JSON.stringify(found) === JSON.stringify({ outcome: "checked", state: "invalid", alert: "down", delivered: { push: true, email: true } }), JSON.stringify(found));
  check("automatic check: still down an hour later, nobody is told again", JSON.stringify((await watch(2)).result) === JSON.stringify({ outcome: "checked", state: "invalid", alert: null }));
  let sent = (await harness("alerts")).alerts;
  check("alerts: one phone notification and one email, in plain words", sent.length === 2 && sent[0].channel === "phone notification" && sent[0].title === "Facebook connection stopped working" && sent[1].channel === "email" && sent[1].title === "Facebook connection has stopped working" && /Key not valid\. Your Facebook password was changed/.test(sent[1].body) && /nothing on Facebook has been changed/.test(sent[1].body), JSON.stringify(sent.map((a) => [a.channel, a.title])));
  check("alerts: no key or secret in any message", !/sample-read-only-key|sample-app-secret/.test(JSON.stringify(sent)));
  await checkConnection("Key not valid");
  text = await cardText();
  check("stopped working: the card says why, since when, and that you were told", /Your Facebook password was changed after the key was made/.test(text) && /Automatic check\s*Last ran \d{1,2} \w+ at \d\d:\d\d: Key not valid\. Not working since \d{1,2} \w+ at \d\d:\d\d\. Checked every hour until it works\./.test(text) && /when it is working again\.\s*Last alert: on \d{1,2} \w+ at \d\d:\d\d you were told by phone notification and email that it had stopped working\./.test(text), text.slice(0, 760));
  await shot("connection-08-stopped-working");

  // The Overview shows it too, the next time the Centre is opened.
  await openCentre();
  await page.click('[data-owner-more="social-media"]');
  await page.waitForSelector("[data-social-connection-notice]");
  const notice = (await page.locator("[data-social-connection-notice]").textContent()).replace(/\s+/g, " ");
  check("overview: notice that the connection has stopped, with a way to Settings", /The Facebook connection has stopped working\. Key not valid, since \d{1,2} \w+ at \d\d:\d\d\. Your drafts and calendar are unaffected\./.test(notice) && /Open Settings/.test(notice), notice);
  await page.locator("[data-social-connection-notice]").evaluate((e) => e.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/connection-09-overview-notice.png` });
  check("overview notice: its button is at least 44px tall", await page.locator("[data-social-connection-notice] button").evaluate((e) => e.getBoundingClientRect().height >= 44));
  await page.locator("[data-social-connection-notice] button").click();
  await page.waitForSelector("[data-social-connections]");
  check("overview notice: the button opens Settings", (await page.locator("[data-social-connections]").count()) === 1);

  // Fixed (a new key): the next automatic check reports it once.
  await meta("connected");
  const fixed = (await watch(0)).result;
  check("automatic check: working again is reported once", JSON.stringify(fixed) === JSON.stringify({ outcome: "checked", state: "connected", alert: "restored", delivered: { push: true, email: true } }), JSON.stringify(fixed));
  sent = (await harness("alerts")).alerts;
  check("alerts: four in total (stopped ×2 channels, working again ×2 channels)", sent.length === 4 && sent[3].title === "Facebook connection is working again");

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
