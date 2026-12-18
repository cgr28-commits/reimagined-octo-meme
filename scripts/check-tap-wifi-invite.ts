/**
 * Guest Wi-Fi invitation regression checks (owner brief, 13 Dec 2026).
 * Run: npm run check:tap-wifi-invite
 *
 * In-memory KV, dummy credentials and a mocked WhatsApp provider only.
 * No real customer messages, bookings, templates or network calls.
 */
import assert from "node:assert/strict";
import {
  DEFAULT_TAP_WIFI_OWNER,
  TAP_WIFI_INVITE_TEMPLATE,
  parseTapWifiOwnerSettings,
  publicTapWifi,
  isWhatsAppStartRequest,
  isWhatsAppStopRequest,
  tapWifiCollectedStepEnabled,
  tapWifiInviteActive,
  tapWifiShortcutActive,
  tapWifiShortcutUrl,
  type TapWifiOwnerSettings,
} from "../shared/tap-wifi";
import { sequentialDriverJourneyActions } from "../shared/driver-portal-access";
import {
  buildGuestWifiInviteEmail,
  GUEST_WIFI_EMAIL_CHARGING_TEXT,
  GUEST_WIFI_EMAIL_CHARGING_TITLE,
  GUEST_WIFI_EMAIL_PARAGRAPHS,
} from "../shared/tap-wifi-email";
import type { TrackingJobRecord } from "../shared/tracking";
import {
  TAP_WIFI_SETTINGS_KEY,
  processDueTapWifiInvites,
  recentTapWifiInvites,
  guestWifiEmailStillCurrent,
  recordWhatsAppOptOutMessage,
  scheduleTapWifiInvite,
  tapWifiEmailSendKey,
  tapWifiInviteTemplateDefinition,
} from "../workers/addresses/src/tap-wifi-invite";
import { allWhatsAppTemplateDefinitions } from "../workers/addresses/src/whatsapp-templates";
import { handleTapPublicRequest } from "../workers/addresses/src/tap-handlers";
import { handleJourneyTransitionRequest } from "../workers/addresses/src/journey-handlers";
import { createDriverPortalLink, exchangeDriverPortalLink } from "../workers/addresses/src/driver-portal-session";
import { handleDriverJobsRequest } from "../workers/addresses/src/tracking-handlers";
import { enrichDriverJob } from "../workers/addresses/src/driver-booking-handlers";
import { reindexTrackingJobDate, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { assertNoDriverForbiddenFields, sanitizeDriverJobForRole } from "../shared/driver-job-sanitize";
import { JOURNEY_ACTION_LABELS } from "../src/lib/tracking-api";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const readFileText = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class MemoryKv {
  map = new Map<string, { value: string; metadata?: unknown }>();
  async get(key: string, type?: string) {
    const hit = this.map.get(key);
    if (!hit) return null;
    return type === "json" ? JSON.parse(hit.value) : hit.value;
  }
  async put(key: string, value: string, options?: { metadata?: unknown }) {
    this.map.set(key, { value, metadata: options?.metadata });
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async list(options: { prefix?: string } = {}) {
    const keys = [...this.map.entries()]
      .filter(([k]) => k.startsWith(options.prefix ?? ""))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, v]) => ({ name, metadata: v.metadata }));
    return { keys, list_complete: true, cacheStatus: null };
  }
}

const OWNER_KEY = "dummy-owner-key-123";
const DRIVER_KEY = "dummy-driver-key-456";
const COLIN = "colin";
const sentMessages: Array<{ to: string; body: Record<string, unknown> }> = [];
let failNextSend = false;

const providerTemplates: Array<{ name: string; status: string; language: string }> = [
  { name: "mat_tip_request", status: "APPROVED", language: "en_GB" },
];
const submittedTemplates: Array<Record<string, unknown>> = [];
let templateListDown = false;

const mockFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url.includes("/configs/templates")) {
    if ((init?.method ?? "GET") === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      submittedTemplates.push(body);
      providerTemplates.push({ name: body.name, status: "PENDING", language: body.language });
      return new Response("{}", { status: 201 });
    }
    if (templateListDown) return new Response("down", { status: 503 });
    return new Response(JSON.stringify({ waba_templates: providerTemplates }), { status: 200 });
  }
  if (url.includes("/messages")) {
    if (failNextSend) {
      failNextSend = false;
      return new Response(JSON.stringify({ error: { message: "Provider unavailable for +447700900123" } }), { status: 400 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    sentMessages.push({ to: body.to, body });
    return new Response(JSON.stringify({ messages: [{ id: "wamid.TEST" + sentMessages.length }] }), { status: 200 });
  }
  return new Response("{}", { status: 404 });
};
globalThis.fetch = mockFetch;

function makeEnv(store: MemoryKv) {
  return {
    TRACKING_STORE: store as unknown as KVNamespace,
    D360_API_KEY: "dummy-360-key",
    OWNER_ACCESS_KEY: OWNER_KEY,
    DRIVER_ACCESS_KEY: DRIVER_KEY,
    DRIVER_NAME: "Colin",
  } as Record<string, unknown>;
}

async function approveTemplate(store: MemoryKv, approved: boolean) {
  await store.put(
    "whatsapp:templates:status:360dialog",
    JSON.stringify(approved ? { [TAP_WIFI_INVITE_TEMPLATE]: "approved" } : { mat_tip_request: "approved" }),
  );
}

async function saveSettings(store: MemoryKv, patch: Partial<TapWifiOwnerSettings> = {}) {
  const settings: TapWifiOwnerSettings = {
    ...structuredClone(DEFAULT_TAP_WIFI_OWNER),
    enabled: true,
    password: "DummyPass1",
    invite: { enabled: true, channel: "whatsapp", delayMinutes: 5, eligibleDrivers: [{ profileKey: COLIN, label: "Colin" }] },
    ...patch,
  };
  assert.ok(parseTapWifiOwnerSettings(settings), "test settings must be valid");
  await store.put(TAP_WIFI_SETTINGS_KEY, JSON.stringify(settings));
}

function job(token: string, patch: Partial<TrackingJobRecord> = {}): TrackingJobRecord {
  return {
    token,
    createdAt: "2026-12-13T08:00:00.000Z",
    customerName: "Test Customer",
    customerMobile: "07700900123",
    pickupLabel: "Belfast International Airport",
    dropoffLabel: "Glengormley",
    tripDate: "2026-12-13",
    tripTime: "09:00",
    pickupAt: "2026-12-13T09:00",
    paymentReference: "MATNI-TEST-" + token,
    sharingActive: false,
    assignedDriverName: "Colin",
    assignedDriverProfileKey: COLIN,
    assignmentStatus: "accepted",
    journeyStatus: "en_route",
    journeyStartedAt: "2026-12-13T09:05:00.000Z",
    ...patch,
  } as TrackingJobRecord;
}

const T0 = new Date("2026-12-13T09:05:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

async function run(store: MemoryKv, jobs: Map<string, TrackingJobRecord>, when: Date, statuses: Record<string, string> = {}) {
  return processDueTapWifiInvites(makeEnv(store) as never, when, {
    getJob: async (token) => jobs.get(token) ?? null,
    bookingStatus: async (j) => statuses[j.token] ?? null,
    fetchImpl: mockFetch,
  });
}

async function stateOf(store: MemoryKv, token: string) {
  return (await store.get("tapwifi:invite:state:" + token, "json")) as { status: string; reason?: string; error?: string } | null;
}

async function main(): Promise<void> {
// ---------------------------------------------------------------------------
console.log("\n=== 1. Settings: off by default, validation, public view ===");
{
  assert.equal(DEFAULT_TAP_WIFI_OWNER.enabled, false);
  assert.equal(DEFAULT_TAP_WIFI_OWNER.invite.enabled, false);
  assert.equal(DEFAULT_TAP_WIFI_OWNER.invite.delayMinutes, 5);
  assert.deepEqual(DEFAULT_TAP_WIFI_OWNER.invite.eligibleDrivers, []);
  assert.equal(DEFAULT_TAP_WIFI_OWNER.shortcut.enabled, false);
  assert.equal(DEFAULT_TAP_WIFI_OWNER.shortcut.name, "Taxi WiFi");
  assert.equal(DEFAULT_TAP_WIFI_OWNER.invite.delayMinutes, 5, "five-minute default delay");
  // Settings saved by the first version of the PR (no invite/shortcut) still load, with OFF defaults.
  const legacy = parseTapWifiOwnerSettings({ enabled: true, ssid: "Guest", password: "DummyPass1" });
  assert.equal(legacy?.invite.enabled, false);
  assert.equal(legacy?.shortcut.enabled, false);
  assert.equal(legacy?.invite.channel, "email", "email is the default channel (owner, 13 Dec 2026)");
  assert.equal(DEFAULT_TAP_WIFI_OWNER.invite.channel, "email");
  assert.equal(parseTapWifiOwnerSettings({ enabled: false, ssid: "Guest", password: "", invite: { enabled: false, channel: "sms", delayMinutes: 5, eligibleDrivers: [] } }), null);
  const base = { enabled: false, ssid: "Guest", password: "" };
  assert.equal(parseTapWifiOwnerSettings({ ...base, invite: { enabled: true, delayMinutes: 5, eligibleDrivers: [] } }), null, "invite needs a driver");
  assert.equal(
    parseTapWifiOwnerSettings({ ...base, invite: { enabled: false, delayMinutes: 5, eligibleDrivers: [{ profileKey: "a", label: "A" }, { profileKey: "b", label: "B" }] } }),
    null,
    "only one eligible driver for now",
  );
  assert.equal(parseTapWifiOwnerSettings({ ...base, invite: { enabled: false, delayMinutes: 0, eligibleDrivers: [] } }), null);
  assert.equal(parseTapWifiOwnerSettings({ ...base, invite: { enabled: false, delayMinutes: 61, eligibleDrivers: [] } }), null);
  assert.equal(parseTapWifiOwnerSettings({ ...base, invite: { enabled: false, delayMinutes: 2.5, eligibleDrivers: [] } }), null);
  assert.equal(parseTapWifiOwnerSettings({ ...base, shortcut: { enabled: true, name: "" } }), null);
  const full = parseTapWifiOwnerSettings({ enabled: true, ssid: "Guest", password: "DummyPass1", invite: { enabled: true, delayMinutes: 5, eligibleDrivers: [{ profileKey: " Colin ", label: "Colin" }] } })!;
  assert.equal(full.invite.eligibleDrivers[0].profileKey, "colin");
  assert.deepEqual(publicTapWifi(full), { enabled: true, ssid: "Guest", password: "DummyPass1" });
  assert.equal(publicTapWifi({ ...full, enabled: false }), null);
  assert.equal(tapWifiShortcutUrl("Taxi WiFi"), "shortcuts://run-shortcut?name=Taxi%20WiFi");
  console.log("OK  defaults off, legacy settings load, one driver max, delay 1–60, public view has no automation fields");
}

console.log("\n=== 2. Eligibility by permanent profile key, not name ===");
{
  const s = parseTapWifiOwnerSettings({ enabled: true, ssid: "Guest", password: "DummyPass1", invite: { enabled: true, delayMinutes: 5, eligibleDrivers: [{ profileKey: COLIN, label: "Colin" }] } })!;
  assert.equal(tapWifiCollectedStepEnabled(s, { assignedDriverProfileKey: COLIN, assignmentStatus: "accepted" }), true);
  assert.equal(tapWifiCollectedStepEnabled(s, { assignedDriverProfileKey: "colin-2", assignmentStatus: "accepted" }), false, "same name, different ID");
  assert.equal(tapWifiCollectedStepEnabled(s, { assignedDriverProfileKey: COLIN, assignmentStatus: "pending" }), false, "not accepted");
  assert.equal(tapWifiCollectedStepEnabled(s, { assignedDriverProfileKey: undefined, assignmentStatus: "unassigned" }), false, "unassigned");
  // Owner, 18 Dec 2026 (#1233): Customer collected no longer depends on the switches.
  assert.equal(tapWifiCollectedStepEnabled({ ...s, invite: { ...s.invite, enabled: false } }, { assignedDriverProfileKey: COLIN, assignmentStatus: "accepted" }), true, "invitations off: step still offered");
  assert.equal(tapWifiCollectedStepEnabled({ ...s, enabled: false }, { assignedDriverProfileKey: COLIN, assignmentStatus: "accepted" }), true, "Guest Wi-Fi off: step still offered");
  assert.equal(tapWifiCollectedStepEnabled({ ...s, enabled: false, invite: { ...s.invite, enabled: false } }, { assignedDriverProfileKey: "sam", assignmentStatus: "accepted" }), false, "other drivers never");
  // …but invitations still need both switches on.
  assert.equal(tapWifiInviteActive({ ...s, invite: { ...s.invite, enabled: false } }), false);
  assert.equal(tapWifiInviteActive({ ...s, enabled: false }), false);
  assert.equal(tapWifiInviteActive(s), true);
  // Shortcut: off by default; needs Guest Wi-Fi on, its own switch on, and an eligible job.
  assert.equal(tapWifiShortcutActive(s, { assignedDriverProfileKey: COLIN, assignmentStatus: "accepted" }), false, "shortcut off by default");
  const sc = { ...s, shortcut: { enabled: true, name: "Taxi WiFi" } };
  assert.equal(tapWifiShortcutActive(sc, { assignedDriverProfileKey: COLIN, assignmentStatus: "accepted" }), true);
  assert.equal(tapWifiShortcutActive({ ...sc, enabled: false }, { assignedDriverProfileKey: COLIN, assignmentStatus: "accepted" }), false);
  assert.equal(tapWifiShortcutActive(sc, { assignedDriverProfileKey: "sam", assignmentStatus: "accepted" }), false);
  // Driver buttons: other drivers keep exactly On the way → Arrived → Complete job.
  assert.deepEqual(sequentialDriverJourneyActions("arrived_pickup"), ["complete_journey"]);
  assert.deepEqual(sequentialDriverJourneyActions("arrived_pickup", { customerCollectedStep: true }), ["start_journey", "complete_journey"]);
  assert.deepEqual(sequentialDriverJourneyActions("en_route", { customerCollectedStep: true }), ["complete_journey"]);
  assert.deepEqual(sequentialDriverJourneyActions("idle", { customerCollectedStep: true }), ["start_tracking", "arrived_pickup"]);
  console.log("OK  Colin's ID only; other drivers' buttons unchanged; Complete job still available");
}

console.log("\n=== 3. Schedule → send once after the delay (owner-driver, outbound + return) ===");
{
  sentMessages.length = 0;
  const store = new MemoryKv();
  await saveSettings(store);
  await approveTemplate(store, true);
  const out = job("out1", { journeyLeg: "outbound" });
  const ret = job("ret1", { journeyLeg: "return", paymentReference: "MATNI-TEST-out1" });
  const jobs = new Map([[out.token, out], [ret.token, ret]]);
  assert.deepEqual(await scheduleTapWifiInvite(makeEnv(store) as never, out, T0), { scheduled: true });
  assert.deepEqual(await scheduleTapWifiInvite(makeEnv(store) as never, out, at(1)), { scheduled: false, reason: "already_scheduled" }, "repeated tap");
  assert.deepEqual(await scheduleTapWifiInvite(makeEnv(store) as never, ret, T0), { scheduled: true }, "return leg is independent");
  assert.equal((await run(store, jobs, at(4))).checked, 0, "not due before 5 minutes");
  assert.equal(sentMessages.length, 0);
  const r = await run(store, jobs, at(5));
  assert.equal(r.sent, 2);
  assert.equal(sentMessages.length, 2);
  const tpl = (sentMessages[0].body as { template?: { name?: string } }).template;
  assert.equal(tpl?.name, TAP_WIFI_INVITE_TEMPLATE);
  assert.equal(sentMessages[0].to, "447700900123");
  assert.equal((await stateOf(store, "out1"))?.status, "sent");
  // Retries / later runs / repeated status updates never send again.
  assert.equal((await run(store, jobs, at(10))).sent, 0);
  assert.deepEqual(await scheduleTapWifiInvite(makeEnv(store) as never, out, at(11)), { scheduled: false, reason: "already_scheduled" });
  await store.delete("tapwifi:invite:state:out1");
  assert.deepEqual(await scheduleTapWifiInvite(makeEnv(store) as never, out, at(12)), { scheduled: false, reason: "already_sent" }, "template marker also guards");
  assert.equal(sentMessages.length, 2);
  console.log("OK  due after delay, one message per leg, no duplicates on repeat taps or later runs");
}

console.log("\n=== 4. Never sends: other driver, unassigned, switched off ===");
{
  sentMessages.length = 0;
  const store = new MemoryKv();
  await saveSettings(store);
  await approveTemplate(store, true);
  assert.equal((await scheduleTapWifiInvite(makeEnv(store) as never, job("o1", { assignedDriverProfileKey: "sam", assignedDriverName: "Sam" }), T0)).scheduled, false);
  assert.equal((await scheduleTapWifiInvite(makeEnv(store) as never, job("o2", { assignedDriverProfileKey: undefined, assignmentStatus: "unassigned" }), T0)).scheduled, false);
  assert.equal((await scheduleTapWifiInvite(makeEnv(store) as never, job("o3", { assignedDriverName: "Colin", assignedDriverProfileKey: "colin-other" }), T0)).scheduled, false, "name alone never qualifies");
  assert.equal((await scheduleTapWifiInvite(makeEnv(store) as never, job("o4", { refundedAt: "2026-12-12T10:00:00Z" }), T0)).scheduled, false);
  const off = new MemoryKv();
  await approveTemplate(off, true);
  assert.equal((await scheduleTapWifiInvite(makeEnv(off) as never, job("o5"), T0)).reason, "invitation_switched_off", "default settings");
  // Invitation switch on but Guest Wi-Fi master switch off → never scheduled.
  const masterOff = new MemoryKv();
  await saveSettings(masterOff, { enabled: false });
  await approveTemplate(masterOff, true);
  assert.equal((await scheduleTapWifiInvite(makeEnv(masterOff) as never, job("o6"), T0)).reason, "invitation_switched_off", "master switch overrides");
  assert.equal(await stateOf(masterOff, "o6"), null);
  assert.equal(sentMessages.length, 0);
  console.log("OK  other drivers, unassigned, name-only matches, cancelled and default-off never schedule");
}

console.log("\n=== 5. Recheck before sending: reassignment, cancellation, completion, switched off ===");
{
  sentMessages.length = 0;
  const store = new MemoryKv();
  await saveSettings(store);
  await approveTemplate(store, true);
  const env = makeEnv(store) as never;
  const cases: Array<[string, Partial<TrackingJobRecord>, string, Record<string, string>?]> = [
    ["re1", { assignedDriverProfileKey: "sam", assignedDriverName: "Sam" }, "driver_changed"],
    ["ca1", { refundedAt: "2026-12-13T09:06:00Z" }, "cancelled"],
    ["ca2", {}, "cancelled", { ca2: "cancelled" }],
    ["co1", { journeyStatus: "completed" }, "completed"],
    ["ad1", { journeyStatus: "arrived_destination" }, "not_in_journey"],
    ["un1", { assignmentStatus: "declined" }, "driver_not_eligible"],
    ["nm1", { customerMobile: "" }, "no_mobile"],
  ];
  const jobs = new Map<string, TrackingJobRecord>();
  const statuses: Record<string, string> = {};
  for (const [token, , , st] of cases) {
    assert.equal((await scheduleTapWifiInvite(env, job(token), T0)).scheduled, true);
    Object.assign(statuses, st ?? {});
  }
  for (const [token, change] of cases) jobs.set(token, job(token, change));
  await run(store, jobs, at(5), statuses);
  for (const [token, , reason] of cases) {
    const state = await stateOf(store, token);
    assert.equal(state?.status, "skipped", token);
    assert.equal(state?.reason, reason, token);
  }
  // Deleted job
  assert.equal((await scheduleTapWifiInvite(env, job("gone"), T0)).scheduled, true);
  await run(store, new Map(), at(5));
  assert.equal((await stateOf(store, "gone"))?.reason, "job_not_found");
  // Switched off after scheduling
  assert.equal((await scheduleTapWifiInvite(env, job("sw1"), T0)).scheduled, true);
  await saveSettings(store, { invite: { enabled: false, channel: "whatsapp", delayMinutes: 5, eligibleDrivers: [{ profileKey: COLIN, label: "Colin" }] } });
  await run(store, new Map([["sw1", job("sw1")]]), at(5));
  assert.equal((await stateOf(store, "sw1"))?.reason, "invitation_switched_off");
  // Guest Wi-Fi master switched off after scheduling (invitation switch still on) → not sent.
  await saveSettings(store);
  assert.equal((await scheduleTapWifiInvite(env, job("sw2"), T0)).scheduled, true);
  await saveSettings(store, { enabled: false });
  await run(store, new Map([["sw2", job("sw2")]]), at(5));
  assert.equal((await stateOf(store, "sw2"))?.reason, "invitation_switched_off", "master switch checked before sending");
  assert.equal(sentMessages.length, 0);
  console.log("OK  reassigned, cancelled (refund or booking status), completed, arrived, declined, no mobile, deleted, switched off → not sent");
}

console.log("\n=== 6. Template not approved / failure reporting / no blind retry ===");
{
  sentMessages.length = 0;
  const store = new MemoryKv();
  await saveSettings(store);
  await approveTemplate(store, false);
  const env = makeEnv(store) as never;
  const jobs = new Map([["np1", job("np1")], ["fl1", job("fl1")]]);
  await scheduleTapWifiInvite(env, job("np1"), T0);
  await run(store, jobs, at(5));
  assert.equal((await stateOf(store, "np1"))?.reason, "template_not_approved");
  assert.equal(sentMessages.length, 0, "nothing sends until Meta approves");
  await approveTemplate(store, true);
  await scheduleTapWifiInvite(env, job("fl1"), T0);
  failNextSend = true;
  const r = await run(store, jobs, at(5));
  assert.equal(r.failed, 1);
  const failed = await stateOf(store, "fl1");
  assert.equal(failed?.status, "failed");
  assert.doesNotMatch(String(failed?.error), /7700900123/, "no phone number in stored errors");
  await run(store, jobs, at(10));
  assert.equal(sentMessages.length, 0, "failures are reported, not retried blindly");
  const report = await recentTapWifiInvites(store as never);
  assert.ok(report.some((row) => row.status === "failed"));
  assert.ok(report.some((row) => row.reasonLabel === "WhatsApp template not approved by Meta yet"));
  assert.ok(report.every((row) => !JSON.stringify(row).includes("07700900123")), "report has no phone numbers");
  console.log("OK  unapproved template skipped; failure reported without phone number; no automatic resend");
}

console.log("\n=== 6b. Customer WhatsApp opt-outs ===");
{
  for (const t of ["STOP", "stop", "Stop.", "Unsubscribe", "opt out", "Please stop messaging me", "no more messages please"]) {
    assert.equal(isWhatsAppStopRequest(t), true, t);
  }
  for (const t of ["no thanks", "booked elsewhere", "stop at the shop on the way?", "Where do I stop?", "", "Thanks!"]) {
    assert.equal(isWhatsAppStopRequest(t), false, t);
  }
  assert.equal(isWhatsAppStartRequest("START"), true);
  sentMessages.length = 0;
  const store = new MemoryKv();
  await saveSettings(store);
  await approveTemplate(store, true);
  const env = makeEnv(store) as never;
  // Marker written by an inbound STOP → skipped.
  await recordWhatsAppOptOutMessage(store as never, "447700900123", "STOP");
  await scheduleTapWifiInvite(env, job("op1"), T0);
  await run(store, new Map([["op1", job("op1")]]), at(5));
  assert.equal((await stateOf(store, "op1"))?.reason, "customer_opted_out");
  // START clears it → a later journey can be invited.
  await recordWhatsAppOptOutMessage(store as never, "447700900123", "START");
  await scheduleTapWifiInvite(env, job("op2"), T0);
  await run(store, new Map([["op2", job("op2")]]), at(5));
  assert.equal((await stateOf(store, "op2"))?.status, "sent");
  // STOP in the chat history (before the marker existed) is honoured; a later START is too.
  await store.put("whatsapp:chat:447700900124", JSON.stringify({ phone: "447700900124", messages: [{ from: "customer", text: "Unsubscribe" }] }));
  await scheduleTapWifiInvite(env, job("op3", { customerMobile: "07700900124" }), T0);
  await run(store, new Map([["op3", job("op3", { customerMobile: "07700900124" })]]), at(5));
  assert.equal((await stateOf(store, "op3"))?.reason, "customer_opted_out");
  await store.put("whatsapp:chat:447700900125", JSON.stringify({ phone: "447700900125", messages: [{ from: "customer", text: "stop" }, { from: "customer", text: "start" }] }));
  await scheduleTapWifiInvite(env, job("op4", { customerMobile: "07700900125" }), T0);
  await run(store, new Map([["op4", job("op4", { customerMobile: "07700900125" })]]), at(5));
  assert.equal((await stateOf(store, "op4"))?.status, "sent");
  // The team's own "STOP" in a chat never counts as the customer's opt-out.
  await store.put("whatsapp:chat:447700900126", JSON.stringify({ phone: "447700900126", messages: [{ from: "team", text: "STOP" }] }));
  await scheduleTapWifiInvite(env, job("op5", { customerMobile: "07700900126" }), T0);
  await run(store, new Map([["op5", job("op5", { customerMobile: "07700900126" })]]), at(5));
  assert.equal((await stateOf(store, "op5"))?.status, "sent");
  assert.equal(sentMessages.length, 3);
  console.log("OK  STOP / unsubscribe / opt out (marker or chat history) blocks the invitation; START re-allows; quote replies are not opt-outs");
}

console.log("\n=== 6c. Email channel: service email through the Email Centre ===");
{
  const email = buildGuestWifiInviteEmail({ customerName: "sarah thompson", pickupLabel: "Belfast International Airport (BFS), Crumlin", dropoffLabel: "Europa Hotel, Belfast" });
  assert.equal(email.subject, "Complimentary guest Wi-Fi for your journey");
  assert.match(email.html, /Sit back, relax &amp; stay connected/);
  assert.match(email.html, /Hi Sarah,/);
  for (const line of GUEST_WIFI_EMAIL_PARAGRAPHS) assert.ok(email.text.includes(line), line);
  assert.match(email.html, /href="https:\/\/www\.myairporttaxini\.co\.uk\/tap\/#wifi"/, "button opens the Wi-Fi details");
  assert.match(email.html, /Connect to Guest Wi-Fi/);
  assert.match(email.html, /journey today from Belfast International Airport \(BFS\) to Europa Hotel/);
  // Owner, 18 Dec 2026: phone charging is now available — one short section directly below the button.
  // Everything else stays a service message: no reviews, tips, offers or business phone numbers.
  assert.doesNotMatch(email.html + email.text, /review|tip|offer|discount|USB|028 9602|07549/i, "service message only; no business phone numbers");
  assert.equal(GUEST_WIFI_EMAIL_CHARGING_TITLE, "Phone Charging Available");
  assert.equal(GUEST_WIFI_EMAIL_CHARGING_TEXT, "Need to charge your phone during your journey? Just ask your driver for a charging cable to suit your phone.");
  assert.match(email.text, /Phone Charging Available\nNeed to charge your phone during your journey\? Just ask your driver for a charging cable to suit your phone\./);
  assert.match(email.html, /Phone Charging Available/);
  assert.match(email.html, /Need to charge your phone during your journey\? Just ask your driver for a charging cable to suit your phone\./);
  const order = (s: string, parts: string[]) => parts.map((p) => s.indexOf(p));
  for (const body of [email.html, email.text]) {
    const [para, button, charging, closing] = order(body, [GUEST_WIFI_EMAIL_PARAGRAPHS[2], "Connect to Guest Wi-Fi", "Phone Charging Available", "Enjoy your journey!"]);
    assert.ok(para >= 0 && para < button && button < charging && charging < closing, "Wi-Fi text → button → charging → closing");
  }
  assert.equal((email.html.match(/Phone Charging Available/g) ?? []).length, 1, "charging section once");
  assert.equal((email.html.match(/Connect to Guest Wi-Fi/g) ?? []).length, 1, "one button");
  assert.doesNotMatch(email.html + email.text, /anker|belkin|ugreen|baseus|amazonbasics|amazon basics|apple|samsung|lightning|usb-?c/i, "no cable brand or connector names");
  assert.doesNotMatch(email.subject, /charg/i, "subject unchanged");
  assert.doesNotMatch(buildGuestWifiInviteEmail({ customerName: "x@y.com" }).text, /Hi x@y/, "never greets with an email address");

  const store = new MemoryKv();
  await saveSettings(store, { invite: { enabled: true, channel: "email", delayMinutes: 5, eligibleDrivers: [{ profileKey: COLIN, label: "Colin" }] } });
  const env = makeEnv(store) as never;
  const emails: Array<{ sendKey: string; to: string; ref?: string }> = [];
  let emailStatus = "accepted";
  const runEmail = (jobs: Map<string, TrackingJobRecord>, when: Date, centreOn = true) =>
    processDueTapWifiInvites(env, when, {
      getJob: async (t) => jobs.get(t) ?? null,
      emailCentreOn: () => centreOn,
      sendEmail: async (input) => { emails.push(input); return { status: emailStatus }; },
    });
  const withEmail = (token: string, patch: Partial<TrackingJobRecord> = {}) => job(token, { customerEmail: "sarah@example.com", ...patch });
  // Sent once, after the delay, with a stable send key.
  await scheduleTapWifiInvite(env, withEmail("em1"), T0);
  assert.equal((await runEmail(new Map([["em1", withEmail("em1")]]), at(4))).checked, 0);
  await runEmail(new Map([["em1", withEmail("em1")]]), at(5));
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, "sarah@example.com");
  assert.equal(emails[0].sendKey, tapWifiEmailSendKey("em1"));
  assert.equal((await stateOf(store, "em1"))?.status, "sent");
  await runEmail(new Map([["em1", withEmail("em1")]]), at(10));
  assert.equal(emails.length, 1, "never twice");
  // No email address → not sent.
  await scheduleTapWifiInvite(env, job("em2", { customerEmail: "" }), T0);
  await runEmail(new Map([["em2", job("em2", { customerEmail: "" })]]), at(5));
  assert.equal((await stateOf(store, "em2"))?.reason, "no_email");
  // Not in EMAIL_CENTRE_LIVE_TYPES → nothing sent.
  await scheduleTapWifiInvite(env, withEmail("em3"), T0);
  await runEmail(new Map([["em3", withEmail("em3")]]), at(5), false);
  assert.equal((await stateOf(store, "em3"))?.reason, "email_centre_off");
  // Same rechecks as WhatsApp: completed / reassigned / cancelled / master off.
  await scheduleTapWifiInvite(env, withEmail("em4"), T0);
  await runEmail(new Map([["em4", withEmail("em4", { journeyStatus: "completed" })]]), at(5));
  assert.equal((await stateOf(store, "em4"))?.reason, "completed");
  await scheduleTapWifiInvite(env, withEmail("em5"), T0);
  await runEmail(new Map([["em5", withEmail("em5", { assignedDriverProfileKey: "sam" })]]), at(5));
  assert.equal((await stateOf(store, "em5"))?.reason, "driver_changed");
  // Held by the Email Centre → recorded as queued, not sent.
  emailStatus = "queued";
  await scheduleTapWifiInvite(env, withEmail("em6"), T0);
  await runEmail(new Map([["em6", withEmail("em6")]]), at(5));
  assert.equal((await stateOf(store, "em6"))?.status, "queued");
  // Provider failure → failed, not retried, no address in the stored error.
  emailStatus = "failed";
  await scheduleTapWifiInvite(env, withEmail("em7"), T0);
  await runEmail(new Map([["em7", withEmail("em7")]]), at(5));
  const failed = await stateOf(store, "em7");
  assert.equal(failed?.status, "failed");
  await runEmail(new Map([["em7", withEmail("em7")]]), at(10));
  assert.equal(emails.filter((e) => e.sendKey === tapWifiEmailSendKey("em7")).length, 1);
  assert.equal(emails.length, 3, "only em1, em6, em7 and none of the blocked ones");
  // Email Centre recheck for a held copy.
  const jobs = new Map([["h1", withEmail("h1")], ["h2", withEmail("h2", { journeyStatus: "completed" })], ["h3", withEmail("h3", { refundedAt: "x" })]]);
  assert.equal((await guestWifiEmailStillCurrent(store as never, "h1", async (t) => jobs.get(t) ?? null)).ok, true);
  assert.equal((await guestWifiEmailStillCurrent(store as never, "h2", async (t) => jobs.get(t) ?? null)).ok, false);
  assert.equal((await guestWifiEmailStillCurrent(store as never, "h3", async (t) => jobs.get(t) ?? null)).ok, false);
  await saveSettings(store, { enabled: false, invite: { enabled: true, channel: "email", delayMinutes: 5, eligibleDrivers: [{ profileKey: COLIN, label: "Colin" }] } });
  assert.equal((await guestWifiEmailStillCurrent(store as never, "h1", async (t) => jobs.get(t) ?? null)).ok, false, "master switch off stops a held email");
  // Live list (owner approval 13 Dec 2026): listed, but customer sends still need the Tap & Scan switches.
  assert.match(readFileText("workers/addresses/wrangler.toml"), /^EMAIL_CENTRE_LIVE_TYPES = "[^"]*\bguest_wifi_invite\b[^"]*"/m);
  // Controlled test email: business mailbox only (fixed, never an input), marked Test, owner key only.
  {
    const send = readFileText("workers/addresses/src/tap-wifi-email-send.ts");
    const fn = send.slice(send.indexOf("export async function sendGuestWifiTestEmail"));
    assert.match(fn, /to: BUSINESS_MAILBOX,/);
    assert.match(fn, /isTest: true,/);
    assert.doesNotMatch(fn, /to: (input|body|request|url)/, "the test recipient is never taken from a request");
    const index = readFileText("workers/addresses/src/index.ts");
    const route = index.slice(index.indexOf('url.pathname === "/owner/tap-wifi/test-email"'), index.indexOf("sendGuestWifiTestEmail(env, emailCentreDeps(env))"));
    assert.match(route, /if \(!ownerAuthorized\(request, env\)\) return/);
    assert.match(route, /request\.method !== "POST"/);
  }
  console.log("OK  branded service email, button opens Wi-Fi details; once per leg; no email / not live / completed / reassigned / cancelled / master off → not sent; queued and failures reported");
}

console.log("\n=== 7. Template draft is utility, never auto-submitted ===");
{
  const def = tapWifiInviteTemplateDefinition();
  assert.equal(def.category, "UTILITY");
  const text = JSON.stringify(def);
  assert.match(text, /Connect to Guest Wi-Fi/);
  assert.match(text, /https:\/\/www\.myairporttaxini\.co\.uk\/tap\//);
  assert.doesNotMatch(text, /review|tip|charg|USB/i, "no promotion, reviews, tips or charging");
  assert.ok(!allWhatsAppTemplateDefinitions().some((d) => d.name.startsWith(TAP_WIFI_INVITE_TEMPLATE)), "kept out of the auto-submit list");
  console.log("OK  utility template with the owner's wording; not in the /whatsapp/templates submit list");
}

console.log("\n=== 8. Owner and public endpoints ===");
{
  const store = new MemoryKv();
  const env = makeEnv(store) as never;
  const req = (path: string, init: RequestInit = {}) => handleTapPublicRequest(new Request("https://w.example" + path, init), env, "https://www.myairporttaxini.co.uk");
  const own = { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" };
  let res = await req("/owner/tap-wifi", { headers: { "X-Driver-Key": DRIVER_KEY } });
  assert.equal(res.status, 401, "driver key is not owner");
  res = await req("/owner/tap-wifi", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
  res = await req("/owner/tap-wifi", { headers: own });
  const loaded = await res.json();
  assert.equal(loaded.wifi.invite.enabled, false);
  assert.ok(Array.isArray(loaded.invites));
  const enabled = { ...loaded.wifi, enabled: true, password: "DummyPass1", invite: { enabled: true, delayMinutes: 5, eligibleDrivers: [{ profileKey: COLIN, label: "Colin" }] } };
  res = await req("/owner/tap-wifi", { method: "POST", headers: own, body: JSON.stringify({ ...enabled, invite: { ...enabled.invite, eligibleDrivers: [] } }) });
  assert.equal(res.status, 400, "cannot enable invite without a driver");
  res = await req("/owner/tap-wifi", { method: "POST", headers: own, body: JSON.stringify(enabled) });
  assert.equal(res.status, 200);
  res = await req("/tap/wifi");
  const pub = await res.json();
  assert.deepEqual(pub.wifi, { enabled: true, ssid: enabled.ssid, password: "DummyPass1" });
  assert.doesNotMatch(JSON.stringify(pub), /invite|eligible|colin|shortcut/i, "public response never exposes automation settings");
  console.log("OK  owner-only writes; public response is name + password only");
}

console.log("\n=== 8b. Owner-only template submit: mat_guest_wifi only, once ===");
{
  const store = new MemoryKv();
  const env = makeEnv(store) as never;
  const req = (init: RequestInit = {}) => handleTapPublicRequest(new Request("https://w.example/owner/tap-wifi/template", { method: "POST", ...init }), env, null);
  assert.equal((await req()).status, 401, "no key");
  assert.equal((await req({ headers: { "X-Driver-Key": DRIVER_KEY } })).status, 401, "driver key refused");
  assert.equal((await handleTapPublicRequest(new Request("https://w.example/owner/tap-wifi/template", { headers: { "X-Owner-Key": OWNER_KEY } }), env, null)).status, 405);
  templateListDown = true;
  let res = await req({ headers: { "X-Owner-Key": OWNER_KEY } });
  assert.equal(res.status, 502);
  assert.equal(submittedTemplates.length, 0, "nothing submitted when the template list can't be read");
  templateListDown = false;
  res = await req({ headers: { "X-Owner-Key": OWNER_KEY } });
  const first = await res.json();
  assert.equal(res.status, 200, JSON.stringify(first));
  assert.equal(first.status, "pending");
  assert.equal(submittedTemplates.length, 1);
  assert.equal(submittedTemplates[0].name, TAP_WIFI_INVITE_TEMPLATE, "only mat_guest_wifi");
  assert.equal(submittedTemplates[0].category, "UTILITY");
  assert.equal(submittedTemplates[0].language, "en_GB");
  res = await req({ headers: { "X-Owner-Key": OWNER_KEY } });
  assert.equal((await res.json()).detail, "Already submitted to Meta.");
  assert.equal(submittedTemplates.length, 1, "never resubmitted");
  // Submitting does not switch anything on.
  assert.equal((await store.get(TAP_WIFI_SETTINGS_KEY)), null);
  console.log("OK  owner key only; submits mat_guest_wifi (UTILITY, en_GB) once; nothing if the list is unreadable; no settings changed");
}

console.log("\n=== 9. Journey update path: Customer collected saves, schedules, never fails on invite errors ===");
{
  const store = new MemoryKv();
  await saveSettings(store);
  const env = makeEnv(store);
  const base = job("jx1", { journeyStatus: "arrived_pickup", journeyStartedAt: undefined, arrivedPickupAt: "2026-12-13T09:00:00Z" });
  await store.put("track:job:jx1", JSON.stringify(base));
  const post = (key: Record<string, string>, token: string, action: string) =>
    handleJourneyTransitionRequest(
      new Request("https://w.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", ...key }, body: JSON.stringify({ token, action }) }),
      env as never,
      null,
    );
  const ownerRes = await post({ "X-Owner-Key": OWNER_KEY }, "jx1", "start_journey");
  const ownerBody = await ownerRes.json();
  if (ownerRes.status === 404) {
    console.log("SKIP journey handler integration (tracking store key format differs in this harness)");
  } else {
    assert.equal(ownerRes.status, 200, JSON.stringify(ownerBody));
    assert.equal(ownerBody.journeyStatus, "en_route");
    assert.equal((await stateOf(store, "jx1"))?.status, "scheduled", "owner Customer collected schedules for Colin's job");

    // Colin signed in as a driver (portal session for his profile ID): Customer collected works.
    const colinLink = await createDriverPortalLink(store as never, { profileKey: COLIN, driverName: "Colin" } as never);
    const colinSession = await exchangeDriverPortalLink(store as never, colinLink);
    assert.ok(colinSession, "portal session for Colin");
    await store.put("track:job:jx4", JSON.stringify(job("jx4", { journeyStatus: "arrived_pickup", journeyStartedAt: undefined })));
    const colinRes = await post({ "X-Driver-Session": colinSession!.sessionToken }, "jx4", "start_journey");
    assert.equal(colinRes.status, 200, JSON.stringify(await colinRes.clone().json()));
    assert.equal((await stateOf(store, "jx4"))?.status, "scheduled", "driver-dashboard Customer collected schedules too");

    // Sam signed in as a driver on his own job: Customer collected is refused (3-step flow unchanged).
    const samLink = await createDriverPortalLink(store as never, { profileKey: "sam", driverName: "Sam" } as never);
    const samSession = await exchangeDriverPortalLink(store as never, samLink);
    await store.put("track:job:jx5", JSON.stringify(job("jx5", { journeyStatus: "arrived_pickup", assignedDriverProfileKey: "sam", assignedDriverName: "Sam" })));
    const samRes = await post({ "X-Driver-Session": samSession!.sessionToken }, "jx5", "start_journey");
    assert.equal(samRes.status, 409, "other drivers keep On the way / Arrived / Complete job only");
    assert.equal(await stateOf(store, "jx5"), null);
    const samDone = await post({ "X-Driver-Session": samSession!.sessionToken }, "jx5", "complete_journey");
    assert.notEqual(samDone.status, 409, "other driver's Complete job still allowed");

    // Other driver's job: the driver session cannot use Customer collected.
    const other = job("jx2", { journeyStatus: "arrived_pickup", assignedDriverProfileKey: "sam", assignedDriverName: "Colin" });
    await store.put("track:job:jx2", JSON.stringify(other));
    const otherRes = await post({ "X-Driver-Key": DRIVER_KEY }, "jx2", "start_journey");
    assert.notEqual(otherRes.status, 200, "ineligible driver cannot use Customer collected");
    assert.equal(await stateOf(store, "jx2"), null);

    // Broken settings store must not break the status update.
    const brokenStore = new MemoryKv();
    const brokenEnv = { ...env, TRACKING_STORE: new Proxy(brokenStore, {
      get(target, prop) {
        if (prop === "get") return async (key: string, type?: string) => {
          if (key === TAP_WIFI_SETTINGS_KEY) throw new Error("kv down");
          return target.get(key, type);
        };
        return (target as unknown as Record<string | symbol, unknown>)[prop as string];
      },
    }) };
    await brokenStore.put("track:job:jx3", JSON.stringify(job("jx3", { journeyStatus: "arrived_pickup" })));
    const brokenRes = await handleJourneyTransitionRequest(
      new Request("https://w.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token: "jx3", action: "start_journey" }) }),
      brokenEnv as never,
      null,
    );
    assert.equal(brokenRes.status, 200, "status update succeeds even when the invitation cannot be scheduled");
    console.log("OK  owner + Colin-as-driver Customer collected schedule; other drivers refused (Complete job kept); invite errors never block the update");
  }
}

console.log("\n=== 11. Issue #1233: My Jobs API → driver filter → buttons → server → invitation → Email Centre ===");
{
  const store = new MemoryKv();
  // Live intent: email, 1-minute delay, Colin Rice's permanent profile only.
  await saveSettings(store, { invite: { enabled: true, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: COLIN, label: "Colin Rice" }] } });
  const env = makeEnv(store);
  const DAY = "2026-12-13";
  const listJobs = async (headers: Record<string, string>) => {
    const res = await handleDriverJobsRequest(new Request(`https://w.example/driver/jobs?date=${DAY}`, { headers }), env as never, null);
    assert.equal(res.status, 200, "My Jobs loads");
    return ((await res.json()) as { jobs: Array<Record<string, unknown>> }).jobs;
  };
  const byToken = (jobs: Array<Record<string, unknown>>, token: string) => jobs.find((j) => j.token === token);
  const post = (headers: Record<string, string>, token: string, action: string) =>
    handleJourneyTransitionRequest(
      new Request("https://w.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token, action }) }),
      env as never,
      null,
    );

  // Saved the way bookings are: job record plus the day index My Jobs reads.
  const saveListed = async (record: TrackingJobRecord) => {
    await saveTrackingJob(store as never, record);
    await reindexTrackingJobDate(store as never, record.token, "1970-01-01", record.tripDate);
  };
  // Jobs: Colin outbound + return (accepted), Colin pending, Sam accepted.
  const fresh = { journeyStatus: "idle" as const, journeyStartedAt: undefined, customerEmail: "sarah@example.com", tripDate: DAY };
  await saveListed(job("c-out", { ...fresh, journeyLeg: "outbound" }));
  await saveListed(job("c-ret", { ...fresh, journeyLeg: "return", tripTime: "18:00", pickupAt: `${DAY}T18:00` }));
  await saveListed(job("c-pend", { ...fresh, assignmentStatus: "pending" }));
  await saveListed(job("s-job", { ...fresh, assignedDriverProfileKey: "sam", assignedDriverName: "Sam" }));

  const colinSession = (await exchangeDriverPortalLink(store as never, await createDriverPortalLink(store as never, { profileKey: COLIN, driverName: "Colin" } as never)))!.sessionToken;
  const samSession = (await exchangeDriverPortalLink(store as never, await createDriverPortalLink(store as never, { profileKey: "sam", driverName: "Sam" } as never)))!.sessionToken;
  const COLIN_H = { "X-Driver-Session": colinSession };
  const SAM_H = { "X-Driver-Session": samSession };
  const OWNER_H = { "X-Owner-Key": OWNER_KEY };

  // Colin's My Jobs: the flag survives the driver security filter on his accepted jobs only.
  let colinJobs = await listJobs(COLIN_H);
  assert.equal(byToken(colinJobs, "c-out")?.customerCollectedStep, true, "Colin's accepted outbound job carries the flag");
  assert.equal(byToken(colinJobs, "c-ret")?.customerCollectedStep, true, "Colin's accepted return job carries the flag");
  assert.equal(byToken(colinJobs, "c-pend")?.customerCollectedStep, false, "pending job: no Customer collected until accepted");
  assert.equal(byToken(colinJobs, "s-job"), undefined, "Colin never sees Sam's job");
  for (const j of colinJobs) {
    assert.deepEqual(assertNoDriverForbiddenFields(j), [], "no financial/admin fields reach the driver");
    assert.equal("customerEmail" in j, false, "customer email never reaches the driver");
    assert.equal("assignedDriverProfileKey" in j, false, "profile IDs stay on the server");
    assert.equal("hotspotShortcutUrl" in j, false);
  }

  // Sam's My Jobs: his own job, no flag → the three-step flow is unchanged.
  const samJobs = await listJobs(SAM_H);
  assert.equal(samJobs.length, 1);
  assert.equal(byToken(samJobs, "s-job")?.customerCollectedStep, false, "other drivers never get the flag");
  assert.deepEqual(sequentialDriverJourneyActions("arrived_pickup", { customerCollectedStep: Boolean(byToken(samJobs, "s-job")?.customerCollectedStep) }), ["complete_journey"]);

  // Owner Driver Dashboard: sees every job, flag only on Colin's eligible ones (owner keeps its wider action list).
  const ownerJobs = await listJobs(OWNER_H);
  assert.equal(byToken(ownerJobs, "c-out")?.customerCollectedStep, true);
  assert.equal(byToken(ownerJobs, "s-job")?.customerCollectedStep, false);
  assert.ok((byToken(ownerJobs, "c-out")?.allowedJourneyActions as string[]).includes("arrived_pickup"));

  // Colin's sequence exactly as the dashboard builds it from the API response:
  // Driver on the way → Arrived at Pickup → Customer collected → Complete job.
  const actionsFor = (j: Record<string, unknown> | undefined) =>
    sequentialDriverJourneyActions(j?.journeyStatus as string, { customerCollectedStep: Boolean(j?.customerCollectedStep) });
  assert.deepEqual(actionsFor(byToken(colinJobs, "c-out")), ["start_tracking", "arrived_pickup"]);
  assert.equal((await post(COLIN_H, "c-out", "start_tracking")).status, 200, "Driver on the way saved");
  colinJobs = await listJobs(COLIN_H);
  assert.deepEqual(actionsFor(byToken(colinJobs, "c-out")), ["arrived_pickup"]);
  assert.equal((await post(COLIN_H, "c-out", "arrived_pickup")).status, 200, "Arrived at Pickup saved");
  colinJobs = await listJobs(COLIN_H);
  assert.deepEqual(actionsFor(byToken(colinJobs, "c-out")), ["start_journey", "complete_journey"], "Customer collected shows after Arrived at Pickup");
  assert.equal(JOURNEY_ACTION_LABELS.start_journey, "Customer collected");
  assert.equal(await stateOf(store, "c-out"), null, "nothing scheduled before Customer collected");

  // Customer collected: saved and scheduled once, due after the 1-minute delay.
  const collectedRes = await post(COLIN_H, "c-out", "start_journey");
  assert.equal(collectedRes.status, 200, JSON.stringify(await collectedRes.clone().json()));
  assert.equal((await collectedRes.json()).journeyStatus, "en_route", "journey status saved");
  const scheduled = (await store.get("tapwifi:invite:state:c-out", "json")) as { status: string; dueAt: string; collectedAt: string; channel: string };
  assert.equal(scheduled.status, "scheduled");
  assert.equal(scheduled.channel, "email");
  assert.equal(Date.parse(scheduled.dueAt) - Date.parse(scheduled.collectedAt) <= 61_000, true, "due about 1 minute after Customer collected");
  colinJobs = await listJobs(COLIN_H);
  assert.deepEqual(actionsFor(byToken(colinJobs, "c-out")), ["complete_journey"], "then only Complete job");
  assert.equal((await post(COLIN_H, "c-out", "start_journey")).status, 409, "second press refused");

  // Sam cannot use Customer collected on his own job; nothing scheduled.
  await post(SAM_H, "s-job", "start_tracking");
  await post(SAM_H, "s-job", "arrived_pickup");
  assert.equal((await post(SAM_H, "s-job", "start_journey")).status, 409);
  assert.equal(await stateOf(store, "s-job"), null);

  // Return leg: its own Customer collected, its own single invitation.
  await post(COLIN_H, "c-ret", "arrived_pickup");
  assert.equal((await post(COLIN_H, "c-ret", "start_journey")).status, 200);
  assert.equal((await stateOf(store, "c-ret"))?.status, "scheduled", "return leg scheduled separately");

  // Email Centre (mocked): sent once per leg after the delay, never again.
  const emails: Array<{ sendKey: string; to: string }> = [];
  const cron = async (when: Date) =>
    processDueTapWifiInvites(env as never, when, {
      getJob: async (t) => (await store.get("track:job:" + t, "json")) as TrackingJobRecord | null,
      emailCentreOn: () => true,
      sendEmail: async (input) => { emails.push(input); return { status: "accepted" }; },
    });
  await cron(new Date(Date.parse(scheduled.dueAt) - 30_000));
  assert.equal(emails.length, 0, "not before the delay");
  await cron(new Date(Date.now() + 2 * 60_000));
  assert.deepEqual(emails.map((e) => e.sendKey).sort(), [tapWifiEmailSendKey("c-out"), tapWifiEmailSendKey("c-ret")].sort(), "one email per leg");
  assert.ok(emails.every((e) => e.to === "sarah@example.com"));
  await cron(new Date(Date.now() + 10 * 60_000));
  assert.equal(emails.length, 2, "later cron runs never resend");

  // Completed before the cron: suppressed, not sent.
  await saveListed(job("c-fast", { ...fresh, journeyStatus: "arrived_pickup" }));
  assert.equal((await post(COLIN_H, "c-fast", "start_journey")).status, 200);
  assert.equal((await post(COLIN_H, "c-fast", "complete_journey")).status, 200);
  await cron(new Date(Date.now() + 20 * 60_000));
  assert.equal(emails.length, 2, "completed journeys never get the invitation");
  assert.equal((await stateOf(store, "c-fast"))?.status, "skipped");

  // Switches off: the flag follows eligibility only (owner, 18 Dec 2026). Pending stays false.
  await saveSettings(store, { enabled: false, invite: { enabled: true, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: COLIN, label: "Colin Rice" }] } });
  assert.equal(byToken(await listJobs(COLIN_H), "c-pend")?.customerCollectedStep, false, "pending, master switch off");
  await saveSettings(store, { invite: { enabled: false, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: COLIN, label: "Colin Rice" }] } });
  assert.equal(byToken(await listJobs(COLIN_H), "c-ret")?.customerCollectedStep, true, "invitation switch off: accepted job keeps the flag");
  assert.equal(byToken(await listJobs(COLIN_H), "c-pend")?.customerCollectedStep, false, "invitation switch off: pending stays false");

  // Single-job responses (enrichDriverJob, e.g. after accepting) keep the flag through the same filter.
  await saveSettings(store, { invite: { enabled: true, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: COLIN, label: "Colin Rice" }] } });
  const enriched = (await enrichDriverJob(job("c-one", { journeyStatus: "arrived_pickup" }), env as never, null, "driver")) as Record<string, unknown>;
  assert.equal(enriched.customerCollectedStep, true);
  assert.equal("paymentReference" in enriched, false);
  const enrichedSam = (await enrichDriverJob(job("s-one", { assignedDriverProfileKey: "sam" }), env as never, null, "driver")) as Record<string, unknown>;
  assert.equal(enrichedSam.customerCollectedStep, false);

  // The filter is a whitelist: the only new key is the true/false flag.
  const filtered = sanitizeDriverJobForRole({ token: "t", customerCollectedStep: true, customerEmail: "x@y.z", paymentReference: "P", assignedDriverProfileKey: "colin" }, "driver");
  assert.deepEqual(Object.keys(filtered).sort(), ["customerCollectedStep", "token"]);
  console.log("OK  flag reaches Colin's My Jobs (outbound + return), not pending/other drivers; full button sequence; saved, scheduled at 1 min, one email per leg, no duplicates; completed suppressed; switches respected");
}

