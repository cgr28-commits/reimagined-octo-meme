/**
 * Answers a test's calls to named outside services, by host. Anything else goes to the test safety guard, which
 * blocks it and fails the test. Returns the calls made, and `restore`.
 */
export function mockOutside(answers: Record<string, (request: Request) => Response | Promise<Response>>) {
  const before = globalThis.fetch;
  const calls: { method: string; url: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const answer = answers[url.hostname];
    if (!answer) return before(input as RequestInfo, init);
    const request = new Request(input as RequestInfo, init);
    calls.push({ method: request.method, url: url.href });
    return answer(request);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = before; } };
}
