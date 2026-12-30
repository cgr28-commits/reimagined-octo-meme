import { emptyStartingFares, parseStartingFares, type StartingFares } from "../../shared/starting-fares";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

export const startingFaresUrl = () => `${resolveWorkerBaseUrl()}/pricing/starting-fares`;

/** Live starting prices for the home page photograph. No answer, or a doubtful one, means no prices. */
export async function fetchStartingFares(signal: AbortSignal): Promise<StartingFares> {
  try {
    // A plain request, so the browser uses the one the page preloaded. The Worker marks its answer no-store.
    const response = await fetch(startingFaresUrl(), { signal });
    const body = (await response.json()) as { ok?: boolean; fares?: unknown };
    return response.ok && body.ok === true ? parseStartingFares(body.fares) : emptyStartingFares();
  } catch {
    return emptyStartingFares();
  }
}