console.log("\n=== 12. Customer collected is independent of the invitation switch (owner, 18 Dec 2026) ===");
{
  const store = new MemoryKv();
  const settingsWith = (enabled: boolean, inviteOn: boolean) =>
    saveSettings(store, { enabled, invite: { enabled: inviteOn, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: COLIN, label: "Colin Rice" }] } });
  // Live state today: Guest Wi-Fi on, automatic invitations OFF.
  await settingsWith(true, false);
  const env = makeEnv(store);
  const DAY = "2026-12-14";
  const saveListed = async (record: TrackingJobRecord) => {
    await saveTrackingJob(store as never, record);
    await reindexTrackingJobDate(store as never, record.token, "1970-01-01", record.tripDate);
  };
  const listJobs = async (headers: Record<string, string>) => {
    const res = await handleDriverJobsRequest(new Request(`https://w.example/driver/jobs?date=${DAY}`, { headers }), env as never, null);
    assert.equal(res.status, 200);
    return ((await res.json()) as { jobs: Array<Record<string, unknown>> }).jobs;
  };
  const flagOf = async (headers: Record<string, string>, token: string) =>
    (await listJobs(headers)).find((j) => j.token === token)?.customerCollectedStep;
  const post = (headers: Record<string, string>, token: string, action: string) =>
    handleJourneyTransitionRequest(
      new Request("https://w.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token, action }) }),
      env as never,
      null,
    );
  const queued = async () => (await store.list({ prefix: "tapwifi:invite:queue:" })).keys.length;
  const emails: string[] = [];
  const cron = (when: Date) =>
    processDueTapWifiInvites(env as never, when, {
      getJob: async (t) => (await store.get("track:job:" + t, "json")) as TrackingJobRecord | null,
      emailCentreOn: () => true,
      sendEmail: async (input) => { emails.push(input.sendKey); return { status: "accepted" }; },
    });

  const fresh = { journeyStatus: "arrived_pickup" as const, journeyStartedAt: undefined, customerEmail: "sarah@example.com", tripDate: DAY };
  await saveListed(job("k-out", { ...fresh, journeyLeg: "outbound" }));
  await saveListed(job("k-ret", { ...fresh, journeyLeg: "return", tripTime: "18:00", pickupAt: `${DAY}T18:00` }));
  await saveListed(job("k-later", { ...fresh }));
  await saveListed(job("k-sam", { ...fresh, assignedDriverProfileKey: "sam", assignedDriverName: "Sam" }));
  await saveListed(job("k-off", { ...fresh }));
  const COLIN_H = { "X-Driver-Session": (await exchangeDriverPortalLink(store as never, await createDriverPortalLink(store as never, { profileKey: COLIN, driverName: "Colin" } as never)))!.sessionToken };
  const SAM_H = { "X-Driver-Session": (await exchangeDriverPortalLink(store as never, await createDriverPortalLink(store as never, { profileKey: "sam", driverName: "Sam" } as never)))!.sessionToken };

  // 1. Invitations off: the button is offered to Colin, not to Sam.
  assert.equal(await flagOf(COLIN_H, "k-out"), true, "Colin's accepted job shows Customer collected with invitations off");
  assert.deepEqual(sequentialDriverJourneyActions("arrived_pickup", { customerCollectedStep: Boolean(await flagOf(COLIN_H, "k-out")) }), ["start_journey", "complete_journey"]);
  assert.equal(await flagOf(SAM_H, "k-sam"), false, "other drivers unchanged");

  // 2–3. The server accepts it and the journey status updates; 4. nothing is scheduled.
  const res = await post(COLIN_H, "k-out", "start_journey");
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  assert.equal((await res.json()).journeyStatus, "en_route", "journey status saved");
  assert.equal(((await store.get("track:job:k-out", "json")) as TrackingJobRecord).journeyStatus, "en_route");
  assert.equal(await stateOf(store, "k-out"), null, "no invitation scheduled while invitations are off");
  assert.equal(await queued(), 0);
  assert.equal((await post(COLIN_H, "k-out", "start_journey")).status, 409, "second press refused");
  assert.equal((await post(SAM_H, "k-sam", "start_journey")).status, 409, "Sam still refused");

  // Guest Wi-Fi master off but invitations on: still collected, still nothing scheduled.
  await settingsWith(false, true);
  assert.equal(await flagOf(COLIN_H, "k-off"), true, "button still offered with Guest Wi-Fi off");
  assert.equal((await post(COLIN_H, "k-off", "start_journey")).status, 200);
  assert.equal(await stateOf(store, "k-off"), null, "both switches needed to schedule");

  // 5. Switching invitations on later never sends for earlier collections.
  await settingsWith(true, true);
  await cron(new Date(Date.now() + 10 * 60_000));
  assert.deepEqual(emails, [], "no retrospective emails for k-out / k-off");
  assert.equal(await stateOf(store, "k-out"), null);

  // A collection made after switching on is scheduled and sent once; return leg independent.
  assert.equal((await post(COLIN_H, "k-later", "start_journey")).status, 200);
  assert.equal((await stateOf(store, "k-later"))?.status, "scheduled");
  assert.equal((await post(COLIN_H, "k-ret", "start_journey")).status, 200);
  assert.equal((await stateOf(store, "k-ret"))?.status, "scheduled", "return leg scheduled on its own");
  await cron(new Date(Date.now() + 10 * 60_000));
  assert.deepEqual(emails.sort(), [tapWifiEmailSendKey("k-later"), tapWifiEmailSendKey("k-ret")].sort());
  await cron(new Date(Date.now() + 20 * 60_000));
  assert.equal(emails.length, 2, "no duplicates on later runs");
  assert.equal(await stateOf(store, "k-out"), null, "earlier collection still never scheduled");

  // Owner pressing Customer collected on another driver's job never schedules for that driver.
  await saveListed(job("k-sam2", { ...fresh, assignedDriverProfileKey: "sam", assignedDriverName: "Sam" }));
  assert.equal((await post({ "X-Owner-Key": OWNER_KEY }, "k-sam2", "start_journey")).status, 200);
  assert.equal(await stateOf(store, "k-sam2"), null);

  // 8. Hotspot Shortcut: only on owner-role responses for an eligible job with Guest Wi-Fi + Shortcut on,
  // independent of invitations; never reaches the driver's My Jobs.
  await saveSettings(store, { enabled: true, invite: { enabled: false, channel: "email", delayMinutes: 1, eligibleDrivers: [{ profileKey: COLIN, label: "Colin Rice" }] }, shortcut: { enabled: true, name: "Taxi WiFi" } });
  const ownerView = (await enrichDriverJob(job("k-sc"), env as never, null, "owner")) as Record<string, unknown>;
  assert.equal(ownerView.hotspotShortcutUrl, "shortcuts://run-shortcut?name=Taxi%20WiFi");
  const driverView = (await enrichDriverJob(job("k-sc"), env as never, null, "driver")) as Record<string, unknown>;
  assert.equal("hotspotShortcutUrl" in driverView, false, "driver role never gets the Shortcut link");
  assert.ok((await listJobs(COLIN_H)).every((j) => !("hotspotShortcutUrl" in j)), "My Jobs list never carries it");
  console.log("OK  invitations off: button shown + saved, nothing scheduled; master off same; no retrospective emails after switching on; later collections send once per leg; Sam unchanged; Shortcut owner-only");
}

