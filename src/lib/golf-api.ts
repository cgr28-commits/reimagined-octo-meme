/** Golf enquiry calls to the Worker (the existing bespoke request routes, category "golf"). */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

const WORKER_BASE = resolveWorkerBaseUrl();

export class GolfEnquiryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errors: Record<string, string> = {},
  ) {
    super(message);
  }
}

export type GolfEnquiryResult = { reference: string; duplicate?: boolean; conversion?: { transactionId: string } };

export async function submitGolfEnquiry(payload: Record<string, unknown>): Promise<GolfEnquiryResult> {
  let response: Response;
  try {
    response = await fetch(`${WORKER_BASE}/bespoke-quotes/request`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, category: "golf" }),
    });
  } catch {
    throw new GolfEnquiryError("We couldn't reach our booking system. Please check your connection and try again.", 0);
  }
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    reference?: string;
    duplicate?: boolean;
    conversion?: { transactionId: string };
    error?: string;
    errors?: Record<string, string>;
  };
  if (!response.ok || !data.ok || !data.reference) {
    const message =
      response.status === 404
        ? "Online golf enquiries are not open yet. Please email us your plan."
        : data.error || "Something went wrong. Please try again, or email us your plan.";
    throw new GolfEnquiryError(message, response.status, data.errors ?? {});
  }
  return { reference: data.reference, duplicate: data.duplicate, ...(data.conversion ? { conversion: data.conversion } : {}) };
}
