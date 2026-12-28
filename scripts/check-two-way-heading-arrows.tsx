/**
 * Two-way route headings: a white ⇄ is shown in place of "to", and the heading's wording stays in the page
 * (issue #1378). Which pages get it comes from the route data, never from a list or the words in a title.
 * Run: npm run test:safe -- scripts/check-two-way-heading-arrows.tsx
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TwoWayHeadingText from "../src/components/TwoWayHeadingText";
import { TRANSFER_ROUTE_PAGES, isTwoWayTransferRoute } from "../src/lib/location-pages";

(globalThis as { React?: typeof React }).React = React;
const render = (text: string, subject: string) => renderToStaticMarkup(createElement(TwoWayHeadingText, { text, subject }));
const words = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");

const twoWay = TRANSFER_ROUTE_PAGES.filter(isTwoWayTransferRoute);
const oneWay = TRANSFER_ROUTE_PAGES.filter((page) => !isTwoWayTransferRoute(page)).map((page) => page.slug).sort();
assert.deepEqual(oneWay, ["belfast-to-dublin-airport", "dublin-airport-to-belfast"], "the pair with a page for each direction");
assert.ok(twoWay.length > 0);
console.log(`OK  ${twoWay.length} town and airport pages are two-way; the Belfast and Dublin Airport pair is not`);

const headings: [string, string][] = twoWay.flatMap((page): [string, string][] => [
  [page.h1, page.h1.includes(page.airport.name) ? page.airport.name : page.airport.shortName],
  [`${page.airport.name} to ${page.town.name} Taxi`, page.town.name],
]);
headings.push(
  ["Belfast to Derry Taxi & Private Transfer", "Derry"],
  ["Derry to Belfast Taxi & Private Transfer", "Belfast"],
  ["Belfast ⇄ Dublin Christmas & New Year Taxi", "Christmas & New Year"],
);
for (const [text, subject] of headings) {
  const html = render(text, subject);
  assert.equal(words(html), text, `wording changed: ${text}`);
  assert.equal(html.match(/data-two-way-arrow/g)?.length, 1, `one arrow: ${text}`);
  assert.match(html, /<span class="sr-only">(to|⇄)<\/span><svg data-two-way-arrow="true" aria-hidden="true"/, `hidden word, silent arrow: ${text}`);
  assert.match(html, /stroke="#fff"/);
  assert.ok(html.includes("data-hub-subject"), `green place kept: ${text}`);
}
console.log(`OK  ${headings.length} headings keep their exact wording, with one white arrow and the green place`);

assert.doesNotMatch(render("Taxis in Belfast", "Belfast"), /data-two-way-arrow/);
const city = readFileSync("src/components/DublinCityTransferLanding.tsx", "utf8");
assert.match(city, /twoWay=\{path === CHRISTMAS_PATH\}/, "only the Christmas page, never the one-way Dublin city pages");
for (const file of ["src/app/transfers/belfast-to-cork/page.tsx", "src/app/transfers/cork-to-belfast/page.tsx", "src/app/transfers/dublin-to-belfast/page.tsx"]) {
  assert.doesNotMatch(readFileSync(file, "utf8"), /twoWay|TwoWayHeadingText/, `${file} is one-way`);
}
console.log("OK  one-way Dublin and Cork pages have no arrow");
