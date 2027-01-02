/**
 * TEMPORARY, never merged (#1482): repeats one existing case of check-website-saved-quote-offer-browser.mjs, with its own
 * steps and assertions untouched, and records what the page did if the 10% picker is missing. Fictional data, stand-ins only.
 *   node diag-offline-picker.mjs <repository under test>   writes scripts/zz-diag-offline-picker.mjs there
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2], from = path.join(root, 'scripts/check-website-saved-quote-offer-browser.mjs');
let s = fs.readFileSync(from, 'utf8');
const swap = (a, b) => { if (s.split(a).length !== 2) throw new Error(`expected once: ${a}`); s = s.replace(a, () => b); };
const NAME = 'details page, no connection at all';
const at = s.indexOf(NAME), start = s.lastIndexOf('    await check(', at), end = s.indexOf('    await check(', at);
if (at < 0 || s.indexOf(NAME, at + 1) > 0) throw new Error('case not found once');
s = `${s.slice(0, start)}for (let again = 1; again <= Number(process.env.TIMES || 10); again += 1) {\n${s.slice(start, end)}}\n${s.slice(end)}`;
// Only that case runs. Each one's page is kept, to look at after a fault.
swap('async function check(name, run) {', `let lastPage = null, attempt = 0;
async function check(name, run) {
  if (!name.includes('${NAME}')) return;
  attempt += 1;`);
swap('catch (error) { broken.push(name);', `catch (error) { broken.push(name);
    const state = await lastPage.evaluate(() => ({ events: window.__diag, pickers: document.querySelectorAll('[data-saved-quote-offer-dialog]').length, offer: [...document.querySelectorAll('[data-saved-quote-offer]')].map((el) => [el.dataset.savedQuoteOffer, el.innerText]), focus: document.activeElement?.outerHTML.slice(0, 160), scroll: scrollY })).catch((e) => String(e));
    say('DIAG', attempt, JSON.stringify(state));
    say('DIAG requests', attempt, JSON.stringify(lastPage.__asked));
    await lastPage.screenshot({ path: \`\${SHOTS}/\${engine}-fault-\${attempt}.png\` }).catch(() => {});`);
// Watching only: presses, and every time the offer box or the picker comes or goes.
swap('  const page = await context.newPage();\n', `  const page = await context.newPage();
  lastPage = page; page.__asked = [];
  page.on('response', (r) => { const u = new URL(r.url()); if (r.request().method() === 'POST') page.__asked.push([Date.now(), u.pathname, r.status()]); });
  page.on('requestfailed', (r) => { if (r.method() === 'POST') page.__asked.push([Date.now(), new URL(r.url()).pathname, 'failed']); });
  page.on('pageerror', (e) => page.__asked.push([Date.now(), 'page error', e.message.slice(0, 200)]));
  await page.addInitScript(() => {
    const log = window.__diag = [], note = (...what) => { log.push([Date.now(), ...what]); if (log.length > 80) log.shift(); };
    const name = (el) => el?.closest?.('button, a, input, label, [data-saved-quote-offer]')?.outerHTML.slice(0, 110) ?? el?.nodeName;
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) addEventListener(type, (event) => note(type, Math.round(event.clientX), Math.round(event.clientY), name(event.target)), true);
    let was = '';
    const watch = () => { const box = [...document.querySelectorAll('[data-saved-quote-offer]')].find((el) => el.getClientRects().length), b = box?.querySelector('[data-sqo-open]')?.getBoundingClientRect(); const now = JSON.stringify([box?.dataset.savedQuoteOffer ?? null, b ? [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)] : null, document.querySelectorAll('[data-saved-quote-offer-dialog]').length]); if (now !== was) { was = now; note('offer, button, pickers', now); } };
    addEventListener('DOMContentLoaded', () => { new MutationObserver(watch).observe(document.documentElement, { subtree: true, childList: true, attributes: true }); });
  });
`);
fs.writeFileSync(path.join(root, 'scripts/zz-diag-offline-picker.mjs'), s);
console.log('ready');