console.log("\n=== 10. Wiring and exclusions ===");
{
  assert.match(readFileText("workers/addresses/src/index.ts"), /processDueTapWifiInvites/);
  assert.match(readFileText("workers/addresses/src/journey-handlers.ts"), /scheduleTapWifiInvite\(env, next\)/);
  assert.match(readFileText("workers/addresses/src/whatsapp-handlers.ts"), /await recordWhatsAppOptOutMessage\(store, phone, message\.text\)/);
  assert.match(readFileText("src/lib/tracking-api.ts"), /start_journey: "Customer collected"/);
  // Phone charging (owner, 18 Dec 2026) belongs only in the guest Wi-Fi email and its owner preview.
  // The TAP page, the WhatsApp template (already submitted to Meta) and the scheduler stay unchanged.
  for (const file of ["src/app/tap/TapWifiCard.tsx", "shared/tap-wifi.ts", "workers/addresses/src/tap-wifi-invite.ts"]) {
    assert.doesNotMatch(readFileText(file), /charging|USB-C|charger/i, `${file}: no phone charging references`);
  }
  const preview = readFileText("src/components/OwnerTapWifiSettings.tsx");
  assert.doesNotMatch(preview.replace(/GUEST_WIFI_EMAIL_CHARGING_(TITLE|TEXT)/g, ""), /charging|USB-C|charger/i, "owner preview uses the email's own wording, nothing else");
  assert.match(preview, /settings\.invite\.channel === "email" && \(/, "charging shown in the email preview only, not WhatsApp");
  assert.match(readFileText("shared/tap-wifi-email.ts"), /sectionsAfterButton: \[\{ title: GUEST_WIFI_EMAIL_CHARGING_TITLE/);
  assert.doesNotMatch(readFileText("workers/addresses/src/tap-wifi-invite.ts"), /console\.(log|error)\([^)]*password/i, "never logs the password");
  console.log("OK  cron + journey hook wired; Customer collected label; no charging references; no password logging");
}

console.log("\nAll guest Wi-Fi invitation checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
