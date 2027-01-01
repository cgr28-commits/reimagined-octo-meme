/**
 * The moving benefits above the quote tools (src/components/HeroBenefits.tsx): what they say, in which order, and
 * which pages have them. Owner, 31 Dec 2026 and 1 Jan 2027 (#1436).
 *
 * Every page built on HeroSlideshow has one, except concerts and events, and a saved quote. Which pages really show
 * one, and what it looks like: scripts/check-hero-benefits-browser.mjs.
 *
 * Run: npm run test:safe -- scripts/check-hero-benefits.ts
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parseGoogleReviewSummary } from "../src/lib/google-review-summary";
import { HERO_BENEFITS, HERO_BENEFITS_FOR_TYPE, STORY, STORY_TEXT, firstStep, heroBenefitText, heroSlides, nextStep, storyEnds, type HeroBenefitId, type HeroBenefitsFor, type HeroSlideId } from "../src/lib/hero-benefits";
import { JOURNEY_BENEFIT_TEXT } from "../src/lib/journey-benefits";

const read = (file: string) => readFileSync(file, "utf8");

// 1. The words the owner approved.
assert.deepEqual(heroBenefitText("prebooked", "any-airport"), { title: "Pre-booked for peace of mind", text: "Your transfer is arranged once confirmed." });
assert.deepEqual(heroBenefitText("cancel", "any-airport"), { title: "Free cancellation", text: "Full refund if you cancel at least 24 hours before your original pickup. T&Cs apply." });
assert.deepEqual(JOURNEY_BENEFIT_TEXT.fixed, { title: "Fixed Price", text: "The price you see is the price you pay." });
assert.equal(JOURNEY_BENEFIT_TEXT.tracking.title, "Driver tracking");
assert.match(JOURNEY_BENEFIT_TEXT.tracking.text, /when they share it/, "tracking is never promised: the driver shares it");
assert.equal(JOURNEY_BENEFIT_TEXT.tracking.note, "When shared by your driver");
assert.match(read("src/components/DesktopQuoteBenefits.tsx"), /\{note \? <small data-benefit-note>\{note\}<\/small> : null\}/, "the condition is on screen where only titles show");
// The journey, in the owner's words (1 Jan 2027). Illustrative: no time, price, name or promise of live tracking.
assert.deepEqual(STORY.map((id) => STORY_TEXT[id].title), ["Book with confidence", "Know who is collecting you", "Follow your driver", "Door to destination"]);
assert.equal(STORY_TEXT["story-follow"].text, "See their location when live sharing is available.");
const story = read("src/components/HeroJourneyStory.tsx");
assert.doesNotMatch(JSON.stringify(STORY_TEXT) + story.replace(/\/\*[\s\S]*?\*\//g, ""), /£|fetch|https?:|<img|<video|<a |<button|guarantee|minutes|\bhours?\b/i);
assert.deepEqual([storyEnds("to-airport").end, storyEnds("from-airport").end, storyEnds("to-city").end, storyEnds("station").end], ["airport", "home", "city", "station"], "no airport on a city journey");
for (const [journey, list] of Object.entries(HERO_BENEFITS) as [HeroBenefitsFor, readonly HeroBenefitId[]][]) {
  assert.equal(new Set(list).size, list.length, `${journey}: each benefit once`);
  assert.deepEqual(list.slice(1, 4), ["prebooked", "cancel", "reviews"], `${journey}: these three early on`);
  const starts = journey === "any-airport" || journey === "from-airport";
  assert.equal(list.includes("flight") && list.includes("waiting"), starts, `${journey}: flight monitoring and airport waiting only where a journey can start at an airport`);
  assert.equal(list.includes("flight") || list.includes("waiting"), starts, journey);
  for (const id of list) {
    if (id === "reviews") continue;
    const { title, text } = heroBenefitText(id, journey);
    assert.doesNotMatch(`${title} ${text}`, /£|\d+%|\bfrom \d|\boffer|discount|guarantee/i, `${journey} ${id}: no price, no discount, no guarantee`);
  }
}
assert.match(heroBenefitText("early", "to-city").text, /early start/, "no flight on a city journey");
assert.deepEqual(HERO_BENEFITS_FOR_TYPE, { general: "any-airport", "airport-collection": "from-airport", "airport-departure": "to-airport", city: "to-city", station: "station" });
// The old headings are gone from everything the website shows (the drafts for social posts are not the website).
for (const dir of ["src", "shared"]) {
  for (const file of readdirSync(dir, { recursive: true }) as string[]) {
    if (!/\.tsx?$/.test(file) || file.startsWith("archive") || file.startsWith("social-drafts")) continue;
    const text = read(`${dir}/${file}`);
    assert.doesNotMatch(text, /Optional driver tracking|Fixed price, no meter/i, `${dir}/${file}`);
    if (dir === "src" && !/components\/Owner/.test(file)) assert.doesNotMatch(text, /Guaranteed collection/i, `${dir}/${file}`);
  }
}
console.log("OK  the approved words; flight benefits only where a journey can start at an airport; old headings gone");

// 2. The order: the photograph, the journey, the photograph, three benefits, the photograph… or one after another where there is none.
const play = (list: readonly HeroSlideId[], photo: boolean, rated: (n: number) => boolean, steps: number) => {
  let at = firstStep(photo);
  const seen: string[] = [at.now === null ? "photo" : list[at.now]];
  for (let n = 1; n < steps; n += 1) {
    const was = at.now;
    at = nextStep(at, list, photo, rated(n));
    assert.equal(at.before, was, "what leaves is what was showing");
    seen.push(at.now === null ? "photo" : list[at.now]);
  }
  return seen;
};
const any = heroSlides("any-airport");
assert.deepEqual(any, [...STORY, ...HERO_BENEFITS["any-airport"]], "the journey first");
const P = "photo";
assert.deepEqual(play(any, true, () => true, 21), [P, ...STORY, P, "fixed", "prebooked", "cancel", P, "reviews", "flight", "waiting", P, "driver", "door", "early", P, "tracking", P, STORY[0]]);
assert.deepEqual(play(any, true, () => false, 14), [P, ...STORY, P, "fixed", "prebooked", "cancel", P, "flight", "waiting", "driver", P]);
assert.deepEqual(play(any, false, () => true, 15), [...any, STORY[0]], "no photograph: round and round, never an empty bar");
assert.deepEqual(play(any, false, () => false, 14), [...any.filter((id) => id !== "reviews"), STORY[0]]);
const late = play(any, false, (n) => n > 9, 32);
assert.ok(late.every((id, n) => n === 0 || id !== late[n - 1]) && late.indexOf("reviews") > 9, "a rating that arrives late joins in on its next turn");
console.log("OK  the order, with and without a photograph, with and without a Google rating");

// 3. The Google slide states only what Google last said.
assert.equal(parseGoogleReviewSummary({ rating: 7, count: 25 })?.rating, undefined, "not a rating out of five");
assert.equal(parseGoogleReviewSummary({ rating: 4.6, count: 31 })?.rating, "4.6");
const component = read("src/components/HeroBenefits.tsx");
assert.doesNotMatch(component.replace(/\/\*[\s\S]*?\*\//g, ""), /5\.0|\d+ Google|fetch\(/, "no rating or count is written in, and nothing more is asked for");
assert.match(component, /useGoogleReviewSummary\(\)/);
assert.match(component, /hasRating \? \(\s*<div key=\{id\} className=\{styles\.benefit\} data-benefit=\{id\}/, "no rating, no slide");
assert.match(component, /if \(!ready\) return overPhoto \? null : <div className=\{styles\.strip\} data-hero-benefits=\{journey\} data-photo=\{photo\} \/>;/, "no words are in the page's own HTML, so search engines read the page as before");
assert.match(component, /data-nosnippet/);
console.log("OK  live Google numbers or no slide; no words in the page's own HTML");

// 4. Every page on the shared hero, except events and a saved quote.
const hero = read("src/components/HeroSlideshow.tsx");
assert.match(hero, /const showHeroBenefits = !journey\?\.eventTransfer && !restore;/);
assert.equal(hero.match(/<HeroBenefits /g)?.length, 1, "one bar to a page");
for (const file of readdirSync("src", { recursive: true }) as string[]) {
  if (/\.tsx$/.test(file) && !file.endsWith("HeroSlideshow.tsx")) assert.doesNotMatch(read(`src/${file}`), /<HeroBenefits /, `${file}: only HeroSlideshow places it`);
}
assert.match(read("src/app/events/page.tsx"), /journey=\{\{ eventTransfer: true/);
assert.match(read("src/app/quote/SavedQuoteCustomerClient.tsx"), /restore=\{\{/);

// 5. The frames: exactly over each kind of photograph, whose own shape and margins are in white-quote-pages.css.
const css = read("src/components/HeroStartingPrices.module.css"), pages = read("src/app/white-quote-pages.css");
assert.match(pages, /aspect-ratio: 5 \/ 2 !important;\s*margin: 12px 0 !important;/);
assert.match(pages, /aspect-ratio: 3 \/ 1 !important;\s*margin: 18px 0 !important;/);
assert.ok(css.includes("calc(-40% - 12px)") && css.includes("calc(-33.3333% - 18px)"), "pulled back by exactly the photograph's height and margin");
assert.match(css, /@media \(scripting: none\)/, "no empty bar without JavaScript");
console.log("OK  on every page with the shared hero, except events and a saved quote");
