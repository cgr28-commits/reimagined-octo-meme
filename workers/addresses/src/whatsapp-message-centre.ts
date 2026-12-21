/**
 * WhatsApp Message Centre (owner dashboard), Worker side (owner approval, 20 Dec 2026).
 *
 *   GET  /owner/whatsapp-centre/messages            catalogue, switches, emergency stop, month figures, audit
 *   POST /owner/whatsapp-centre/messages            { off?, confirmEssential?, rates? } switches and rates
 *   POST /owner/whatsapp-centre/emergency-stop      { on, confirm: "STOP", reason } / { on: false }
 *   GET  /owner/whatsapp-centre/history             ?q=&status=&from=YYYY-MM-DD&to=YYYY-MM-DD
 *   GET  /owner/whatsapp-centre/usage               ?month=YYYY-MM
 *   POST /owner/whatsapp-centre/test                { name } → made-up booking, owner mobile only
 *   POST /owner/whatsapp-centre/retry               { id } → one manual resend of a failed message
 *
 * Owner key checked in index.ts. The dashboard only ever gets masked numbers (•••1234).
 */
export { readCentreSettings, recordCentreSend, recordCentreStatus, whatsAppAutomaticMessagesHeld } from "./whatsapp-centre-store";
import { optOutReviewTapTargets, readReviewTapTargets } from "./whatsapp-review-tap-target";
import { reviewRequestNoTitleState, setReviewRequestNoTitleForCustomers, submitReviewRequestNoTitle, testReviewRequestNoTitle } from "./whatsapp-templates";
import { postWhatsAppMessage, resolveWhatsAppProvider } from "../shared/whatsapp-cloud";
import { checkMessageStillValid } from "./whatsapp-message-check";
import {
  CENTRE_MESSAGES,
  EMERGENCY_STOP_CONFIRM_WORD,
  centreAllowsTemplate,
  centreMessage,
  fictionalTemplateParams,
  maskedPhone,
  parseCentreRates,
  summariseUsage,
  type BillRecord,
  type CentreSettings,
} from "../shared/whatsapp-message-centre";
import {
  AUDIT_LIMIT,
  BILL_PREFIX,
  CENTRE_AUDIT_KEY,
  CENTRE_SETTINGS_KEY,
  ID_PREFIX,
  KEEP_SECONDS,
  LOG_PREFIX,
  centreSendDecision,
  claimOnce,
  readCentreSettings,
  readLog,
  readStopFromObject,
  recordCentreSend,
  writeStopToObject,
  type CentreEnv,
  type CentreLogMeta,
  type CentreLogValue,
} from "./whatsapp-centre-store";
import {
  WHATSAPP_BRAND_HEADER_URL,
  brandedTemplateName,
  buildTemplatePayload,
  getTemplateStatuses,
  templateChatText,
  type WhatsAppTemplateEnv,
  type WhatsAppTemplateName,
} from "./whatsapp-templates";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function readCentreAudit(store: KVNamespace): Promise<{ at: string; change: string }[]> {
  const raw = (await store.get(CENTRE_AUDIT_KEY, "json").catch(() => null)) as unknown;
  return Array.isArray(raw) ? (raw as { at: string; change: string }[]).filter((e) => e && typeof e.at === "string" && typeof e.change === "string") : [];
}

async function audit(store: KVNamespace, change: string, now: Date): Promise<void> {
  const list = await readCentreAudit(store);
  await store.put(CENTRE_AUDIT_KEY, JSON.stringify([{ at: now.toISOString(), change }, ...list].slice(0, AUDIT_LIMIT)));
}

export type SwitchChange = { ok: true; settings: CentreSettings; changes: string[] } | { ok: false; status: number; error: string; needsConfirm?: string[] };

/**
 * Switch messages on or off. Turning off an essential message needs its name in confirmEssential
 * (the dashboard asks the owner to confirm each one), so a stray tap can never stop them.
 */
