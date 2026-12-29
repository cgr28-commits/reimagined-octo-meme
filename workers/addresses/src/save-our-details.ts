/**
 * "Save our details" WhatsApp message (owner, 20 Dec 2026). Off by default.
 *
 * - Kept apart from the booking and payment code (the checkout file is protected): the 5-minute cron
 *   finds newly confirmed bookings in the paid-booking "created" day index, only while the switch is
 *   on and only for bookings confirmed after it was switched on.
 * - Sent by the same cron, at the earliest 2 minutes after confirmation, and only while
 *   WhatsApp's 24-hour customer service window is open (the customer messaged us in the last
 *   24 hours, from the chat log). Otherwise it waits for the customer's next message, and lapses
 *   the day after their journey. No template is used, so no Meta template approval is needed.
 * - Once per customer: a permanent marker per WhatsApp number, set before sending. Return journeys
 *   and later bookings never send it again. Never at the quotation stage (nothing here runs on quotes).
 * - Rechecked before sending: switch on, not sent before, customer not opted out, booking not
 *   cancelled or refunded.
 * - Two messages: the brand banner with the wording, then the native contact card. If WhatsApp
 *   refuses the card, a "Save contact" button message opens the TAP contact card instead.
 */
import { postWhatsAppMessage, resolveWhatsAppProvider, type WhatsAppCloudEnv } from "../shared/whatsapp-cloud";
import {
  DEFAULT_SAVE_OUR_DETAILS_SETTINGS,
  SAVE_OUR_DETAILS_DELAY_MS,
  buildSaveOurDetailsButtonMessage,
  buildSaveOurDetailsIntroMessage,
  maskPhone,
  parseSaveOurDetailsSettings,
  saveOurDetailsIntro,
  type SaveOurDetailsSettings,
} from "../shared/save-our-details";
import { buildSaveOurDetailsContactsMessage, businessContactFacts } from "../shared/save-our-details-contact";
import { appendWhatsAppChat, getWhatsAppChat } from "./whatsapp-chat-log";
import { WHATSAPP_BRAND_HEADER_URL, whatsAppRecipient } from "./whatsapp-templates";
import { whatsAppCustomerOptedOut } from "./tap-wifi-invite";
import { getPaidBookingRecord } from "./paid-booking-store";
import { paidBookingCreatedDayIndexKey } from "../shared/paid-booking-record";
import { isOwnerOperationalTestBooking } from "../shared/upcoming-jobs";
import { whatsAppAutomaticMessagesHeld } from "./whatsapp-centre-store";

export type SaveOurDetailsEnv = WhatsAppCloudEnv & {
  TRACKING_STORE?: KVNamespace;
  /** Worker secret: the owner's own verified mobile (kept out of the repo). The only test recipient. */
  OWNER_APPROVAL_WHATSAPP?: string;
};

const SETTINGS_KEY = "whatsapp:save-details:settings";
const DONE_PREFIX = "whatsapp:save-details:done:";
const PENDING_PREFIX = "whatsapp:save-details:pending:";
const LOG_PREFIX = "whatsapp:save-details:log:";
const TOTALS_KEY = "whatsapp:save-details:totals";
const SEEN_PREFIX = "whatsapp:save-details:seen:";
/** A little inside WhatsApp's 24 hours, so a message is never sent as the window closes. */
export const SAVE_OUR_DETAILS_WINDOW_MS = 23 * 60 * 60 * 1000 + 30 * 60 * 1000;
const PENDING_MAX_MS = 35 * 24 * 60 * 60 * 1000;
const LOG_TTL_SECONDS = 180 * 24 * 60 * 60;
const MAX_PER_RUN = 20;

export type SaveOurDetailsStatus = "waiting" | "sent" | "sent_button" | "failed" | "not_sent";
export type SaveOurDetailsLog = {
  id: string;
  at: string;
  /** Kept server-side for a manual resend; the dashboard only ever sees maskPhone(). */
  phone: string;
  firstName?: string;
  reference?: string;
  status: SaveOurDetailsStatus;
  detail?: string;
  test?: boolean;
  manual?: boolean;
};
export type SaveOurDetailsLogRow = Omit<SaveOurDetailsLog, "phone"> & { phone: string };
export type SaveOurDetailsTotals = { sent: number; failed: number };

