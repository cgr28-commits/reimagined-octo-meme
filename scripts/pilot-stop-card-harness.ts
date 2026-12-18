/**
 * Belfast–Dublin pilot card, on its own, in a real browser: an isolated harness.
 *
 * Serves the REAL card (bundled from src/components/OwnerSmartJourneyPanel.tsx) and the REAL owner pilot route
 * (handleOwnerCorridorPilot) over in-memory storage, with the real reservation-ledger class in memory. Nothing
 * here reaches Cloudflare, the live Worker or the live site: the card's API address is fixed to this harness when
 * the card is bundled, and the screenshot script blocks every request that is not for this harness.
 *
 *   npx tsx scripts/pilot-stop-card-harness.ts      # then: node scripts/pilot-stop-card-screens.mjs
 *
 * Test controls (GET, harness only):
 *   /harness/reset                 pilot on, no stop, ledger reachable
 *   /harness/ledger?mode=up|down   make the ledger unreachable, as an outage would
 *   /harness/fail-next?n=N         the next N ledger calls fail, then it works again
 *   /harness/copy?stopped=1|0      what THIS location's copy of the settings says (a lift still on its way)
 *   /harness/state                 the stop as the ledger and the settings copy hold it
 */
import { createServer, type IncomingMessage } from "node:http";
import { build } from "esbuild";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { handleOwnerCorridorPilot, PILOT_KEY, readCorridorPilot } from "../workers/addresses/src/smart-journey-pilot";

export const HARNESS_OWNER_KEY = "isolated-harness-owner-key";
const PORT = Number(process.env.PILOT_CARD_PORT || 8797);
const BASE = `http://127.0.0.1:${PORT}`;

/* In-memory settings store: the only storage this harness ever touches. */
const data = new Map<string, string>();
const kv = {
  async get(key: string, type?: string) {
    const v = data.get(key);
    return v == null ? null : type === "json" ? JSON.parse(v) : v;
  },
  async put(key: string, value: string) {
    data.set(key, value);
  },
  async delete(key: string) {
    data.delete(key);
  },
  async list(opts?: { prefix?: string }) {
    return { keys: [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

/* The real ledger class over in-memory storage, with a switch to make it unreachable. */
let ledgerDown = false;
let failNext = 0;
function ledgerNamespace(): DurableObjectNamespace {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ledgerDown) throw new Error("ledger unreachable (harness)");
        if (failNext > 0) {
          failNext--;
          throw new Error("ledger hiccup (harness)");
        }
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
}
let ns = ledgerNamespace();
const env = () => ({ TRACKING_STORE: kv, OWNER_ACCESS_KEY: HARNESS_OWNER_KEY, BOOKING_RESERVATIONS: ns });
const reset = () => {
  data.clear();
  ledgerDown = false;
  failNext = 0;
  ns = ledgerNamespace();
  data.set(PILOT_KEY, JSON.stringify({ enabled: true }));
};

async function bundleCard(): Promise<{ js: string; css: string }> {
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { BelfastDublinPilotControls } from "./src/components/OwnerSmartJourneyPanel";
    import s from "./src/components/OwnerSmartJourneyPanel.module.css";
    createRoot(document.getElementById("root")).render(
      createElement("div", { className: s.root }, createElement(BelfastDublinPilotControls, { ownerKey: ${JSON.stringify(HARNESS_OWNER_KEY)} })),
    );
  `;
  const out = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx", sourcefile: "pilot-card-entry.tsx" },
    bundle: true,
    write: false,
    outdir: "pilot-card-out",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    // The card's API address: this harness, never the live Worker.
    define: { "process.env": JSON.stringify({ NODE_ENV: "production", NEXT_PUBLIC_BOOKINGS_API_URL: `${BASE}/bookings`, NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD: "1" }) },
    logLevel: "error",
  });
  const js = out.outputFiles.find((f) => f.path.endsWith(".js"))?.text ?? "";
  const css = out.outputFiles.find((f) => f.path.endsWith(".css"))?.text ?? "";
  if (!js.includes(`${BASE}/bookings`)) throw new Error("The card was not bundled against this harness. Nothing was served.");
  return { js, css };
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

async function main() {
  reset();
  const { js, css } = await bundleCard();
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pilot card (isolated harness)</title><style>body{margin:0;padding:10px;background:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:16px}</style><style>${css}</style></head><body><div id="root"></div><script>${js.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;
  const routes: Record<string, "settings" | "stop" | "report"> = { "/owner/smart-journey/pilot": "settings", "/owner/smart-journey/pilot/stop": "stop", "/owner/smart-journey/pilot/report": "report" };

  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", BASE);
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    try {
      if (url.pathname === "/") return send(200, page, "text/html; charset=utf-8");
      if (url.pathname === "/harness/reset") return reset(), send(200, { ok: true });
      if (url.pathname === "/harness/ledger") return (ledgerDown = url.searchParams.get("mode") === "down"), send(200, { ok: true, ledgerDown });
      if (url.pathname === "/harness/fail-next") return (failNext = Math.max(0, Number(url.searchParams.get("n")) || 0)), send(200, { ok: true, failNext });
      if (url.pathname === "/harness/copy") {
        const current = await readCorridorPilot(kv);
        data.set(PILOT_KEY, JSON.stringify({ ...current, emergencyStop: url.searchParams.get("stopped") === "1" }));
        return send(200, { ok: true });
      }
      if (url.pathname === "/harness/state") {
        const ledger = ledgerDown ? null : await reservationLedger(ns).discountStopState().catch(() => null);
        return send(200, { ledgerStopped: ledger ? ledger.stopped : null, settingsCopyStopped: (await readCorridorPilot(kv)).emergencyStop });
      }
      const path = routes[url.pathname];
      if (path) {
        const body = req.method === "GET" || req.method === "HEAD" ? "" : await readBody(req);
        const headers = new Headers();
        for (const name of ["x-owner-key", "content-type"]) if (typeof req.headers[name] === "string") headers.set(name, req.headers[name] as string);
        const request = new Request(`${BASE}${url.pathname}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}) });
        const out = await handleOwnerCorridorPilot(request, env() as never, path, { offersLive: async () => true });
        return send(out.status, out.body);
      }
      return send(404, { error: "Not found (isolated harness)" });
    } catch (error) {
      return send(500, { error: error instanceof Error ? error.message : "harness error" });
    }
  }).listen(PORT, "127.0.0.1", () => console.log(`Pilot card harness on ${BASE} (in-memory; nothing live is reachable from here)`));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