export async function saveCentreSwitches(
  store: KVNamespace,
  input: { off?: unknown; confirmEssential?: unknown; rates?: unknown },
  now: Date = new Date(),
): Promise<SwitchChange> {
  const before = await readCentreSettings(store);
  const next: CentreSettings = { ...before, off: { ...before.off }, rates: before.rates };
  const changes: string[] = [];
  if (input.off !== undefined) {
    if (!input.off || typeof input.off !== "object") return { ok: false, status: 400, error: "Switches are missing" };
    const wantOff = new Set(Object.entries(input.off as Record<string, unknown>).filter(([, v]) => v === true).map(([k]) => k));
    for (const name of wantOff) if (!centreMessage(name)) return { ok: false, status: 400, error: `Unknown message: ${name}` };
    const confirmed = new Set(Array.isArray(input.confirmEssential) ? (input.confirmEssential as unknown[]).map(String) : []);
    const needsConfirm = [...wantOff].filter((n) => !before.off[n] && centreMessage(n)!.essential && !confirmed.has(n));
    if (needsConfirm.length) {
      return { ok: false, status: 409, error: "Essential messages need confirming before they are switched off", needsConfirm };
    }
    for (const m of CENTRE_MESSAGES) {
      const was = before.off[m.name] === true;
      const now_ = wantOff.has(m.name);
      if (was === now_) continue;
      if (now_) next.off[m.name] = true;
      else delete next.off[m.name];
      changes.push(`${m.label}: ${now_ ? "OFF" : "ON"}${now_ && m.essential ? " (essential, confirmed)" : ""}`);
    }
  }
  if (input.rates !== undefined) {
    const rates = parseCentreRates(input.rates);
    if (JSON.stringify(rates) !== JSON.stringify(before.rates)) {
      next.rates = rates;
      changes.push(`Cost rates updated${rates.source ? ` (source: ${rates.source})` : ""}`);
    }
  }
  if (!changes.length) return { ok: true, settings: before, changes };
  await store.put(CENTRE_SETTINGS_KEY, JSON.stringify(next));
  for (const change of changes) await audit(store, change, now);
  return { ok: true, settings: next, changes };
}

/**
 * Emergency stop. Written first to the Durable Object (takes effect everywhere at once), then to KV
 * (the copy the dashboard reads, and the fallback if the object can't be reached).
 * - Turning it ON never fails for want of one store: whichever is written stops messages.
 * - Turning it OFF needs both, so a stop can't be half-lifted.
 */
export async function setEmergencyStop(
  env: CentreEnv,
  input: { on?: unknown; confirm?: unknown; reason?: unknown },
  now: Date = new Date(),
): Promise<SwitchChange & { warning?: string }> {
  const store = env.TRACKING_STORE!;
  const on = input.on === true;
  if (on && String(input.confirm ?? "").trim().toUpperCase() !== EMERGENCY_STOP_CONFIRM_WORD) {
    return { ok: false, status: 409, error: `Type ${EMERGENCY_STOP_CONFIRM_WORD} to confirm the emergency stop` };
  }
  const before = await readCentreSettings(store);
  const objectState = await readStopFromObject(env);
  if (before.emergencyStop.on === on && (objectState === on || (objectState === null && !env.WHATSAPP_REPLY_RUNNER))) {
    return { ok: true, settings: before, changes: [] };
  }
  const reason = on && typeof input.reason === "string" ? input.reason.trim().slice(0, 200) : "";
  const stop = { on, at: now.toISOString(), reason };
  const objectWritten = env.WHATSAPP_REPLY_RUNNER ? await writeStopToObject(env, stop) : false;
  if (!on && env.WHATSAPP_REPLY_RUNNER && !objectWritten) {
    return { ok: false, status: 503, error: "The stop can't be lifted right now (its store didn't answer). Nothing was changed; try again in a minute." };
  }
  const next: CentreSettings = { ...before, emergencyStop: stop };
  let kvWritten = true;
  try {
    await store.put(CENTRE_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    kvWritten = false;
  }
  if (!objectWritten && !kvWritten) return { ok: false, status: 503, error: "The stop couldn't be saved. Nothing was changed; try again." };
  const change = on ? `EMERGENCY STOP ON${reason ? `: ${reason}` : ""}` : "Emergency stop lifted: automatic messages resume";
  await audit(store, change, now).catch(() => undefined);
  const warning =
    on && !objectWritten
      ? "Stop saved, but its instant copy didn't answer: it may take up to a minute to reach every Cloudflare location."
      : !kvWritten
        ? "Stop is in force; the dashboard copy will catch up shortly."
        : undefined;
  return { ok: true, settings: next, changes: [change], ...(warning ? { warning } : {}) };
}

// ---------------------------------------------------------------------------
// History and delivery reports
// ---------------------------------------------------------------------------

async function listAll(store: KVNamespace, prefix: string, cap = 5000): Promise<{ name: string; metadata?: unknown }[]> {
  const out: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ prefix, cursor, limit: 1000 });
    out.push(...page.keys);
    cursor = page.list_complete ? undefined : (page as { cursor?: string }).cursor;
  } while (cursor && out.length < cap);
  return out;
}

