import type { BookingJobRecord } from "../../shared/booking-job";

function resolveBookingsApiUrl(): string {
  const bookingsUrl = process.env.NEXT_PUBLIC_BOOKINGS_API_URL?.trim() ?? "";
  if (!bookingsUrl) {
    return "";
  }

  try {
    const parsed = new URL(bookingsUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "www.myairporttaxini.co.uk" || host === "myairporttaxini.co.uk") {
      return "";
    }
    return bookingsUrl;
  } catch {
    return "";
  }
}

function workerBaseUrl(): string {
  const bookingsUrl = resolveBookingsApiUrl();
  if (!bookingsUrl) {
    return "";
  }
  return bookingsUrl.replace(/\/bookings\/?$/i, "");
}

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  return ((await response.json().catch(() => null)) as Record<string, unknown> | null) ?? {};
}

export async function fetchOwnerBookingJobs(ownerKey: string): Promise<BookingJobRecord[]> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(`${base}/booking-jobs`, {
    headers: {
      Accept: "application/json",
      "X-Driver-Key": ownerKey.trim(),
    },
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load booking jobs"));
  }
  return Array.isArray(payload.jobs) ? (payload.jobs as BookingJobRecord[]) : [];
}

type DriveChargeMissCount = { priceChecks: number; atLeast: boolean };
export type DriveChargeMisses =
  | { status: "off" | "unavailable" }
  | { status: "on"; last7Days: DriveChargeMissCount; last30Days: DriveChargeMissCount };

export type OwnerQuoteStats = {
  funnel: import("../../shared/booking-funnel").BookingFunnelSnapshot | null;
  quoteLeadsTotal: number;
  quoteLeadsDedupedTotal: number;
  quoteLeadsLastAt: string | null;
  bookingsIssuedTotal: number;
  nextBookingRef: number | null;
  counterConfigured: boolean;
  /** Website prices worked out without the drive-to-pickup charge because the drive couldn't be measured. */
  driveChargeMisses: DriveChargeMisses;
};

export async function fetchOwnerQuoteStats(ownerKey: string, day?: string): Promise<OwnerQuoteStats> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(`${base}/quote-stats${day ? `?day=${encodeURIComponent(day)}` : ""}`, {
    headers: {
      Accept: "application/json",
      "X-Driver-Key": ownerKey.trim(),
    },
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load quote stats"));
  }

  return {
    funnel: payload.funnel as OwnerQuoteStats["funnel"] ?? null,
    driveChargeMisses: (payload.driveChargeMisses as DriveChargeMisses | undefined) ?? { status: "unavailable" },
    quoteLeadsTotal: Number(payload.quoteLeadsTotal) || 0,
    quoteLeadsDedupedTotal: Number(payload.quoteLeadsDedupedTotal) || 0,
    quoteLeadsLastAt:
      typeof payload.quoteLeadsLastAt === "string" && payload.quoteLeadsLastAt.trim()
        ? payload.quoteLeadsLastAt.trim()
        : null,
    bookingsIssuedTotal: Number(payload.bookingsIssuedTotal) || 0,
    nextBookingRef:
      typeof payload.nextBookingRef === "number" && Number.isFinite(payload.nextBookingRef)
        ? payload.nextBookingRef
        : null,
    counterConfigured: payload.counterConfigured !== false,
  };
}

export async function markBookingJobPaid(
  ownerKey: string,
  input: { id: string; amountPaidLabel: string; paymentReference?: string },
): Promise<BookingJobRecord> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(`${base}/booking-jobs/mark-paid`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Driver-Key": ownerKey.trim(),
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.job) {
    throw new Error(String(payload.error ?? "Failed to mark booking paid"));
  }
  return payload.job as BookingJobRecord;
}

export type SendBookingJobQuoteResult = {
  job: BookingJobRecord;
  quoteReference: string;
  payUrl: string;
  paymentEmailSent: boolean;
  paymentEmailError?: string;
};

/** Owner Enquiries → Send price: approve a fare and email the customer a payment link. */
export async function sendBookingJobQuote(
  ownerKey: string,
  input: { id: string; quotedPrice: number; validityMinutes: number },
): Promise<SendBookingJobQuoteResult> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(`${base}/booking-jobs/send-quote`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Driver-Key": ownerKey.trim(),
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.job || typeof payload.payUrl !== "string") {
    throw new Error(String(payload.error ?? "Could not send the price"));
  }
  return {
    job: payload.job as BookingJobRecord,
    quoteReference: String(payload.quoteReference ?? ""),
    payUrl: payload.payUrl,
    paymentEmailSent: Boolean(payload.paymentEmailSent),
    ...(payload.paymentEmailError ? { paymentEmailError: String(payload.paymentEmailError) } : {}),
  };
}

export async function assignBookingJobDriver(
  ownerKey: string,
  input: {
    id: string;
    driverFirstName: string;
    driverEmail: string;
    driverMobile: string;
    driverCarMake: string;
    driverCarModel: string;
    driverCarColour?: string;
    driverReg: string;
    driverPayAmount: string;
  },
): Promise<BookingJobRecord> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(`${base}/booking-jobs/assign-driver`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Driver-Key": ownerKey.trim(),
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.job) {
    throw new Error(String(payload.error ?? "Failed to assign driver"));
  }
  return payload.job as BookingJobRecord;
}

export async function lookupDriverAcceptJob(token: string): Promise<{
  id: string;
  customerName: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  driverFirstName?: string;
  driverPayAmount?: string;
  driverAssignmentStatus: string;
  vehicle: string;
  driverCarMake?: string;
  driverCarModel?: string;
  driverReg?: string;
}> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(
    `${base}/driver-accept?token=${encodeURIComponent(token.trim())}`,
    { headers: { Accept: "application/json" } },
  );
  const payload = await parseJson(response);
  if (!response.ok || !payload.job) {
    throw new Error(String(payload.error ?? "Job not found"));
  }
  return payload.job as {
    id: string;
    customerName: string;
    pickupLabel: string;
    dropoffLabel: string;
    tripDate: string;
    tripTime: string;
    driverFirstName?: string;
    driverPayAmount?: string;
    driverAssignmentStatus: string;
    vehicle: string;
    driverCarMake?: string;
    driverCarModel?: string;
    driverReg?: string;
  };
}

export async function confirmDriverAcceptJob(
  token: string,
  action: "accept" | "decline" = "accept",
): Promise<{ portalUrl?: string }> {
  const base = workerBaseUrl();
  if (!base) {
    throw new Error("Bookings API is not configured");
  }

  const response = await fetch(`${base}/driver-accept/confirm`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ token, action }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Could not confirm job"));
  }
  const portalUrl = typeof payload.portalUrl === "string" ? payload.portalUrl : undefined;
  return portalUrl ? { portalUrl } : {};
}
