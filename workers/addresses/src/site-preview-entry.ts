/**
 * PREVIEW-ONLY entry for reimagined-octo-meme-sa-preview (wrangler.toml [env.preview]). The live Worker uses
 * src/index.ts and never loads this file.
 *
 * That preview reads the live booking store so its prices and availability are realistic. Until 22 Dec 2026 it
 * could also write to it. Here every write stays in this preview's own memory and is forgotten; keys that could
 * charge, message or publish are taken away; and only address and route lookups may leave.
 */
import { neverConnectAvailability } from "./availability-settings-read";
import worker, { MeetGreetCoordinator as LiveMeetGreetCoordinator } from "./index";

export * from "./index";

const LOOKUP_HOSTS = new Set([
  "places.googleapis.com",
  "maps.googleapis.com",
  "router.project-osrm.org",
  "routing.openstreetmap.de",
  "api.ideal-postcodes.co.uk",
  "api.getaddress.io",
]);
const LIVE_STORES = ["TRACKING_STORE", "BOOKING_COUNTER"] as const;
const REMOVED = /^(STRIPE_|SUMUP_|RESEND_|WEB3FORMS_|D360_|WHATSAPP_|GOOGLE_ADS_|GOOGLE_CALENDAR_|SOCIAL_|VOICE_|EMAIL$|PAYMENT_PROVIDER$)/;

type Stored = { value: string; metadata: unknown } | null;

/** Reads the live store; keeps every change to itself. */
export function readOnlyStore(live: KVNamespace): KVNamespace {
  const own = new Map<string, Stored>();
  const typed = (value: string, type?: string | { type?: string }) => {
    const kind = typeof type === "string" ? type : type?.type;
    return kind === "json" ? JSON.parse(value) : kind === "arrayBuffer" ? new TextEncoder().encode(value).buffer : kind === "stream" ? new Response(value).body : value;
  };
  return {
    async get(key: string, type?: never) {
      if (!own.has(key)) return live.get(key, type);
      const mine = own.get(key);
      return mine ? typed(mine.value, type) : null;
    },
    async getWithMetadata(key: string, type?: never) {
      if (!own.has(key)) return live.getWithMetadata(key, type);
      const mine = own.get(key);
      return { value: mine ? typed(mine.value, type) : null, metadata: mine?.metadata ?? null, cacheStatus: null };
    },
    async put(key: string, value: unknown, options?: { metadata?: unknown }) {
      own.set(key, { value: typeof value === "string" ? value : await new Response(value as BodyInit).text(), metadata: options?.metadata ?? null });
    },
    async delete(key: string) {
      own.set(key, null);
    },
    async list(options?: KVNamespaceListOptions) {
      const page = await live.list(options);
      const keys = page.keys.filter((k) => own.get(k.name) !== null);
      const added = options?.cursor
        ? []
        : [...own].filter(([name, v]) => v && name.startsWith(options?.prefix ?? "") && !keys.some((k) => k.name === name)).map(([name, v]) => ({ name, metadata: v!.metadata }));
      return { ...page, keys: [...keys, ...added] };
    },
  } as unknown as KVNamespace;
}

const isolated = new WeakMap<object, Record<string, unknown>>();
export function isolate(env: object): Record<string, unknown> {
  let safe = isolated.get(env);
  if (!safe) {
    safe = Object.fromEntries(Object.entries(env).filter(([name]) => !REMOVED.test(name)));
    for (const name of LIVE_STORES) if (safe[name]) safe[name] = readOnlyStore(safe[name] as KVNamespace);
    // It has its own coordinator beside the live store: his settings are only read from the store.
    if (safe.TRACKING_STORE) neverConnectAvailability(safe.TRACKING_STORE as KVNamespace);
    isolated.set(env, safe);
  }
  return safe;
}

let guarded = false;
export function allowOnlyLookups(): void {
  if (guarded) return;
  guarded = true;
  const real = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname.toLowerCase();
    if (LOOKUP_HOSTS.has(host)) return real(input as RequestInfo, init);
    console.warn("[preview] blocked outbound call", host);
    return Response.json({ error: "Switched off on this preview" }, { status: 403 });
  }) as typeof fetch;
}

// Its own storage, but handed the same environment, so it gets the safe one too.
export class MeetGreetCoordinator extends LiveMeetGreetCoordinator {
  constructor(state: DurableObjectState, env: never) {
    allowOnlyLookups();
    super(state, isolate(env) as never);
  }
}

export default {
  fetch(request: Request, env: object, ctx?: ExecutionContext): Promise<Response> {
    allowOnlyLookups();
    return worker.fetch(request, isolate(env) as never, ctx);
  },
  // No scheduled handler: this preview never runs the live jobs.
};
