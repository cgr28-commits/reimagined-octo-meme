/**
 * EmailIndex Durable Object (one instance, "index"): the Email Centre's list and its
 * background schedule. Replaces the Workers KV mirror and the 5-minute KV scans
 * (owner request, 6 Dec 2026: staging hit "KV list() limit exceeded for the day").
 *
 * Storage (SQLite-backed key-value API, billed as DO rows, not as Workers KV):
 *   r:<id>                 one row per email (summary, send key, version, dueAt)
 *   t:<createdAt>:<id>     time index for the owner list (newest first)
 *   due:<dueAt>:<id>       only emails that need background work
 *
 * - Updates are versioned: an older update never overwrites a newer one, so updates that
 *   arrive out of order (two Workers, retries) cannot corrupt the index.
 * - ONE alarm, set to the earliest due time. No due emails = no alarm = no background
 *   processing at all. Each alarm handles at most a small batch, then sets the next one.
 * - The email records themselves stay in their EmailLedger objects (never pruned, so a
 *   send key can never be sent twice); the index keeps 90 days for the owner list.
 */

import type { EmailIndexRow } from "../shared/email-ledger";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export const EMAIL_INDEX_NAME = "index";
export const INDEX_RETENTION_MS = 90 * 86400_000;
/** At most this many emails per alarm; the rest follow in the next alarm. */
export const SWEEP_BATCH = 10;
/** Alarms never fire closer together than this. */
const MIN_ALARM_GAP_MS = 30_000;
/** After a provider outage or a Cloudflare error, wait at least this long. */
const BACKOFF_ALARM_MS = 5 * 60_000;
const GET_CHUNK = 100;

export type EmailSweepResult = { checked: number; attempted: number; deferred?: boolean };
export type EmailSweepRunner = (env: unknown, opts?: { limit?: number }) => Promise<EmailSweepResult>;
/** While the provider looks down: one probe email per step, 5, 10, 20, 40, then 60 minutes apart. */
const OUTAGE_STEP_MS = (level: number) => Math.min(60, 5 * 2 ** Math.max(level - 1, 0)) * 60_000;

const rowKey = (id: string) => `r:${id}`;
const timeKey = (createdAt: string, id: string) => `t:${createdAt}:${id}`;
const dueKey = (dueAt: string, id: string) => `due:${dueAt}:${id}`;