function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  let [y, m] = to.slice(0, 7).split("-").map(Number) as [number, number];
  const stop = from.slice(0, 7);
  for (let i = 0; i < 13; i++) {
    const month = `${y}-${String(m).padStart(2, "0")}`;
    months.push(month);
    if (month <= stop) break;
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return months;
}

export type HistoryQuery = { q?: string; status?: string; from?: string; to?: string };

export async function centreHistory(store: KVNamespace, query: HistoryQuery, now: Date = new Date()): Promise<CentreLogMeta[]> {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const to = day.test(query.to ?? "") ? query.to! : now.toISOString().slice(0, 10);
  const from = day.test(query.from ?? "") ? query.from! : new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const q = (query.q ?? "").trim().toLowerCase();
  const status = query.status && query.status !== "all" ? query.status : "";
  const rows: CentreLogMeta[] = [];
  for (const month of monthsBetween(from, to)) {
    for (const key of await listAll(store, `${LOG_PREFIX}${month}:`)) {
      const meta = key.metadata as CentreLogMeta | undefined;
      if (!meta) continue;
      const date = meta.at.slice(0, 10);
      if (date < from || date > to) continue;
      if (status && meta.status !== status && !(status === "delivered" && meta.status === "read")) continue;
      if (q) {
        const label = centreMessage(meta.name)?.label ?? meta.name;
        const hay = `${label} ${meta.name} ${meta.first ?? ""} ${meta.phone} ${meta.error ?? ""}`.toLowerCase();
        if (!hay.includes(q.replace(/^•+/, ""))) continue;
      }
      rows.push(meta);
      if (rows.length >= 300) return rows;
    }
  }
  return rows;
}

export async function centreUsage(store: KVNamespace, month: string, settings: CentreSettings) {
  const bills = (await listAll(store, `${BILL_PREFIX}${month}:`)).map((k) => k.metadata as BillRecord).filter(Boolean);
  const perMessage: Record<string, { sent: number; delivered: number; read: number; failed: number }> = {};
  for (const key of await listAll(store, `${LOG_PREFIX}${month}:`)) {
    const meta = key.metadata as CentreLogMeta | undefined;
    if (!meta || meta.test) continue;
    const row = (perMessage[meta.name] ??= { sent: 0, delivered: 0, read: 0, failed: 0 });
    row.sent += 1;
    if (meta.status === "delivered" || meta.status === "read") row.delivered += 1;
    if (meta.status === "read") row.read += 1;
    if (meta.status === "failed") row.failed += 1;
  }
  return { month, perMessage, ...summariseUsage(bills, settings.rates), reportedMessages: bills.length };
}

// ---------------------------------------------------------------------------
// Owner test and manual retry
// ---------------------------------------------------------------------------

async function approvedName(env: CentreEnv, name: WhatsAppTemplateName, fetchImpl: typeof fetch): Promise<{ id: string; branded: boolean } | null> {
  if (env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() === "false") return null;
  const statuses = await getTemplateStatuses(env, { fetchImpl });
  if (statuses?.[brandedTemplateName(name)] === "approved") return { id: brandedTemplateName(name), branded: true };
  if (statuses?.[name] === "approved") return { id: name, branded: false };
  return null;
}

function ownerRecipient(env: CentreEnv): string {
  const digits = (env.OWNER_APPROVAL_WHATSAPP ?? "").replace(/\D/g, "").replace(/^00/, "").replace(/^0(?=7)/, "44");
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : "";
}

export async function sendCentreTest(env: CentreEnv, name: string, fetchImpl: typeof fetch = fetch, now: Date = new Date()) {
  const message = centreMessage(name);
  if (!message) return { ok: false as const, status: 400, message: "Unknown message" };
  const to = ownerRecipient(env);
  if (!to) return { ok: false as const, status: 409, message: "Your verified owner mobile isn't set on the server." };
  if (!resolveWhatsAppProvider(env)) return { ok: false as const, status: 503, message: "WhatsApp isn't connected." };
  const template = await approvedName(env, name as WhatsAppTemplateName, fetchImpl);
  if (!template) return { ok: false as const, status: 409, message: "This template isn't approved by Meta, so it can't be sent." };
  const params = fictionalTemplateParams(name);
  const result = await postWhatsAppMessage(
    env,
    to,
    buildTemplatePayload(template.id as never, params.body, params.button, template.branded ? WHATSAPP_BRAND_HEADER_URL : undefined),
    fetchImpl,
  );
  if (!result.sent) return { ok: false as const, status: 502, message: `WhatsApp didn't accept the test: ${result.error ?? "no answer"}` };
  await recordCentreSend(env.TRACKING_STORE, { messageId: result.messageId, name, to, body: params.body, button: params.button, branded: template.branded, test: true }, now);
  return { ok: true as const, status: 200, message: `Test sent to your phone (${maskedPhone(to)}), made-up booking.` };
}

