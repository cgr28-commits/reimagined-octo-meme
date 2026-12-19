/**
 * ReviewSequences Durable Object (one instance, "main"): every Google review sequence record,
 * the due-stage index, the click tokens and the per-customer stop list (owner brief, 19 Dec 2026).
 *
 * Why a Durable Object: each action below runs to completion before the next starts, so two
 * overlapping scheduled runs can never both claim (and send) the same stage, and two bookings by
 * one customer completing together can never both start a sequence inside the cooldown.
 *
 * It only stores and decides. It never sends anything and never calls another service: the
 * Worker (review-sequence.ts) claims a stage here, sends it, then reports the outcome back.
 *
 * Privacy: customers are matched across bookings by one-way keys of their email and mobile. A
 * sequence keeps the first name, email and mobile it needs to send its own messages, and is
 * deleted after RETENTION_DAYS. Tokens are random; nothing about the customer is in a link.
 */
import {
  REVIEW_STAGE_NUMBERS,
  emptyReviewContactFacts,
  reviewSequenceHasPending,
  type ReviewChannel,
  type ReviewContactFacts,
  type ReviewDelivery,
  type ReviewNoStartReason,
  type ReviewOptOutSource,
  type ReviewSequenceRecord,
  type ReviewStageNo,
  type ReviewStageSkipReason,
  type ReviewStopReason,
} from "../shared/review-sequence";
import { todayLondonDate } from "../shared/uk-time";

export const REVIEW_SEQUENCES_NAME = "main";
/** Sequences, tokens and report events are deleted after this long. */
const RETENTION_DAYS = 400;
/** Booking-form records accepted from one visitor address in an hour. A real customer makes one per booking. */
const PUBLIC_NOTICE_PER_HOUR = 30;
const DAY_MS = 86_400_000;
const MAX_EVENTS = 40;
/**
 * WhatsApp accepts nearly every message and reports a failure afterwards. A sequence whose last
 * message went by WhatsApp stays open this long for that news, so an undelivered reminder can
 * still go by email instead.
 */
const WHATSAPP_OUTCOME_WAIT_MS = 48 * 3_600_000;
const MAX_SUSPECTED_HITS = 10;
/** Emails looked up for delivery news in one hourly run (unknown outcomes are never limited). */
const CLAIMED_LOOKUPS_PER_RUN = 150;
/**
 * A delivered review email is still looked up for this long, because a spam complaint (or a late
 * bounce) usually arrives after "delivered". It must still opt the customer out and stop reminders.
 */
const DELIVERED_WATCH_MS = 30 * DAY_MS;
const DELIVERED_WATCH_EVERY_HOURS = 4;

type ContactRecord = {
  lastSequenceAt?: string;
  /** The value lastSequenceAt had before the newest sequence, so an unsent, reopened one can be undone. */
  prevSequenceAt?: string;
  lastMessageAt?: string;
  lastWhatsAppAt?: string;
  reviewedAt?: string;
  /** Who said so. The owner's own mark can be taken back by the owner; the customer's own word cannot. */
  reviewedBy?: "customer" | "owner";
  optedOutAt?: string;
  optOutSource?: ReviewOptOutSource;
  /** The customer's other key (email or mobile) opted out with this one, so an undo reaches both. */
  optOutWith?: string[];
  suppressedAt?: string;
  /** What the owner typed (email or mobile), so the suppression list can be shown and undone. */
  suppressLabel?: string;
  suppressNote?: string;
  noticeShownAt?: string;
  emailFailedAt?: string;
  whatsappFailedAt?: string;
  /** This customer's recent sequence ids, newest first (at most 5). */
  seqIds?: string[];
};

export type ReviewStageOutcome =
  | { kind: "sent"; via: ReviewChannel; fallbackReason?: ReviewStageSkipReason; sendKey?: string; messageId?: string; delivery?: ReviewDelivery; byOwner?: boolean }
  | { kind: "retry"; error: string; nextAt: string }
  | { kind: "failed"; error: string }
  | { kind: "skipped"; reason: ReviewStageSkipReason }
  /** Handed over but the outcome is not known. Stays claimed: never sent again automatically. */
  | { kind: "unknown"; error: string; via: ReviewChannel; sendKey?: string; fallbackReason?: ReviewStageSkipReason };

export type ReviewDueItem = { seq: ReviewSequenceRecord; stage: ReviewStageNo };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A provider's error text, shortened, with any phone number removed. */
const cleanError = (text: unknown): string => String(text ?? "").replace(/\+?\d[\d\s]{6,}/g, "[number]").slice(0, 200);

/** Every key that has opted out together with this one, so an undo by either reaches them all. */
const linked = (before: string[] | undefined, now: string[]): string[] => [...new Set([...(before ?? []), ...now])].slice(0, 12);
/**
 * The first reason a customer opted out is kept, with one exception: a WhatsApp STOP gives way to
 * any later one. START lifts only a STOP (see opted_in), so a customer who has since said no
 * another way (a stop link, "No thanks" when booking, the owner) stays opted out after START.
 */
const strongerSource = (before: ReviewOptOutSource | undefined, now: ReviewOptOutSource): ReviewOptOutSource => (!before || (before === "whatsapp_stop" && now !== "whatsapp_stop") ? now : before);
const later = (a: string | null, b: string | undefined): string | null => (b && (!a || b > a) ? b : a);
const earlier = (a: string | null, b: string | undefined): string | null => (b && (!a || b < a) ? b : a);

