import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import { setQuoteCount, checkQuoteCountDefaults } from './playwright-quote-count.mjs';
/** Browser regression against the static export. All external requests are intercepted.
 * Run after building and serving out/: node --import tsx scripts/check-homepage-booking-browser.mjs
 * Install Playwright separately (no application dependency changes).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { gotoWhenQuiet, whenQuiet } from './playwright-open-when-quiet.mjs';

const base = process.env.TEST_BASE_URL || 'http://localhost:3000';
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const output = `test-results/homepage-booking/${engine}`;
await fs.mkdir(output, { recursive: true });
const results = [];
const browser = await ({ chromium, webkit }[engine]).launch();
function pass(label) { results.push(label); console.log('PASS', label); }
// Worked out once per run. This check types a date and later compares the box with the date it typed; a run
// that passes midnight between the two must not expect a different day (26 Dec 2026: typed 30 Dec at 23:59,
// expected 31 Dec at 00:00:03, and failed with the page showing the right date).
const futureDates = new Map();
function futureDate(days = 5) {
  if (!futureDates.has(days)) {
    const date = new Date();
    date.setDate(date.getDate() + days);
    futureDates.set(days, date.toISOString().slice(0, 10));
  }
  return futureDates.get(days);
}
async function disabled(page) {
  const buttons = page.locator('[data-get-fixed-price]');
  assert.ok(await buttons.count());
  for (const button of await buttons.all()) assert.equal(await button.isEnabled(), false);
}
async function requestFixedPrice(page, { returning = false, date = futureDate() } = {}) {
  const trigger = page.getByRole('button', { name: /Get My Fixed Price/ }).last();
  const pickupDateInput = page.locator('#date');
  const time = page.locator('#time');
  await pickupDateInput.waitFor({ state: 'visible' });
  await time.waitFor({ state: 'visible' });
  const schedule = page.locator('[data-quote-schedule]');
  assert.equal(await schedule.isVisible(), true, 'pickup schedule must be inline in the homepage quote tool');
  // Read both rectangles in the same frame: back-to-quote can still be scrolling.
  const fieldBoxes = await schedule.evaluate(section => ['date', 'time'].map(id => {
    const field=section.querySelector(`#${id}`);
    return {y:field.closest('[data-schedule-control]').getBoundingClientRect().y, height:field.getBoundingClientRect().height};
  }));
  assert.ok(fieldBoxes.every(box => box && box.height >= 44), 'date/time touch targets must be at least 44px high');
  assert.equal(Math.round(fieldBoxes[0].y), Math.round(fieldBoxes[1].y), 'pickup date and time must share a row');
  await schedule.screenshot({path:`${output}/${page.viewportSize().width}-schedule-inline.png`});
  assert.equal(await page.locator('[data-quote-results="ready"]').count(), 0,
    'a final fare must remain hidden while the schedule is incomplete or has changed');
  if (!(await pickupDateInput.inputValue()) || !(await time.inputValue())) {
    await trigger.click();
    assert.equal(await page.locator('[data-quote-results="ready"]').count(), 0,
      'clicking for a fare without schedule values must not show a price');
    if (!(await pickupDateInput.inputValue())) {
      assert.ok(await pickupDateInput.evaluate(input => input.validity.valueMissing));
      await pickupDateInput.fill(date);
    }
    if (!(await time.inputValue())) await time.fill('12:00');
  }
  if (returning) {
    const returnDate = page.locator('#returnDate');
    const returnTime = page.locator('#returnTime');
    // Checkout/quote return fields can sit under opacity:0 styling like #date.
    await returnDate.waitFor({ state: 'attached' });
    await returnTime.waitFor({ state: 'attached' });
    if (!(await returnDate.inputValue()) || !(await returnTime.inputValue())) {
      if (!(await returnDate.inputValue())) await returnDate.fill(futureDate(7), { force: true });
      await trigger.click();
      assert.equal(await page.locator('[data-quote-results="ready"]').count(), 0,
        'a return journey must require return time before showing a fare');
      if (!(await returnTime.inputValue())) {
        assert.ok(await returnTime.evaluate(input => input.validity.valueMissing));
        await returnTime.fill('14:00', { force: true });
      }
    }
  }
  await schedule.screenshot({path:`${output}/${page.viewportSize().width}-schedule-complete.png`});
  await trigger.click();
  await page.locator('[data-quote-results="ready"]').waitFor({ state: 'attached' });
  await chooseVehicle(page);
}
async function editJourney(page) {
  if (await page.locator('#pickup').isVisible()) return;
  await page.locator('[data-d2-edit]:visible,[data-results-journey-edit]:visible').first().click();
  await page.locator('#pickup').waitFor();
}
async function book(page) {
  await page.getByRole('button', {name: /BOOK THIS TRANSFER|Continue (?:with|to booking)/i}).click();
  // Checkout mounts customer details; homepage quote #date can stay opacity:0 under the prompt.
  await page.getByText('Your details',{exact:true}).filter({visible:true}).first().waitFor();
  await page.locator('#name').waitFor({ state: 'visible' });
  // Owner-approved checkout wording, with the original save action available.
  const saveButton = page.locator('[data-checkout-email-quote]');
  await saveButton.waitFor({ state: 'visible' });
  assert.equal((await saveButton.innerText()).trim(), 'Save my quote');
  {
    const hint = page.locator('[data-d3-send-quote-note]');
    await hint.waitFor({ state: 'visible' });
    assert.equal((await hint.innerText()).trim(), 'Save your quote and return to book when you’re ready.');
    const layout = await hint.evaluate(el => {
      const a = el.getBoundingClientRect(), b = el.nextElementSibling.getBoundingClientRect();
      return a.left >= 0 && a.right <= innerWidth && b.left >= 0 && b.right <= innerWidth && a.bottom <= b.top + 1;
    });
    assert.equal(layout, true, 'the longer save quote hint must wrap without overlapping its button');
  }
  await page.locator('#date').waitFor({ state: 'attached' });
  await page.waitForTimeout(1100); // allow the existing 720ms scroll glide to finish
  // Desktop booking scroll can land on Your details; keep date/time above name in document order.
  await page.locator('#name').scrollIntoViewIfNeeded();
  const pos = await page.evaluate(() => {
    const box = (id) => document.getElementById(id).getBoundingClientRect();
    return { date: box('date').top, time: box('time').top, name: box('name').top,
      header: document.querySelector('header').getBoundingClientRect().bottom,
      height: innerHeight };
  });
  assert.ok(pos.name >= pos.header && pos.name < pos.height, 'customer name must land in view after booking');
  assert.ok(pos.date < pos.name && pos.time < pos.name, 'pickup schedule stays above customer details');
}
try {
  for (const width of [320, 360, 375, 390, 820, 1280]) {
    const mobile = width < 768;
    const context = await browser.newContext({
      viewport:{width,height:mobile ? 640 : 800},
      isMobile:mobile,
      hasTouch:mobile,
      deviceScaleFactor:mobile ? 2 : 1,
      reducedMotion:'reduce',
      locale:'en-GB',
      timezoneId:'Europe/London',
    });
    await skipCookieConsent(context);
    const writes = [];
    const verifiedSearches = [];
    // Vehicle photos (owner, 25 Dec 2026: "slow at loading vehicles"): when each picture file is first fetched.
    const vehicleArtFetched = new Map();
    // Every request for a vehicle picture file, in order: a file can be asked for more than once, and a
    // browser may ask for a picture's plain fallback file as well as the file it shows.
    const vehicleArtRequests = [];
    context.on('request', request => {
      const url = request.url();
      if (!url.includes('/images/vehicles/')) return;
      vehicleArtRequests.push({ url, at: Date.now() });
      if (!vehicleArtFetched.has(url)) vehicleArtFetched.set(url, Date.now());
    });
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin === new URL(base).origin) return route.continue();
      const json = (body) => route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
      // >40 miles so Business Class stays offered on this Belfast airport journey.
      if (url.pathname.includes('/route/v1/driving')) return json({code:'Ok',routes:[{distance:70000,duration:3600,geometry:{coordinates:[[-5.9302,54.5964],[-6.2158,54.6575]],type:'LineString'}}]});
      if (url.pathname.endsWith('/addresses')) {
        if (url.searchParams.has('id')) return json({placeId:'test-dublin-airport',address:'Dublin, Ireland',formattedAddress:'Dublin, Ireland',displayAddress:'Dublin, Ireland',placeName:'Dublin',lat:53.4264,lng:-6.2499,countryCode:'IE',postalCode:null});
        return json({suggestions:[{id:'test-dublin-airport',label:'Dublin Airport Terminal 2, Ireland',mainText:'Dublin Airport Terminal 2',secondaryText:'Ireland'}]});
      }
      if (url.pathname === '/saved-quotes/settings') return json({enabled:true,popupEnabled:false,popupDelaySeconds:20,validityDays:7,emailEnabled:true,whatsappEnabled:true});
      if (url.pathname === '/pricing/public') {
        const settings = defaultOwnerPricingSettings();
        settings.minibus.publicEnabled = true;
        return json({config:toPublicOwnerPricingConfig(settings)});
      }
      if (url.pathname === '/quote/availability') {
        const payload = req.postDataJSON();
        if (payload.findVerifiedNextTime === true) {
          verifiedSearches.push(payload);
          return json({ok:true,next:{tripDate:payload.tripDate,tripTime:'15:00',flightLanding:false,requiresApproval:true}});
        }
        return json({blocked:false,available:true,alternativeTimes:[]});
      }
      if (url.pathname.endsWith('/quote/calculate')) {
        const journey = req.postDataJSON();
        const oneWay = 60;
        const journeyFareGbp = journey.returnJourney ? oneWay * 2 * 0.95 : oneWay;
        return json({ok:true, amount:journeyFareGbp, amountLabel:`£${journeyFareGbp.toFixed(2)}`,
          vehicleType:journey.vehicleType, vehicleChoice:'Saloon', premiumApplied:false,
          returnJourney:Boolean(journey.returnJourney), journeyFareGbp, airportFixedCostsGbp:0,
          nightWeekendSurchargeGbp:0, distanceKm:70, durationMinutes:60});
      }
      if (/checkout|bookings|short-notice/.test(url.pathname) && req.method() === 'POST') writes.push(url.pathname);
      return route.abort(); // prevent Google, live quotes, payment and booking writes
    });
    const page = await context.newPage();
    await gotoWhenQuiet(page, base);
    await page.locator('#quote-section-passengers').waitFor();
    await checkQuoteCountDefaults(page);
    const counters = await page.locator('#quote-section-passengers').evaluate(el=>el.tagName==='OUTPUT');
    if (counters) {
      for (const [field,maximum,minimum] of [['passengers',8,1],['suitcases',5,0]]) {
        const row=page.locator('#quote-section-'+field).locator('..');
        await setQuoteCount(page,field,maximum);
        assert.ok(await row.locator('[data-d2-stepper-btn="plus"]').isDisabled());
        await setQuoteCount(page,field,minimum);
        assert.ok(await row.locator('[data-d2-stepper-btn="minus"]').isDisabled());
      }
    } else {
      assert.deepEqual(await page.locator('#quote-section-passengers option').allTextContents(),['Select','1','2','3','4','5','6','7','8']);
      assert.deepEqual(await page.locator('#quote-section-suitcases option').allTextContents(),['Select','None','1','2','3','4','5+']);
    }
    await disabled(page);
    const layout = await page.locator('#passenger-luggage-section :is(select,output)').evaluateAll(els => els.map(e=>{const r=e.getBoundingClientRect();return {top:r.top,left:r.left,right:r.right}}));
    assert.equal(layout[0].top,layout[1].top);
    assert.ok(layout[0].right <= layout[1].left);
    await page.locator('#quote-section-passengers').scrollIntoViewIfNeeded();
    await page.screenshot({path:`${output}/${width}-fresh.png`});
    pass(`${width}px: fresh Select defaults, exact options, disabled CTA, side-by-side layout`);

    // The page under test starts here. Pictures the first page fetched are reported apart from this page's,
    // so the first page is left to finish fetching before the clock is read and the next page is opened.
    await whenQuiet(page);
    const pageUnderTestAt = Date.now();
    await page.goto(`${base}/?previewJourney=bfs&previewMinibus=1`);
    await page.locator('#pickup').waitFor();
    await page.waitForFunction(()=> document.getElementById('pickup')?.value.includes('City Hall'));
    if (!counters) {
      await setQuoteCount(page,'passengers',2); await disabled(page);
      await page.locator('#quote-section-passengers').selectOption('');
      await setQuoteCount(page,'suitcases',0); await disabled(page);
    }
    await setQuoteCount(page,'passengers',2);
    await setQuoteCount(page,'suitcases',0);
    await page.locator('#date').fill('');
    await page.locator('#time').fill('');
    if (mobile) {
      assert.equal(await page.getByText('Select date', {exact:true}).isVisible(), true);
      assert.equal(await page.locator('[data-schedule-control]').filter({has:page.locator('#time')}).getByText('Select time', {exact:true}).filter({visible:true}).first().isVisible(), true);
      assert.equal(await page.locator('#date').evaluate(input => getComputedStyle(input).fontSize), '16px');
    }
    await page.locator('#date').fill('2020-01-01');
    await page.locator('#time').fill('12:00');
    await page.getByRole('button',{name:/Get My Fixed Price/}).last().click();
    assert.equal(await page.locator('[data-quote-results="ready"]').count(), 0,
      'a past pickup date must not reveal a fare');
    await page.locator('#trip-date-error').filter({hasText: /past/i}).waitFor();
    // Reset the underlying native controls after the displayed validation error.
    await page.locator('#date').fill('', {force: true});
    await page.locator('#time').fill('', {force: true});
    // The journey has been filled in by now; a customer takes far longer over it than this pause.
    await page.waitForTimeout(500);
    const fareAskedAt = Date.now();
    await requestFixedPrice(page);
    await page.getByRole('button',{name:/BOOK THIS TRANSFER|Continue (?:with|to booking)/i}).waitFor();
    assert.match(await page.locator('[data-quote-results="ready"]').innerText(), /0 suitcases/);
    pass(`${width}px: missing either selection prevents quote; None accepted as numeric 0`);
    // The pictures the Vehicle step shows are fetched while the journey is filled in, so they are already
    // there when the step opens. Each file on screen must have been fetched before the fare was asked for.
    const shownArt = await page.locator('.quote-flow [data-vehicle-art] img').evaluateAll(images =>
      images.filter(image => image.getClientRects().length).map(image => image.currentSrc));
    assert.ok(shownArt.length >= 3 && shownArt.every(Boolean), `${width}px: the Vehicle step shows its pictures: ${JSON.stringify(shownArt)}`);
    for (const src of new Set(shownArt)) {
      assert.ok(vehicleArtFetched.get(src) < fareAskedAt,
        `${width}px: ${new URL(src).pathname} was fetched ${vehicleArtFetched.get(src) - fareAskedAt}ms after the fare was asked for; it must be fetched while the journey is filled in`);
    }
    pass(`${width}px: the ${new Set(shownArt).size} vehicle picture files on the Vehicle step were fetched before the fare was asked for`);
    // Independent review of #1324 (25 Dec 2026): the pictures on screen are ready, but a browser could still
    // fetch other vehicle picture files once the cards are drawn, such as a card's plain fallback file, which
    // nobody sees. Reported for each engine so the data used after the tap is known; it is not a failure.
    await page.waitForTimeout(600);
    const onThisPage = vehicleArtRequests.filter(entry => entry.at >= pageUnderTestAt);
    const when = entry => `${new URL(entry.url).pathname.split('/').pop()} ${entry.at < fareAskedAt ? `${fareAskedAt - entry.at}ms before` : `${entry.at - fareAskedAt}ms after`}`;
    const lateArt = onThisPage.filter(entry => entry.at >= fareAskedAt);
    console.log('INFO', `${width}px ${engine}: on the page under test, ${onThisPage.length - lateArt.length} vehicle picture request(s) before the fare was asked for and ${lateArt.length} after`
      + (onThisPage.length ? `: ${onThisPage.map(when).join(', ')}` : ''));
    // Desktop (≥1024) hides the minibus when a car fits (data-vehicle-not-needed).
    const vehicles = [];
    for (const vehicle of ['saloon','estate','executive','minibus']) {
      const option = page.locator(`[data-vehicle-category="${vehicle}"]`);
      if (!(await option.isVisible())) continue;
      vehicles.push(vehicle);
      await option.scrollIntoViewIfNeeded();
      await option.click();
      const summaryArt = page.locator(`[data-vehicle-art="${vehicle}"][data-vehicle-art-size="result"]`);
      await summaryArt.waitFor({ state: 'attached' });
      // Desktop quote results keep option art; the compact result strip is mobile-oriented.
      if (width < 768) {
        assert.ok(await option.locator('[data-vehicle-art]').isVisible(),'The selected vehicle shows its artwork');
      }
      assert.ok(await page.locator(`[data-vehicle-category="${vehicle}"] [data-vehicle-art-size="option"]`).isVisible(), 'Original choice artwork remains visible');
      await page.locator('[data-quote-results="ready"]').scrollIntoViewIfNeeded();
      await page.screenshot({path:`${output}/${width}-${vehicle}-quote.png`});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    }
    assert.ok(vehicles.includes('saloon') && vehicles.includes('estate'), 'core car options must stay selectable');
    await page.locator('[data-vehicle-category="saloon"]').click();
    await page.getByRole('button', { name: /BOOK THIS TRANSFER|Continue (?:with|to booking)/i }).waitFor();
    pass(`${width}px: visible vehicle options retain images, selected summary artwork is visible and no horizontal overflow`);
    // The quote screen keeps the primary green action and a separate save action.
    const mobileDesign3 = await page.locator('html').getAttribute('data-mobile-d3') !== null;
    if (mobileDesign3) {
      const sticky = page.locator('[data-d2-sticky]');
      const save = sticky.locator('[data-d3-sticky-send-quote]');
      await save.waitFor({ state: 'visible' });
      assert.equal((await save.innerText()).trim(), 'Save my quote');
      assert.equal((await sticky.locator('[data-d3-sticky-save-quote-note]').innerText()).trim(), 'Save now, book later');
      const spacing = await save.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const button = el.closest('[data-d2-sticky]').querySelector('#quote-book-now-button').getBoundingClientRect();
        const style = getComputedStyle(el);
        return { gap: rect.top - button.bottom, color: style.color, border: style.borderTopColor, background: style.backgroundColor, withinViewport: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight };
      });
      assert.ok(spacing.gap >= 8 && spacing.withinViewport, 'the two sticky actions must have space and remain within the viewport');
      assert.deepEqual([spacing.color, spacing.border, spacing.background], ['rgb(7, 28, 56)', 'rgb(7, 28, 56)', 'rgb(255, 255, 255)']);
    } else if (width >= 1200) {
      const save = page.locator('[data-results-email-quote]');
      await save.waitFor({ state: 'visible' });
      assert.equal((await save.innerText()).trim(), 'Save my quote');
      assert.equal(await save.evaluate(el => getComputedStyle(el.parentElement, '::before').content), '"Save now, book later"');
    }

    await book(page);
    await page.screenshot({path:`${output}/${width}-booking.png`});
    // Checkout date/time can sit under opacity:0 styling; force keeps the schedule clearable.
    await page.locator('#date').fill('',{force:true}); await page.locator('#time').fill('',{force:true});
    await page.locator('#name').fill('Preview Test'); await page.locator('#mobile').fill('07700900123'); await page.locator('#email').fill('preview@example.invalid');
    await page.getByRole('button',{name:/Back to your quote/i}).first().click();
    await editJourney(page);
    assert.equal(await page.locator('#quote-section-passengers').evaluate(el=>el.value),'2');
    assert.equal(await page.locator('#quote-section-suitcases').evaluate(el=>el.value),'0');
    // Returning with an empty schedule must hide the previous fare until dates are reselected.
    assert.equal(await page.locator('[data-quote-results="ready"]').count(),0);
    await requestFixedPrice(page);
    await book(page);
    assert.equal(await page.locator('#date').inputValue(),futureDate());
    assert.equal(await page.locator('#time').inputValue(),'12:00');
    assert.equal(await page.locator('#name').inputValue(),'Preview Test');
    assert.equal(await page.locator('#email').inputValue(),'preview@example.invalid');
    // Isolated static test: no booking, contact or payment requests can leave this context.
    await page.locator('#date').fill('',{force:true}); await page.locator('#time').fill('',{force:true});
    assert.equal(await page.locator('[data-quote-results="ready"]').count(),0,
      'changing a booking date/time must invalidate the previous fixed fare');
    assert.deepEqual(writes,[], 'browser checkout regression must not submit booking or payment writes');
    await page.getByRole('button',{name:/Back to your quote/i}).first().click();
    await editJourney(page);
    await requestFixedPrice(page);
    assert.ok(await page.locator('[data-quote-results="ready"]').count(),
      'a fresh quote must be available after a valid schedule is selected again');
    assert.deepEqual(writes,[]);
    pass(`${width}px: schedule required before fare; dates and customer inputs persist; changed schedule invalidates fare and requires a fresh quote; no payment or booking writes`);

    // Desktop (1200px+) folds the journey form once prices show; Edit journey unfolds it.
    await editJourney(page);
    await page.getByRole('button',{name:/Return.*5%/i}).click();
    await requestFixedPrice(page,{returning:true});
    await book(page);
    await page.locator('#returnDate').waitFor({state:'attached'});
    await page.locator('#returnTime').waitFor({state:'attached'});
    const nextDate=new Date(Date.now()+7*86400000).toISOString().slice(0,10);
    await page.locator('#date').fill(nextDate,{force:true}); await page.locator('#time').fill('10:00',{force:true});
    await page.locator('#returnDate').fill(nextDate,{force:true}); await page.locator('#returnTime').fill('09:00',{force:true});
    assert.equal(await page.locator('#returnTime').evaluate((input) => input.validity.valid), false,
      'a return pickup earlier than the outbound pickup must fail native field validation');
    assert.deepEqual(writes,[]);
    await page.screenshot({path:`${output}/${width}-return.png`});
    pass(`${width}px: return fields visible; invalid return ordering fails validation and no payment is initiated`);

    await gotoWhenQuiet(page, `${base}/?previewJourney=bfs&previewMinibus=0`);
    await setQuoteCount(page,'passengers',8);
    await setQuoteCount(page,'suitcases',0);
    await disabled(page);
    assert.match(await page.locator('#homepage-quote-requirements').innerText(),/unavailable/);
    pass(`${width}px: 8-Seater unavailable blocks 5–8 passenger quote without removing options`);
    await gotoWhenQuiet(page, `${base}/?previewJourney=bfs&previewMinibus=1`);
    await setQuoteCount(page,'passengers',8);
    await setQuoteCount(page,'suitcases',5); await disabled(page);
    await page.getByRole('checkbox',{name:/My Airport Taxi NI has confirmed/}).check();
    assert.ok(await page.getByRole('button',{name:/Get My Fixed Price/}).last().isEnabled());
    await setQuoteCount(page,'passengers',6); await disabled(page);
    pass(`${width}px: 5+ requires explicit prior capacity confirmation; party edits reset it`);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    pass(`${width}px: no horizontal overflow`);
    await gotoWhenQuiet(page, `${base}/?previewJourney=bfs&previewMinibus=1`);
    await page.waitForFunction(()=> document.getElementById('pickup')?.value.includes('City Hall'));
    for (const field of ['dropoff','pickup']) {
      const input=page.locator(`#${field}`);
      // Switch directly between the two address fields as a customer would.
      await input.click();
      await input.fill('Dublin Airport');
      const listboxId=await input.getAttribute('aria-controls');
      assert.ok(listboxId,`${field} autocomplete must identify its listbox`);
      const suggestion=page.locator(`[id="${listboxId}"]`).getByRole('button',{name:/Dublin Airport Terminal 2/i}).first();
      await suggestion.waitFor({state:'visible'});
      await suggestion.evaluate(el => el.scrollIntoView({block: 'center'}));
      if (mobile) await suggestion.tap();
      else await suggestion.click();
      await page.waitForFunction((id)=>document.getElementById(id)?.value.includes('Dublin Airport Terminal 2'),field);
      assert.match(await input.inputValue(),/^Dublin Airport Terminal 2(?:, Co\. Dublin, Ireland)?$/);
      await page.keyboard.press('Escape');
    }
    await page.locator('#pickup').scrollIntoViewIfNeeded();
    await page.screenshot({path:`${output}/${width}-dublin-airport-fields.png`});
    pass(`${width}px: selected Dublin Airport terminal is preserved in pickup and drop-off`);
    // Explicit recovery is a separate read-only request. A blocked quote never silently edits its schedule.
    if (width === 390 || width === 1280) {
      for (const recoveryWidth of width === 1280 ? [1280,820] : [390]) {
        await page.setViewportSize({width:recoveryWidth,height:800});
        const day = futureDate(5);
        await page.clock.setFixedTime(new Date());
        await gotoWhenQuiet(page, `${base}/?previewJourney=bfs`);
        await page.waitForFunction(()=>document.getElementById('pickup')?.value.includes('City Hall'));
        // Freeze only after hydration; the server's initial date is real, and deliberately
        // changing it before hydration can restart the preview page.
        await page.clock.setFixedTime(new Date(day+'T12:00:00Z'));
        await setQuoteCount(page,'passengers',2); await setQuoteCount(page,'suitcases',0);
        await page.locator('#date').fill(day,{force:true});
        await page.locator('#time').fill('12:30',{force:true});
        await requestFixedPrice(page,{date:day});
        await book(page);
        await page.locator('#name').fill('Preview Test');
        const tooSoon = page.locator('[data-too-soon-booking]');
        await tooSoon.waitFor({state:'visible'});
        const before=verifiedSearches.length;
        await tooSoon.getByRole('button',{name:/Choose another pickup time/i}).click();
        const later=page.locator('[data-verified-later-pickup]');
        await later.getByText(/Next available pickup:/).waitFor();
        assert.match(await later.innerText(),/15:00/);
        assert.equal(verifiedSearches.length,before+1);
        assert.equal(await page.locator('#time').inputValue(),'12:30','request alone does not change the pickup');
        assert.equal(await page.locator('#name').inputValue(),'Preview Test');
        await Promise.all([
          page.waitForRequest(req => {
            if (!new URL(req.url()).pathname.endsWith('/quote/calculate') || req.method() !== 'POST') return false;
            return req.postDataJSON().outboundTime === '15:00';
          }),
          later.getByRole('button',{name:'Use this pickup time'}).click(),
        ]);
        await page.waitForFunction(()=>document.getElementById('time')?.value==='15:00');
        assert.equal(verifiedSearches.length,before+2,'selection verifies the slot again');
        assert.equal(await page.locator('#date').inputValue(),day);
        assert.equal(await page.locator('#name').inputValue(),'Preview Test');
        assert.deepEqual(writes,[]);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        pass(`${recoveryWidth}px: verified later pickup is displayed before selection, rechecked on use, preserves route and details, no booking/payment writes`);
      }
    }
    await context.close();
  }
} finally {
  await fs.writeFile(`${output}/results.json`,JSON.stringify(results,null,2));
  await browser.close();
}
