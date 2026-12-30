import { emptyStartingFares, parseStartingFares, type StartingFares } from "../../shared/starting-fares";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

/** Live starting prices for the home page photograph. No answer, or a doubtful one, means no prices. */
export async function fetchStartingFares(signal: AbortSignal): Promise<StartingFares> {
  try {
    const response = await fetch(`${resolveWorkerBaseUrl()}/pricing/starting-fares`, { headers: { Accept: "application/json" }, cache: "no-store", signal });
    const body = (await response.json()) as { ok?: boolean; fares?: unknown };
    return response.ok && body.ok === true ? parseStartingFares(body.fares) : emptyStartingFares();
  } catch {
    return emptyStartingFares();
  }
}