export class ReviewSequences implements DurableObject {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: DurableObjectState) {}

  protected now(): Date {
    return new Date();
  }

  /** One action at a time, in arrival order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private get store() {
    return this.ctx.storage;
  }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.split("/").pop() ?? "";
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    return this.serial(async () => {
      switch (action) {
        case "contacts":
          return json(await this.contactFacts((body.keys as string[]) ?? []));
        case "start":
          return json(await this.start(body.seq as ReviewSequenceRecord, Number(body.cooldownDays) || 0));
        case "no-start":
          return json(await this.noStart(String(body.id ?? ""), body.reason as ReviewNoStartReason));
        case "due":
          return json(await this.due(Number(body.limit) || 20));
        case "claim":
          return json(await this.claim(String(body.id ?? ""), Number(body.stage) as ReviewStageNo));
        case "defer":
          return json(await this.defer(String(body.id ?? ""), Number(body.stage) as ReviewStageNo, String(body.until ?? "")));
        case "result":
          return json(await this.result(String(body.id ?? ""), Number(body.stage) as ReviewStageNo, body.outcome as ReviewStageOutcome));
        case "held-skip":
          return json(await this.heldSkip(String(body.id ?? ""), Number(body.stage) as ReviewStageNo, body.reason as ReviewStageSkipReason));
        case "stop":
          return json(await this.stopOne(body as { id?: string; journeyToken?: string; reason: ReviewStopReason; note?: string }));
        case "stop-all":
          return json(await this.stopAll(body.reason as ReviewStopReason, body.stage ? (Number(body.stage) as ReviewStageNo) : undefined));
        case "contact-event":
          return json(await this.contactEvent(body as ContactEventInput));
        case "hit":
          return json(await this.hit(String(body.token ?? ""), body.kind as "click" | "reviewed" | "stop" | "peek", typeof body.why === "string" ? body.why : undefined));
        case "delivery":
          return json(await this.delivery(body as DeliveryInput));
        case "get":
          return json(await this.getOne(body as { id?: string; journeyToken?: string }));
        case "note":
          return json(await this.addNote(body as { id?: string; journeyToken?: string; text?: string }));
        case "claimed":
          return json(await this.claimedStages());
        case "settle-waiting":
          return json(await this.settleWaiting());
        case "report":
          return json(await this.report(String(body.from ?? ""), String(body.to ?? "")));
        case "pending":
          return json(await this.pending(Number(body.limit) || 100));
        case "recent":
          return json(await this.recent(Number(body.limit) || 30));
        case "suppressions":
          return json(await this.suppressions());
        case "google-count":
          return json(await this.googleCount(String(body.date ?? ""), Number(body.count), body.rating === undefined ? undefined : Number(body.rating)));
        case "purge":
          return json(await this.purge(Number(body.cooldownDays) || 0));
        default:
          return json({ error: "unknown action" }, 404);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Customers
  // -------------------------------------------------------------------------

  private async contactFacts(keys: string[]): Promise<ReviewContactFacts> {
    const facts = emptyReviewContactFacts();
    for (const key of keys) {
      const c = await this.store.get<ContactRecord>(`con:${key}`);
      if (!c) continue;
      facts.lastSequenceAt = later(facts.lastSequenceAt, c.lastSequenceAt);
      facts.lastMessageAt = later(facts.lastMessageAt, c.lastMessageAt);
      facts.lastWhatsAppAt = later(facts.lastWhatsAppAt, c.lastWhatsAppAt);
      facts.reviewedAt = later(facts.reviewedAt, c.reviewedAt);
      facts.optedOutAt = later(facts.optedOutAt, c.optedOutAt);
      facts.suppressedAt = later(facts.suppressedAt, c.suppressedAt);
      facts.noticeShownAt = earlier(facts.noticeShownAt, c.noticeShownAt);
      facts.emailFailedAt = later(facts.emailFailedAt, c.emailFailedAt);
      facts.whatsappFailedAt = later(facts.whatsappFailedAt, c.whatsappFailedAt);
    }
    return facts;
  }

  private async patchContacts(keys: string[], patch: (c: ContactRecord) => void): Promise<void> {
    for (const key of keys) {
      const c = (await this.store.get<ContactRecord>(`con:${key}`)) ?? {};
      patch(c);
      await this.store.put(`con:${key}`, c);
    }
  }

  // -------------------------------------------------------------------------
  // Sequences
  // -------------------------------------------------------------------------

  private dueKey(dueAt: string, id: string, stage: ReviewStageNo): string {
    return `due:${dueAt}|${id}|${stage}`;
  }

  private note(seq: ReviewSequenceRecord, text: string): void {
    seq.events.push({ at: this.now().toISOString(), text });
    if (seq.events.length > MAX_EVENTS) seq.events.splice(0, seq.events.length - MAX_EVENTS);
  }

  private async dropIndexes(seq: ReviewSequenceRecord): Promise<void> {
    const keys: string[] = [`at:${seq.completedAt}|${seq.id}`];
    for (const n of REVIEW_STAGE_NUMBERS) {
      const st = seq.stages[n];
      keys.push(this.dueKey(st.dueAt, seq.id, n));
      if (st.token) keys.push(`tok:${st.token}`);
      if (st.messageId) keys.push(`msg:${st.messageId}`);
    }
    for (const t of seq.tokens) keys.push(`jt:${t}`);
    await this.store.delete(keys);
  }

  /**
   * Start a sequence. Refuses a second one for the same booking, and re-checks the customer's
   * stop list and cooldown here, where two bookings completing together cannot overtake each other.
   */
  private async start(seq: ReviewSequenceRecord, cooldownDays: number): Promise<{ created: boolean; reason?: ReviewNoStartReason; seq?: ReviewSequenceRecord }> {
    if (!seq?.id) return { created: false, reason: "duplicate" };
    const nowIso = this.now().toISOString();
    const existing = await this.store.get<ReviewSequenceRecord>(`seq:${seq.id}`);
    if (existing) {
      const untouched = REVIEW_STAGE_NUMBERS.every((n) => existing.stages[n].status !== "sent" && existing.stages[n].status !== "claimed");
      // A journey completed by mistake, reopened before anything was sent, and completed again.
      if (!(existing.status === "ended" && existing.endReason === "journey_reopened" && untouched)) {
        return { created: false, reason: "duplicate", seq: existing };
      }
    }
    const facts = await this.contactFacts(seq.contactKeys);
    if (facts.suppressedAt) return { created: false, reason: "suppressed" };
    if (facts.optedOutAt) return { created: false, reason: "opted_out" };
    if (facts.reviewedAt) return { created: false, reason: "already_reviewed" };
    const last = facts.lastSequenceAt ? Date.parse(facts.lastSequenceAt) : NaN;
    // A replaced (reopened, never sent) sequence does not count against its own booking.
    const lastWasThis = existing && facts.lastSequenceAt === existing.createdAt;
    if (cooldownDays > 0 && Number.isFinite(last) && !lastWasThis && this.now().getTime() - last < cooldownDays * DAY_MS) {
      return { created: false, reason: "cooldown" };
    }
    // Only now, with nothing left that can refuse it, is the reopened record's index cleared.
    if (existing) await this.dropIndexes(existing);
    const record: ReviewSequenceRecord = { ...seq, createdAt: nowIso, status: "active", events: [] };
    const puts: Record<string, unknown> = {};
    for (const n of REVIEW_STAGE_NUMBERS) {
      const st = record.stages[n];
      if (st.status !== "scheduled") continue;
      st.token = randomToken();
      puts[`tok:${st.token}`] = { id: record.id, stage: n };
      puts[this.dueKey(st.dueAt, record.id, n)] = 1;
    }
    this.note(record, "Sequence started");
    puts[`seq:${record.id}`] = record;
    puts[`at:${record.completedAt}|${record.id}`] = 1;
    for (const t of record.tokens) puts[`jt:${t}`] = record.id;
    await this.store.put(puts);
    const refused = await this.store.get<{ at: string }>(`nosid:${record.id}`);
    if (refused) await this.store.delete([`nosid:${record.id}`, `nos:${refused.at}|${record.id}`]);
    await this.patchContacts(record.contactKeys, (c) => {
      if (c.lastSequenceAt && c.lastSequenceAt !== nowIso) c.prevSequenceAt = c.lastSequenceAt;
      else delete c.prevSequenceAt;
      c.lastSequenceAt = nowIso;
      c.seqIds = [record.id, ...(c.seqIds ?? []).filter((x) => x !== record.id)].slice(0, 5);
    });
    return { created: true, seq: record };
  }

  /** A completed journey that started nothing, for the report and the booking history. */
  private async noStart(id: string, reason: ReviewNoStartReason): Promise<{ ok: boolean }> {
    if (!id || !reason) return { ok: false };
    if (await this.store.get(`seq:${id}`)) return { ok: true };
    const at = this.now().toISOString();
    const before = await this.store.get<{ at: string }>(`nosid:${id}`);
    if (before) await this.store.delete(`nos:${before.at}|${id}`);
    await this.store.put({ [`nos:${at}|${id}`]: { at, reason }, [`nosid:${id}`]: { at, reason } });
    return { ok: true };
  }

  /** Stages whose time has come: at most one per sequence and one per customer per run. */
  private async due(limit: number): Promise<{ items: ReviewDueItem[] }> {
    const nowIso = this.now().toISOString();
    const listed = await this.store.list({ prefix: "due:", end: `due:${nowIso}|\uffff`, limit: 200 });
    const items: ReviewDueItem[] = [];
    const seenSeq = new Set<string>();
    const seenContact = new Set<string>();
    for (const key of listed.keys()) {
      if (items.length >= limit) break;
      const [dueAt, id, stageText] = key.slice(4).split("|");
      const stage = Number(stageText) as ReviewStageNo;
      const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
      const st = seq?.stages[stage];
      if (!seq || !st || seq.status !== "active" || st.status !== "scheduled" || st.dueAt !== dueAt) {
        await this.store.delete(key); // stale index entry
        continue;
      }
      if (seenSeq.has(id) || seq.contactKeys.some((k) => seenContact.has(k))) continue;
      seenSeq.add(id);
      for (const k of seq.contactKeys) seenContact.add(k);
      items.push({ seq, stage });
    }
    return { items };
  }

  /** Take a stage for sending. Only one caller can ever win it. */
  private async claim(id: string, stage: ReviewStageNo): Promise<{ ok: boolean; seq?: ReviewSequenceRecord }> {
    const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
    const st = seq?.stages[stage];
    if (!seq || !st || seq.status !== "active" || st.status !== "scheduled") return { ok: false };
    await this.store.delete(this.dueKey(st.dueAt, id, stage));
    st.status = "claimed";
    st.claimedAt = this.now().toISOString();
    await this.store.put(`seq:${id}`, seq);
    return { ok: true, seq };
  }

  private async defer(id: string, stage: ReviewStageNo, until: string): Promise<{ ok: boolean }> {
    const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
    const st = seq?.stages[stage];
    if (!seq || !st || st.status !== "scheduled" || !Number.isFinite(Date.parse(until))) return { ok: false };
    await this.store.delete(this.dueKey(st.dueAt, id, stage));
    st.dueAt = new Date(Date.parse(until)).toISOString();
    await this.store.put({ [`seq:${id}`]: seq, [this.dueKey(st.dueAt, id, stage)]: 1 });
    return { ok: true };
  }

  /** End a sequence: every stage still waiting is cancelled, on both channels at once. */
  private async end(seq: ReviewSequenceRecord, reason: ReviewStopReason, note?: string): Promise<void> {
    if (seq.status === "ended") return;
    const drop: string[] = [];
    for (const n of REVIEW_STAGE_NUMBERS) {
      const st = seq.stages[n];
      if (st.status === "scheduled") {
        drop.push(this.dueKey(st.dueAt, seq.id, n));
        st.status = "cancelled";
        st.cancelledAt = this.now().toISOString();
      }
    }
    seq.status = "ended";
    seq.endedAt = this.now().toISOString();
    seq.endReason = reason;
    // Nothing more will be sent, so the address and number are no longer needed here. The customer's
    // stop list and cooldown are kept under one-way keys, and the booking keeps its own details.
    delete seq.email;
    delete seq.mobile;
    if (note) seq.endNote = note.slice(0, 200);
    this.note(seq, reason === "finished" ? "Sequence finished" : `Sequence stopped: ${reason}`);
    if (drop.length) await this.store.delete(drop);
    await this.store.put(`seq:${seq.id}`, seq);
  }

  /** After a stage outcome: end the sequence when the first request never went, or nothing is left. */
  private async settle(seq: ReviewSequenceRecord): Promise<void> {
    if (seq.status !== "active") return;
    const first = seq.stages[1];
    if (first.status === "failed" || first.status === "skipped" || first.status === "off") return this.end(seq, "no_channel");
    if (reviewSequenceHasPending(seq)) return;
    // Every message has gone. If the last word from WhatsApp is only "accepted", wait for its outcome.
    const until = this.whatsAppOutcomeDue(seq);
    if (until !== null && until > this.now().getTime()) {
      await this.store.put(`wait:${new Date(until).toISOString()}|${seq.id}`, 1);
      return;
    }
    return this.end(seq, "finished");
  }

  /** When the wait for a WhatsApp message's delivery outcome ends, or null when none is awaited. */
  private whatsAppOutcomeDue(seq: ReviewSequenceRecord): number | null {
    let until: number | null = null;
    for (const n of REVIEW_STAGE_NUMBERS) {
      const st = seq.stages[n];
      if (st.status !== "sent" || (st.sentVia ?? st.channel) !== "whatsapp" || st.delivery !== "accepted") continue;
      const sentMs = Date.parse(st.sentAt ?? "");
      if (Number.isFinite(sentMs)) until = Math.max(until ?? 0, sentMs + WHATSAPP_OUTCOME_WAIT_MS);
    }
    return until;
  }

  /** Hourly: sequences that were only waiting for WhatsApp's delivery news, and have waited long enough. */
  private async settleWaiting(): Promise<{ ended: number }> {
    const listed = await this.store.list({ prefix: "wait:", end: `wait:${this.now().toISOString()}|\uffff`, limit: 100 });
    let ended = 0;
    for (const key of listed.keys()) {
      await this.store.delete(key);
      const seq = await this.store.get<ReviewSequenceRecord>(`seq:${key.slice(key.indexOf("|") + 1)}`);
      if (!seq || seq.status !== "active") continue;
      await this.settle(seq);
      // settle() changes the record it is given.
      if ((seq.status as ReviewSequenceRecord["status"]) === "ended") ended += 1;
    }
    return { ended };
  }

  private async result(id: string, stage: ReviewStageNo, outcome: ReviewStageOutcome): Promise<{ ok: boolean; seq?: ReviewSequenceRecord }> {
    const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
    const st = seq?.stages[stage];
    if (!seq || !st || !outcome) return { ok: false };
    // Only a claimed stage has an outcome to record (an owner's manual send claims first too).
    if (st.status !== "claimed") return { ok: false, seq };
    const nowIso = this.now().toISOString();
    if (outcome.kind === "sent") {
      st.status = "sent";
      st.sentAt = nowIso;
      st.sentVia = outcome.via;
      st.delivery = outcome.delivery ?? "accepted";
      if (outcome.fallbackReason) st.fallbackReason = outcome.fallbackReason;
      if (outcome.sendKey) st.sendKey = outcome.sendKey;
      if (outcome.byOwner) st.byOwner = true;
      delete st.error;
      if (outcome.messageId) {
        st.messageId = outcome.messageId;
        await this.store.put(`msg:${outcome.messageId}`, { id, stage });
      }
      this.note(seq, `Stage ${stage} sent by ${outcome.via === "email" ? "email" : "WhatsApp"}${outcome.fallbackReason ? " (instead of WhatsApp)" : ""}${outcome.byOwner ? ", by you" : ""}`);
      await this.patchContacts(seq.contactKeys, (c) => {
        c.lastMessageAt = nowIso;
        if (outcome.via === "whatsapp") c.lastWhatsAppAt = nowIso;
      });
    } else if (outcome.kind === "retry") {
      st.status = "scheduled";
      st.attempts = (st.attempts ?? 0) + 1;
      st.error = cleanError(outcome.error);
      st.dueAt = new Date(Date.parse(outcome.nextAt)).toISOString();
      delete st.claimedAt;
      await this.store.put(this.dueKey(st.dueAt, id, stage), 1);
    } else if (outcome.kind === "failed") {
      st.status = "failed";
      st.failedAt = nowIso;
      st.error = cleanError(outcome.error);
      this.note(seq, `Stage ${stage} failed`);
    } else if (outcome.kind === "skipped" && seq.status === "ended") {
      // Held by the email service while the sequence was stopped, and never sent.
      st.status = "cancelled";
      st.cancelledAt = nowIso;
      delete st.skipReason;
      this.note(seq, `Stage ${stage} not sent: the sequence had been stopped`);
    } else if (outcome.kind === "skipped") {
      st.status = "skipped";
      st.skipReason = outcome.reason;
      this.note(seq, `Stage ${stage} skipped: ${outcome.reason}`);
    } else {
      st.error = cleanError(outcome.error);
      st.sentVia = outcome.via;
      if (outcome.sendKey) st.sendKey = outcome.sendKey;
      if (outcome.fallbackReason) st.fallbackReason = outcome.fallbackReason;
    }
    await this.store.put(`seq:${id}`, seq);
    await this.settle(seq);
    // The held first email of a reopened journey was never sent after all: the customer was not asked.
    if (outcome.kind !== "sent") await this.forgetNeverAsked(seq);
    if (outcome.kind === "sent" && outcome.messageId) {
      // WhatsApp's failure report for this very message arrived before its send was saved here.
      const early = await this.store.get<DeliveryInput>(`pend:${outcome.messageId}`);
      if (early) {
        await this.store.delete(`pend:${outcome.messageId}`);
        await this.delivery({ ...early, messageId: outcome.messageId, holdIfUnknown: false, deferEmailTo: early.deferEmailTo ?? nowIso });
        return { ok: true, seq: (await this.store.get<ReviewSequenceRecord>(`seq:${id}`)) ?? seq };
      }
    }
    return { ok: true, seq };
  }

  /** The email service is holding this stage's email and will not send it: keep the reason for the history. */
  private async heldSkip(id: string, stage: ReviewStageNo, reason: ReviewStageSkipReason): Promise<{ ok: boolean }> {
    const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
    const st = seq?.stages[stage];
    if (!seq || !st || st.status !== "claimed" || !reason) return { ok: false };
    st.skipReason = reason;
    await this.store.put(`seq:${id}`, seq);
    return { ok: true };
  }

  /** Sequences still open. A sequence lives at most about five weeks after its journey. */
  private async activeSequences(): Promise<ReviewSequenceRecord[]> {
    const since = new Date(this.now().getTime() - 60 * DAY_MS).toISOString();
    const listed = await this.store.list({ prefix: "at:", start: `at:${since}` });
    const ids = [...listed.keys()].map((key) => `seq:${key.slice(key.indexOf("|") + 1)}`);
    const out: ReviewSequenceRecord[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = await this.store.get<ReviewSequenceRecord>(ids.slice(i, i + 100));
      for (const seq of batch.values()) if (seq.status === "active") out.push(seq);
    }
    return out;
  }

  private async find(input: { id?: string; journeyToken?: string }): Promise<ReviewSequenceRecord | null> {
    let id = String(input.id ?? "").trim();
    if (!id && input.journeyToken) id = (await this.store.get<string>(`jt:${String(input.journeyToken).trim()}`)) ?? "";
    return id ? (await this.store.get<ReviewSequenceRecord>(`seq:${id}`)) ?? null : null;
  }

  private async stopOne(input: { id?: string; journeyToken?: string; reason: ReviewStopReason; note?: string }): Promise<{ stopped: boolean; seq?: ReviewSequenceRecord }> {
    const seq = await this.find(input);
    if (!seq) return { stopped: false };
    if (seq.status === "ended") return { stopped: false, seq };
    await this.end(seq, input.reason, input.note);
    await this.forgetNeverAsked(seq);
    return { stopped: true, seq };
  }

  /**
   * Completed by mistake and reopened before anything went (or while its first email was still
   * held, and that email was then never sent): the customer was never asked, so the sequence does
   * not count towards their cooldown and the journey can be asked properly when it is completed again.
   */
  private async forgetNeverAsked(seq: ReviewSequenceRecord): Promise<void> {
    if (seq.status !== "ended" || seq.endReason !== "journey_reopened") return;
    if (!REVIEW_STAGE_NUMBERS.every((n) => seq.stages[n].status !== "sent" && seq.stages[n].status !== "claimed")) return;
    await this.patchContacts(seq.contactKeys, (c) => {
      if (c.lastSequenceAt !== seq.createdAt) return;
      if (c.prevSequenceAt) c.lastSequenceAt = c.prevSequenceAt;
      else delete c.lastSequenceAt;
      delete c.prevSequenceAt;
    });
  }

  /** Master off, emergency stop, or one stage switched off: cancel what is waiting, for good. */
  private async stopAll(reason: ReviewStopReason, onlyStage?: ReviewStageNo): Promise<{ sequences: number; messages: number }> {
    const listed = await this.store.list({ prefix: "due:" });
    let sequences = 0;
    let messages = 0;
    const done = new Set<string>();
    for (const key of listed.keys()) {
      const [, id, stageText] = key.slice(4).split("|");
      const stage = Number(stageText) as ReviewStageNo;
      const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
      if (!seq || seq.status !== "active") {
        await this.store.delete(key);
        continue;
      }
      if (onlyStage === 1) {
        // The initial request was switched off: without it there is nothing to remind anyone of.
        if (stage !== 1 || seq.stages[1].status !== "scheduled" || done.has(id)) continue;
        done.add(id);
        messages += REVIEW_STAGE_NUMBERS.filter((n) => seq.stages[n].status === "scheduled").length;
        sequences += 1;
        await this.end(seq, reason);
        continue;
      }
      if (onlyStage) {
        if (stage !== onlyStage || seq.stages[stage].status !== "scheduled") continue;
        seq.stages[stage].status = "cancelled";
        seq.stages[stage].cancelledAt = this.now().toISOString();
        seq.stages[stage].skipReason = "stage_off";
        this.note(seq, `Stage ${stage} cancelled: switched off`);
        await this.store.delete(key);
        await this.store.put(`seq:${id}`, seq);
        messages += 1;
        await this.settle(seq);
        continue;
      }
      if (done.has(id)) continue;
      done.add(id);
      messages += REVIEW_STAGE_NUMBERS.filter((n) => seq.stages[n].status === "scheduled").length;
      sequences += 1;
      await this.end(seq, reason);
    }
    if (!onlyStage) {
      // Sequences with nothing left to send that were only waiting for WhatsApp's delivery news:
      // closed too, so a late failure cannot bring an email after a stop.
      const waiting = await this.store.list({ prefix: "wait:" });
      for (const key of waiting.keys()) {
        await this.store.delete(key);
        const id = key.slice(key.indexOf("|") + 1);
        if (done.has(id)) continue;
        const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
        if (seq && seq.status === "active") {
          done.add(id);
          await this.end(seq, reason);
        }
      }
    }
    if (!onlyStage || onlyStage === 1) {
      // A message already handed to the email service has no entry in the lists above. Its sequence
      // is closed here, so the email is refused when it is re-checked before leaving.
      for (const seq of await this.activeSequences()) {
        if (done.has(seq.id)) continue;
        const handedOver = REVIEW_STAGE_NUMBERS.filter((n) => seq.stages[n].status === "claimed");
        if (onlyStage === 1 ? seq.stages[1].status !== "claimed" : false) continue;
        done.add(seq.id);
        messages += handedOver.length;
        sequences += 1;
        await this.end(seq, reason);
      }
    }
    return { sequences, messages };
  }

  // -------------------------------------------------------------------------
  // Customer and owner events
  // -------------------------------------------------------------------------

  private async endForContacts(keys: string[], reason: ReviewStopReason, note?: string): Promise<number> {
    const ids = new Set<string>();
    for (const key of keys) {
      const c = await this.store.get<ContactRecord>(`con:${key}`);
      for (const id of c?.seqIds ?? []) ids.add(id);
    }
    let ended = 0;
    for (const id of ids) {
      const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
      if (!seq || seq.status !== "active") continue;
      await this.end(seq, reason, note);
      ended += 1;
    }
    return ended;
  }

  private async optOutEvent(source: ReviewOptOutSource): Promise<void> {
    const at = this.now().toISOString();
    await this.store.put(`opt:${at}|${randomToken().slice(0, 6)}`, { at, source });
  }

  /**
   * Records from the public booking form, counted per visitor address (already hashed by the
   * caller). Held in memory only: a flood keeps this object awake, so the count holds for it, and
   * nothing about the visitor is stored.
   */
  private readonly publicRecords = new Map<string, { count: number; since: number }>();

  private publicRecordAllowed(from: string): boolean {
    const nowMs = this.now().getTime();
    if (this.publicRecords.size > 5000) this.publicRecords.clear();
    const entry = this.publicRecords.get(from);
    if (!entry || nowMs - entry.since >= 3_600_000) {
      this.publicRecords.set(from, { count: 1, since: nowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= PUBLIC_NOTICE_PER_HOUR;
  }

  private async contactEvent(input: ContactEventInput): Promise<{ ok: boolean; ended: number; limited?: boolean; refused?: "spam_complaint" | "not_found" | "customer_said" }> {
    const keys = (input.keys ?? []).filter(Boolean);
    if (!keys.length) return { ok: false, ended: 0 };
    if (input.from && !this.publicRecordAllowed(String(input.from).slice(0, 64))) return { ok: true, ended: 0, limited: true };
    const nowIso = this.now().toISOString();
    if (input.kind === "notice") {
      await this.patchContacts(keys, (c) => {
        c.noticeShownAt = c.noticeShownAt ?? nowIso;
      });
      return { ok: true, ended: 0 };
    }
    if (input.kind === "opted_out") {
      const before = await this.contactFacts(keys);
      await this.patchContacts(keys, (c) => {
        c.optedOutAt = c.optedOutAt ?? nowIso;
        c.optOutSource = strongerSource(c.optOutSource, input.source ?? "owner");
        c.optOutWith = linked(c.optOutWith, keys);
      });
      const ended = await this.endForContacts(keys, "opted_out");
      // Counted once per customer, however many times they say it. count false = a STOP that did
      // not answer a review reminder: honoured all the same, and only a review opt-out in the
      // figures if it stopped a sequence that was running.
      if (!before.optedOutAt && (input.count !== false || ended > 0)) await this.optOutEvent(input.source ?? "owner");
      return { ok: true, ended };
    }
    if (input.kind === "opted_in") {
      // The owner, at the customer's own request. A spam complaint is never undone.
      // The owner types an email address or a mobile number. The other one opted out with it.
      // Followed through every link, so the customer is not left opted out by the other one.
      const all = new Set(keys);
      const queue = [...keys];
      while (queue.length && all.size <= 24) {
        for (const other of (await this.store.get<ContactRecord>(`con:${queue.shift()}`))?.optOutWith ?? []) {
          if (all.has(other)) continue;
          all.add(other);
          queue.push(other);
        }
      }
      // onlySource: lift only an opt-out that came this way (START after a WhatsApp STOP).
      const only = input.onlySource;
      let complaint = false;
      let found = false;
      for (const key of all) {
        const c = await this.store.get<ContactRecord>(`con:${key}`);
        if (c?.optedOutAt && (!only || c.optOutSource === only)) found = true;
        if (c?.optOutSource === "spam_complaint") complaint = true;
      }
      if (complaint) return { ok: false, ended: 0, refused: "spam_complaint" };
      if (!found) return { ok: false, ended: 0, refused: "not_found" };
      for (const key of all) {
        const c = await this.store.get<ContactRecord>(`con:${key}`);
        if (!c?.optedOutAt || (only && c.optOutSource !== only)) continue;
        delete c.optedOutAt;
        delete c.optOutSource;
        delete c.optOutWith;
        await this.store.put(`con:${key}`, c);
      }
      return { ok: true, ended: 0 };
    }
    if (input.kind === "unreviewed") {
      // Only the owner's own mark is taken back. What the customer said themselves stays.
      let kept = false;
      for (const key of keys) {
        const c = await this.store.get<ContactRecord>(`con:${key}`);
        if (!c?.reviewedAt) continue;
        if (c.reviewedBy === "customer") {
          kept = true;
          continue;
        }
        delete c.reviewedAt;
        delete c.reviewedBy;
        await this.store.put(`con:${key}`, c);
      }
      return kept ? { ok: false, ended: 0, refused: "customer_said" } : { ok: true, ended: 0 };
    }
    if (input.kind === "messaged") {
      // A review request the owner sent by hand from the booking: it counts towards the cooldown.
      await this.patchContacts(keys, (c) => {
        c.lastMessageAt = nowIso;
        c.lastSequenceAt = nowIso;
      });
      return { ok: true, ended: 0 };
    }
    if (input.kind === "reviewed") {
      const by = input.by === "owner" ? "owner" : "customer";
      await this.patchContacts(keys, (c) => {
        c.reviewedAt = c.reviewedAt ?? nowIso;
        // Once the customer has said it themselves, it is theirs.
        if (c.reviewedBy !== "customer") c.reviewedBy = by;
      });
      return { ok: true, ended: await this.endForContacts(keys, "already_reviewed") };
    }
    if (input.kind === "suppressed") {
      await this.patchContacts(keys, (c) => {
        c.suppressedAt = nowIso;
        c.suppressLabel = String(input.label ?? "").slice(0, 120);
        c.suppressNote = String(input.note ?? "").slice(0, 200);
      });
      // A small index, so the owner's list never has to read every customer.
      await this.store.put(Object.fromEntries(keys.map((k) => [`sup:${k}`, 1])));
      return { ok: true, ended: await this.endForContacts(keys, "suppressed", input.note) };
    }
    if (input.kind === "unsuppressed") {
      await this.patchContacts(keys, (c) => {
        delete c.suppressedAt;
        delete c.suppressLabel;
        delete c.suppressNote;
      });
      await this.store.delete(keys.map((k) => `sup:${k}`));
      return { ok: true, ended: 0 };
    }
    if (input.kind === "email_failed" || input.kind === "whatsapp_failed") {
      await this.patchContacts(keys, (c) => {
        if (input.kind === "email_failed") c.emailFailedAt = nowIso;
        else c.whatsappFailedAt = nowIso;
      });
      return { ok: true, ended: 0 };
    }
    return { ok: false, ended: 0 };
  }

  /**
   * A visit to a tracked link. "peek" reads without changing anything. A genuine "click" is saved
   * once and ends the sequence; a suspected scanner is saved apart and changes nothing else.
   */
  private async hit(token: string, kind: "click" | "reviewed" | "stop" | "peek", why?: string): Promise<HitResult> {
    const ref = token ? await this.store.get<{ id: string; stage: ReviewStageNo }>(`tok:${token}`) : undefined;
    const seq = ref ? await this.store.get<ReviewSequenceRecord>(`seq:${ref.id}`) : undefined;
    if (!ref || !seq) return { known: false };
    const st = seq.stages[ref.stage];
    const via = st.sentVia ?? st.channel;
    const base: HitResult = { known: true, stage: ref.stage, via, sentAt: st.sentAt ?? null, isTest: seq.isTest === true };
    const nowIso = this.now().toISOString();
    if (kind === "peek") return base;
    if (kind === "click") {
      if (why) {
        seq.suspectedHits = [...(seq.suspectedHits ?? []), { at: nowIso, stage: ref.stage, why: why.slice(0, 60) }].slice(-MAX_SUSPECTED_HITS);
        await this.store.put(`seq:${seq.id}`, seq);
        return { ...base, counted: false };
      }
      const first = !seq.click;
      if (first) {
        seq.click = { at: nowIso, stage: ref.stage, via };
        this.note(seq, `Review link tapped (stage ${ref.stage})`);
        await this.store.put(`seq:${seq.id}`, seq);
      }
      await this.end(seq, "clicked");
      return { ...base, counted: first };
    }
    if (kind === "reviewed") {
      await this.patchContacts(seq.contactKeys, (c) => {
        c.reviewedAt = c.reviewedAt ?? nowIso;
        c.reviewedBy = "customer";
      });
      if (seq.status === "ended") {
        // Nothing was left to stop. It still belongs on the booking's history.
        const line = "Customer said they have already left a review";
        if (!seq.events.some((e) => e.text === line)) {
          this.note(seq, line);
          await this.store.put(`seq:${seq.id}`, seq);
        }
      }
      await this.end(seq, "already_reviewed");
      await this.endForContacts(seq.contactKeys, "already_reviewed");
      return { ...base, counted: true };
    }
    const before = await this.contactFacts(seq.contactKeys);
    await this.patchContacts(seq.contactKeys, (c) => {
      c.optedOutAt = c.optedOutAt ?? nowIso;
      c.optOutSource = strongerSource(c.optOutSource, "email_link");
      c.optOutWith = linked(c.optOutWith, seq.contactKeys);
    });
    if (!before.optedOutAt) await this.optOutEvent("email_link");
    if (!seq.optOut) seq.optOut = { at: nowIso, source: "email_link" };
    await this.store.put(`seq:${seq.id}`, seq);
    await this.end(seq, "opted_out");
    await this.endForContacts(seq.contactKeys, "opted_out");
    return { ...base, counted: true };
  }

  /**
   * Delivery news from the email or WhatsApp service. A permanent failure retires that channel.
   * With fallbackToEmail, a WhatsApp message that could not be delivered hands its stage back as
   * claimed, for the Worker to send by email instead (once only).
   */
  private async delivery(input: DeliveryInput): Promise<{ ok: boolean; fallback?: ReviewDueItem; deferred?: boolean }> {
    let id = String(input.id ?? "");
    let stage = Number(input.stage) as ReviewStageNo;
    const nowIso = this.now().toISOString();
    const byMessage = !id && Boolean(input.messageId);
    if (byMessage) {
      const ref = await this.store.get<{ id: string; stage: ReviewStageNo }>(`msg:${input.messageId}`);
      if (!ref) {
        // Not a reminder known here. A failure can overtake the save of its own send by a moment,
        // so it is kept for a day and applied if that send is then recorded (see result()).
        if (input.status === "failed" && input.holdIfUnknown) {
          await this.store.put(`pend:${input.messageId}`, { ...input, holdIfUnknown: false, at: nowIso, ...(input.error ? { error: cleanError(input.error) } : {}) });
        }
        return { ok: false };
      }
      id = ref.id;
      stage = ref.stage;
    }
    const seq = id ? await this.store.get<ReviewSequenceRecord>(`seq:${id}`) : undefined;
    const st = seq?.stages[stage];
    if (!seq || !st || st.status !== "sent") return { ok: false };
    // News found by a WhatsApp message id only counts while that message is still this stage's send
    // (after an email fallback, a repeated report about the old WhatsApp message changes nothing).
    if (byMessage && ((st.sentVia ?? st.channel) !== "whatsapp" || st.messageId !== input.messageId)) return { ok: false };
    const rank: Record<ReviewDelivery, number> = { accepted: 0, delivered: 1, read: 2, bounced: 3, complained: 3, failed: 3 };
    if (st.delivery && rank[input.status] < rank[st.delivery]) return { ok: true }; // out-of-order news
    if (st.delivery === input.status) return { ok: true };
    st.delivery = input.status;
    if (input.status === "delivered") st.deliveredAt = st.deliveredAt ?? nowIso;
    if (input.status === "read") {
      st.deliveredAt = st.deliveredAt ?? nowIso;
      st.readAt = nowIso;
    }
    const bad = input.status === "bounced" || input.status === "complained" || input.status === "failed";
    if (bad) {
      st.failedAt = nowIso;
      if (input.error) st.error = cleanError(input.error);
      this.note(seq, `Stage ${stage} ${input.status}`);
    }
    await this.store.put(`seq:${id}`, seq);
    const viaNow = st.sentVia ?? st.channel;
    if (bad && viaNow === "whatsapp" && input.permanent !== false) {
      await this.patchContacts(seq.contactKeys.filter((k) => k.startsWith("p:")), (c) => {
        c.whatsappFailedAt = nowIso;
      });
    }
    if (bad && viaNow === "whatsapp" && input.fallbackToEmail && seq.status === "active" && !st.fallbackReason && seq.email) {
      const facts = await this.contactFacts(seq.contactKeys);
      if (!facts.emailFailedAt && !facts.optedOutAt && !facts.suppressedAt && !facts.reviewedAt) {
        // The WhatsApp message never arrived, so it no longer counts as this customer's last message,
        // and later news about it is not looked up again.
        await this.forgetFailedWhatsApp(seq, stage, st.sentAt);
        if (st.messageId) await this.store.delete(`msg:${st.messageId}`);
        delete st.messageId;
        delete st.delivery;
        delete st.failedAt;
        st.fallbackReason = "whatsapp_failed";
        const deferMs = Date.parse(String(input.deferEmailTo ?? ""));
        if (Number.isFinite(deferMs)) {
          // Outside the sending hours: the email waits for its turn like any other stage, and gets
          // every check a stage gets before it leaves.
          st.status = "scheduled";
          st.channel = "email";
          st.dueAt = new Date(deferMs).toISOString();
          delete st.sentAt;
          delete st.sentVia;
          delete st.claimedAt;
          this.note(seq, `Stage ${stage}: WhatsApp could not deliver, an email will go instead`);
          await this.store.put({ [`seq:${id}`]: seq, [this.dueKey(st.dueAt, id, stage)]: 1 });
          return { ok: true, deferred: true };
        }
        st.status = "claimed";
        st.claimedAt = nowIso;
        this.note(seq, `Stage ${stage}: WhatsApp could not deliver, sending by email instead`);
        await this.store.put(`seq:${id}`, seq);
        return { ok: true, fallback: { seq, stage } };
      }
    }
    // Delivery news for the last message can be what the sequence was waiting for.
    if (viaNow === "whatsapp" && seq.status === "active") await this.settle(seq);
    if (bad && input.permanent !== false) {
      const via = st.sentVia ?? st.channel;
      const keys = seq.contactKeys.filter((k) => k.startsWith(via === "email" ? "e:" : "p:"));
      await this.patchContacts(keys, (c) => {
        if (via === "email") c.emailFailedAt = nowIso;
        else c.whatsappFailedAt = nowIso;
      });
      // A spam complaint is the clearest opt-out there is. Recorded first, so the sequence's own
      // reason reads "opted out" and not "no way to reach the customer".
      if (input.status === "complained") {
        const before = await this.contactFacts(seq.contactKeys);
        await this.patchContacts(seq.contactKeys, (c) => {
          c.optedOutAt = c.optedOutAt ?? nowIso;
          c.optOutSource = "spam_complaint";
          c.optOutWith = linked(c.optOutWith, seq.contactKeys);
        });
        if (!before.optedOutAt) await this.optOutEvent("spam_complaint");
        await this.end(seq, "opted_out");
        await this.endForContacts(seq.contactKeys, "opted_out");
      }
      // The first request never arrived, so there is nothing to remind them of.
      if (stage === 1) await this.end(seq, "no_channel");
    }
    return { ok: true };
  }

  /** A WhatsApp message that never arrived stops counting as the customer's last review message. */
  private async forgetFailedWhatsApp(seq: ReviewSequenceRecord, stage: ReviewStageNo, sentAt: string | undefined): Promise<void> {
    if (!sentAt) return;
    const earlier = REVIEW_STAGE_NUMBERS.filter((n) => n !== stage && seq.stages[n].status === "sent")
      .map((n) => seq.stages[n].sentAt ?? "")
      .filter(Boolean)
      .sort()
      .pop();
    await this.patchContacts(seq.contactKeys, (c) => {
      if (c.lastMessageAt === sentAt) {
        if (earlier) c.lastMessageAt = earlier;
        else delete c.lastMessageAt;
      }
      if (c.lastWhatsAppAt === sentAt) delete c.lastWhatsAppAt;
    });
  }

  private async getOne(input: { id?: string; journeyToken?: string }): Promise<{ seq: ReviewSequenceRecord | null; noStart: { at: string; reason: ReviewNoStartReason } | null }> {
    const seq = await this.find(input);
    const id = String(input.id ?? "").trim();
    const noStart = !seq && id ? (await this.store.get<{ at: string; reason: ReviewNoStartReason }>(`nosid:${id}`)) ?? null : null;
    return { seq, noStart };
  }

  /** A line for the booking's review history (e.g. a manual send by the owner). */
  private async addNote(input: { id?: string; journeyToken?: string; text?: string }): Promise<{ ok: boolean }> {
    const seq = await this.find(input);
    const text = String(input.text ?? "").trim().slice(0, 160);
    if (!seq || !text) return { ok: false };
    this.note(seq, text);
    await this.store.put(`seq:${seq.id}`, seq);
    return { ok: true };
  }

  /** Stages handed over whose outcome is still unknown, for the Worker to look up. */
  private async claimedStages(): Promise<{ items: ReviewDueItem[] }> {
    const nowMs = this.now().getTime();
    const since = new Date(nowMs - 45 * DAY_MS).toISOString();
    const listed = await this.store.list({ prefix: "at:", start: `at:${since}` });
    const ids = [...listed.keys()].map((key) => `seq:${key.slice(key.indexOf("|") + 1)}`);
    const unknown: ReviewDueItem[] = [];
    const awaitingNews: ReviewDueItem[] = [];
    const delivered: ReviewDueItem[] = [];
    // Delivered emails are looked at on every fourth hourly run: often enough for a complaint, which
    // is also read at the last moment before any reminder leaves (recordLateEmailNews in the Worker).
    const watchDelivered = this.now().getUTCHours() % DELIVERED_WATCH_EVERY_HOURS === 0;
    for (let i = 0; i < ids.length; i += 100) {
      const batch = await this.store.get<ReviewSequenceRecord>(ids.slice(i, i + 100));
      for (const seq of batch.values()) {
        for (const n of REVIEW_STAGE_NUMBERS) {
          const st = seq.stages[n];
          if (st.status === "claimed") {
            unknown.push({ seq, stage: n });
            continue;
          }
          if (st.status !== "sent" || (st.sentVia ?? st.channel) !== "email" || !st.sendKey) continue;
          const age = nowMs - Date.parse(st.sentAt ?? "");
          if (st.delivery === "accepted" && age < 4 * DAY_MS) awaitingNews.push({ seq, stage: n });
          // Delivered is not the last word: a spam complaint or a late bounce comes afterwards.
          else if (watchDelivered && st.delivery === "delivered" && age < DELIVERED_WATCH_MS) delivered.push({ seq, stage: n });
        }
      }
    }
    // Unknown outcomes always come first and none is left out. Emails waiting for delivery news fill
    // what room is left, then delivered ones on watch for a complaint. Each list takes turns when it
    // is longer than its room, so none is passed over for good.
    const takeTurns = async (list: ReviewDueItem[], room: number, cursor: string): Promise<ReviewDueItem[]> => {
      if (list.length <= room) return list;
      if (room <= 0) return [];
      const from = ((await this.store.get<number>(cursor)) ?? 0) % list.length;
      await this.store.put(cursor, from + room);
      return [...list.slice(from), ...list.slice(0, from)].slice(0, room);
    };
    const room = Math.max(0, CLAIMED_LOOKUPS_PER_RUN - unknown.length);
    // The delivered ones keep a share (a third), so a long queue of new sends cannot starve them.
    const reserved = Math.min(delivered.length, Math.floor(room / 3));
    const news = await takeTurns(awaitingNews, room - reserved, "cur:news");
    const watch = await takeTurns(delivered, room - news.length, "cur:watch");
    return { items: [...unknown, ...news, ...watch] };
  }

  // -------------------------------------------------------------------------
  // Owner screens
  // -------------------------------------------------------------------------

  private async report(from: string, to: string): Promise<ReportData> {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return { sequences: [], noStarts: [], optOuts: [], google: { latest: null, atStart: null } };
    // A sequence can still be sending 30 days after its journey, so look back before the period.
    const lookback = new Date(fromMs - 75 * DAY_MS).toISOString();
    const listed = await this.store.list({ prefix: "at:", start: `at:${lookback}` });
    const sequences: ReviewSequenceRecord[] = [];
    const ids = [...listed.keys()].map((key) => `seq:${key.slice(key.indexOf("|") + 1)}`);
    for (let i = 0; i < ids.length; i += 100) {
      const batch = await this.store.get<ReviewSequenceRecord>(ids.slice(i, i + 100));
      for (const seq of batch.values()) sequences.push(seq);
    }
    const range = { start: new Date(fromMs).toISOString(), end: new Date(toMs).toISOString() };
    const noStarts = [...(await this.store.list<{ at: string; reason: ReviewNoStartReason }>({ prefix: "nos:", start: `nos:${range.start}`, end: `nos:${range.end}` })).values()];
    const optOuts = [...(await this.store.list<{ at: string; source: ReviewOptOutSource }>({ prefix: "opt:", start: `opt:${range.start}`, end: `opt:${range.end}` })).values()];
    // Counts are saved under UK dates. "latest" is the newest one inside the period.
    const endDay = todayLondonDate(new Date(toMs - 1));
    const latest = [...(await this.store.list<GoogleCount>({ prefix: "gc:", end: `gc:${endDay}\uffff`, reverse: true, limit: 1 })).values()][0] ?? null;
    // The count on the day the period began (or the nearest day before it). When counts were only
    // kept from part-way through the period, the first one inside it, so the date shown is honest.
    const startDay = todayLondonDate(new Date(fromMs));
    const before = [...(await this.store.list<GoogleCount>({ prefix: "gc:", end: `gc:${startDay}\uffff`, reverse: true, limit: 1 })).values()][0] ?? null;
    const atStart = before ?? [...(await this.store.list<GoogleCount>({ prefix: "gc:", start: `gc:${startDay}`, limit: 1 })).values()][0] ?? null;
    return { sequences, noStarts, optOuts, google: { latest, atStart } };
  }

  private async pending(limit: number): Promise<{ items: Array<{ id: string; ref?: string; firstName: string; stage: ReviewStageNo; channel: ReviewChannel; dueAt: string }>; total: number }> {
    const listed = await this.store.list({ prefix: "due:" });
    const items: Array<{ id: string; ref?: string; firstName: string; stage: ReviewStageNo; channel: ReviewChannel; dueAt: string }> = [];
    for (const key of listed.keys()) {
      if (items.length >= limit) break;
      const [dueAt, id, stageText] = key.slice(4).split("|");
      const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
      const stage = Number(stageText) as ReviewStageNo;
      if (!seq || seq.status !== "active" || seq.stages[stage]?.status !== "scheduled") continue;
      items.push({ id, ...(seq.ref ? { ref: seq.ref } : {}), firstName: seq.firstName, stage, channel: seq.stages[stage].channel, dueAt });
    }
    return { items, total: listed.size };
  }

  /** The newest sequences, for the owner's list. */
  private async recent(limit: number): Promise<{ items: ReviewSequenceRecord[] }> {
    const listed = await this.store.list({ prefix: "at:", reverse: true, limit: Math.min(Math.max(limit, 1), 100) });
    const ids = [...listed.keys()].map((key) => `seq:${key.slice(key.indexOf("|") + 1)}`);
    const found = ids.length ? await this.store.get<ReviewSequenceRecord>(ids) : new Map<string, ReviewSequenceRecord>();
    return { items: ids.map((id) => found.get(id)).filter((seq): seq is ReviewSequenceRecord => Boolean(seq)) };
  }

  private async suppressions(): Promise<{ items: Array<{ key: string; label: string; note: string; at: string }> }> {
    const listed = await this.store.list({ prefix: "sup:", limit: 500 });
    const items: Array<{ key: string; label: string; note: string; at: string }> = [];
    for (const indexKey of listed.keys()) {
      const key = indexKey.slice(4);
      const c = await this.store.get<ContactRecord>(`con:${key}`);
      if (c?.suppressedAt) items.push({ key, label: c.suppressLabel ?? "", note: c.suppressNote ?? "", at: c.suppressedAt });
      else await this.store.delete(indexKey); // stale index entry
    }
    items.sort((a, b) => (a.at < b.at ? 1 : -1));
    return { items };
  }

  /** Google's own review count, saved at most once a day by the existing daily read. */
  private async googleCount(date: string, count: number, rating?: number): Promise<{ ok: boolean }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(count) || count < 0) return { ok: false };
    await this.store.put(`gc:${date}`, { date, count, ...(Number.isFinite(rating) ? { rating } : {}) });
    return { ok: true };
  }

  /** Housekeeping: old sequences, tokens and report events go; cooldown matches go when the cooldown ends. */
  private async purge(cooldownDays: number): Promise<{ sequences: number; contacts: number }> {
    const nowMs = this.now().getTime();
    const cutoff = new Date(nowMs - RETENTION_DAYS * DAY_MS).toISOString();
    let sequences = 0;
    const old = await this.store.list({ prefix: "at:", end: `at:${cutoff}`, limit: 100 });
    for (const key of old.keys()) {
      const id = key.slice(key.indexOf("|") + 1);
      const seq = await this.store.get<ReviewSequenceRecord>(`seq:${id}`);
      if (seq) await this.dropIndexes(seq);
      await this.store.delete([key, `seq:${id}`]);
      sequences += 1;
    }
    const staleRefusals = await this.store.list({ prefix: "nos:", end: `nos:${cutoff}`, limit: 100 });
    for (const key of staleRefusals.keys()) await this.store.delete([key, `nosid:${key.slice(key.indexOf("|") + 1)}`]);
    const staleWaits = await this.store.list({ prefix: "wait:", end: `wait:${new Date(nowMs - 7 * DAY_MS).toISOString()}`, limit: 100 });
    if (staleWaits.size) await this.store.delete([...staleWaits.keys()]);
    const staleOptOuts = await this.store.list({ prefix: "opt:", end: `opt:${cutoff}`, limit: 100 });
    if (staleOptOuts.size) await this.store.delete([...staleOptOuts.keys()]);
    const gcCutoff = new Date(nowMs - 800 * DAY_MS).toISOString().slice(0, 10);
    const oldCounts = await this.store.list({ prefix: "gc:", end: `gc:${gcCutoff}`, limit: 100 });
    if (oldCounts.size) await this.store.delete([...oldCounts.keys()]);
    // WhatsApp failure reports kept for a send that was never recorded here (other messages' failures).
    const heldReports = await this.store.list<{ at?: string }>({ prefix: "pend:", limit: 100 });
    const staleReports = [...heldReports].filter(([, v]) => !v?.at || nowMs - Date.parse(v.at) > DAY_MS).map(([k]) => k);
    if (staleReports.length) await this.store.delete(staleReports);
    let contacts = 0;
    // Kept at least as long as a sequence can still be running, so a stop request can always find it.
    const cooldownEnd = new Date(nowMs - Math.max(cooldownDays, 45) * DAY_MS).toISOString();
    const noticeEnd = new Date(nowMs - RETENTION_DAYS * DAY_MS).toISOString();
    // Every customer record, a page at a time. A run that cannot finish carries on from the same
    // place next time, so none is left behind as the list grows.
    let after = (await this.store.get<string>("cur:purge")) ?? "con:";
    let finished = false;
    for (let page = 0; page < 40; page += 1) {
      const batch = await this.store.list<ContactRecord>({ prefix: "con:", startAfter: after, limit: 250 });
      for (const [key, c] of batch) {
        after = key;
        let changed = false;
        const lastAsked = c.lastMessageAt && (!c.lastSequenceAt || c.lastMessageAt > c.lastSequenceAt) ? c.lastMessageAt : c.lastSequenceAt;
        if (lastAsked && lastAsked < cooldownEnd) {
          delete c.lastSequenceAt;
          delete c.prevSequenceAt;
          delete c.lastMessageAt;
          delete c.lastWhatsAppAt;
          delete c.seqIds;
          changed = true;
        }
        if (c.noticeShownAt && c.noticeShownAt < noticeEnd) {
          delete c.noticeShownAt;
          changed = true;
        }
        if (!changed) continue;
        contacts += 1;
        if (Object.keys(c).length === 0) await this.store.delete(key);
        else await this.store.put(key, c);
      }
      if (batch.size < 250) {
        finished = true;
        break;
      }
    }
    if (finished) await this.store.delete("cur:purge");
    else await this.store.put("cur:purge", after);
    return { sequences, contacts };
  }
}