export class EmailIndex implements DurableObject {
  /** Set by index.ts: runs the due emails (kept out of this file to avoid an import cycle). */
  static sweepRunner: EmailSweepRunner | null = null;

  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: unknown = {},
  ) {}

  protected now(): Date {
    return new Date();
  }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.split("/").pop();
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    switch (action) {
      case "upsert":
        return this.upsert(body.row as EmailIndexRow);
      case "list":
        return this.list(body);
      case "get":
        return this.getRow(String(body.id ?? ""));
      case "due":
        return this.due(body);
      case "stats":
        return this.stats();
      default:
        return json({ error: "Unknown action" }, 404);
    }
  }

  private upsert(row: EmailIndexRow | undefined): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!row || typeof row.id !== "string" || !/^em_[0-9a-f]{16}$/.test(row.id) || typeof row.version !== "number") return json({ error: "Invalid row" }, 400);
      const existing = await this.ctx.storage.get<EmailIndexRow>(rowKey(row.id));
      if (existing && existing.version >= row.version) return json({ changed: false });
      const writes: Record<string, unknown> = { [rowKey(row.id)]: row };
      if (!existing) writes[timeKey(row.createdAt, row.id)] = row.id;
      if (row.dueAt && row.dueAt !== existing?.dueAt) writes[dueKey(row.dueAt, row.id)] = row.id;
      await this.ctx.storage.put(writes);
      if (existing?.dueAt && existing.dueAt !== row.dueAt) await this.ctx.storage.delete(dueKey(existing.dueAt, row.id));
      await this.prune();
      await this.scheduleAlarm(false);
      return json({ changed: true });
    });
  }

  private async rowsFor(ids: string[]): Promise<EmailIndexRow[]> {
    const out: EmailIndexRow[] = [];
    for (let i = 0; i < ids.length; i += GET_CHUNK) {
      const got = await this.ctx.storage.get<EmailIndexRow>(ids.slice(i, i + GET_CHUNK).map(rowKey));
      for (const id of ids.slice(i, i + GET_CHUNK)) {
        const r = got.get(rowKey(id));
        if (r) out.push(r);
      }
    }
    return out;
  }

  /** Newest first, between two ISO dates (inclusive), at most `limit` rows. */
  private async list(body: Record<string, unknown>): Promise<Response> {
    const from = String(body.from ?? "");
    const to = String(body.to ?? "");
    const limit = Math.min(Math.max(Number(body.limit) || 1000, 1), 2000);
    const keys = await this.ctx.storage.list<string>({ start: `t:${from}`, end: `t:${to}￿`, reverse: true, limit });
    return json({ rows: await this.rowsFor([...keys.values()]) });
  }

  private async getRow(id: string): Promise<Response> {
    if (!/^em_[0-9a-f]{16}$/.test(id)) return json({ row: null });
    return json({ row: (await this.ctx.storage.get<EmailIndexRow>(rowKey(id))) ?? null });
  }

  /** Emails whose background work is due now (oldest first). */
  private async due(body: Record<string, unknown>): Promise<Response> {
    const now = typeof body.now === "string" ? body.now : this.now().toISOString();
    const limit = Math.min(Math.max(Number(body.limit) || SWEEP_BATCH, 1), 50);
    const keys = await this.ctx.storage.list<string>({ prefix: "due:", end: `due:${now}￿`, limit });
    return json({ rows: await this.rowsFor([...keys.values()]) });
  }

  private async stats(): Promise<Response> {
    const due = await this.ctx.storage.list({ prefix: "due:", limit: 1000 });
    const alarm = await this.ctx.storage.getAlarm();
    return json({ pending: due.size, alarm: alarm ? new Date(alarm).toISOString() : null });
  }

  /** Drop a few index entries older than 90 days per update (the email records stay). */
  private async prune(): Promise<void> {
    const cutoff = new Date(this.now().getTime() - INDEX_RETENTION_MS).toISOString();
    const old = await this.ctx.storage.list<string>({ start: "t:", end: `t:${cutoff}`, limit: 5 });
    for (const [key, id] of old) {
      const row = await this.ctx.storage.get<EmailIndexRow>(rowKey(id));
      const del = [key, rowKey(id), ...(row?.dueAt ? [dueKey(row.dueAt, id)] : [])];
      await this.ctx.storage.delete(del);
    }
  }

  /** One alarm at the earliest due time; none when nothing is due. Skips no-op writes. */
  protected async scheduleAlarm(backoff: boolean, notBeforeMs = 0): Promise<void> {
    const first = await this.ctx.storage.list<string>({ prefix: "due:", limit: 1 });
    const current = await this.ctx.storage.getAlarm();
    if (first.size === 0) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const dueAt = Date.parse([...first.keys()][0].slice(4, 4 + 24));
    const outageUntil = (await this.ctx.storage.get<number>("outageUntil")) ?? 0;
    const floor = Math.max(this.now().getTime() + (backoff ? BACKOFF_ALARM_MS : MIN_ALARM_GAP_MS), notBeforeMs, outageUntil);
    const at = Math.max(Number.isNaN(dueAt) ? floor : dueAt, floor);
    // Keep an earlier alarm that is already set; only move it when the new time is sooner.
    if (current !== null && current <= at && current > this.now().getTime()) return;
    await this.ctx.storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    let backoff = false;
    try {
      const runner = EmailIndex.sweepRunner;
      if (runner) {
        // Provider outage: send ONE probe instead of the whole batch, and widen the gap
        // after each failed probe. The first success clears it and the queue resumes.
        const level = (await this.ctx.storage.get<number>("outageLevel")) ?? 0;
        const result = await runner(this.env, level > 0 ? { limit: 1 } : {});
        if (result.deferred) {
          const next = level + 1;
          await this.ctx.storage.put({ outageLevel: next, outageUntil: this.now().getTime() + OUTAGE_STEP_MS(next) });
        } else if (level > 0 && result.attempted > 0) {
          await this.ctx.storage.delete(["outageLevel", "outageUntil"]);
        }
      }
    } catch (error) {
      // A Cloudflare quota error or outage: nothing is lost (records stay in their
      // ledgers and the due index is unchanged); try again later.
      console.error("Email Centre alarm failed", error instanceof Error ? error.message : error);
      backoff = true;
    }
    await this.scheduleAlarm(backoff);
  }
}
