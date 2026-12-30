/**
 * Two-way route headings: a white ⇄ is shown in place of "to", and the heading's wording stays in the page
 * (issue #1378). Every route heading has it (owner, 29 Dec 2026: "Should have the arrows on replacement"),
 * the pages with one page for each direction among them.
 * Run: npm run test:safe -- scripts/check-two-way-heading-arrows.tsx
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TwoWayHeadingText from "../src/components/TwoWayHeadingText";
import { TRANSFER_ROUTE_PAGES } from "../src/lib/location-pages";

(globalThis as { React?: typeof React }).React = React;
const render = (text: string, subject: string) => renderToStaticMarkup(createElement(TwoWayHeadingText, { text, subject }));
const words = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");

const twoWay = TRANSFER_ROUTE_PAGES;
assert.ok(twoWay.length > 90);
assert.match(readFileSync("src/app/transfers/[slug]/page.tsx", "utf8"), /twoWay\s[\s\S]*twoWay \/>/, "town and airport routes, and Dublin Airport to Belfast");
console.log(`OK  ${twoWay.length} town and airport pages show the arrow`);

const headings: [string, string][] = twoWay.flatMap((page): [string, string][] => [
  [page.h1, page.direction === "from-airport" ? page.town.name : page.h1.includes(page.airport.name) ? page.airport.name : page.airport.shortName],
  [`${page.airport.name} to ${page.town.name} Taxi`, page.town.name],
]);
headings.push(
  ["Belfast to Derry Taxi & Private Transfer", "Derry"],
  ["Derry to Belfast Taxi & Private Transfer", "Belfast"],
  ["Belfast to Dublin City Taxi", "Dublin City"],
  ["Dublin to Belfast Taxi", "Belfast"],
  ["Belfast to Cork Taxi & Private Transfer", "Cork"],
  ["Cork to Belfast Taxi & Private Transfer", "Belfast"],
  ["Belfast to Dublin Airport 7-Seater Transfers", "7-Seater"],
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
assert.equal(readFileSync("src/components/DublinCityTransferLanding.tsx", "utf8").match(/\btwoWay\b/g)?.length, 2, "both Dublin city pages and the Christmas page");
assert.match(readFileSync("src/components/CorkTransferLanding.tsx", "utf8"), /\btwoWay\b/, "both Cork pages");
assert.match(readFileSync("src/components/VitoGroupLanding.tsx", "utf8"), /twoWay=\{page\.slug\.includes\("-to-"\)\}/, "the 7-seater route page, not the hen, stag and group pages");
// Built site, when there is one: no route heading still shows the word.
const out = join(process.cwd(), "out/transfers");
if (existsSync(out)) {
  for (const slug of readdirSync(out)) {
    if (!slug.includes("-to-") || !existsSync(join(out, slug, "index.html"))) continue;
    const h1 = /<h1\b[\s\S]*?<\/h1>/.exec(readFileSync(join(out, slug, "index.html"), "utf8"))?.[0];
    if (h1) assert.match(h1, /data-two-way-arrow/, `${slug}: heading shows the arrow`);
  }
}
console.log("OK  every route heading shows the arrow");