type GoogleCount = { date: string; count: number; rating?: number };

export type ContactEventInput = {
  keys: string[];
  kind: "notice" | "opted_out" | "opted_in" | "reviewed" | "unreviewed" | "messaged" | "suppressed" | "unsuppressed" | "email_failed" | "whatsapp_failed";
  source?: ReviewOptOutSource;
  /** opted_out only. false = honour it but leave it out of the opt-out figures. */
  count?: boolean;
  /** opted_in only: lift only an opt-out that came from this source. */
  onlySource?: ReviewOptOutSource;
  /** reviewed only: "owner" = the owner's own mark (which the owner can take back). Default: the customer said so. */
  by?: "owner" | "customer";
  label?: string;
  note?: string;
  /** Set only for records that arrive from the public booking form: the visitor's address, hashed. */
  from?: string;
};

export type DeliveryInput = {
  id?: string;
  stage?: ReviewStageNo;
  messageId?: string;
  status: ReviewDelivery;
  /** false = a temporary problem; anything else retires the channel for this customer. */
  permanent?: boolean;
  /** WhatsApp only: hand the stage back for an email fallback when that is still possible. */
  fallbackToEmail?: boolean;
  /**
   * With fallbackToEmail: do not hand the stage back now. Schedule the email for this time instead
   * (the next sending hour), to be sent by the normal run with all of its checks.
   */
  deferEmailTo?: string;
  /** A failed report for a message id not known here is kept for a day (see result()). */
  holdIfUnknown?: boolean;
  error?: string;
};

export type HitResult =
  | { known: false }
  | { known: true; stage: ReviewStageNo; via: ReviewChannel; sentAt: string | null; isTest: boolean; counted?: boolean };

export type ReportData = {
  sequences: ReviewSequenceRecord[];
  noStarts: Array<{ at: string; reason: ReviewNoStartReason }>;
  optOuts: Array<{ at: string; source: ReviewOptOutSource }>;
  google: { latest: GoogleCount | null; atStart: GoogleCount | null };
};
