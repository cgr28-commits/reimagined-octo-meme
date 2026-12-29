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
 *   - phones: the address hints show in full from 360px wide, and typed words stay at 16px;
 *   - the design steps aside as soon as a price or the checkout shows, and never reaches another page.
 *
 * Styling only: it presses nothing that asks for a price. Outside requests are refused; the price settings
 * are invented (scripts/playwright-schedule-pricing.mjs). The rules themselves are checked without a browser
 * by scripts/check-homepage-white-canvas.ts.
 *
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-homepage-white-canvas-browser.mjs
 *   PLAYWRIGHT_BROWSER=chromium (or webkit) runs one engine; both run by default.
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
const FRAMED_PHOTO = /\/images\/hero\/optimized\/desktop-three-airports-dusk-960\.(avif|webp|jpg)$/;
/** The photograph's frame, width to height, at every size. */
const FRAME = 32 / 9;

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
    // The address boxes' hint text: the size of typed words, the room for the hint and the width the hint needs.
    hints: ['pickup', 'dropoff'].map((id) => {
      const el = document.getElementById(id);
      const own = getComputedStyle(el);
      const hint = getComputedStyle(el, '::placeholder');
      const pen = document.createElement('canvas').getContext('2d');
      pen.font = `${hint.fontWeight} ${hint.fontSize} ${hint.fontFamily}`;
      return { id, text: el.placeholder, typed: parseFloat(own.fontSize), room: el.getBoundingClientRect().width - parseFloat(own.paddingLeft) - parseFloat(own.paddingRight), needs: pen.measureText(el.placeholder).width };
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

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch();
  try {
    for (const width of [320, 375, 390, 430, 768, 820, 1280, 1440]) {
      const phone = width < 768;
      const desktop = width >= 1200;
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: phone, hasTouch: phone, locale: 'en-GB' });
      await skipCookieConsent(context);
      await routeWithSchedulePricing(context, base);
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
          // The address hints keep their wording and show in full from 360px wide. Typed words stay at 16px or
          // more, or an iPhone zooms into the box. The fit is measured in Chrome's engine only: Safari's does
          // not report the hint's own text size to a script.
          assert.deepEqual(m.hints.map((hint) => hint.text), ['Pickup address, postcode or airport', 'Destination address, postcode or airport'], `${at}: address hints keep their wording`);
          for (const hint of m.hints) {
            assert.ok(hint.typed >= 16, `${at}: words typed into #${hint.id} are at least 16px (${hint.typed}px)`);
            if (name === 'chromium' && width >= 360) assert.ok(hint.needs <= hint.room, `${at}: the #${hint.id} hint shows in full (needs ${hint.needs.toFixed(1)}px, has ${hint.room.toFixed(1)}px)`);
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
      console.log(`PASS ${at}: white page, navy card, white labels and boxes, ${desktop ? 'photograph and benefits beside the card' : 'one framed photograph, benefits and copy under the card'}, steps aside for results`);
      await context.close();
    }

    // Another page built on the same hero and quote tool keeps its own design.
    for (const width of [390, 1280]) {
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
console.log(`White home page browser check passed (${Object.keys(engines).join(', ')}).`);
