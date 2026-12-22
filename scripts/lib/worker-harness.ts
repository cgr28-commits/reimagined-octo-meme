/**
 * Runs the real Worker in-process for end-to-end checks: in-memory KV, the real Durable Object classes on
 * in-memory storage, and stand-ins for Stripe, Resend, Google Places and the road-route service.
 * Any other network call throws, so a check can never reach a live service.
 */
import { resolveWorkerBaseUrl } from "../../src/lib/worker-api";
import worker from "../../workers/addresses/src/index";
import { BookingChanges } from "../../workers/addresses/src/booking-changes-do";
import { BookingReservations } from "../../workers/addresses/src/booking-reservations-do";

export const ORIGIN = "https://www.myairporttaxini.co.uk";
export const OWNER_KEY = "owner-key-for-checks";

const API_HOST = new URL(resolveWorkerBaseUrl()).hostname;

export type MockSession = {
  id: string;
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid";
  amount_total: number;
  client_reference_id: string;
  created: number;
  expires_at: number;
};
export type MockEmail = { to: string; subject: string; text: string; html: string };

function memoryStorage() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    data,
    async get(key: string | string[]) {
      if (Array.isArray(key)) return new Map(key.filter((k) => data.has(k)).map((k) => [k, structuredClone(data.get(k))]));
      return data.has(key) ? structuredClone(data.get(key)) : undefined;
    },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") data.set(key, structuredClone(value));
      else for (const [k, v] of Object.entries(key)) data.set(k, structuredClone(v));
    },
    async delete(key: string | string[]) {
      for (const k of Array.isArray(key) ? key : [key]) data.delete(k);
      return true;
    },
    async list(opts: { prefix?: string; limit?: number; reverse?: boolean } = {}) {
      let rows = [...data].filter(([k]) => !opts.prefix || k.startsWith(opts.prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
      if (opts.reverse) rows = rows.reverse();
      return new Map(rows.slice(0, opts.limit ?? rows.length).map(([k, v]) => [k, structuredClone(v)]));
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at: number) {
      alarm = at;
    },
    async transaction<T>(fn: (txn: unknown) => Promise<T>) {
      return fn(this);
    },
  };
}

type DoClass = new (state: never, env: never) => { fetch(request: Request): Promise<Response> };
function namespace(cls: DoClass) {
  const made = new Map<string, { fetch(request: Request): Promise<Response> }>();
  let down = false;
  return {
    setDown: (value: boolean) => {
      down = value;
    },
    ns: {
      idFromName: (name: string) => name,
      get(name: string) {
        if (!made.has(name)) {
          let chain: Promise<unknown> = Promise.resolve();
          const state = {
            storage: memoryStorage(),
            blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
              const next = chain.then(fn, fn);
              chain = next.catch(() => undefined);
              return next;
            },
            waitUntil: () => undefined,
          };
          made.set(name, new cls(state as never, {} as never));
        }
        return {
          fetch: (input: string | Request, init?: RequestInit) => {
            if (down) return Promise.reject(new Error("Durable Object unavailable"));
            return made.get(name)!.fetch(input instanceof Request ? input : new Request(input, init));
          },
        };
      },
    } as unknown as DurableObjectNamespace,
  };
}

