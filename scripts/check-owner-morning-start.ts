/**
 * Owner's morning start time (Owner Dashboard → Availability, 11 Dec 2026): the hour
 * short-notice approvals start again each morning, used by every overnight rule.
 * Run: npx tsx scripts/check-owner-morning-start.ts
 */
import assert from "node:assert/strict";
import {
  normalizeOwnerMorningStartTime,
  ownerMorningStartChoices,
  ownerMorningStartMinutes,
  parseOwnerMorningStart,
  setOwnerMorningStart,
} from "../shared/owner-morning-start";
import { earliestOvernightPickup, isOwnerQuietTime, nextOwnerAwakeAt } from "../shared/owner-quiet-hours";
import { isOvernight, nextApprovalClockStart } from "../shared/approval-policy";
import { earliestWhatsAppPickup } from "../shared/whatsapp-earliest-pickup";

let passed = 0;
const check = (name: string, fn: () => void) => {
  try {
    fn();
  } finally {
    setOwnerMorningStart(undefined); // back to 07:00 between checks
  }
  passed++;
  console.log(`ok - ${name}`);
};
const at = (iso: string) => new Date(iso); // December: UK time = UTC
const lateChat = at("2026-12-04T01:08:00Z");

check("Default is 07:00 — nothing changes until the owner saves a new time", () => {
  assert.equal(ownerMorningStartMinutes(), 7 * 60);
  assert.equal(normalizeOwnerMorningStartTime(undefined), "07:00");
  assert.equal(earliestWhatsAppPickup(lateChat, 1, 12).tripTime, "07:30");
  assert.deepEqual(earliestOvernightPickup(lateChat), { time: "07:30", tomorrow: false });
  assert.equal(isOvernight(at("2026-12-04T06:59:00Z")), true);
  assert.equal(isOvernight(at("2026-12-04T07:00:00Z")), false);
});

check("06:00 start: earliest overnight-booked pickup becomes 06:30 everywhere", () => {
  setOwnerMorningStart("06:00");
  assert.equal(earliestWhatsAppPickup(lateChat, 1, 12).tripTime, "06:30");
  assert.deepEqual(earliestOvernightPickup(lateChat), { time: "06:30", tomorrow: false });
  assert.equal(isOvernight(at("2026-12-04T06:00:00Z")), false);
  assert.equal(isOwnerQuietTime(at("2026-12-04T06:10:00Z")), false);
  assert.equal(nextApprovalClockStart(lateChat).toISOString(), "2026-12-04T06:00:00.000Z");
  assert.equal(nextOwnerAwakeAt(lateChat).toISOString(), "2026-12-04T06:00:00.000Z");
});

check("08:15 start (quarter hours work): earliest becomes 08:45", () => {
  setOwnerMorningStart("08:15");
  assert.equal(earliestWhatsAppPickup(lateChat, 1, 12).tripTime, "08:45");
  assert.equal(isOvernight(at("2026-12-04T08:14:00Z")), true);
  assert.equal(isOvernight(at("2026-12-04T08:15:00Z")), false);
});

check("Summer time: the start is UK local time (06:00 BST = 05:00 UTC)", () => {
  setOwnerMorningStart("06:00");
  const night = at("2027-07-10T00:30:00Z"); // 01:30 BST
  assert.equal(nextApprovalClockStart(night).toISOString(), "2027-07-10T05:00:00.000Z");
});

check("Night start (23:00) and evening quiet start (22:00) are unchanged", () => {
  setOwnerMorningStart("06:00");
  assert.equal(isOvernight(at("2026-12-04T22:59:00Z")), false);
  assert.equal(isOvernight(at("2026-12-04T23:00:00Z")), true);
  assert.equal(isOwnerQuietTime(at("2026-12-04T21:59:00Z")), false);
  assert.equal(isOwnerQuietTime(at("2026-12-04T22:00:00Z")), true);
});

check("Only 04:00–11:00 in 15-minute steps is accepted; anything else keeps 07:00", () => {
  assert.equal(parseOwnerMorningStart("04:00"), 240);
  assert.equal(parseOwnerMorningStart("11:00"), 660);
  for (const bad of ["03:45", "11:15", "06:10", "6", "", null, "25:00", "abc"]) {
    assert.equal(parseOwnerMorningStart(bad), null, String(bad));
  }
  setOwnerMorningStart("23:00");
  assert.equal(ownerMorningStartMinutes(), 7 * 60);
  const choices = ownerMorningStartChoices();
  assert.equal(choices[0], "04:00");
  assert.equal(choices.at(-1), "11:00");
  assert.equal(choices.length, 29);
  assert.ok(choices.includes("07:00"));
});

console.log(`\n${passed} morning start checks passed`);