/**
 * One manual resend of a message WhatsApp reported as failed (owner review, 20 Dec 2026).
 * - Checked against the booking as it is now (cancelled or refunded, changed journey, number,
 *   opt-out, timing, driver, link, relevance): stale information is never resent.
 * - One attempt per message, ever, claimed atomically in a Durable Object: double taps, two devices
 *   or simultaneous requests send at most once. If the claim store can't be reached, nothing is sent.
 * - A resend is never itself resent, so there is no chain.
 */
export async function retryCentreMessage(env: CentreEnv, id: string, fetchImpl: typeof fetch = fetch, now: Date = new Date()) {
  const store = env.TRACKING_STORE;
  if (!store || !id) return { ok: false as const, status: 400, message: "Unknown message" };
  const key = await store.get(`${ID_PREFIX}${id}`);
  const entry = key ? await readLog(store, key) : null;
  if (!key || !entry) return { ok: false as const, status: 404, message: "Message not found" };
  if (entry.meta.test) return { ok: false as const, status: 409, message: "Tests aren't resent." };
  if (entry.meta.retryOf) return { ok: false as const, status: 409, message: "This is already a resend; it isn't resent again." };
  if (entry.meta.status !== "failed") return { ok: false as const, status: 409, message: "Only a message WhatsApp reported as failed can be resent." };
  if (entry.meta.retried) return { ok: false as const, status: 409, message: "This message has already been resent once." };
  const message = centreMessage(entry.meta.name);
  if (!message) return { ok: false as const, status: 409, message: "This message isn't managed here." };
  const decision = await centreSendDecision(env, entry.meta.name, message.essential);
  if (!decision.allowed) return { ok: false as const, status: 409, message: "This message is switched off, or the emergency stop is on." };
  if (!entry.value.context) return { ok: false as const, status: 409, message: "This message can't be checked against its booking, so it isn't resent." };
  const valid = await checkMessageStillValid(
    env,
    { context: entry.value.context, to: entry.value.to, button: entry.value.button, sentAt: entry.meta.at, purpose: "resend" },
    now,
  );
  if (!valid.ok) return { ok: false as const, status: 409, message: `Not resent: ${valid.reason}` };
  const template = await approvedName(env, entry.meta.name as WhatsAppTemplateName, fetchImpl);
  if (!template) return { ok: false as const, status: 409, message: "This template isn't approved by Meta." };
  if (!(await claimOnce(env, `resend:${id}`))) {
    return { ok: false as const, status: 409, message: "This message is already being resent (or the check can't be done right now). Nothing more was sent." };
  }
  const mark = (retried: string) =>
    store.put(key, JSON.stringify(entry.value), { metadata: { ...entry.meta, retried }, expirationTtl: KEEP_SECONDS }).catch(() => undefined);
  await mark("sending");
  const result = await postWhatsAppMessage(
    env,
    entry.value.to,
    buildTemplatePayload(template.id as never, entry.value.body, entry.value.button, template.branded ? WHATSAPP_BRAND_HEADER_URL : undefined),
    fetchImpl,
  );
  if (!result.sent) {
    await mark(/^HTTP \d{3}/.test(result.error ?? "") ? "refused" : "no answer");
    return {
      ok: false as const,
      status: 502,
      message: /^HTTP \d{3}/.test(result.error ?? "")
        ? `WhatsApp refused the resend (${result.error}). It won't be tried again from here.`
        : "No answer from WhatsApp. It may have arrived, so it won't be resent again.",
    };
  }
  await mark(result.messageId ?? "sent");
  await recordCentreSend(
    store,
    { messageId: result.messageId, name: entry.meta.name, to: entry.value.to, body: entry.value.body, button: entry.value.button, branded: template.branded, retryOf: id, context: entry.value.context },
    now,
  );
  return { ok: true as const, status: 200, message: "Resent once, after checking the booking. Its delivery shows in the history." };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function isWhatsAppCentrePath(pathname: string): boolean {
  return /^\/(api\/)?owner\/whatsapp-centre\/(messages|emergency-stop|history|usage|test|retry|review-button-title|review-template)$/.test(pathname);
}

export async function handleOwnerWhatsAppCentre(request: Request, env: CentreEnv, pathname: string): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const store = env.TRACKING_STORE;
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });
  const route = pathname.split("/").pop();
  const url = new URL(request.url);
  const body = request.method === "POST" ? ((await request.json().catch(() => null)) as Record<string, unknown> | null) ?? {} : {};
  const reply = (r: SwitchChange) =>
    r.ok
      ? Response.json({ ok: true, settings: r.settings, changes: r.changes }, { headers })
      : Response.json({ error: r.error, ...(r.needsConfirm ? { needsConfirm: r.needsConfirm } : {}) }, { status: r.status, headers });

  if (route === "messages") {
    if (request.method === "POST") return reply(await saveCentreSwitches(store, body));
    const settings = await readCentreSettings(store);
    // The stop as it is in force (the Durable Object), where that can be read.
    const objectStop = await readStopFromObject(env);
    if (objectStop !== null) settings.emergencyStop = { ...settings.emergencyStop, on: objectStop };
    const statuses = await getTemplateStatuses(env).catch(() => null);
    return Response.json(
      {
        settings,
        messages: CENTRE_MESSAGES.map((m) => ({
          ...m,
          on: centreAllowsTemplate({ ...settings, emergencyStop: { ...settings.emergencyStop, on: false } }, m.name),
          // The approved wording, filled with a made-up booking (read-only: Meta approves the words).
          preview: templateChatText(m.name as WhatsAppTemplateName, fictionalTemplateParams(m.name).body),
          approval: statuses?.[brandedTemplateName(m.name as WhatsAppTemplateName)] ?? statuses?.[m.name as WhatsAppTemplateName] ?? "unknown",
        })),
        ownerTestReady: Boolean(ownerRecipient(env)),
        whatsAppConnected: Boolean(resolveWhatsAppProvider(env)),
        audit: (await readCentreAudit(store)).slice(0, 30),
      },
      { headers },
    );
  }
  if (route === "emergency-stop") {
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
    const r = await setEmergencyStop(env, body);
    return r.ok
      ? Response.json({ ok: true, settings: r.settings, changes: r.changes, ...(r.warning ? { warning: r.warning } : {}) }, { headers })
      : reply(r);
  }
  if (route === "history") {
    const rows = await centreHistory(store, {
      q: url.searchParams.get("q") ?? "",
      status: url.searchParams.get("status") ?? "",
      from: url.searchParams.get("from") ?? "",
      to: url.searchParams.get("to") ?? "",
    });
    return Response.json({ rows }, { headers });
  }
  if (route === "usage") {
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") ?? "") ? url.searchParams.get("month")! : new Date().toISOString().slice(0, 7);
    return Response.json(await centreUsage(store, month, await readCentreSettings(store)), { headers });
  }
  if (route === "review-template") {
    // Review request without Meta's automatic title (owner request, 21 Dec 2026): submit only when confirmed.
    if (request.method === "POST") {
      if (body.action === "test") {
        const r = await testReviewRequestNoTitle(env);
        return Response.json(r, { status: r.ok ? 200 : 409, headers });
      }
      if (body.action === "customers") {
        if (body.confirm !== true) return Response.json({ error: "Please confirm." }, { status: 400, headers });
        const r = await setReviewRequestNoTitleForCustomers(env, body.on === true);
        return Response.json(r, { status: r.ok ? 200 : 409, headers });
      }
      if (body.confirm !== true) return Response.json({ error: "Please confirm." }, { status: 400, headers });
      const r = await submitReviewRequestNoTitle(env);
      return Response.json(r, { status: r.ok ? 200 : 502, headers });
    }
    return Response.json(await reviewRequestNoTitleState(env), { headers });
  }
  if (route === "review-button-title") {
    // Google review messages: Meta's automatic title above "Leave a review" (owner request, 20 Dec 2026).
    if (request.method === "POST") {
      if (body.confirm !== true) return Response.json({ error: "Please confirm." }, { status: 400, headers });
      const r = await optOutReviewTapTargets(env);
      return Response.json(r, { status: r.ok ? 200 : 502, headers });
    }
    const r = await readReviewTapTargets(env);
    return Response.json(r, { status: r.ok ? 200 : 502, headers });
  }
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  if (route === "test") {
    const r = await sendCentreTest(env, String(body.name ?? ""));
    return Response.json(r.ok ? { ok: true, message: r.message } : { error: r.message }, { status: r.status, headers });
  }
  if (route === "retry") {
    const r = await retryCentreMessage(env, String(body.id ?? ""));
    return Response.json(r.ok ? { ok: true, message: r.message } : { error: r.message }, { status: r.status, headers });
  }
  return Response.json({ error: "Not found" }, { status: 404, headers });
}
