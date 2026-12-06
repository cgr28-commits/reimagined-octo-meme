/**
 * Measures Cloudflare KV operations made by ONE run of the Worker's 5-minute cron, by caller.
 * Real Worker code, counting KV, empty-but-realistic data, all outbound HTTP stubbed (nothing sent).
 * Run: npx tsx scripts/measure-cron-kv.ts [preview|production] [emailCentre=0|1] [seedEmails=N]
 */
import { readFileSync } from "node:fs";
import worker from "../workers/addresses/src/index";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";

const [profile = "preview", ec = "1", seed = "0"] = process.argv.slice(2);
type Op = "list" | "get" | "put" | "delete";
const counts = new Map<string, number>();
function caller(): string {
  const stack = (new Error().stack ?? "").split("\n").slice(3);
  const frame = stack.find((l) => /workers\/addresses\/src\/|shared\//.test(l) && !/measure-cron-kv/.test(l)) ?? "?";
  const m = /(src|shared)\/([\w.-]+\.ts)/.exec(frame);
  return m ? m[2] : "?";
}
function countingKv(name: string): KVNamespace {
  const data = new Map<string, { value: string; metadata?: unknown }>();
  const bump = (op: Op) => {
    const k = `${op}\t${name}\t${caller()}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  };
  return {
    async get(key: string, type?: unknown) {
      bump("get");
      const v = data.get(key)?.value ?? null;
      if (v !== null && (type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json"))) return JSON.parse(v);
      return v;
    },
    async getWithMetadata(key: string) {
      bump("get");
      const e = data.get(key);
      return { value: e?.value ?? null, metadata: e?.metadata ?? null };
    },
    async put(key: string, value: string, opts?: { metadata?: unknown }) {
      bump("put");
      data.set(key, { value: String(value), metadata: opts?.metadata });
    },
    async delete(key: string) {
      bump("delete");
      data.delete(key);
    },
    async list(opts: { prefix?: string; limit?: number; cursor?: string } = {}) {
      bump("list");
      const keys = [...data.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort().slice(0, opts.limit ?? 1000);
      return { keys: keys.map((n) => ({ name: n, metadata: data.get(n)?.metadata })), list_complete: true, cursor: "" };
    },
    _data: data,
  } as unknown as KVNamespace;
}
function fakeDoNamespace(make?: (state: DurableObjectState) => { fetch(r: Request): Promise<Response> }): DurableObjectNamespace {
  const inst = new Map<string, { fetch(r: Request): Promise<Response> }>();
  const state = () => {
    const d = new Map<string, unknown>();
    return {
      storage: {
        get: async (k: string) => d.get(k),
        put: async (k: string, v: unknown) => void d.set(k, v),
        delete: async (k: string) => d.delete(k),
        list: async () => new Map(),
        setAlarm: async () => undefined,
        getAlarm: async () => null,
        deleteAlarm: async () => undefined,
      },
      blockConcurrencyWhile: <T,>(fn: () => Promise<T>) => fn(),
    } as unknown as DurableObjectState;
  };
  return {
    idFromName: (n: string) => n,
    newUniqueId: () => String(Math.random()),
    get: (id: string) => {
      if (!inst.has(id)) inst.set(id, make ? make(state()) : { fetch: async () => Response.json({}) });
      return inst.get(id)!;
    },
  } as unknown as DurableObjectNamespace;
}
const toml = readFileSync(profile === "production" ? "workers/addresses/wrangler.toml" : "workers/addresses/wrangler.bespoke-preview.toml", "utf8");
const vars: Record<string, string> = {};
const varsBlock = toml.split(/^\[vars\]$/m)[1]?.split(/^\[/m)[0] ?? "";
for (const m of varsBlock.matchAll(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"/gm)) vars[m[1]] = m[2];
vars.EMAIL_CENTRE_ENABLED = ec;
const TRACKING_STORE = countingKv("TRACKING_STORE");
const env: Record<string, unknown> = {
  ...vars,
  TRACKING_STORE,
  BOOKING_COUNTER: countingKv("BOOKING_COUNTER"),
  EMAIL_LEDGER: fakeDoNamespace((s) => new EmailLedger(s)),
  RESEND_API_KEY: "re_measure_only",
};
for (const m of toml.matchAll(/^name = "([A-Z_]+)"\nclass_name/gm)) if (!env[m[1]]) env[m[1]] = fakeDoNamespace();

// Seed Email Centre records (as the old design would hold them) to show per-email list cost.
const now = Date.now();
for (let i = 0; i < Number(seed); i++) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now - (i % 3) * 86400_000));
  const at = new Date(now - (i % 3) * 86400_000).toISOString();
  (TRACKING_STORE as unknown as { _data: Map<string, unknown> })._data.set(`emailc:day:${day}:${at}:em_${i}`, {
    value: "1",
    metadata: { id: `em_${i}`, status: "delivered", type: "x", to: "a@b.c", subject: "s", createdAt: at, updatedAt: at, isTest: false, attempts: 1 },
  });
}
async function main() {
counts.clear();
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
const waits: Promise<unknown>[] = [];
const origLog = console.log, origErr = console.error, origWarn = console.warn;
console.log = console.error = console.warn = () => undefined;
await worker.scheduled!({ cron: "*/5 * * * *", scheduledTime: now } as ScheduledEvent, env as never, { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} } as never);
await Promise.allSettled(waits);
console.log = origLog; console.error = origErr; console.warn = origWarn;
globalThis.fetch = realFetch;
const rows = [...counts.entries()].map(([k, n]) => [...k.split("\t"), n] as [string, string, string, number]);
const sum = (op: string) => rows.filter((r) => r[0] === op).reduce((a, r) => a + r[3], 0);
console.log(JSON.stringify({ profile, emailCentre: ec, seedEmails: Number(seed), perRun: { list: sum("list"), get: sum("get"), put: sum("put"), delete: sum("delete") }, byCaller: rows.sort((a, b) => b[3] - a[3]) }));
}
main().catch((e) => { console.error(e); process.exit(1); });
