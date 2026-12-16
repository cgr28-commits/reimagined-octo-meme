/** Staging only: keeps Cloudflare's own fetch before staging-sandbox.ts replaces it. Must load before ./index. */
export const nativeFetch: typeof fetch = globalThis.fetch.bind(globalThis);
