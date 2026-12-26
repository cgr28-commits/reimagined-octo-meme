/**
 * Second Google Ads HTTPS file for multi-source conversions on the "Paid Booking" website action.
 * Separate from the existing PAID BOOKING-SERVER file (google-ads-offline-feed.ts), which is
 * untouched: different address, different username and password, different KV keys.
 *
 *   GET  /ads/paid-bookings-multisource.csv   Basic auth — read by Google Data Manager daily
 *   GET  /owner/ads-msc-feed                  owner — address, username, password, start date, rows
 *   POST /owner/ads-msc-feed/rotate           owner — new password
 *   POST /owner/ads-msc-feed/start            owner — {"start":"YYYY-MM-DD"} or {"start":null} to stop
 *
 * Until the owner sets a start date the file has a header and no rows, so nothing is imported
 * by accident and no historical booking is ever sent.
 */
import { corsHeaders } from "../shared/google-places";
import {
  MULTISOURCE_FEED_LOOKBACK_DAYS,
  buildMultisourceCsv,
  multisourceRows,
  updateMultisourceLedger,
  type MultisourceExportLedger,
  type MultisourceFeedRecord,
} from "../shared/google-ads-multisource-feed";
import { parseBasicAuth, safeEqual } from "../shared/google-ads-offline-feed";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listRecentPaidBookings } from "./paid-booking-store";

type Env = DriverAuthEnv & { TRACKING_STORE?: KVNamespace };

export const MSC_FEED_PATH = "/ads/paid-bookings-multisource.csv";
const CREDENTIALS_KEY = "ads-msc-feed:credentials";
const START_KEY = "ads-msc-feed:start";
const LEDGER_KEY = "ads-msc-feed:ledger";
const LAST_FETCHED_KEY = "ads-msc-feed:last-fetched";
const USERNAME = "googleads-msc";

type Credentials = { username: string; password: string; createdAt: string };

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function randomPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(28);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

async function readCredentials(store: KVNamespace): Promise<Credentials | null> {
  const value = await store.get<Credentials>(CREDENTIALS_KEY, "json");
  return value?.username && value?.password ? value : null;
}

async function createCredentials(store: KVNamespace): Promise<Credentials> {
  const next = { username: USERNAME, password: randomPassword(), createdAt: new Date().toISOString() };
  await store.put(CREDENTIALS_KEY, JSON.stringify(next));
  return next;
}

async function readLedger(store: KVNamespace): Promise<MultisourceExportLedger> {
  return (await store.get<MultisourceExportLedger>(LEDGER_KEY, "json")) ?? {};
}

async function currentRows(store: KVNamespace, nowMs: number) {
  const [startIso, ledger] = await Promise.all([store.get(START_KEY), readLedger(store)]);
  const records = (await listRecentPaidBookings(store, {
    days: MULTISOURCE_FEED_LOOKBACK_DAYS,
    limit: 300,
  })) as unknown as MultisourceFeedRecord[];
  return { startIso, ledger, rows: multisourceRows(records, { nowMs, startIso, ledger }) };
}

export function isMultisourceFeedPath(pathname: string): boolean {
  return pathname === MSC_FEED_PATH;
}

export async function handleMultisourceFeed(request: Request, env: Env): Promise<Response> {
  const unauthorized = () =>
    new Response("Unauthorized", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="Google Ads conversions"', "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
    });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  if (!env.TRACKING_STORE) return new Response("Unavailable", { status: 503 });
  const store = env.TRACKING_STORE;
  const credentials = await readCredentials(store);
  const presented = parseBasicAuth(request.headers.get("Authorization"));
  if (!credentials || !presented || !safeEqual(presented.username, credentials.username) || !safeEqual(presented.password, credentials.password)) {
    return unauthorized();
  }
  const nowMs = Date.now();
  const { ledger, rows } = await currentRows(store, nowMs);
  const nowIso = new Date(nowMs).toISOString();
  // Only a real download (GET) is recorded; a HEAD check changes nothing.
  if (request.method === "GET") {
    await store.put(LEDGER_KEY, JSON.stringify(updateMultisourceLedger(ledger, rows, nowIso)));
    await store.put(LAST_FETCHED_KEY, nowIso);
  }
  return new Response(request.method === "HEAD" ? null : buildMultisourceCsv(rows), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'inline; filename="paid-bookings-multisource.csv"',
      "Cache-Control": "no-store, private",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

export function ownerMultisourceAction(pathname: string): "view" | "rotate" | "start" | null {
  const p = pathname.replace(/^\/api(?=\/owner\/)/, "").replace(/\/+$/, "");
  if (p === "/owner/ads-msc-feed") return "view";
  if (p === "/owner/ads-msc-feed/rotate") return "rotate";
  if (p === "/owner/ads-msc-feed/start") return "start";
  return null;
}

export async function handleOwnerMultisourceFeed(
  request: Request,
  env: Env,
  origin: string | null,
  action: "view" | "rotate" | "start",
): Promise<Response> {
  if (!ownerAuthorized(request, env)) return json({ error: "Unauthorized" }, 401, origin);
  if (!env.TRACKING_STORE) return json({ error: "Booking store unavailable" }, 503, origin);
  const store = env.TRACKING_STORE;
  if (action !== "view" && request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);

  if (action === "start") {
    const body = ((await request.json().catch(() => ({}))) ?? {}) as { start?: string | null };
    if (body.start === null) {
      await store.delete(START_KEY);
    } else {
      const day = String(body.start ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
        return json({ error: "Send start as YYYY-MM-DD, or null to stop." }, 400, origin);
      }
      await store.put(START_KEY, `${day}T00:00:00.000Z`);
    }
  }
  const credentials =
    action === "rotate" ? await createCredentials(store) : (await readCredentials(store)) ?? (await createCredentials(store));
  const { startIso, rows } = await currentRows(store, Date.now());
  return json(
    {
      url: `${new URL(request.url).origin}${MSC_FEED_PATH}`,
      username: credentials.username,
      password: credentials.password,
      startDate: startIso,
      lookbackDays: MULTISOURCE_FEED_LOOKBACK_DAYS,
      // Owner view: references, times and values only. Click IDs never leave the file.
      rows: rows.map((r) => ({ transactionId: r.transactionId, conversionTime: r.conversionTime, value: r.value, currency: r.currency })),
      lastFetchedAt: (await store.get(LAST_FETCHED_KEY)) || null,
    },
    200,
    origin,
  );
}
