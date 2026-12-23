/**
 * STAGING ONLY, rehearsal branches only (never merged). Staging's own Google key allows 150 place look-ups and 150 text
 * searches a day, and a rehearsal asks for the same few test addresses over and over. A good answer is kept for a day in
 * staging's own store and used again, so a full rehearsal fits the allowance without raising it. Refusals and errors are
 * never kept, so they still show. The live Worker does not use this file (it is reached only from preview-entry.ts).
 */
const KEEP_SECONDS = 24 * 3600;
const here = new Map<string, string>();

export async function rememberedGoogle(store: KVNamespace | undefined, request: Request, ask: (r: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(request.url);
  const kind = request.method === "GET" && url.pathname.startsWith("/v1/places/") ? "details" : request.method === "POST" && url.pathname === "/v1/places:searchText" ? "search" : null;
  if (!store || !kind) return ask(request);
  url.searchParams.delete("sessionToken");
  const body = kind === "search" ? await request.clone().text() : "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${url.pathname}?${url.searchParams}|${request.headers.get("X-Goog-FieldMask") ?? ""}|${body}`));
  const key = `preview-google:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const json = (text: string) => new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
  const known = here.get(key) ?? (await store.get(key).catch(() => null));
  if (known) {
    here.set(key, known);
    return json(known);
  }
  const answer = await ask(request);
  console.log(`[preview] google asked: ${kind} HTTP ${answer.status}`);
  if (answer.status !== 200) return answer;
  const text = await answer.text();
  here.set(key, text);
  await store.put(key, text, { expirationTtl: KEEP_SECONDS }).catch(() => undefined);
  return json(text);
}
