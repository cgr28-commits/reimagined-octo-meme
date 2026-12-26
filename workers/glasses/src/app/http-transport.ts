import type { ActionRequest, ActionResult, DenyReason, Snapshot } from "../core/contract";
import { TransportError, type Transport } from "./transport";

/** Talks to the glasses Worker on the same address. The sign-in is an HttpOnly cookie this code cannot read. */
export function httpTransport(base: string, room: string): Transport {
  async function call(path: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(base + path, {
        signal,
        credentials: "same-origin",
        cache: "no-store",
        ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch {
      throw new TransportError("offline");
    }
    if (response.status === 401) throw new TransportError("denied", ((await response.json().catch(() => ({}))) as { denied?: DenyReason }).denied ?? "unknown_device");
    return response;
  }
  const read = async <T>(response: Response): Promise<T> => {
    if (!response.ok) throw new TransportError("server");
    return (await response.json().catch(() => Promise.reject(new TransportError("server")))) as T;
  };
  return {
    startPairing: async (signal) => read(await call("pair/start", signal, { room })),
    checkPairing: async (signal) => (await read<{ state: "waiting" | "expired" | "paired" }>(await call("pair/check", signal, {}))).state,
    snapshot: async (signal) => read<Snapshot>(await call("snapshot", signal)),
    act: async (request: ActionRequest, signal) => {
      const response = await call("step", signal, request);
      if (response.status !== 403 && !response.ok) throw new TransportError("server");
      return (await response.json()) as ActionResult;
    },
  };
}