type Pending = {
  phone: string;
  firstName?: string;
  paymentReference: string;
  reference?: string;
  createdAt: string;
  dueAt: string;
  expiresAt: string;
  logId: string;
};

const nowIso = (now: Date) => now.toISOString();
const logKey = (id: string) => `${LOG_PREFIX}${id}`;
/** Newest first when listed: the id starts with an inverted timestamp. */
function newLogId(now: Date): string {
  const inverted = String(9_999_999_999_999 - now.getTime()).padStart(13, "0");
  return `${inverted}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function readSaveOurDetailsSettings(store: Pick<KVNamespace, "get"> | undefined): Promise<SaveOurDetailsSettings> {
  if (!store) return { ...DEFAULT_SAVE_OUR_DETAILS_SETTINGS };
  const raw = await store.get(SETTINGS_KEY, "json").catch(() => null);
  return parseSaveOurDetailsSettings(raw) ?? { ...DEFAULT_SAVE_OUR_DETAILS_SETTINGS };
}

export async function saveSaveOurDetailsSettings(
  store: Pick<KVNamespace, "put" | "get">,
  settings: SaveOurDetailsSettings,
  now = new Date(),
): Promise<SaveOurDetailsSettings> {
  const previous = await readSaveOurDetailsSettings(store);
  // Switching on starts the clock: bookings confirmed before this are never sent it.
  const enabledAt = settings.enabled ? (previous.enabled && previous.enabledAt ? previous.enabledAt : nowIso(now)) : undefined;
  const value: SaveOurDetailsSettings = { enabled: settings.enabled, text: settings.text, updatedAt: nowIso(now), ...(enabledAt ? { enabledAt } : {}) };
  await store.put(SETTINGS_KEY, JSON.stringify(value));
  return value;
}

async function writeLog(store: KVNamespace, entry: SaveOurDetailsLog): Promise<void> {
  await store.put(logKey(entry.id), JSON.stringify(entry), { expirationTtl: LOG_TTL_SECONDS });
}

async function addTotals(store: KVNamespace, field: keyof SaveOurDetailsTotals): Promise<void> {
  const current = ((await store.get(TOTALS_KEY, "json").catch(() => null)) as SaveOurDetailsTotals | null) ?? { sent: 0, failed: 0 };
  current[field] = (current[field] ?? 0) + 1;
  await store.put(TOTALS_KEY, JSON.stringify(current));
}

function firstNameOf(name: string | null | undefined): string | undefined {
  const first = String(name ?? "").trim().split(/\s+/)[0];
  return first || undefined;
}

/** The latest of the journey dates (outbound or return), as the end of that day in UK time-ish (UTC). */
function journeyEnd(tripDate?: string | null, returnDate?: string | null): number | null {
  const dates = [tripDate, returnDate].filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!dates.length) return null;
  const last = dates.sort().at(-1)!;
  // Lapses at the end of the day after the journey.
  return Date.parse(`${last}T23:59:59Z`) + 24 * 60 * 60 * 1000;
}

/** Queues one confirmed booking (called by the discovery below). Never throws. */
export async function queueSaveOurDetails(
  env: SaveOurDetailsEnv,
  input: {
    paymentReference: string;
    customerReference?: string | null;
    mobile?: string | null;
    customerName?: string | null;
    tripDate?: string | null;
    returnDate?: string | null;
    /** When the booking was confirmed (the message is due 2 minutes after). */
    confirmedAt?: string | null;
  },
  now: Date = new Date(),
): Promise<{ queued: boolean; reason?: string }> {
  try {
    const store = env.TRACKING_STORE;
    if (!store) return { queued: false, reason: "no_store" };
    const settings = await readSaveOurDetailsSettings(store);
    if (!settings.enabled) return { queued: false, reason: "off" };
    const phone = whatsAppRecipient(input.mobile);
    if (!phone) return { queued: false, reason: "no_whatsapp_number" };
    if (await store.get(`${DONE_PREFIX}${phone}`)) return { queued: false, reason: "already_sent" };
    if (await store.get(`${PENDING_PREFIX}${phone}`)) return { queued: false, reason: "already_waiting" };
    const end = journeyEnd(input.tripDate, input.returnDate);
    const expiresAt = Math.min(end ?? now.getTime() + PENDING_MAX_MS, now.getTime() + PENDING_MAX_MS);
    const confirmedMs = Date.parse(input.confirmedAt ?? "");
    const dueAt = new Date(Math.max(now.getTime(), (Number.isFinite(confirmedMs) ? confirmedMs : now.getTime()) + SAVE_OUR_DETAILS_DELAY_MS)).toISOString();
    const logId = newLogId(now);
    const pending: Pending = {
      phone,
      firstName: firstNameOf(input.customerName),
      paymentReference: input.paymentReference,
      reference: input.customerReference || undefined,
      createdAt: nowIso(now),
      dueAt,
      expiresAt: new Date(expiresAt).toISOString(),
      logId,
    };
    const ttl = Math.max(60, Math.ceil((expiresAt - now.getTime()) / 1000) + 3600);
    await store.put(`${PENDING_PREFIX}${phone}`, JSON.stringify(pending), { expirationTtl: ttl, metadata: { dueAt } });
    await writeLog(store, {
      id: logId,
      at: nowIso(now),
      phone,
      firstName: pending.firstName,
      reference: pending.reference,
      status: "waiting",
      detail: "Booking confirmed. Sends once the customer's 24-hour WhatsApp window is open.",
    });
    return { queued: true };
  } catch (err) {
    console.error(JSON.stringify({ event: "save_details_queue_error", error: err instanceof Error ? err.message : String(err) }));
    return { queued: false, reason: "error" };
  }
}

function londonYmd(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/**
 * Finds bookings confirmed since the switch went on (today's and yesterday's "created" index), at
 * least 2 minutes old so the booking confirmation has gone first, and queues each once.
 */
export async function discoverConfirmedBookings(
  env: SaveOurDetailsEnv,
  settings: SaveOurDetailsSettings,
  now: Date,
): Promise<number> {
  const store = env.TRACKING_STORE;
  const since = Date.parse(settings.enabledAt ?? "");
  if (!store || !settings.enabled || !Number.isFinite(since)) return 0;
  let queued = 0;
  const days = [...new Set([londonYmd(new Date(now.getTime() - 24 * 60 * 60 * 1000)), londonYmd(now)])];
  for (const day of days) {
    const ids = (await store.get(paidBookingCreatedDayIndexKey(day), "json").catch(() => null)) as string[] | null;
    if (!Array.isArray(ids) || !ids.length) continue;
    const seenKey = `${SEEN_PREFIX}${day}`;
    const seen = new Set(((await store.get(seenKey, "json").catch(() => null)) as string[] | null) ?? []);
    let changed = false;
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      const record = await getPaidBookingRecord(store, id).catch(() => null);
      if (!record) continue;
      const created = Date.parse(record.createdAt ?? "");
      if (!Number.isFinite(created)) {
        seen.add(id);
        changed = true;
        continue;
      }
      // Not yet 2 minutes old: looked at again on a later run (the confirmation goes first).
      if (now.getTime() - created < SAVE_OUR_DETAILS_DELAY_MS) continue;
      seen.add(id);
      changed = true;
      const status = (record as { status?: string }).status;
      if (created < since || isOwnerOperationalTestBooking(record as never) || (status && status !== "confirmed")) continue;
      const result = await queueSaveOurDetails(
        env,
        {
          paymentReference: record.paymentReference,
          customerReference: (record as { customerReference?: string }).customerReference ?? null,
          mobile: record.mobileNumber,
          customerName: (record as { customerName?: string }).customerName ?? null,
          tripDate: record.tripDate,
          returnDate: record.returnDate ?? null,
          confirmedAt: record.createdAt,
        },
        now,
      );
      if (result.queued) queued += 1;
    }
    if (changed) await store.put(seenKey, JSON.stringify([...seen]), { expirationTtl: 4 * 24 * 60 * 60 });
  }
  return queued;
}

/** When the customer last messaged us (from the WhatsApp chat log), or null. */
export async function lastCustomerMessageAt(store: KVNamespace, phone: string): Promise<number | null> {
  const chat = await getWhatsAppChat(store, phone).catch(() => null);
  let latest: number | null = null;
  for (const m of chat?.messages ?? []) {
    if (m.from !== "customer") continue;
    const at = Date.parse(m.at);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

export async function serviceWindowOpen(store: KVNamespace, phone: string, now: Date): Promise<boolean> {
  const last = await lastCustomerMessageAt(store, phone);
  return last !== null && now.getTime() - last < SAVE_OUR_DETAILS_WINDOW_MS && last <= now.getTime() + 60_000;
}

const refused = (error: unknown) => /^HTTP \d{3}/.test(String(error ?? ""));

/**
 * The two messages: banner with the wording, then the contact card (or, if WhatsApp refused the
 * card, a "Save contact" button). The caller has already checked the window and claimed the send.
 */
export async function deliverSaveOurDetails(
  env: SaveOurDetailsEnv,
  phone: string,
  settings: SaveOurDetailsSettings,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: SaveOurDetailsStatus; detail: string }> {
  const intro = await postWhatsAppMessage(env, phone, buildSaveOurDetailsIntroMessage(settings, WHATSAPP_BRAND_HEADER_URL), fetchImpl);
  if (!intro.sent) return { status: "failed", detail: `Intro not sent: ${String(intro.error ?? "unknown error").slice(0, 160)}` };
  const card = await postWhatsAppMessage(env, phone, buildSaveOurDetailsContactsMessage(businessContactFacts()), fetchImpl);
  const store = env.TRACKING_STORE;
  if (card.sent) {
    await appendWhatsAppChat(store, phone, { from: "assistant", text: `${saveOurDetailsIntro(settings)}\n[Save our details | Contact card]` });
    return { status: "sent", detail: "Intro and contact card sent" };
  }
  if (!refused(card.error)) {
    // No answer from WhatsApp: the card may have arrived, so nothing else is sent.
    await appendWhatsAppChat(store, phone, { from: "assistant", text: `${saveOurDetailsIntro(settings)}\n[Save our details | Contact card unconfirmed]` });
    return { status: "failed", detail: `Contact card unconfirmed: ${String(card.error ?? "no answer").slice(0, 160)}` };
  }
  const button = await postWhatsAppMessage(env, phone, buildSaveOurDetailsButtonMessage(settings, WHATSAPP_BRAND_HEADER_URL), fetchImpl);
  await appendWhatsAppChat(store, phone, {
    from: "assistant",
    text: `${saveOurDetailsIntro(settings)}\n[Save our details | ${button.sent ? "Button: Save contact" : "Contact card and button failed"}]`,
    failed: !button.sent,
  });
  return button.sent
    ? { status: "sent_button", detail: `Contact card refused (${String(card.error).slice(0, 80)}); Save contact button sent` }
    : { status: "failed", detail: `Contact card and button refused: ${String(button.error ?? "").slice(0, 120)}` };
}

export type SaveOurDetailsRun = { queued: number; checked: number; sent: number; failed: number; waiting: number; dropped: number };

/** Cron (every 5 minutes): sends due messages whose customer has an open 24-hour window. */
export async function processDueSaveOurDetails(
  env: SaveOurDetailsEnv,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<SaveOurDetailsRun> {
  const run: SaveOurDetailsRun = { queued: 0, checked: 0, sent: 0, failed: 0, waiting: 0, dropped: 0 };
  const store = env.TRACKING_STORE;
  if (!store || !resolveWhatsAppProvider(env)) return run;
  // WhatsApp Message Centre emergency stop: nothing automatic goes out (waiting customers stay waiting).
  if (await whatsAppAutomaticMessagesHeld(env as never)) return run;
  const settings = await readSaveOurDetailsSettings(store);
  if (!settings.enabled) return run;
  run.queued = await discoverConfirmedBookings(env, settings, now);
  const listed = await store.list<{ dueAt?: string }>({ prefix: PENDING_PREFIX, limit: 1000 });
  const due = listed.keys.filter((k) => Date.parse(k.metadata?.dueAt ?? "") <= now.getTime()).slice(0, MAX_PER_RUN);
  for (const key of due) {
    run.checked += 1;
    const pending = (await store.get(key.name, "json").catch(() => null)) as Pending | null;
    if (!pending) continue;
    const drop = async (detail: string) => {
      await store.delete(key.name);
      await writeLog(store, { id: pending.logId, at: nowIso(now), phone: pending.phone, firstName: pending.firstName, reference: pending.reference, status: "not_sent", detail });
      run.dropped += 1;
    };
    if (await store.get(`${DONE_PREFIX}${pending.phone}`)) {
      await store.delete(key.name);
      continue;
    }
    if (Date.parse(pending.expiresAt) <= now.getTime()) {
      await drop("The customer didn't message us before their journey, so WhatsApp didn't allow it to be sent.");
      continue;
    }
    if (await whatsAppCustomerOptedOut(store, pending.phone)) {
      await drop("Customer has opted out of WhatsApp messages.");
      continue;
    }
    const booking = await getPaidBookingRecord(store, pending.paymentReference).catch(() => null);
    const bookingStatus = (booking as { status?: string } | null)?.status;
    if (bookingStatus === "cancelled" || bookingStatus === "refunded") {
      await drop("Booking cancelled or refunded.");
      continue;
    }
    if (!(await serviceWindowOpen(store, pending.phone, now))) {
      run.waiting += 1;
      continue;
    }
    // Claimed before sending: never twice, whatever happens next.
    await store.put(`${DONE_PREFIX}${pending.phone}`, nowIso(now));
    await store.delete(key.name);
    const outcome = await deliverSaveOurDetails(env, pending.phone, settings, fetchImpl);
    await writeLog(store, { id: pending.logId, at: nowIso(now), phone: pending.phone, firstName: pending.firstName, reference: pending.reference, status: outcome.status, detail: outcome.detail });
    if (outcome.status === "failed") {
      run.failed += 1;
      await addTotals(store, "failed");
    } else {
      run.sent += 1;
      await addTotals(store, "sent");
    }
    console.log(JSON.stringify({ event: "save_details_sent", phoneSuffix: pending.phone.slice(-4), status: outcome.status }));
  }
  return run;
}

/** The owner's verified mobile (Worker secret OWNER_APPROVAL_WHATSAPP), or "" when it is not set. */
export function ownerTestRecipient(env: SaveOurDetailsEnv): string {
  return whatsAppRecipient(env.OWNER_APPROVAL_WHATSAPP);
}

/**
 * Owner: one test, only ever to the owner's verified mobile (never a number typed on the page).
 * WhatsApp needs the owner's 24-hour window open: message @belfasttaxi from that phone first.
 */
export async function sendSaveOurDetailsTest(
  env: SaveOurDetailsEnv,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; message: string }> {
  const store = env.TRACKING_STORE;
  if (!store) return { ok: false, status: 503, message: "Storage not available" };
  if (!resolveWhatsAppProvider(env)) return { ok: false, status: 503, message: "Business WhatsApp is not connected" };
  const phone = ownerTestRecipient(env);
  if (!phone) return { ok: false, status: 409, message: "Your verified owner mobile isn't set on the server (OWNER_APPROVAL_WHATSAPP), so no test can be sent." };
  if (!(await serviceWindowOpen(store, phone, now))) {
    return {
      ok: false,
      status: 409,
      message: "WhatsApp only allows this inside the 24-hour window. Send any message from your phone to @belfasttaxi first, then try again.",
    };
  }
  const settings = await readSaveOurDetailsSettings(store);
  const outcome = await deliverSaveOurDetails(env, phone, settings, fetchImpl);
  await writeLog(store, { id: newLogId(now), at: nowIso(now), phone, status: outcome.status, detail: outcome.detail, test: true });
  return outcome.status === "failed"
    ? { ok: false, status: 502, message: outcome.detail }
    : { ok: true, status: 200, message: outcome.status === "sent" ? "Test sent to your phone: intro and contact card" : "Test sent with the Save contact button (contact card refused)" };
}

/** Owner: resend to a customer from the history (their window must be open; opt-outs respected). */
export async function resendSaveOurDetails(
  env: SaveOurDetailsEnv,
  id: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; message: string }> {
  const store = env.TRACKING_STORE;
  if (!store) return { ok: false, status: 503, message: "Storage not available" };
  if (!/^[0-9a-f-]{8,40}$/i.test(id)) return { ok: false, status: 400, message: "Unknown entry" };
  const entry = (await store.get(logKey(id), "json").catch(() => null)) as SaveOurDetailsLog | null;
  if (!entry?.phone) return { ok: false, status: 404, message: "Entry not found" };
  if (await whatsAppCustomerOptedOut(store, entry.phone)) return { ok: false, status: 409, message: "This customer has opted out of WhatsApp messages" };
  if (!(await serviceWindowOpen(store, entry.phone, now))) {
    return { ok: false, status: 409, message: "This customer's 24-hour WhatsApp window is closed. It can be resent after they next message you." };
  }
  const settings = await readSaveOurDetailsSettings(store);
  const outcome = await deliverSaveOurDetails(env, entry.phone, settings, fetchImpl);
  await store.put(`${DONE_PREFIX}${entry.phone}`, nowIso(now));
  await store.delete(`${PENDING_PREFIX}${entry.phone}`);
  await writeLog(store, { id: newLogId(now), at: nowIso(now), phone: entry.phone, firstName: entry.firstName, reference: entry.reference, status: outcome.status, detail: outcome.detail, manual: true });
  await addTotals(store, outcome.status === "failed" ? "failed" : "sent");
  return outcome.status === "failed" ? { ok: false, status: 502, message: outcome.detail } : { ok: true, status: 200, message: "Resent" };
}

export async function saveOurDetailsReport(store: KVNamespace, limit = 50): Promise<{ history: SaveOurDetailsLogRow[]; totals: SaveOurDetailsTotals; waiting: number }> {
  const listed = await store.list({ prefix: LOG_PREFIX, limit });
  const history: SaveOurDetailsLogRow[] = [];
  for (const key of listed.keys) {
    const entry = (await store.get(key.name, "json").catch(() => null)) as SaveOurDetailsLog | null;
    if (entry) history.push({ ...entry, phone: maskPhone(entry.phone) });
  }
  const totals = ((await store.get(TOTALS_KEY, "json").catch(() => null)) as SaveOurDetailsTotals | null) ?? { sent: 0, failed: 0 };
  const waiting = (await store.list({ prefix: PENDING_PREFIX, limit: 1000 })).keys.length;
  return { history, totals, waiting };
}

/** Owner routes: GET/POST /owner/whatsapp-centre/save-details, POST …/test, POST …/resend. */
export async function handleOwnerSaveOurDetails(request: Request, env: SaveOurDetailsEnv, path: string): Promise<Response> {
  const store = env.TRACKING_STORE;
  const headers = { "Cache-Control": "no-store" };
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });
  if (path.endsWith("/test")) {
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
    // Any number in the request is ignored: the test only goes to the verified owner mobile.
    const result = await sendSaveOurDetailsTest(env);
    return Response.json(result.ok ? { ok: true, message: result.message } : { error: result.message }, { status: result.status, headers });
  }
  if (path.endsWith("/resend")) {
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
    const body = (await request.json().catch(() => null)) as { id?: string } | null;
    const result = await resendSaveOurDetails(env, String(body?.id ?? ""));
    return Response.json(result.ok ? { ok: true, message: result.message } : { error: result.message }, { status: result.status, headers });
  }
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { settings?: unknown } | null;
    const parsed = parseSaveOurDetailsSettings(body?.settings);
    if (!parsed) return Response.json({ error: "Wording is required (up to 600 characters)" }, { status: 400, headers });
    const saved = await saveSaveOurDetailsSettings(store, parsed);
    return Response.json({ ok: true, settings: saved }, { headers });
  }
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  const [settings, report] = await Promise.all([readSaveOurDetailsSettings(store), saveOurDetailsReport(store)]);
  const owner = ownerTestRecipient(env);
  return Response.json(
    {
      settings,
      ...report,
      contact: businessContactFacts(),
      whatsAppConnected: Boolean(resolveWhatsAppProvider(env)),
      ownerTest: owner ? { ready: true, phone: maskPhone(owner) } : { ready: false, phone: "" },
    },
    { headers },
  );
}
