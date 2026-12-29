/**
 * White home page (#1386, 29 Dec 2026) as the browser draws it: white page, navy quote card.
 *
 * Looks at the home page's first screen on phones, tablets and desktop, in Chrome's engine and in Safari's:
 *   - white page, solid navy header, navy and green heading, readable introduction;
 *   - navy quote card with white labels, white boxes, and the One way / Return buttons as designed;
 *   - phones and tablets: heading, first sentence, one framed photograph of the three airports, quote card,
 *     four benefits, second sentence, reviews, in that order, and exactly one hero picture downloaded;
 *   - desktop: the photograph and benefits beside the card, card in the right-hand column;
 *   - the photograph's frame is 32:9 at every size, so the same slice of the picture always shows;
 *   - phones: the address hints show in full, and typed words stay at 16px;
 *   - the round button that swaps the two addresses is white with navy arrows at every size, keeps its label,
 *     size and tap area, still swaps, and a chosen address stops short of it on phones and tablets;
 *   - the house-number prompt (after a postcode on its own) stays inside its address box at every size, so it
 *     never lies over the drop-off box or the One way / Return buttons;
 *   - the design steps aside as soon as a price or the checkout shows, and never reaches another page;
 *   - where each line of wording ends (owner, 29 Dec 2026): read from the page word by word, the heading is two
 *     lines, no place name in the introduction is split between lines ("Northern" / "Ireland and Ireland."),
 *     no line is left with one stray word or ends on "to", "and" or "across", and nothing runs outside its
 *     box. The introduction's box is then narrowed a pixel at a time, which stands in for every window size,
 *     zoom and font: the same must hold at every width, and with the word groups switched off the same reading
 *     must report the split, so it is known to catch it. The words inside the groups are also enlarged without
 *     the page knowing, as a phone's own text-size setting does: a held group must fold, never leave its box.
 *
 * Styling only: it presses nothing that asks for a price. Outside requests are refused; the price settings
 * are invented (scripts/playwright-schedule-pricing.mjs), and so is the one address lookup answered here (a
 * made-up postcode that needs a house number). The rules themselves are checked without a browser by
 * scripts/check-homepage-white-canvas.ts.
 *
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-homepage-white-canvas-browser.mjs
 *   PLAYWRIGHT_BROWSER=chromium (or webkit) runs one engine; both run by default.
 *   WHITE_HOME_PART=wording reads the wording alone, which is quicker while working on it. Everything runs
 *   by default, and in the review workflow.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { routeWithSchedulePricing } from './playwright-schedule-pricing.mjs';

const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engines = process.env.PLAYWRIGHT_BROWSER
  ? { [process.env.PLAYWRIGHT_BROWSER]: { chromium, webkit }[process.env.PLAYWRIGHT_BROWSER] }
  : { chromium, webkit };
const wordingOnly = process.env.WHITE_HOME_PART === 'wording';
await mkdir('test-results/homepage-white-canvas', { recursive: true });

const WHITE = 'rgb(255, 255, 255)';
const CARD = 'rgb(9, 42, 70)';
const CARD_BORDER = 'rgb(20, 61, 96)';
const HEADING_NAVY = 'rgb(10, 38, 66)';
const HEADING_GREEN = 'rgb(21, 146, 62)';
const TEXT = 'rgb(51, 70, 89)';
const SELECTED = 'rgb(13, 53, 88)';
const SELECTED_OUTLINE = 'rgb(220, 235, 248)';
const LINK_ON_CARD = 'rgb(155, 231, 173)';
const PROMPT_HELP = 'rgb(74, 93, 115)';
/** A made-up postcode. The lookup below answers it the way the live one answers a postcode on its own. */
const POSTCODE = 'BT99 9ZZ';
const FRAMED_PHOTO = /\/images\/hero\/optimized\/desktop-three-airports-dusk-960\.(avif|webp|jpg)$/;
/** The photograph's frame, width to height, at every size. */
const FRAME = 32 / 9;

/** The introduction, word for word. */
const FIRST_SENTENCE = 'Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland.';
const SECOND_SENTENCE = 'Whether you’re travelling to the airport, attending an event or planning a longer journey, you get your own vehicle and driver at a fixed price.';
/** Place names, and the pair that closes the first sentence: never split between two lines where they fit. */
const PLACE_NAMES = ['Northern Ireland', 'Belfast International', 'George Best Belfast City', 'Dublin Airport', 'Northern Ireland and Ireland'];
/** Words that must not be left at the end of a line, away from what they belong to. */
const STRAY_ENDINGS = ['to', 'and', 'across', 'a', 'an', 'or', 'at', 'the', 'you', 'your'];
/** A group of words is held on one line while its sentence's box is this many times the text size wide. */
const HOLD_PHRASE = 13;
const HOLD_CLAUSE = 19;
/** The four benefits under the card on phones, as they should read line by line in the site's own font. */
const PHONE_CAPTIONS = [
  ['Fixed price,', 'no meter'],
  ['Flight', 'monitoring'],
  ['Up to 60 mins', 'free airport', 'waiting'],
  ['Free', 'cancellation', 'up to 24 hrs'],
];
/** Sizes at which the wording is read: phones, tablets, each side of the desktop breakpoint, and a 1536 x 695 laptop. */
const WORDING_SIZES = [[320, 640], [360, 740], [375, 667], [390, 844], [430, 932], [768, 1024], [820, 1180], [1199, 800], [1200, 800], [1201, 800], [1280, 800], [1440, 900], [1536, 695]];

/**
 * Runs in the page. Reads wording the way a visitor sees it: every word's own rectangle (DOM Range), grouped into
 * the lines it is drawn on. Put on window so the other page functions can use it.
 */
function installLineReader() {
  const drawn = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  window.__lines = {
    drawn,
    first: (selector) => [...document.querySelectorAll(selector)].find(drawn) || null,
    all: (selector) => [...document.querySelectorAll(selector)].filter(drawn),
    /** The part of an element its words may use: inside its padding and border. */
    box(el) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const left = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const right = r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
      return { left, right, width: right - left };
    },
    /** How wide some words are on one line, in the element's own font. */
    widthOf(el, words) {
      const probe = document.createElement('span');
      probe.textContent = words;
      probe.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;white-space:nowrap;';
      el.appendChild(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width;
    },
    /** Each word with its rectangle, in reading order. Letters either side of a tag's edge with no space between are one word. */
    words(el) {
      const words = [];
      let joins = false;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.nodeValue;
        if (!/\S/.test(text)) { if (text.length) joins = false; continue; }
        const pattern = /\S+/g;
        for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
          const range = document.createRange();
          range.setStart(node, m.index);
          range.setEnd(node, m.index + m[0].length);
          const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          if (!rects.length) continue;
          const middle = (r) => (r.top + r.bottom) / 2;
          const broken = rects.some((r) => Math.abs(middle(r) - middle(rects[0])) > rects[0].height / 2);
          const left = Math.min(...rects.map((r) => r.left));
          const right = Math.max(...rects.map((r) => r.right));
          // Letters that carry on from the last tag on the same line are the same word ("Ireland" + "."). After a
          // forced line break they start a new one.
          if (joins && m.index === 0 && words.length && Math.abs(middle(rects[0]) - (words[words.length - 1].top + words[words.length - 1].bottom) / 2) <= rects[0].height / 2) {
            const last = words[words.length - 1];
            last.text += m[0];
            last.right = Math.max(last.right, right);
            last.broken = last.broken || broken;
          } else words.push({ text: m[0], left, right, top: rects[0].top, bottom: rects[0].bottom, broken });
          joins = m.index + m[0].length === text.length;
        }
        if (/\s$/.test(text)) joins = false;
      }
      return words;
    },
    /** The lines those words sit on, top to bottom. Each word is given the number of its line. */
    lines(el) {
      const words = this.words(el);
      const lines = [];
      for (const word of words) {
        const middle = (word.top + word.bottom) / 2;
        let line = lines.find((l) => middle > l.top && middle < l.bottom);
        if (!line) { line = { top: word.top, bottom: word.bottom, left: word.left, right: word.right, words: [] }; lines.push(line); }
        line.words.push(word);
        line.left = Math.min(line.left, word.left);
        line.right = Math.max(line.right, word.right);
      }
      lines.sort((a, b) => a.top - b.top);
      lines.forEach((line, index) => line.words.forEach((word) => { word.line = index; }));
      return { words, lines: lines.map((line) => ({ text: line.words.map((w) => w.text).join(' '), left: line.left, right: line.right, count: line.words.length })) };
    },
    /** Which of the given phrases are split between lines. Words are compared without their commas and full stops. */
    split(words, phrases) {
      const plain = words.map((w) => w.text.replace(/[.,]+$/, ''));
      const found = [];
      for (const phrase of phrases) {
        const want = phrase.split(' ');
        for (let i = 0; i + want.length <= plain.length; i++) {
          if (want.every((w, k) => plain[i + k] === w) && words[i].line !== words[i + want.length - 1].line) found.push(phrase);
        }
      }
      return found;
    },
  };
}

