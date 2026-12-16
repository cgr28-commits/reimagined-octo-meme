/**
 * Test-only stand-in for the QuoteLeadCoordinator Durable Object binding. It runs the REAL
 * QuoteLeadCoordinator class against an in-memory storage, and serialises blockConcurrencyWhile the
 * way Cloudflare does, so atomic claims and holds behave as in production. `delayMs` adds random
 * storage latency to shake out races.
 */
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";

function fakeState(delayMs: number): DurableObjectState {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const pause = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, Math.random() * delayMs)) : Promise.resolve());
  const state = {
    storage: {
      async get<T>(key: string) {
        await pause();
        const v = data.get(key);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(key: string, value: unknown) {
        await pause();
        data.set(key, structuredClone(value));
      },
      async delete(key: string) {
        return data.delete(key);
      },
      async deleteAll() {
        data.clear();
      },
      async setAlarm(at: number) {
        alarm = at;
      },
      async getAlarm() {
        return alarm;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  return state as unknown as DurableObjectState;
}

export function fakeQuoteLeadCoordinatorNamespace(opts: { delayMs?: number } = {}): DurableObjectNamespace & { requests: string[] } {
  const instances = new Map<string, QuoteLeadCoordinator>();
  const requests: string[] = [];
  const ns = {
    requests,
    idFromName: (name: string) => name,
    get: (id: string) => {
      if (!instances.has(id)) instances.set(id, new QuoteLeadCoordinator(fakeState(opts.delayMs ?? 0)));
      const instance = instances.get(id)!;
      return {
        fetch: async (url: string, init?: RequestInit) => {
          requests.push(`${id} ${new URL(url).pathname}`);
          return instance.fetch(new Request(url, init));
        },
      };
    },
  };
  return ns as unknown as DurableObjectNamespace & { requests: string[] };
}
