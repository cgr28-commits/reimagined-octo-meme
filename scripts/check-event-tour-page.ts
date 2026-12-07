import { readFileSync } from "node:fs";
import { GARTH_BROOKS_IRELAND_2027 as T, tourConcertCount, tourDateAsEvent, tourIsIndexable } from "../src/lib/event-tours";

let failed = 0;
const ok = (c: boolean, m: string) => { if (!c) { failed++; console.error("FAIL:", m); } else console.log("ok  :", m); };

const want: Record<string, string[]> = {
  belfast: ["2027-05-21", "2027-05-22", "2027-05-23"],
  galway: ["2027-05-29", "2027-05-30"],
  kilkenny: ["2027-06-04", "2027-06-05"],
  limerick: ["2027-06-11", "2027-06-12"],
  cork: ["2027-06-18", "2027-06-19"],
};
ok(tourConcertCount(T) === 11, "11 concerts");
for (const c of T.cities) ok(JSON.stringify(c.dates.map((d) => d.date)) === JSON.stringify(want[c.slug]), `${c.city} dates`);
const venues = ["Boucher Road Playing Fields", "Pearse Stadium", "UPMC Nowlan Park", "TUS Gaelic Grounds", "SuperValu Páirc Uí Chaoimh"];
ok(venues.every((v, i) => T.cities[i].venueName === v), "venues");
ok(!tourIsIndexable(T), "draft: not indexable until owner approves");
for (const c of T.cities) for (const d of c.dates) {
  const e = tourDateAsEvent(T, c, d);
  ok(e.venueName === c.venueName && e.date === d.date && e.title.includes(c.city), `form event ${c.city} ${d.date}`);
}
const page = readFileSync("src/app/events/garth-brooks-ireland-2027/page.tsx", "utf8");
ok(page.includes("if (!BESPOKE_PUBLIC_PAGES_ENABLED) notFound()"), "404 unless preview flag");
ok(!/"Event"/.test(page), "no Event structured data");
ok(!/QuoteCard|HeroSlideshow/.test(page), "no calculator on tour page");
const ev = readFileSync("src/app/events/page.tsx", "utf8");
ok(!/HeroSlideshow|PopularEventPicker/.test(ev), "no calculator on /events/");
const sm = readFileSync("scripts/generate-sitemap.mjs", "utf8");
ok(!sm.includes("garth-brooks-ireland-2027"), "not in sitemap");
for (const f of ["src/app/page.tsx", "src/components/QuoteCard.tsx"]) ok(!readFileSync(f, "utf8").includes("EventTourRequestClient"), `${f} untouched by tour`);
process.exit(failed ? 1 : 0);