export function createWorkerHarness(extraEnv: Record<string, unknown> = {}) {
  const store = new Map<string, string>();
  const kv = {
    async get(key: string, type?: string | { type?: string }) {
      const v = store.get(key);
      const kind = typeof type === "string" ? type : type?.type;
      return v == null ? null : kind === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      return { keys: [...store.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;
  const reservations = namespace(BookingReservations as unknown as DoClass);
  const changes = namespace(BookingChanges as unknown as DoClass);
  const sessions = new Map<string, MockSession>();
  const emails: MockEmail[] = [];
  const stripeCalls: string[] = [];
  /** Road distance (metres) for a route: change it to make a journey dearer or cheaper. */
  const road = { metres: 32_000, seconds: 1_800 };
  const mail = { failing: false };

  const env = {
    TRACKING_STORE: kv,
    BOOKING_RESERVATIONS: reservations.ns,
    BOOKING_RESERVATIONS_MODE: "enforce",
    BOOKING_CHANGES: changes.ns,
    TRACKING_ADMIN_KEY: OWNER_KEY,
    OWNER_ACCESS_KEY: OWNER_KEY,
    GOOGLE_PLACES_API_KEY: "mock-google",
    PAYMENT_PROVIDER: "stripe",
    STRIPE_SECRET_KEY: "sk_live_mock",
    RESEND_API_KEY: "mock-email",
    BOOKING_TO_EMAIL: "owner@example.com",
    BOOKING_FROM_EMAIL: "bookings@example.com",
    ...extraEnv,
  };

  const session = (s: MockSession) => ({
    ...s,
    currency: "gbp",
    metadata: { checkout_reference: s.client_reference_id },
    payment_intent: s.status === "complete" ? { id: `pi_${s.id}`, status: "succeeded", created: s.created } : null,
  });
  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    // The website's own calls (its API client defaults to the live address) run against this harness instead.
    if (url.hostname === API_HOST) {
      const headers = new Headers(request.headers);
      headers.set("Origin", ORIGIN);
      return worker.fetch(new Request(request, { headers }), env as never, { waitUntil: () => undefined, passThroughOnException: () => undefined } as never);
    }
    if (url.hostname === "api.stripe.com") {
      const path = url.pathname.replace("/v1", "");
      stripeCalls.push(`${request.method} ${path}`);
      if (request.method === "POST" && path === "/checkout/sessions") {
        const form = new URLSearchParams(await request.text());
        const id = `cs_live_check${sessions.size + 1}`;
        const s: MockSession = {
          id,
          status: "open",
          payment_status: "unpaid",
          amount_total: Number(form.get("line_items[0][price_data][unit_amount]")),
          client_reference_id: form.get("client_reference_id") ?? "",
          created: Math.floor(Date.now() / 1000),
          expires_at: Number(form.get("expires_at")),
        };
        sessions.set(id, s);
        return Response.json(session(s));
      }
      const match = /^\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(path);
      const found = match ? sessions.get(decodeURIComponent(match[1]!)) : undefined;
      if (found && match![2]) {
        if (found.status !== "open") return Response.json({ error: { message: "Only open sessions can be expired" } }, { status: 400 });
        found.status = "expired";
      }
      if (found) return Response.json(session(found));
      throw new Error(`Unexpected Stripe call ${request.method} ${path}`);
    }
    if (url.hostname === "api.resend.com" && request.method === "POST") {
      if (mail.failing) return Response.json({ message: "mail is down" }, { status: 500 });
      const body = (await request.json()) as { to: string | string[]; subject: string; text?: string; html?: string };
      emails.push({ to: [body.to].flat().join(","), subject: body.subject, text: body.text ?? "", html: body.html ?? "" });
      return Response.json({ id: `email-${emails.length}` });
    }
    if (url.hostname === "places.googleapis.com") {
      const place = {
        id: "place-home",
        formattedAddress: "12 Example Street, Lisburn BT28 1AA, UK",
        displayName: { text: "12 Example Street" },
        types: ["street_address"],
        location: { latitude: 54.51, longitude: -6.05 },
        addressComponents: [{ longText: "BT28 1AA", types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }],
      };
      return Response.json(url.pathname.includes(":search") ? { places: [place] } : place);
    }
    if (url.pathname.includes("/route/v1/driving/")) return Response.json({ code: "Ok", routes: [{ distance: road.metres, duration: road.seconds }] });
    throw new Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  };
  globalThis.fetch = fetchMock as typeof fetch;

  async function call(method: "GET" | "POST", path: string, body?: unknown, options: { owner?: boolean | string } = {}) {
    const background: Promise<unknown>[] = [];
    const response = await worker.fetch(
      new Request(`https://worker.example${path}`, {
        method,
        headers: {
          Origin: ORIGIN,
          "Content-Type": "application/json",
          "CF-Connecting-IP": `198.51.100.${Math.floor(Math.random() * 250)}`,
          ...(options.owner ? { "X-Owner-Key": typeof options.owner === "string" ? options.owner : OWNER_KEY } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env as never,
      { waitUntil: (p: Promise<unknown>) => background.push(p), passThroughOnException: () => undefined } as never,
    );
    await Promise.allSettled(background);
    // Tests read whatever fields the route returns.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, data: (await response.json().catch(() => null)) as any };
  }

  return {
    env,
    kv,
    store,
    sessions,
    emails,
    stripeCalls,
    road,
    mail,
    reservations,
    changes,
    get: (path: string, options?: { owner?: boolean | string }) => call("GET", path, undefined, options),
    post: (path: string, body: unknown, options?: { owner?: boolean | string }) => call("POST", path, body, options),
    /** The customer pays the page: what Stripe would then report. */
    pay(checkoutId: string) {
      const s = sessions.get(checkoutId);
      if (!s || s.status !== "open") throw new Error(`Page ${checkoutId} cannot be paid`);
      s.status = "complete";
      s.payment_status = "paid";
    },
    openSessions: () => [...sessions.values()].filter((s) => s.status === "open"),
    emailsTo: (to: string) => emails.filter((e) => e.to.includes(to)),
  };
}
