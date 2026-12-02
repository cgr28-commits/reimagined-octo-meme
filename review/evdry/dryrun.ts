// DRY RUN (scratch only): runs the Worker's own feed parsing and official-page verification on a
// genuine research feed, fetching the real official pages. Reads the live public events list to
// show which would be new or duplicates. Writes nothing anywhere (no KV, no email, no website).
import fs from "node:fs";
import { parseEventsFeed, dedupeCandidates } from "../../shared/events-automation";
import { verifyOne } from "../../workers/addresses/src/events-automation";
async function main() {
const now = new Date();
const raw = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const parsed: any = parseEventsFeed(raw, now);
const out: any = { parsedOk: parsed.ok, parseError: parsed.ok ? undefined : parsed.error, results: [] as any[] };
if (parsed.ok) {
  const live = await fetch("https://reimagined-octo-meme.cgr28.workers.dev/events/public", { headers: { origin: "https://www.myairporttaxini.co.uk" } }).then(r => r.json()).catch(e => ({ error: String(e) }));
  const liveList: any[] = Array.isArray(live) ? live : (live.events ?? []);
  out.liveEventsCount = liveList.length;
  out.liveSample = liveList.slice(0, 40).map((e: any) => `${e.date ?? e.dates?.[0] ?? ""} ${e.title ?? e.name} @ ${e.venueName ?? e.venueId ?? ""}`);
  for (const c of dedupeCandidates(parsed.feed.events)) {
    const r: any = await verifyOne({}, c, now, 56);
    const dup = liveList.find((e: any) => String(e.title ?? e.name ?? "").toLowerCase().includes(c.title.toLowerCase().split(" - ")[0].slice(0, 12)));
    out.results.push({ title: c.title, venueId: c.venueId, dates: c.dates, url: c.officialUrl, outcome: r === null ? "outside the 8-week window" : "verified" in r ? "VERIFIED" : `skipped: ${r.skip}`,
      verified: r && "verified" in r ? { venueName: r.verified.venueName, startTime: r.verified.startTime, dates: r.verified.dates ?? r.verified.date } : undefined,
      alreadyOnSite: dup ? `${dup.title ?? dup.name} ${dup.date ?? ""}` : null });
  }
  out.skippedByResearcher = parsed.feed.skipped;
}
fs.mkdirSync("review/evdry/out", { recursive: true }); fs.writeFileSync("review/evdry/out/dryrun.json", JSON.stringify(out, null, 2)); console.log(JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
