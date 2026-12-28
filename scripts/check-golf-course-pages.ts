/**
 * Golf course landing pages (owner, 28 Dec 2026): Royal Portrush, Royal County Down and
 * Lough Erne Resort. Asserts the owner's wording rules, the distance table, the enquiry
 * routing and that the main Golf Transfers page keeps its URL, title and ten courses.
 * Run: npx tsx scripts/check-golf-course-pages.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  GOLF_CLUBS_WORDING,
  GOLF_COURSE_PAGES,
  GOLF_DISTANCE_NOTE,
  GOLF_GROUPS_WORDING,
  golfCourseFaqs,
  golfHeroInUse,
} from "../src/lib/golf-course-pages";
import {
  GOLF_FEATURED_COURSES,
  GOLF_MORE_COURSES,
  GOLF_TRANSFERS_H1,
  GOLF_TRANSFERS_PATH,
  GOLF_TRANSFERS_SEO_TITLE,
} from "../src/lib/golf-transfers-content";
import { GOLF_COURSES } from "../shared/golf-enquiry";

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};
const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
const content = stripComments(readFileSync("src/lib/golf-course-pages.ts", "utf8"));
const component = stripComments(readFileSync("src/components/golf/GolfCoursePage.tsx", "utf8"));
const route = readFileSync("src/app/golf-transfers-northern-ireland/[course]/page.tsx", "utf8");

check("three course pages, each with its own URL under Golf Transfers", () => {
  assert.deepEqual(
    GOLF_COURSE_PAGES.map((c) => c.path),
    [
      "/golf-transfers-northern-ireland/royal-portrush/",
      "/golf-transfers-northern-ireland/royal-county-down/",
      "/golf-transfers-northern-ireland/lough-erne-resort/",
    ],
  );
  assert.ok(route.includes("dynamicParams = false"));
  const sitemap = readFileSync("scripts/generate-sitemap.mjs", "utf8");
  for (const c of GOLF_COURSE_PAGES) assert.ok(sitemap.includes(`"${c.slug}"`), `sitemap: ${c.slug}`);
});

check("headings and titles match private transfer and airport taxi searches", () => {
  for (const c of GOLF_COURSE_PAGES) {
    assert.match(c.h1, /^Private Transfers to /);
    assert.match(c.seoTitle, /^Private Transfer to .+ \| Airport Taxi$/);
    assert.ok(c.seoTitle.length <= 60, `${c.slug} title ${c.seoTitle.length}`);
    assert.ok(c.seoDescription.length <= 165, `${c.slug} description ${c.seoDescription.length}`);
    assert.ok(/Dublin Airport/.test(c.intro) && /taxi/.test(c.intro) && /private driver/.test(c.intro));
  }
  assert.equal(new Set(GOLF_COURSE_PAGES.map((c) => c.seoTitle)).size, 3);
});

check("distances: three airports, both directions, miles only, never driving times", () => {
  for (const c of GOLF_COURSE_PAGES) {
    assert.deepEqual(
      c.distances.map((d) => d.airport),
      ["Belfast International Airport", "Belfast City Airport", "Dublin Airport"],
    );
    for (const d of c.distances) {
      assert.ok(d.toCourse > 20 && d.toCourse < 200);
      assert.ok(Math.abs(d.toAirport - d.toCourse) <= 4, "the two directions are the same road, give or take");
    }
  }
  // Measured figures (Google Maps, 28 Dec 2026). A change here must come from a new measurement.
  assert.deepEqual(
    GOLF_COURSE_PAGES.map((c) => c.distances.map((d) => [d.toCourse, d.toAirport])),
    [
      [[46.4, 45.8], [61.8, 59.8], [156.6, 156]],
      [[41.2, 40.2], [32.8, 35.8], [81.4, 81.3]],
      [[87.6, 86.7], [92.3, 90.9], [106.3, 106]],
    ],
  );
  assert.ok(component.includes("About {roundMiles(d.toCourse)} miles") && component.includes("About {roundMiles(d.toAirport)} miles"));
  assert.ok(GOLF_DISTANCE_NOTE.startsWith("Approximate road distances"));
  const all = content + component;
  assert.ok(!/\b\d+\s*(hr|hrs|hours?|mins?)\b/i.test(all), "no driving times");
  const minutes = all.match(/\b\d+\s+minutes/g) ?? [];
  assert.ok(minutes.every((m) => m === "60 minutes"), "only the 60 minutes' airport waiting");
});

check("owner wording rules", () => {
  const all = content + component;
  for (const banned of [
    /chauffeur/i,
    /high-spec/i,
    /Ryder Cup/i,
    /Mercedes|BMW|Lexus/,
    /\bfleet\b/i,
    /7-seater|seven-seater|minibus|coach\b/i,
    /£|\bVAT\b|surcharge/i,
    /\bfrom £|\bprices? from\b/i,
    /guarantee/i,
    /07549|07377/,
    /reply within|within \d+ hours/i,
    /45d704/i,
  ]) {
    assert.ok(!banned.test(all), `banned: ${banned}`);
  }
  assert.equal(
    GOLF_CLUBS_WORDING,
    "Travelling with golf clubs? Please let us know how many golf bags, suitcases and passengers are travelling so we can confirm suitable transport arrangements before booking.",
  );
  assert.ok(/up to 16/.test(GOLF_GROUPS_WORDING) && /enquiry only/.test(GOLF_GROUPS_WORDING) && /subject to vehicle availability/.test(GOLF_GROUPS_WORDING));
  assert.ok(content.includes("Business Class is available on request, subject to availability."));
  assert.ok(content.includes("On airport pickups your flight is monitored and up to 60 minutes' waiting is included."));
  assert.ok(component.includes("GOLF_TRANSPORT_ONLY") && component.includes("GOLF_POSITIONING_LINE"));
  assert.ok(component.includes("A private driver, booked in advance"));
});

check("customers go to the golf enquiry tool with the course chosen, never the instant quote", () => {
  assert.ok(component.includes("<GolfEnquiryForm presetCourseId={course.courseId} />"));
  assert.ok(!component.includes("/#quote") && !/HeroSlideshow|QuoteCard|LocationQuoteSection/.test(component));
  const ids = GOLF_COURSES.map((c) => c.id as string);
  for (const c of GOLF_COURSE_PAGES) assert.ok(ids.includes(c.courseId), c.courseId);
  const form = readFileSync("src/components/golf/GolfEnquiryForm.tsx", "utf8");
  assert.ok(form.includes('useState<string>(presetCourseId ?? "")'));
  assert.ok(form.includes('courseId: presetCourseId ?? ""'));
  assert.ok(form.includes("It is already chosen in the course field, and you can change it."));
  // The line belongs to the online form only: the email fallback has no course field.
  assert.ok(form.indexOf("data-golf-preset-course") > form.indexOf("<form className={s.form}"));
});

check("course facts carry a source and an unverified list", () => {
  for (const c of GOLF_COURSE_PAGES) {
    assert.ok(c.facts.length >= 4 && c.unverified.length >= 1, c.slug);
    assert.match(c.official.href, /^https:\/\//);
    for (const f of golfCourseFaqs(c)) assert.ok(f.answer.length > 20);
  }
  assert.ok(component.includes("Unverified"));
});

check("photographs: licensed, credited, files present, and none used after its licence ends", () => {
  const today = new Date().toISOString().slice(0, 10);
  for (const c of GOLF_COURSE_PAGES) {
    const hero = c.hero;
    if (!hero) continue;
    assert.match(hero.credit.sourceUrl, /^https:\/\//);
    assert.ok(hero.credit.text.length > 10 && hero.alt.length > 20, c.slug);
    for (const crop of [hero.mobile, hero.desktop]) {
      assert.ok(crop.widths.length >= 2 && /^\d+% \d+%$/.test(crop.position), c.slug);
      for (const w of crop.widths) assert.ok(existsSync(`public${crop.base}-${w}.webp`), `${crop.base}-${w}.webp`);
    }
    if (hero.licence) {
      assert.match(hero.licence.downloaded, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(hero.licence.lastDay, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(hero.licence.lastDay > hero.licence.downloaded);
      // The page already falls back to the placeholder after the last day (golfHeroInUse). The files
      // must then be renewed (a new download and new dates) or removed from public/, with the owner's say.
      assert.ok(
        today <= hero.licence.lastDay,
        `${c.shortName}: the photograph's licence ended on ${hero.licence.lastDay}. Renew it or remove ${hero.mobile.base}-*.webp and ${hero.desktop.base}-*.webp.`,
      );
      const daysLeft = Math.round((Date.parse(hero.licence.lastDay) - Date.parse(today)) / 86_400_000);
      if (daysLeft <= 30) console.log(`WARNING: ${c.shortName} photograph licence ends in ${daysLeft} days (${hero.licence.lastDay}).`);
    }
  }
  const [portrush, countyDown, erne] = GOLF_COURSE_PAGES;
  assert.ok(portrush.hero && !portrush.hero.licence && /Unsplash/.test(portrush.hero.credit.text));
  assert.ok(countyDown.hero?.licence && /AirSwing Media/.test(countyDown.hero.credit.text) && /Tourism Ireland/.test(countyDown.hero.credit.text));
  assert.ok(erne.hero?.licence && /Tourism Ireland/.test(erne.hero.credit.text) && /Gardiner Mitchell/.test(erne.hero.credit.text));
  // After the last day the page shows the placeholder, whatever is still in public/.
  assert.equal(golfHeroInUse(countyDown, new Date("2027-12-27T12:00:00Z"))?.desktop.base, "/images/golf/royal-county-down-wide");
  assert.equal(golfHeroInUse(countyDown, new Date("2027-12-28T00:00:01Z")), null);
  assert.equal(golfHeroInUse(portrush, new Date("2040-01-01T00:00:00Z"))?.mobile.base, "/images/hero/optimized/royal-portrush");
  assert.ok(component.includes("golfHeroInUse(course)") && !component.includes("course.hero"));
});

check("Golf Transfers page: URL and SEO title unchanged, ten courses, links both ways", () => {
  assert.equal(GOLF_TRANSFERS_PATH, "/golf-transfers-northern-ireland/");
  assert.equal(GOLF_TRANSFERS_H1, "Golf Transfers in Northern Ireland");
  assert.equal(GOLF_TRANSFERS_SEO_TITLE, "Golf Transfers to Royal Portrush & Royal County Down | Business Class");
  assert.equal(GOLF_FEATURED_COURSES.length + GOLF_MORE_COURSES.length, 10);
  const linked = [...GOLF_FEATURED_COURSES.map((c) => c.coursePage.path), ...GOLF_MORE_COURSES.flatMap((c) => ("coursePage" in c ? [c.coursePage] : []))];
  assert.deepEqual(linked.sort(), GOLF_COURSE_PAGES.map((c) => c.path).sort());
  assert.ok(component.includes("<Link href={GOLF_TRANSFERS_PATH}"));
});

console.log(`\n${passed} golf course page checks passed`);
