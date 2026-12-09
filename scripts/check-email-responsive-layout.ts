/**
 * Branded email responsive layout: wide values (email addresses, long addresses, routes) get the full
 * width under their label; short values keep the two-column row; routes stack with a down arrow;
 * long unbroken text wraps instead of forcing horizontal scroll. Display only.
 */
import assert from "node:assert/strict";
import { renderBrandedEmail, type BrandedEmailSpec } from "../shared/branded-email-template";

const longEmail = "firstname.lastname.with.a.very.long.address@subdomain.exceptionally-long-company-domain-name.co.uk";
const route = "Apartment 12B, The Extraordinarily Long Named Residential Development → Belfast International Airport (BFS)";
const spec: BrandedEmailSpec = {
  subject: "Layout check",
  eyebrow: "Layout check",
  headline: "Layout check",
  paragraphs: ["https://www.example.com/a/very/long/unbroken/url/that/should/wrap/instead/of/scrolling/horizontally/0123456789"],
  journeys: {
    title: "Your journey",
    items: [{ when: "12-12-2026 at 23:30", from: "Apartment 12B, The Extraordinarily Long Named Residential Development", to: "Belfast International Airport (BFS)" }],
  },
  summary: { title: "Booking details", rows: [["Customer", "Test Booking"], ["Email", longEmail], ["Trip", route], ["Passengers", "1"]] },
};

const html = renderBrandedEmail(spec).html;
const rowFor = (label: string): string => {
  const i = html.indexOf(`>${label}<`);
  assert.ok(i > 0, `${label} row present`);
  return html.slice(Math.max(0, html.lastIndexOf("<tr", i)), html.indexOf("</tr>", i));
};

for (const l of ["Email", "Trip"]) {
  const r = rowFor(l);
  assert.ok(/colspan="2"/.test(r), `${l}: full-width stacked row`);
  assert.ok(r.indexOf(l) < r.indexOf(l === "Email" ? "firstname" : "Apartment"), `${l}: label above value`);
  assert.ok(/overflow-wrap:anywhere/.test(r), `${l}: wraps naturally`);
}
assert.ok(/&#8595;/.test(rowFor("Trip")), "Trip: down arrow between pickup and destination");
for (const l of ["Customer", "Passengers"]) {
  assert.ok(!/colspan="2"/.test(rowFor(l)), `${l}: short value keeps two columns`);
}
assert.ok(/&#8595;/.test(html.slice(html.indexOf("Journey 1 "))), "Journey: pickup and destination stacked with arrow");
assert.ok(/font:15px\/1\.6[^"]*overflow-wrap:anywhere/.test(html), "paragraphs wrap long unbroken text");
assert.ok(!/font:1[0-2]px/.test(rowFor("Email")), "no reduced font size on wide values");
console.log("check-email-responsive-layout: OK");