/** Runs in the page: where every line of the heading, introduction, benefits and labels ends. */
function wording({ names }) {
  const L = window.__lines;
  // `words` is the element holding the sentence, `holder` the element whose box it wraps in (the same one unless given).
  const sentence = (wordsSelector, holderSelector) => {
    const el = L.first(wordsSelector);
    if (!el) return null;
    const holder = holderSelector ? el.closest(holderSelector) : el;
    const { words, lines } = L.lines(el);
    const box = L.box(holder);
    const size = parseFloat(getComputedStyle(holder).fontSize);
    return {
      text: el.textContent.replace(/\s+/g, ' ').trim(),
      lines,
      size,
      box,
      // How lines are filled: "auto" (or "wrap", in a browser that only knows the short form) is the plain way.
      filled: getComputedStyle(holder).textWrapStyle || getComputedStyle(holder).textWrap || 'auto',
      top: Math.min(...words.map((w) => w.top)) + scrollY,
      bottom: Math.max(...words.map((w) => w.bottom)) + scrollY,
      broken: words.filter((w) => w.broken).map((w) => w.text),
      split: L.split(words, names).filter((name) => L.widthOf(el, name) <= box.width),
      groups: [...el.querySelectorAll('[data-keep]')].map((group) => ({
        kind: group.getAttribute('data-keep'),
        words: group.textContent,
        // Held means laid out as one box. (Not "white-space: nowrap": Safari's engine lets a line ending in a nowrap group run past its box.)
        held: getComputedStyle(group).display === 'inline-block',
        lines: new Set(L.words(group).map((w) => Math.round((w.top + w.bottom) / 2))).size,
        width: L.widthOf(el, group.textContent),
      })),
    };
  };
  const caption = (el) => {
    const { words, lines } = L.lines(el);
    const text = el.textContent.replace(/\s+/g, ' ').trim();
    const room = L.box(el.closest('li') || el.parentElement).width;
    const limit = parseFloat(getComputedStyle(el).maxWidth);
    // The width of every run of whole words, so the check can tell which lines fit the caption's room.
    const all = text.split(' ');
    const runs = {};
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j <= all.length; j++) runs[all.slice(i, j).join(' ')] = L.widthOf(el, all.slice(i, j).join(' '));
    return { text, lines: lines.map((l) => l.text), left: Math.min(...lines.map((l) => l.left)), right: Math.max(...lines.map((l) => l.right)), broken: words.some((w) => w.broken), room: Number.isFinite(limit) ? Math.min(room, limit) : room, runs, size: parseFloat(getComputedStyle(el).fontSize), limit: Number.isFinite(limit) ? limit : null };
  };
  // The row of benefits under the card on phones and tablets, against the card it hangs from.
  const list = L.first('#quote [data-d2-benefits]');
  const card = L.first('#quote > [data-quote-presentation="homepage"]');
  const row = list && card ? { left: list.getBoundingClientRect().left, right: list.getBoundingClientRect().right, cardLeft: card.getBoundingClientRect().left, cardRight: card.getBoundingClientRect().right, columns: [...list.children].map((li) => li.getBoundingClientRect().width) } : null;
  const h1 = L.first('#homepage-booking-intro > h1');
  const label = L.first('#quote-section-suitcases-label');
  return {
    title: h1 ? L.lines(h1).lines.map((l) => l.text) : null,
    titleTop: h1 ? h1.getBoundingClientRect().top + scrollY : 0,
    lead: sentence('[data-d3-intro-lead]'),
    more: sentence('[data-d3-intro-more]'),
    desktopIntro: sentence('[data-intro-desktop]', 'p[data-homepage-intro]'),
    captions: L.all('#quote [data-d2-benefits] > li > span').map(caption),
    desktopBenefits: L.all('#quote aside[data-desktop-quote-benefits] [data-desktop-benefits-list] > li strong').map(caption),
    label: label ? L.lines(label).lines.map((l) => l.text) : null,
    row,
    page: document.documentElement.clientWidth,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

/**
 * Runs in the page: narrows one sentence's box a pixel at a time and reads its lines at every width. A line of
 * words breaks where it does because of how wide its box is against the size of its text, so this stands in for
 * every window size, zoom level and font the sentence can meet. With groups: false the word groups are switched
 * off first, which is the page as it was before the groups were marked.
 */
function squeeze({ selector, names, strays, holdPhrase, holdClause, holdAll, groups, floor }) {
  const L = window.__lines;
  const el = L.first(selector);
  const marked = [...el.querySelectorAll('[data-keep]')];
  if (!groups) for (const group of marked) { group.setAttribute('data-keep-off', group.getAttribute('data-keep')); group.removeAttribute('data-keep'); }
  const size = parseFloat(getComputedStyle(el).fontSize);
  const full = Math.floor(L.box(el).width);
  const widest = Math.max(...L.words(el).map((w) => L.widthOf(el, w.text)));
  const nameWidths = Object.fromEntries(names.map((name) => [name, L.widthOf(el, name)]));
  const pad = el.getBoundingClientRect().width - L.box(el).width;
  const problems = [];
  const splits = {};
  let widths = 0;
  let stray = 0;
  let lone = 0;
  for (let width = full; width >= floor; width--) {
    el.style.setProperty('max-width', `${width + pad}px`, 'important');
    const box = L.box(el);
    if (Math.abs(box.width - width) > 0.6) { problems.push(`could not set the box to ${width}px (it is ${box.width.toFixed(1)}px)`); break; }
    const { words, lines } = L.lines(el);
    widths++;
    const at = `${width}px wide (${(width / size).toFixed(1)} times the text size)`;
    const show = lines.map((l) => l.text).join(' / ');
    // Nothing outside the box, as long as the box can hold the longest single word.
    if (width >= widest + 1) {
      for (const line of lines) if (line.right > box.right + 1 || line.left < box.left - 1) problems.push(`${at}: "${line.text}" runs outside its box by ${(line.right - box.right).toFixed(1)}px`);
      for (const word of words) if (word.broken) problems.push(`${at}: "${word.text}" is broken across two lines`);
    }
    const fitting = L.split(words, names).filter((name) => nameWidths[name] <= width);
    for (const name of fitting) (splits[name] = splits[name] || []).push(width);
    const endings = lines.slice(0, -1).map((l) => l.text.split(' ').pop().toLowerCase()).filter((w) => strays.includes(w));
    if (endings.length) stray++;
    if (lines.length > 1 && lines[lines.length - 1].count === 1) lone++;
    if (!groups) continue;
    // With the groups on: every promise the stylesheet makes for a box this wide.
    const ratio = width / size;
    for (const group of marked) {
      const kind = group.getAttribute('data-keep');
      const from = kind === 'clause' ? holdClause : holdPhrase;
      if (Math.abs(ratio - from) < 0.15) continue; // within a pixel or two of the step itself
      const held = getComputedStyle(group).display === 'inline-block';
      if (held !== ratio > from) problems.push(`${at}: "${group.textContent}" is ${held ? '' : 'not '}held on one line, but should ${ratio > from ? '' : 'not '}be`);
      if (held && new Set(L.words(group).map((w) => Math.round((w.top + w.bottom) / 2))).size > 1) problems.push(`${at}: "${group.textContent}" is held together yet sits on two lines`);
    }
    if (ratio > holdAll + 0.15) {
      if (fitting.length) problems.push(`${at}: ${fitting.map((n) => `"${n}"`).join(', ')} split between lines: ${show}`);
      if (endings.length) problems.push(`${at}: a line ends on "${endings[0]}": ${show}`);
      if (lines.length > 1 && lines[lines.length - 1].count === 1) problems.push(`${at}: one word alone on the last line: ${show}`);
    } else if (ratio > holdPhrase + 0.15) {
      // Between the two steps the closing clause may wrap, so the pair inside it may too; each place name is still whole.
      const whole = fitting.filter((name) => !name.includes(' and '));
      if (whole.length) problems.push(`${at}: ${whole.map((n) => `"${n}"`).join(', ')} split between lines: ${show}`);
    }
  }
  el.style.removeProperty('max-width');
  if (!groups) for (const group of marked) { group.setAttribute('data-keep', group.getAttribute('data-keep-off')); group.removeAttribute('data-keep-off'); }
  return { from: full, to: floor, widths, size, problems: problems.slice(0, 6), problemCount: problems.length, splits, stray, lone };
}

/**
 * Runs in the page: puts "Ireland and Ireland." on a line of its own under "Northern", which is the break the
 * owner photographed, and reports what the reading makes of it. Then puts the sentence back.
 */
function reportedSplit({ selector, names }) {
  const L = window.__lines;
  const el = L.first(selector);
  const group = [...el.querySelectorAll('[data-keep="phrase"]')].find((g) => g.textContent === 'Northern Ireland');
  const clause = group.closest('[data-keep="clause"]');
  const before = el.innerHTML;
  clause.removeAttribute('data-keep');
  group.removeAttribute('data-keep');
  group.innerHTML = 'Northern<br>Ireland';
  const { words, lines } = L.lines(el);
  const split = L.split(words, names);
  el.innerHTML = before;
  const after = L.lines(el);
  return { lines: lines.map((l) => l.text), split, restored: after.words.map((w) => w.text).join(' '), splitAfter: L.split(after.words, names) };
}

/**
 * Runs in the page: makes the words inside every group larger without the sentence's box knowing, which is what a
 * phone's own text-size setting does, and reads the lines. The groups are still held (their box measures the
 * sentence's own text size), so a held group may now be wider than its line. Then puts everything back.
 */
function enlarged({ selector, scale }) {
  const L = window.__lines;
  const el = L.first(selector);
  const style = document.createElement('style');
  style.textContent = `[data-keep] { font-size: ${scale * 100}% !important; } [data-keep] [data-keep] { font-size: 100% !important; }`;
  document.head.appendChild(style);
  const box = L.box(el);
  const { words, lines } = L.lines(el);
  const groups = [...el.querySelectorAll('[data-keep]')];
  const result = {
    lines: lines.map((line) => line.text),
    past: Math.max(...lines.map((line) => Math.max(line.right - box.right, box.left - line.left))),
    widest: Math.max(...lines.map((line) => line.right - line.left)),
    box: box.width,
    held: groups.filter((group) => getComputedStyle(group).display === 'inline-block').length,
    groups: groups.length,
    grown: parseFloat(getComputedStyle(groups[0]).fontSize) / parseFloat(getComputedStyle(el).fontSize),
    broken: words.filter((word) => word.broken).map((word) => word.text),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
  style.remove();
  result.after = L.lines(el).lines.map((line) => line.text);
  return result;
}

/** Everything the assertions need, read from the page in one go. */
function measure() {
  const q = (selector) => document.querySelector(selector);
  const style = (el, pseudo) => (el ? getComputedStyle(el, pseudo) : null);
  const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const off = (el, pseudo) => getComputedStyle(el, pseudo).display === 'none' || ['none', 'normal', ''].includes(getComputedStyle(el, pseudo).content);
  const box = (el) => {
    if (!shown(el)) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top + scrollY, bottom: r.bottom + scrollY, width: r.width, height: r.height };
  };
  const luminance = (colour) =>
    colour.match(/[\d.]+/g).slice(0, 3).reduce((sum, n, i) => {
      const v = Number(n) / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    }, 0);
  const hero = q('main[data-home-white] > .homepage-hero');
  const layout = q('.homepage-hero-layout');
  const card = q('#quote > [data-quote-presentation="homepage"]');
  const header = q('header[data-site-header]');
  const h1 = q('h1');
  const green = q('h1 [data-hero-green]');
  const help = q('#quote > p.quote-help-contact');
  const phoneBenefits = q('ul[data-d2-benefits]');
  const firstBenefitText = phoneBenefits ? [...phoneBenefits.querySelectorAll('li *')].find((el) => el.children.length === 0 && el.textContent.trim()) : null;
  const picture = q('.homepage-hero-media img');
  return {
    viewport: innerWidth,
    mobileDesign: document.documentElement.hasAttribute('data-mobile-d3'),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    // A pseudo-element is off when it is not displayed or has no content; engines report "no content" in different words.
    hero: hero && { background: style(hero).backgroundColor, before: off(hero, '::before'), after: off(hero, '::after'), box: box(hero) },
    next: hero && hero.nextElementSibling ? box(hero.nextElementSibling) : null,
    header: header && { image: style(header).backgroundImage, box: box(header) },
    h1: h1 && { colour: style(h1).color, align: style(h1).textAlign, size: parseFloat(style(h1).fontSize), line: parseFloat(style(h1).lineHeight), box: box(h1) },
    green: green && { colour: style(green).color, display: style(green).display },
    lead: { box: box(q('[data-d3-intro-lead]')), colour: style(q('[data-d3-intro-lead]'))?.color },
    phoneOnlyIntro: shown(q('[data-d3-intro-phone]')),
    desktopIntro: { box: box(q('[data-intro-desktop]')), colour: style(q('[data-intro-desktop]'))?.color },
    photo: layout && { drawn: !off(layout, '::before'), width: parseFloat(style(layout, '::before').width), height: parseFloat(style(layout, '::before').height), image: style(layout, '::before').backgroundImage, radius: style(layout, '::before').borderTopLeftRadius },
    media: { box: box(q('.homepage-hero-media')), radius: style(q('.homepage-hero-media'))?.borderTopLeftRadius, loaded: Boolean(picture && picture.complete && picture.naturalWidth > 1), source: picture ? picture.currentSrc : '' },
    card: card && { background: style(card).backgroundColor, border: style(card).borderTopColor, radius: parseFloat(style(card).borderTopLeftRadius), stage: card.getAttribute('data-d2'), box: box(card) },
    title: [q('[data-d3-card-head-title]'), q('[data-desktop-card-head-title]')].filter(shown).map((el) => style(el).color),
    scheduleLabels: [...document.querySelectorAll('#quote [data-quote-schedule] label.form-label')].filter(shown).map((el) => ({ text: el.textContent.trim(), colour: style(el).color })),
    journeyButtons: [...document.querySelectorAll('[data-d3-home-segment] button, [role="group"][aria-label="Journey type"] button')]
      .filter(shown)
      .map((el) => ({ pressed: el.getAttribute('aria-pressed') === 'true', background: style(el).backgroundColor, colour: style(el).color, shadow: style(el).boxShadow })),
    fields: ['pickup', 'dropoff', 'date', 'time'].map((id) => {
      const el = document.getElementById(id);
      let surface = el;
      while (surface.parentElement && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
      const [a, b] = [luminance(getComputedStyle(el).color), luminance(getComputedStyle(surface).backgroundColor)];
      return { id, surface: getComputedStyle(surface).backgroundColor, contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
    }),
    // The address boxes' hint text: the size of typed words, the room for the hint and the width the hint needs
    // (its letters, measured in its own font, plus the spacing between them that it takes from the box).
    hints: ['pickup', 'dropoff'].map((id) => {
      const el = document.getElementById(id);
      const own = getComputedStyle(el);
      const hint = getComputedStyle(el, '::placeholder');
      const pen = document.createElement('canvas').getContext('2d');
      pen.font = `${hint.fontWeight} ${hint.fontSize} ${hint.fontFamily}`;
      return { id, text: el.placeholder, typed: parseFloat(own.fontSize), room: el.getBoundingClientRect().width - parseFloat(own.paddingLeft) - parseFloat(own.paddingRight), needs: pen.measureText(el.placeholder).width + (parseFloat(hint.letterSpacing) || 0) * el.placeholder.length };
    }),
    // The round button that swaps the two addresses.
    swap: [...document.querySelectorAll('#quote [data-d2-swap], #quote [data-desktop-swap]')].filter(shown).map((el) => {
      const tap = getComputedStyle(el, '::after');
      return { box: box(el), background: style(el).backgroundColor, ring: style(el).borderTopColor, arrows: style(el.querySelector('svg')).stroke, label: el.getAttribute('aria-label'), tap: [parseFloat(tap.width), parseFloat(tap.height)] };
    }),
    button: [...document.querySelectorAll('#quote button')].filter((el) => /Get My Fixed Price/.test(el.textContent) && shown(el)).map(box),
    phoneBenefits: { box: box(phoneBenefits), items: phoneBenefits ? [...phoneBenefits.children].filter(shown).map(box) : [], labelColour: firstBenefitText ? style(firstBenefitText).color : null },
    desktopBenefits: box(q('[data-desktop-quote-benefits]')),
    more: { box: box(q('[data-d3-intro-more]')), colour: style(q('[data-d3-intro-more]'))?.color },
    rating: box(q('[data-d2-rating]')),
    help: { box: box(help), link: help ? box(help.querySelector('a')) : null, linkColour: help ? style(help.querySelector('a'))?.color : null },
  };
}

/**
 * The design must let go the moment a price or the checkout shows. A marker is put into the hero and taken
 * out again inside one script turn, so the page's own code never sees it.
 */
function stepsAside(navy) {
  const hero = document.querySelector('main[data-home-white] > .homepage-hero');
  const card = document.querySelector('#quote > [data-quote-presentation="homepage"]');
  const firstStep = ':not(:has([data-quote-results], [data-checkout-aside]))';
  const result = { before: getComputedStyle(card).backgroundColor };
  const marker = document.createElement('i');
  marker.hidden = true;
  for (const [name, attribute] of [['results', 'data-quote-results'], ['checkout', 'data-checkout-aside']]) {
    marker.setAttribute(attribute, 'ready');
    hero.appendChild(marker);
    result[name] = { firstStep: hero.matches(firstStep), cardNavy: getComputedStyle(card).backgroundColor === navy };
    marker.remove();
    marker.removeAttribute(attribute);
  }
  const stage = card.getAttribute('data-d2');
  if (stage) {
    card.setAttribute('data-d2', 'vehicle');
    result.vehicleStage = { cardNavy: getComputedStyle(card).backgroundColor === navy };
    card.setAttribute('data-d2', stage);
  }
  result.after = getComputedStyle(card).backgroundColor;
  return result;
}

/** Both address boxes with an address in them: where the words may end, and where the swap button starts. */
function chosenAddresses() {
  const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const swap = [...document.querySelectorAll('#quote [data-d2-swap], #quote [data-desktop-swap]')].find(shown);
  return {
    swap: swap ? { left: swap.getBoundingClientRect().left, right: swap.getBoundingClientRect().right } : null,
    boxes: ['pickup', 'dropoff'].map((id) => {
      const el = document.getElementById(id);
      const own = getComputedStyle(el);
      return { id, value: el.value, wordsEnd: el.getBoundingClientRect().right - parseFloat(own.paddingRight), typed: parseFloat(own.fontSize) };
    }),
  };
}

/** The house-number prompt under the pickup box, and everything it must not lie over. */
function housePrompt() {
  // Drawn on screen: not hidden, and not inside one of the 1px clipped boxes that keep a label for screen readers only.
  const rect = (el) => {
    if (!el || el.getClientRects().length === 0 || getComputedStyle(el).visibility === 'hidden') return null;
    for (let box = el; box && box !== document.body; box = box.parentElement) {
      const size = box.getBoundingClientRect();
      if (getComputedStyle(box).overflow !== 'visible' && (size.width <= 2 || size.height <= 2)) return null;
    }
    return el.getBoundingClientRect();
  };
  const house = document.getElementById('pickup-house');
  const prompt = house.parentElement;
  const box = document.getElementById('pickup').parentElement.parentElement;
  const label = prompt.querySelector('label');
  const help = prompt.querySelector('p');
  // The page holds a phone and a desktop copy of the journey type: take the one that is drawn.
  const journeyType = [...document.querySelectorAll('[data-d3-home-segment], [role="group"][aria-label="Journey type"]')].find((el) => rect(el));
  const below = { 'drop-off box': document.getElementById('dropoff'), 'drop-off label': document.querySelector('label[for="dropoff"]'), 'One way / Return': journeyType };
  let surface = prompt;
  while (surface.parentElement && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
  return {
    box: rect(box) && { top: rect(box).top, bottom: rect(box).bottom },
    parts: { label: rect(label)?.bottom, 'house number box': rect(house)?.bottom, 'help line': rect(help)?.bottom },
    below: Object.fromEntries(Object.entries(below).map(([what, el]) => [what, rect(el)?.top ?? null])),
    // The swap button, if it is drawn: where it starts.
    swapTop: [...document.querySelectorAll('#quote [data-d2-swap], #quote [data-desktop-swap]')].map(rect).find(Boolean)?.top ?? null,
    labelColour: getComputedStyle(label).color,
    helpColour: getComputedStyle(help).color,
    helpText: help.textContent.trim(),
    surface: getComputedStyle(surface).backgroundColor,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch();
  try {
    for (const width of wordingOnly ? [] : [320, 375, 390, 430, 768, 820, 1280, 1440]) {
      const phone = width < 768;
      const desktop = width >= 1200;
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: phone, hasTouch: phone, locale: 'en-GB' });
      await skipCookieConsent(context);
      await routeWithSchedulePricing(context, base);
      // The one address lookup this check makes: a postcode on its own, which the lookup answers by asking for a
      // house number. Registered last, so it is tried first; every other outside request stays refused.
      await context.route((url) => url.origin !== new URL(base).origin && url.pathname.endsWith('/addresses'), (route) =>
        new URL(route.request().url()).searchParams.get('q')?.replace(/\s/g, '').toUpperCase() === POSTCODE.replace(' ', '')
          ? route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ suggestions: [], needsHouseNumber: true, postcode: POSTCODE, hint: 'Enter your house number or building name.' }) })
          : route.abort(),
      );
      const heroFiles = new Map();
      context.on('response', (response) => {
        const path = new URL(response.url()).pathname;
        // The home page's own hero photographs, in any size and format: the three-airport picture, the two-airport
        // one it replaced, and the older phone corner picture.
        if (path.includes('/images/hero/') && path.includes('airports-dusk')) heroFiles.set(path, response.status());
      });
      const page = await context.newPage();
      await page.goto(`${base}/`);
      await page.locator('#date').waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (desktop) await page.waitForFunction(() => { const img = document.querySelector('.homepage-hero-media img'); return Boolean(img && img.complete && img.naturalWidth > 1); });
      else await page.waitForFunction(() => document.querySelector('#quote > [data-quote-presentation="homepage"]')?.getAttribute('data-d2') === 'journey');
      // The framed photograph is a background picture: give its request a moment to finish.
      await page.waitForLoadState('networkidle').catch(() => {});
      const m = await page.evaluate(measure);
      const at = `${name} ${width}px`;

      // White page, solid navy header.
      assert.ok(m.hero, `${at}: the home page hero carries the white-page hook`);
      assert.equal(m.hero.background, WHITE, `${at}: the page behind the quote tool is white`);
      assert.ok(m.hero.before, `${at}: no dark band behind the heading`);
      assert.ok(m.hero.after, `${at}: no gradient under the hero`);
      // Engines write the same gradient differently, so compare its colours: two solid navies, nothing see-through.
      assert.ok(m.header.image.startsWith('linear-gradient('), `${at}: the header keeps its own background (${m.header.image})`);
      assert.deepEqual(m.header.image.match(/rgba?\([^)]*\)/g), ['rgb(3, 32, 61)', 'rgb(0, 27, 52)'], `${at}: the header is the site's solid navy`);
      assert.ok(m.overflow <= 0, `${at}: no sideways scrolling (${m.overflow}px)`);
      assert.ok(m.next && m.next.top >= m.hero.box.bottom - 1, `${at}: the next section starts under the hero`);

      // Heading and introduction.
      assert.equal(m.h1.colour, HEADING_NAVY, `${at}: heading navy`);
      assert.equal(m.green.colour, HEADING_GREEN, `${at}: "Airport Transfers" green`);
      assert.equal(m.h1.align, 'left', `${at}: heading left-aligned`);

      // Navy quote card, white labels, white boxes.
      assert.equal(m.card.background, CARD, `${at}: quote card navy`);
      assert.equal(m.card.border, CARD_BORDER, `${at}: quote card border`);
      assert.ok(m.card.radius >= 18, `${at}: quote card corners (${m.card.radius}px)`);
      assert.deepEqual(m.title, [WHITE], `${at}: "Get Your Fixed Price" white, shown once`);
      assert.deepEqual(m.scheduleLabels.map((l) => l.text), ['Pickup date', 'Pickup time'], `${at}: date and time labels show`);
      for (const label of m.scheduleLabels) assert.equal(label.colour, WHITE, `${at}: "${label.text}" label white`);
      for (const field of m.fields) {
        assert.equal(field.surface, WHITE, `${at}: #${field.id} sits in a white box`);
        assert.ok(field.contrast >= 4.5, `${at}: #${field.id} readable (${field.contrast.toFixed(2)}:1)`);
      }
      assert.equal(m.journeyButtons.length, 2, `${at}: One way and Return`);
      const [selected, other] = m.journeyButtons[0].pressed ? m.journeyButtons : [...m.journeyButtons].reverse();
      assert.ok(selected.pressed && !other.pressed, `${at}: one journey type selected`);
      assert.equal(selected.background, SELECTED, `${at}: selected journey type navy`);
      assert.equal(selected.colour, WHITE, `${at}: selected journey type white text`);
      assert.ok(selected.shadow.includes(SELECTED_OUTLINE), `${at}: selected journey type has its light outline (${selected.shadow})`);
      assert.equal(other.background, WHITE, `${at}: the other journey type white`);
      assert.equal(other.colour, HEADING_NAVY, `${at}: the other journey type navy text`);
      assert.equal(m.button.length, 1, `${at}: one "Get My Fixed Price" button`);
      assert.ok(m.button[0].left >= m.card.box.left && m.button[0].right <= m.card.box.right + 1, `${at}: the button sits inside the card`);

      // The round button that swaps the two addresses: white, navy arrows, a navy ring. Same label and size as
      // before (26px on the narrowest phones, 28px on phones and tablets, 36px on desktop).
      assert.equal(m.swap.length, 1, `${at}: one swap button shows`);
      const [swap] = m.swap;
      assert.equal(swap.background, WHITE, `${at}: swap button white`);
      assert.equal(swap.arrows, HEADING_NAVY, `${at}: swap button arrows navy`);
      assert.equal(swap.ring, CARD_BORDER, `${at}: swap button ring navy`);
      assert.equal(swap.label, 'Swap pickup and drop-off', `${at}: swap button keeps its label`);
      assert.ok(Math.abs(swap.box.width - swap.box.height) <= 0.5 && (desktop ? Math.abs(swap.box.width - 36) <= 0.5 : swap.box.width >= 26 && swap.box.width <= 28), `${at}: swap button keeps its size (${swap.box.width} x ${swap.box.height})`);
      // Its tap area on phones is grown to 44px by an unseen ::after. Safari's engine does not report that size to a script.
      if (phone && name === 'chromium') assert.ok(swap.tap[0] >= 44 && swap.tap[1] >= 44, `${at}: swap button tap area at least 44px (${swap.tap.join(' x ')})`);

      if (!desktop) {
        assert.ok(m.mobileDesign, `${at}: the current phone and tablet design is on`);
        assert.equal(m.green.display, 'block', `${at}: heading on two lines`);
        assert.equal(Math.round(m.h1.box.height / m.h1.line), 2, `${at}: heading is exactly two lines`);
        if (phone) assert.ok(m.h1.size >= 23 && m.h1.size <= 30, `${at}: heading about 27px (${m.h1.size}px)`);
        assert.equal(m.lead.colour, TEXT, `${at}: introduction colour`);
        assert.equal(m.phoneOnlyIntro, false, `${at}: the first sentence is not shown twice`);

        // One framed photograph, between the introduction and the card.
        assert.ok(m.photo.drawn, `${at}: the framed photograph is drawn`);
        // A 32:9 frame as wide as the quote card, so the same slice of the picture (all three terminals) shows at
        // every width: about 100px high on most phones, about 175px on tablets.
        assert.ok(Math.abs(m.photo.width / m.photo.height - FRAME) < 0.03, `${at}: photograph frame is 32:9 (${m.photo.width} x ${m.photo.height})`);
        assert.ok(Math.abs(m.photo.width - m.card.box.width) <= 1, `${at}: photograph as wide as the quote card (${m.photo.width}px, card ${m.card.box.width}px)`);
        assert.ok(m.photo.width <= m.viewport, `${at}: photograph fits the screen`);
        if (phone) assert.ok(m.photo.height >= 80 && m.photo.height <= 125, `${at}: photograph about 100px high on a phone (${m.photo.height}px)`);
        assert.equal(m.photo.radius, phone ? '12px' : '16px', `${at}: photograph corners`);
        assert.ok(m.photo.image.includes('desktop-three-airports-dusk-960.'), `${at}: the smallest copy of the home page photograph (${m.photo.image.slice(0, 120)})`);
        assert.ok(m.card.box.top - m.lead.box.bottom >= m.photo.height, `${at}: the photograph has its room between the introduction and the card`);
        const files = [...heroFiles.keys()];
        assert.equal(files.length, 1, `${at}: exactly one hero picture downloaded (${files.join(', ') || 'none'})`);
        assert.match(files[0], FRAMED_PHOTO, `${at}: and it is the framed photograph`);
        assert.equal(heroFiles.get(files[0]), 200, `${at}: the photograph loads`);

        // Reading order.
        assert.ok(m.h1.box.bottom <= m.lead.box.top + 1, `${at}: heading, then introduction`);
        assert.ok(m.phoneBenefits.box.top >= m.card.box.bottom, `${at}: benefits under the card`);
        assert.equal(m.phoneBenefits.items.length, 4, `${at}: four benefits`);
        for (const item of m.phoneBenefits.items) assert.ok(item.left >= 0 && item.right <= m.viewport + 1, `${at}: each benefit fits the screen`);
        assert.equal(m.phoneBenefits.labelColour, HEADING_NAVY, `${at}: benefit labels navy on white`);
        assert.equal(m.more.colour, TEXT, `${at}: second sentence colour`);
        assert.ok(m.more.box.top >= m.phoneBenefits.box.bottom, `${at}: second sentence under the benefits`);
        assert.ok(m.rating && m.rating.top >= m.more.box.bottom, `${at}: reviews under the second sentence`);
        assert.ok(m.rating.bottom <= m.hero.box.bottom, `${at}: reviews stay inside the hero`);
        assert.equal(m.card.radius, 18, `${at}: quote card 18px corners`);

        if (phone) {
          // The address hints keep their wording and show in full. Typed words stay at 16px or more, or an
          // iPhone zooms into the box. The fit is measured in Chrome's engine only: Safari's does not report
          // the hint's own text size to a script.
          assert.deepEqual(m.hints.map((hint) => hint.text), ['Pickup address, postcode or airport', 'Destination address, postcode or airport'], `${at}: address hints keep their wording`);
          for (const hint of m.hints) {
            assert.ok(hint.typed >= 16, `${at}: words typed into #${hint.id} are at least 16px (${hint.typed}px)`);
            if (name === 'chromium') assert.ok(hint.needs <= hint.room, `${at}: the #${hint.id} hint shows in full (needs ${hint.needs.toFixed(1)}px, has ${hint.room.toFixed(1)}px)`);
          }
          // "Need help? WhatsApp us" inside the card, a full-size touch target.
          assert.ok(m.help.box, `${at}: WhatsApp help shows`);
          assert.ok(m.help.box.top >= m.button[0].bottom && m.help.box.bottom <= m.card.box.bottom + 1, `${at}: WhatsApp help sits inside the card, under the button`);
          assert.equal(m.help.linkColour, LINK_ON_CARD, `${at}: WhatsApp link pale green`);
          assert.ok(m.help.link.height >= 44, `${at}: WhatsApp link is at least 44px tall (${m.help.link.height}px)`);
        }
      } else {
        assert.equal(m.mobileDesign, false, `${at}: desktop design`);
        assert.equal(m.desktopIntro.colour, TEXT, `${at}: introduction colour`);
        assert.ok(m.card.box.left > m.viewport / 2, `${at}: quote card in the right-hand column`);
        assert.ok(m.media.box && m.media.loaded, `${at}: the photograph shows and has loaded`);
        assert.match(m.media.source, /desktop-three-airports-dusk-\d+\.(avif|webp|jpg)$/, `${at}: the home page's own photograph`);
        assert.equal(m.media.radius, '18px', `${at}: photograph in a rounded frame`);
        assert.ok(Math.abs(m.media.box.width / m.media.box.height - FRAME) < 0.03, `${at}: photograph frame is 32:9 (${m.media.box.width} x ${m.media.box.height})`);
        assert.ok(m.media.box.right <= m.card.box.left, `${at}: photograph in the left-hand column`);
        assert.ok(m.media.box.top >= m.desktopIntro.box.bottom, `${at}: photograph under the introduction`);
        assert.ok(m.desktopBenefits && m.desktopBenefits.top >= m.media.box.bottom && m.desktopBenefits.right <= m.card.box.left, `${at}: benefits under the photograph, beside the card`);
        assert.ok(![...heroFiles.keys()].some((file) => file.includes('mobile-') || file.includes('belfast-dublin')), `${at}: no phone picture and no two-airport picture downloaded`);
      }

      // The design lets go when a price or the checkout shows, and comes back when they are gone.
      const aside = await page.evaluate(stepsAside, CARD);
      assert.equal(aside.before, CARD);
      assert.deepEqual(aside.results, { firstStep: false, cardNavy: false }, `${at}: steps aside once a price shows`);
      assert.deepEqual(aside.checkout, { firstStep: false, cardNavy: false }, `${at}: steps aside at the checkout`);
      if (!desktop) assert.deepEqual(aside.vehicleStage, { cardNavy: false }, `${at}: the card is navy at the journey stage only`);
      assert.equal(aside.after, CARD, `${at}: and returns for a new quote`);

      await page.screenshot({ path: `test-results/homepage-white-canvas/${name}-${width}.png`, fullPage: true, clip: { x: 0, y: 0, width, height: Math.ceil(m.hero.box.bottom) + 60 } });

      // The house-number prompt, after a postcode on its own. It must sit inside its address box: on desktop it
      // used to spill over the drop-off label and box and across the One Way / Return buttons.
      await page.locator('#pickup').fill(POSTCODE);
      await page.locator('#pickup-house').waitFor({ state: 'visible' });
      // The box opens over a fifth of a second: wait until it has grown round the prompt's last line, then
      // measure once its height has stopped changing.
      await page.waitForFunction(() => { const help = document.getElementById('pickup-house').parentElement.querySelector('p'); const box = document.getElementById('pickup').parentElement.parentElement; return help.getBoundingClientRect().height > 0 && box.getBoundingClientRect().bottom >= help.getBoundingClientRect().bottom; }, null, { timeout: 5000 }).catch(() => {});
      await page.evaluate(async () => {
        const box = document.getElementById('pickup').parentElement.parentElement;
        for (let frames = 0, same = 0, last = -1; same < 4 && frames < 240; frames++) {
          await new Promise(requestAnimationFrame);
          const height = box.getBoundingClientRect().height;
          same = Math.abs(height - last) < 0.01 ? same + 1 : 0;
          last = height;
        }
      });
      const prompt = await page.evaluate(housePrompt);
      for (const [part, bottom] of Object.entries(prompt.parts)) assert.ok(bottom !== undefined && bottom <= prompt.box.bottom + 0.5, `${at}: the house-number prompt's ${part} is inside its address box (ends at ${bottom}, box ends at ${prompt.box.bottom})`);
      for (const [what, top] of Object.entries(prompt.below)) if (top !== null) assert.ok(top >= prompt.box.bottom - 0.5, `${at}: the ${what} starts under the open house-number prompt (${top}, prompt box ends at ${prompt.box.bottom})`);
      assert.ok(prompt.below['drop-off box'] !== null && prompt.below['One way / Return'] !== null, `${at}: the drop-off box and the journey type still show`);
      assert.match(prompt.helpText, new RegExp(`^Finding addresses at ${POSTCODE}`), `${at}: the prompt's help line keeps its words`);
      assert.equal(prompt.surface, WHITE, `${at}: the prompt sits on white`);
      if (desktop) {
        assert.equal(prompt.labelColour, HEADING_NAVY, `${at}: the prompt's label is navy on its white box`);
        assert.equal(prompt.helpColour, PROMPT_HELP, `${at}: the prompt's help line is dark on its white box`);
        // The swap button moves down with the drop-off box and stays clear of the prompt's words.
        assert.ok(prompt.swapTop !== null && prompt.swapTop >= prompt.parts['help line'], `${at}: the swap button sits under the open prompt's words (${prompt.swapTop}, help line ends at ${prompt.parts['help line']})`);
      } else {
        // On phones and tablets the open box would grow over half of the swap button, so the button steps aside.
        assert.equal(prompt.swapTop, null, `${at}: the swap button steps aside while the house-number prompt is open`);
      }
      assert.ok(prompt.overflow <= 0, `${at}: no sideways scrolling with the prompt open`);
      await page.screenshot({ path: `test-results/homepage-white-canvas/${name}-${width}-house-number.png`, fullPage: true, clip: { x: 0, y: 0, width, height: Math.ceil(m.hero.box.bottom) + 200 } });

      // Two addresses chosen with the airport buttons. On phones and tablets the words stop short of the swap
      // button instead of running under it; at every size the button still swaps them.
      await page.goto(`${base}/`);
      await page.locator('#date').waitFor();
      for (const code of ['BFS', 'DUB']) await page.locator(`#quote button[data-quick-pick="${code}"]:visible`).first().click();
      await page.waitForFunction(() => Boolean(document.getElementById('pickup').value && document.getElementById('dropoff').value));
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      const chosen = await page.evaluate(chosenAddresses);
      assert.ok(chosen.swap, `${at}: the swap button shows beside two chosen addresses`);
      for (const boxed of chosen.boxes) {
        assert.ok(boxed.typed >= 16 || desktop, `${at}: the chosen #${boxed.id} address is at least 16px (${boxed.typed}px)`);
        if (!desktop) assert.ok(boxed.wordsEnd <= chosen.swap.left - 2, `${at}: the chosen #${boxed.id} address stops before the swap button (words may reach ${boxed.wordsEnd.toFixed(1)}px, button starts at ${chosen.swap.left.toFixed(1)}px)`);
      }
      await page.locator('#quote [data-d2-swap]:visible, #quote [data-desktop-swap]:visible').first().click();
      await page.waitForFunction((was) => document.getElementById('pickup').value === was[1] && document.getElementById('dropoff').value === was[0], chosen.boxes.map((boxed) => boxed.value), { timeout: 5000 }).catch(() => {});
      const swapped = await page.evaluate(() => [document.getElementById('pickup').value, document.getElementById('dropoff').value]);
      assert.deepEqual(swapped, [chosen.boxes[1].value, chosen.boxes[0].value], `${at}: the swap button still swaps the two addresses`);
      await page.screenshot({ path: `test-results/homepage-white-canvas/${name}-${width}-chosen.png`, fullPage: true, clip: { x: 0, y: 0, width, height: Math.ceil(m.hero.box.bottom) + 60 } });
      console.log(`PASS ${at}: white page, navy card, white labels and boxes, ${desktop ? 'photograph and benefits beside the card' : 'one framed photograph, benefits and copy under the card'}, white swap button, house-number prompt inside its box, steps aside for results`);
      await context.close();
    }

    // Where each line of wording ends, read word by word from the page.
    let exactCaptions = 0;
    let captionsSeen = 0;
    for (const [width, height] of WORDING_SIZES) {
      const phone = width < 768;
      const desktop = width >= 1200;
      const context = await browser.newContext({ viewport: { width, height }, isMobile: phone, hasTouch: phone, locale: 'en-GB' });
      await skipCookieConsent(context);
      await routeWithSchedulePricing(context, base);
      const page = await context.newPage();
      await page.goto(`${base}/`);
      await page.locator('#date').waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (!desktop) await page.waitForFunction(() => document.querySelector('#quote > [data-quote-presentation="homepage"]')?.getAttribute('data-d2') === 'journey');
      await page.evaluate(installLineReader);
      const w = await page.evaluate(wording, { names: PLACE_NAMES });
      const at = `${name} ${width}x${height}`;
      const sentences = desktop
        ? [['introduction', w.desktopIntro, FIRST_SENTENCE, '#homepage-booking-intro > p[data-homepage-intro]']]
        : [['first sentence', w.lead, FIRST_SENTENCE, '[data-d3-intro-lead]'], ['second sentence', w.more, SECOND_SENTENCE, '[data-d3-intro-more]']];

      assert.deepEqual(w.title, ['Belfast & Dublin', 'Airport Transfers'], `${at}: the heading is two lines, each whole`);
      assert.ok(w.overflow <= 0, `${at}: no sideways scrolling (${w.overflow}px)`);
      for (const [what, sentence, text] of sentences) {
        assert.ok(sentence, `${at}: the ${what} shows`);
        assert.equal(sentence.text, text, `${at}: the ${what} reads word for word as before`);
        const lines = sentence.lines.map((line) => line.text).join(' / ');
        assert.deepEqual(sentence.split, [], `${at}: ${what}: a place name is split between two lines: ${lines}`);
        assert.ok(['auto', 'wrap'].includes(sentence.filled), `${at}: ${what}: lines are filled the plain way, the same in every browser (found "${sentence.filled}")`);
        assert.deepEqual(sentence.broken, [], `${at}: ${what}: a word is broken across two lines: ${lines}`);
        for (const line of sentence.lines) assert.ok(line.right <= sentence.box.right + 1 && line.left >= sentence.box.left - 1, `${at}: ${what}: "${line.text}" stays inside its box`);
        // Every real screen gives the sentence a box wide enough for all of its groups.
        assert.ok(sentence.box.width / sentence.size > HOLD_CLAUSE + 0.5, `${at}: the ${what}'s box is ${(sentence.box.width / sentence.size).toFixed(1)} times its text size, wide enough for every group`);
        assert.equal(sentence.groups.length, text === FIRST_SENTENCE ? 5 : 8, `${at}: ${what}: its groups are marked`);
        for (const group of sentence.groups) {
          const from = group.kind === 'clause' ? HOLD_CLAUSE : HOLD_PHRASE;
          assert.ok(group.held && group.lines === 1, `${at}: ${what}: "${group.words}" is held on one line`);
          // Narrower than the narrowest box it is held in, so holding it can never push it off the page.
          assert.ok(group.width < from * sentence.size, `${at}: ${what}: "${group.words}" is ${(group.width / sentence.size).toFixed(2)} times the text size wide, under the ${from} its box must reach before it is held`);
        }
        if (sentence.lines.length > 1) {
          assert.ok(sentence.lines[sentence.lines.length - 1].count > 1, `${at}: ${what}: one word alone on the last line: ${lines}`);
          for (const line of sentence.lines.slice(0, -1)) {
            const last = line.text.split(' ').pop().toLowerCase();
            assert.ok(!STRAY_ENDINGS.includes(last), `${at}: ${what}: a line ends on "${last}": ${lines}`);
          }
        }
      }

      // Text sizes: the first sentence follows the screen on phones, so it keeps its three lines down to 320px.
      if (phone) {
        const sized = Math.min(14, Math.max(11.5, (width - 32) / 25.5));
        assert.ok(Math.abs(w.lead.size - sized) < 0.06, `${at}: the first sentence is ${w.lead.size}px; this screen should give ${sized.toFixed(2)}px`);
        assert.ok(Math.abs(w.more.size - 14) < 0.01, `${at}: the second sentence stays at 14px (${w.more.size}px)`);
      } else if (!desktop) {
        assert.ok(Math.abs(w.lead.size - 16) < 0.01 && Math.abs(w.more.size - 16) < 0.01, `${at}: both sentences are 16px on tablets (${w.lead.size}px, ${w.more.size}px)`);
      }

      // Benefits and labels.
      if (phone) {
        assert.deepEqual(w.captions.map((c) => c.text), PHONE_CAPTIONS.map((wanted) => wanted.join(' ')), `${at}: the four benefits read as before (the columns are sized for these words)`);
        // The row is as wide as the card, each column has its caption's share of it, and a caption is at most
        // 6.69 times its text size wide: together these are what give the captions their lines.
        assert.ok(w.row && Math.abs(w.row.left - w.row.cardLeft) <= 0.6 && Math.abs(w.row.right - w.row.cardRight) <= 0.6, `${at}: the benefits row is as wide as the card (${w.row?.left.toFixed(1)} to ${w.row?.right.toFixed(1)}px, card ${w.row?.cardLeft.toFixed(1)} to ${w.row?.cardRight.toFixed(1)}px)`);
        const shares = [65, 64, 78, 72];
        const shared = w.row.columns.reduce((sum, column) => sum + column, 0);
        w.row.columns.forEach((column, index) => assert.ok(Math.abs(column - (shared * shares[index]) / 279) <= 0.6, `${at}: benefit column ${index + 1} is ${column.toFixed(1)}px wide, not its share of the row (${((shared * shares[index]) / 279).toFixed(1)}px)`));
        const captionSize = Math.min(12, Math.max(11, (width - 48) / 24.5));
        for (const c of w.captions) {
          assert.ok(Math.abs(c.size - captionSize) < 0.06, `${at}: "${c.text}" is ${c.size}px; this screen should give ${captionSize.toFixed(2)}px`);
          assert.ok(c.limit !== null && Math.abs(c.limit - 6.69 * c.size) < 0.1, `${at}: "${c.text}" may be at most 6.69 times its text size wide (${c.limit}px)`);
        }
        w.captions.forEach((c, index) => {
          assert.ok(!c.broken, `${at}: "${c.text}": no word broken across lines`);
          assert.ok(c.left >= -0.5 && c.right <= w.page + 0.5, `${at}: "${c.text}" stays on the page`);
          assert.ok(c.lines.length <= 4, `${at}: "${c.text}" takes ${c.lines.length} lines`);
          // The designed lines are what a browser must draw whenever each of them fits the caption's room and
          // the next word does not fit beside it. A stand-in font can be too wide for that on the narrowest
          // phones; the caption then wraps as ordinary text, which the three checks above still cover.
          const wanted = PHONE_CAPTIONS[index];
          const words = c.text.split(' ');
          let designed = true;
          let used = 0;
          for (const line of wanted) {
            used += line.split(' ').length;
            if (c.runs[line] > c.room - 0.75) designed = false;
            if (used < words.length && c.runs[`${line} ${words[used]}`] < c.room + 0.75) designed = false;
          }
          captionsSeen++;
          if (designed) {
            exactCaptions++;
            assert.deepEqual(c.lines, wanted, `${at}: "${c.text}" reads ${wanted.join(' / ')}`);
          }
        });
        if (w.label && w.label.length > 1) assert.ok(w.label[w.label.length - 1].split(' ').length > 1, `${at}: the suitcases label's second line is not one word alone: ${w.label.join(' / ')}`);
      }
      for (const c of phone ? [] : [...w.captions, ...w.desktopBenefits]) {
        assert.ok(!c.broken, `${at}: "${c.text}": no word broken across lines`);
        assert.ok(c.right <= w.page + 0.5, `${at}: "${c.text}" stays on the page`);
        assert.ok(c.lines.length <= 2, `${at}: "${c.text}" takes ${c.lines.length} lines`);
        if (c.lines.length === 2) assert.ok(c.lines[1].split(' ').length > 1, `${at}: "${c.text}": one word alone on its second line: ${c.lines.join(' / ')}`);
      }
      if (!desktop) assert.equal(w.captions.length, 4, `${at}: four benefits under the card`);

      // The text area as drawn, for the eye: heading and introduction (and, under the card, the benefits and second sentence).
      const first = sentences[0][1];
      await page.screenshot({ path: `test-results/homepage-white-canvas/${name}-${width}x${height}-wording.png`, fullPage: true, clip: { x: 0, y: Math.max(0, Math.floor(w.titleTop) - 16), width, height: Math.ceil(first.bottom - w.titleTop) + 32 } });

      // Narrow each sentence's box a pixel at a time: every width, zoom and font it can meet.
      let narrowed = '';
      if ([390, 820, 1280].includes(width)) {
        for (const [what, , text, selector] of sentences) {
          const args = { selector, names: PLACE_NAMES, strays: STRAY_ENDINGS, holdPhrase: HOLD_PHRASE, holdClause: HOLD_CLAUSE, holdAll: text === FIRST_SENTENCE ? HOLD_CLAUSE : HOLD_PHRASE, floor: 60 };
          const kept = await page.evaluate(squeeze, { ...args, groups: true });
          assert.equal(kept.problemCount, 0, `${at}: ${what}, box narrowed from ${kept.from}px to ${kept.to}px: ${kept.problemCount} faults, first: ${kept.problems.join(' | ')}`);
          assert.ok(kept.widths > 200, `${at}: ${what}: ${kept.widths} widths read`);
          // The same reading with the groups switched off: the page as it was. It has to find the faults.
          const loose = await page.evaluate(squeeze, { ...args, groups: false });
          const splitNames = Object.keys(loose.splits);
          if (text === FIRST_SENTENCE) assert.ok(splitNames.length > 0, `${at}: with the groups switched off, narrowing the ${what} splits a place name at some width, so this reading does catch a split`);
          else assert.ok(loose.stray > 0, `${at}: with the groups switched off, narrowing the ${what} leaves a stray word at a line's end at some width, so this reading does catch one`);
          narrowed += `; ${what} narrowed ${kept.from} to ${kept.to}px: clean at all ${kept.widths} widths (groups off: ${text === FIRST_SENTENCE ? `${splitNames.length} place names split, "Northern Ireland" at ${(loose.splits['Northern Ireland'] || []).length} widths` : `stray line endings at ${loose.stray} widths`})`;
        }
        // Words enlarged behind the page's back (a phone's own text-size setting): a held group that no longer
        // fits its line folds its own words. It never leaves its box, and the page never scrolls sideways.
        for (const [what, sentence, , selector] of sentences) {
          const big = await page.evaluate(enlarged, { selector, scale: 2.5 });
          assert.ok(big.held === big.groups && Math.abs(big.grown - 2.5) < 0.05, `${at}: ${what}: the words in all ${big.groups} groups are enlarged 2.5 times and the groups are still held (${big.held} held, ${big.grown.toFixed(2)} times)`);
          assert.ok(big.past <= 1, `${at}: ${what}: with the words in its groups enlarged 2.5 times a line runs ${big.past.toFixed(1)}px past its box; a held group must fold its words, not leave the box: ${big.lines.join(' / ')}`);
          assert.deepEqual(big.broken, [], `${at}: ${what}: enlarged, no word is broken across two lines`);
          assert.ok(big.overflow <= 0, `${at}: ${what}: enlarged, no sideways scrolling (${big.overflow}px)`);
          assert.ok(big.lines.length > sentence.lines.length, `${at}: ${what}: enlarged words take more lines (${big.lines.length}), so the test did enlarge them`);
          assert.deepEqual(big.after, sentence.lines.map((line) => line.text), `${at}: ${what}: put back as it was`);
        }
        narrowed += '; words enlarged 2.5 times stay inside the box';
        // The break in the owner's photograph, put back on purpose: this reading must report it.
        const reported = await page.evaluate(reportedSplit, { selector: sentences[0][3], names: PLACE_NAMES });
        assert.ok(reported.lines.some((line) => line.endsWith('Northern')) && reported.lines.some((line) => line.startsWith('Ireland and Ireland.')), `${at}: the photographed break is set up: ${reported.lines.join(' / ')}`);
        assert.ok(reported.split.includes('Northern Ireland'), `${at}: "Northern" at the end of one line with "Ireland and Ireland." on the next is reported as a split place name`);
        assert.equal(reported.restored, FIRST_SENTENCE, `${at}: the sentence is put back`);
        assert.deepEqual(reported.splitAfter, [], `${at}: and reads whole again`);
      }
      console.log(`PASS ${at} wording: ${sentences.map(([what, sentence]) => `${what} on ${sentence.lines.length} lines`).join(', ')}; no place name split, no stray word${narrowed}`);
      await context.close();
    }
    console.log(`     ${name}: ${exactCaptions} of ${captionsSeen} phone captions had room for their designed lines in this font and matched them`);

    // Another page built on the same hero and quote tool keeps its own design.
    for (const width of wordingOnly ? [] : [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, locale: 'en-GB' });
      await skipCookieConsent(context);
      await routeWithSchedulePricing(context, base);
      const page = await context.newPage();
      await page.goto(`${base}/airports/`);
      await page.locator('#pickup').waitFor();
      const other = await page.evaluate(() => {
        const card = document.querySelector('[data-quote-presentation]');
        return { hook: Boolean(document.querySelector('[data-home-white]')), hero: Boolean(document.querySelector('.homepage-hero')), card: card ? getComputedStyle(card).backgroundColor : null, heading: getComputedStyle(document.querySelector('h1')).color };
      });
      assert.equal(other.hook, false, `${name} ${width}px /airports/: no white-page hook`);
      assert.ok(other.hero && other.card, `${name} ${width}px /airports/: same hero and quote tool`);
      assert.notEqual(other.card, CARD, `${name} ${width}px /airports/: quote card keeps its own design`);
      assert.notEqual(other.heading, HEADING_NAVY, `${name} ${width}px /airports/: heading keeps its own colour`);
      console.log(`PASS ${name} ${width}px /airports/: untouched`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
console.log(`White home page browser check passed (${Object.keys(engines).join(', ')})${wordingOnly ? ': the wording part alone, as asked' : ''}.`);
