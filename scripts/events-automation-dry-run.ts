/**
 * Events automation DRY RUN (owner request, 19 Dec 2026). Writes nothing anywhere.
 *
 * Does exactly what the Worker's weekly update would do, without saving:
 *   1. reads the latest feed from the events-feed branch (the Monday research task's output),
 *   2. re-checks each event against its official page with the Worker's own verifyOne(),
 *   3. builds the Worker's change plan against the CURRENT live events (read with a GET only),
 * and prints what would be published, updated, hidden or left for the owner to review.
 *
 * Usage: OWNER_KEY=… API_BASE=https://…workers.dev npx tsx scripts/events-automation-dry-run.ts
 * Prints event titles, venues and dates only (public information); never private notes.
 */
import { DEFAULT_EVENTS_FEED_URL, EVENTS_AUTOMATION_DEFAULTS, buildChangePlan, dedupeCandidates, parseEventsFeed, type VerifiedEvent } from "../shared/events-automation";
import { verifyOne } from "../workers/addresses/src/events-automation";

async function main() {
const ownerKey = process.env.OWNER_KEY ?? "";
const api = (process.env.API_BASE ?? "https://reimagined-octo-meme.cgr28.workers.dev").replace(/\/$/, "");
if (!ownerKey) throw new Error("OWNER_KEY is required (read-only GET of the live events)");
const now = new Date();
const horizonDays = Number(process.env.HORIZON_DAYS) || EVENTS_AUTOMATION_DEFAULTS.horizonDays;

const feedRes = await fetch(`${DEFAULT_EVENTS_FEED_URL}?t=${Math.floor(now.getTime() / 60000)}`, { headers: { accept: "application/json" } });
if (!feedRes.ok) throw new Error(`feed could not be read (${feedRes.status})`);
const parsed = parseEventsFeed(await feedRes.json(), now);
if (!parsed.ok) throw new Error(`feed rejected: ${parsed.error}`);
const candidates = dedupeCandidates(parsed.feed.events);

const eventsRes = await fetch(`${api}/owner/belfast-events`, { method: "GET", headers: { "X-Owner-Key": ownerKey } });
if (!eventsRes.ok) throw new Error(`live events could not be read (${eventsRes.status})`);
const live = ((await eventsRes.json()) as { events: Parameters<typeof buildChangePlan>[0] }).events;

const verified: VerifiedEvent[] = [];
const notChecked: string[] = [];
for (const c of candidates) {
  const r = await verifyOne({}, c, now, horizonDays);
  if (!r) continue; // outside the window
  if ("verified" in r) verified.push(r.verified);
  else notChecked.push(`${c.title} (${c.dates[0] ?? c.runStart ?? ""}): ${r.skip}`);
}
const plan = buildChangePlan(live, verified, { now, runId: parsed.feed.runId, horizonDays });

const line = (s: string) => console.log(s);
line(`# Events automation dry run (${now.toISOString().slice(0, 16)}Z). Nothing was saved.`);
line(`Feed: ${parsed.feed.runId} (generated ${parsed.feed.generatedAt.slice(0, 10)}), ${candidates.length} events, ${parsed.rejected} incomplete entries ignored. Window: ${horizonDays} days.`);
line(`Live events now: ${live.length} (manual and automatic).\n`);
const by = (k: string) => plan.filter((p) => p.kind === k);
const creates = by("create") as Extract<(typeof plan)[number], { kind: "create" }>[];
line(`## Would PUBLISH (${creates.length})`);
for (const c of creates) line(`- ${c.record.date} · ${c.city} · ${c.record.title} · ${c.record.venueName ?? ""}`);
const updates = by("update") as Extract<(typeof plan)[number], { kind: "update" }>[];
line(`\n## Would UPDATE (${updates.length}): automatic events only`);
for (const u of updates) line(`- ${u.city} · ${u.title}: ${u.changed.join(", ")}`);
const hides = by("hide-cancelled") as Extract<(typeof plan)[number], { kind: "hide-cancelled" }>[];
line(`\n## Would HIDE as cancelled (${hides.length}): record kept, links keep working`);
for (const h of hides) line(`- ${h.city} · ${h.title}`);
const reviews = by("owner-review") as Extract<(typeof plan)[number], { kind: "owner-review" }>[];
line(`\n## Left for Colin to review, not changed (${reviews.length}): events he entered or edited`);
for (const r of reviews) line(`- ${r.city} · ${r.title}`);
line(`\n## Not published: could not be confirmed on an official page (${notChecked.length})`);
for (const n of notChecked) line(`- ${n}`);
line(`\nUnchanged: ${plan.filter((p) => p.kind === "unchanged").length}. Fares, pickup points and high-demand percentages are never touched.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
