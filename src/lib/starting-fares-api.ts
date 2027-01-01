import { emptyStartingFares, parseStartingFares, type StartingFares } from "../../shared/starting-fares";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

export const startingFaresUrl = () => `${resolveWorkerBaseUrl()}/pricing/starting-fares`;

/** Live starting prices for the home page photograph. No answer, or a doubtful one, means no prices. */
export async function fetchStartingFares(signal: AbortSignal, again = false): Promise<StartingFares> {
  try {
    // A plain request, so the browser uses the one the page preloaded. The Worker marks its answer no-store.
    // Asking again must never be given that same first answer, which Safari would otherwise do.
    const response = await fetch(startingFaresUrl(), { signal, ...(again ? { cache: "no-store" as const } : {}) });
    const body = (await response.json()) as { ok?: boolean; fares?: unknown };
    return response.ok && body.ok === true ? parseStartingFares(body.fares) : emptyStartingFares();
  } catch {
    return emptyStartingFares();
  }
}
