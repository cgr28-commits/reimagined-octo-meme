/**
 * Checks that the Christmas video is off (owner, 23 Dec 2026), and that its date window
 * (Europe/London, inclusive days) still works for a future campaign.
 * Run: npx tsx scripts/check-christmas-video-schedule.ts
 */
import { CHRISTMAS_VIDEO, CHRISTMAS_WELCOME, isChristmasVideoLive } from "../src/lib/seasonal";

const cases: [string, boolean][] = [
  ["2026-11-16T23:59:00Z", false], // 16 Nov, 23:59 London (GMT)
  ["2026-11-17T00:00:00Z", true], // first minute of 17 Nov London
  ["2026-12-25T12:00:00Z", true],
  ["2027-01-01T23:59:00Z", true], // last minute of 1 Jan London
  ["2027-01-02T00:00:00Z", false], // hidden from 2 Jan
  ["2027-06-01T12:00:00Z", false],
];

let failed = 0;
for (const [iso, expected] of cases) {
  for (const [name, config] of [["video section", CHRISTMAS_VIDEO], ["welcome pop-up", CHRISTMAS_WELCOME]] as const) {
    const got = isChristmasVideoLive(new Date(iso), { ...config, enabled: true });
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${iso}  live=${got}  expected=${expected}`);
  }
}
for (const [name, config] of [["video section", CHRISTMAS_VIDEO], ["welcome pop-up", CHRISTMAS_WELCOME]] as const) {
  // As shipped: removed from the site, even on dates inside the campaign window.
  const off = !isChristmasVideoLive(new Date("2026-12-25T12:00:00Z"), config);
  if (!off) failed++;
  console.log(`${off ? "PASS" : "FAIL"}  ${name}  is switched off`);
}
if (failed) process.exit(1);
