/** In-memory stand-in for the Social Media Centre Durable Object. Used by tests and the screenshot harness only. */
import { SocialCentre } from "../../workers/addresses/src/social-centre-do";

export function memoryNamespace() {
  const data = new Map<string, unknown>();
  const storage = {
    async get(key: string) {
      return structuredClone(data.get(key));
    },
    async put(a: string | Record<string, unknown>, b?: unknown) {
      for (const [k, v] of typeof a === "string" ? [[a, b] as const] : Object.entries(a)) data.set(k, structuredClone(v));
    },
    async delete(k: string | string[]) {
      for (const x of [k].flat()) data.delete(x);
    },
    async list({ prefix }: { prefix: string }) {
      return new Map([...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)]));
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  const state = {
    storage,
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = queue.then(fn);
      queue = next.catch(() => undefined);
      return next;
    },
  };
  const object = new SocialCentre(state as never, {});
  const namespace = { idFromName: (n: string) => n, get: () => ({ fetch: (u: string, i: RequestInit) => object.fetch(new Request(u, i)) }) };
  return { data, object, namespace: namespace as unknown as DurableObjectNamespace };
}
