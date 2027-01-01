import { resolveWorkerBaseUrl } from "@/lib/worker-api";

export type SelfAssignProfile = { profileKey: string; displayName: string; vehicle: string; registration: string };

export type SelfAssignJob = {
  token: string;
  state: "available" | "mine" | "blocked";
  /** Why it can't be taken here. */
  reason?: string;
  customerName: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  journeyLeg: "outbound" | "return";
  returnBooking: boolean;
  farePence?: number;
  estimatedSplit?: boolean;
  recordedFarePence?: number;
  bookingCashDue?: number;
};

export type SelfAssignList = { ok: true; daysAhead: number; profiles: SelfAssignProfile[]; jobs: SelfAssignJob[] };
export type SelfAssignResult = { ok: true; alreadyMine: boolean; customerDetails: string; job: SelfAssignJob };

/** status 0: the server never answered, so a change may or may not have gone through. */
export class SelfAssignError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call<T>(ownerKey: string, init: RequestInit): Promise<T> {
  let response: Response;
  let payload: (T & { error?: string }) | null;
  try {
    response = await fetch(`${resolveWorkerBaseUrl()}/owner/self-assign`, {
      ...init,
      cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey },
    });
    payload = await response.json();
  } catch {
    throw new SelfAssignError("No answer from the server.", 0);
  }
  if (!response.ok || !payload) throw new SelfAssignError(payload?.error || "Request failed", response.status);
  return payload;
}

export const fetchSelfAssignJobs = (ownerKey: string) => call<SelfAssignList>(ownerKey, { method: "GET" });

export const assignJourneyToMe = (ownerKey: string, body: { token: string; profileKey: string; expectedFarePence: number }) =>
  call<SelfAssignResult>(ownerKey, { method: "POST", body: JSON.stringify(body) });
