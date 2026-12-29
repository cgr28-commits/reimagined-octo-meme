import type { ApplicationErrors, Partner, PartnerBooking, PartnerLocation, PartnerQuote, PartnerSettings, PartnerTotals, PublicPartnerListing } from "../../shared/accommodation-partners";
import { resolveWorkerBaseUrl } from "./worker-api";

const BASE = resolveWorkerBaseUrl();
const PUBLIC = `${BASE}/accommodation-partners`;
const OWNER = `${BASE}/owner/accommodation-partners`;
const NO_CONNECTION = "We couldn’t reach our server. Please check your connection and try again.";

async function post<T>(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T & { error?: string } }> {
  const res = await fetch(url, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", ...headers }, cache: "no-store", body: JSON.stringify(body) });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as T & { error?: string } };
}

/* ---------- application form and listings ---------- */

export async function sendPartnerApplication(values: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string; errors?: ApplicationErrors }> {
  try {
    const { status, data } = await post<{ ok?: boolean; errors?: ApplicationErrors }>(`${PUBLIC}/apply`, values);
    if (status === 200 && data.ok) return { ok: true };
    return { ok: false, error: data.error || "Sorry, your application couldn’t be sent. Please try again.", ...(data.errors ? { errors: data.errors } : {}) };
  } catch {
    return { ok: false, error: NO_CONNECTION };
  }
}

export async function fetchPartnerListings(): Promise<{ listings: PublicPartnerListing[]; discountsLive: boolean } | null> {
  try {
    const res = await fetch(`${PUBLIC}/listings`, { headers: { Accept: "application/json" } });
    const data = (await res.json()) as { listings?: PublicPartnerListing[]; discountsLive?: boolean };
    return res.ok && Array.isArray(data.listings) ? { listings: data.listings, discountsLive: data.discountsLive === true } : null;
  } catch {
    return null;
  }
}
export const partnerPhotoUrl = (id: string) => `${PUBLIC}/photo/${id}`;

/* ---------- guest link ---------- */

export type GuestLink = { ok: true; name: string; place: PartnerLocation; discountRate: number } | { ok: false; reason: string; message: string };
export async function openGuestLink(token: string): Promise<GuestLink> {
  try {
    const { data } = await post<GuestLink>(`${PUBLIC}/link`, { token });
    if (data.ok === true && data.place) return data;
    return { ok: false, reason: "reason" in data ? data.reason : "error", message: ("message" in data && data.message) || data.error || "We couldn’t open this guest booking link. Please try again." };
  } catch {
    return { ok: false, reason: "error", message: NO_CONNECTION };
  }
}

export type GuestDiscount = { ok: true; discountRate: number } | { ok: false; reason: string; message: string };
export type GuestJourney = {
  pickupAddress: string; dropoffAddress: string; pickupPlaceId: string; dropoffPlaceId: string; vehicleType: string; outboundDate: string; outboundTime: string;
  returnJourney: boolean; returnDate: string; returnTime: string; passengers: number; suitcases: number;
};
/** Asks the Worker whether this quote may have the discount. The browser never decides, and payment checks again. */
export async function checkGuestDiscount(token: string, quoteReceipt: string | undefined, journey: GuestJourney): Promise<GuestDiscount> {
  const failed = { ok: false as const, reason: "error", message: "We couldn’t check your guest discount. Please get your price again." };
  try {
    const { data } = await post<GuestDiscount>(`${PUBLIC}/check`, { token, quoteReceipt, journey });
    if (data.ok === true && data.discountRate > 0 && data.discountRate < 1) return { ok: true, discountRate: data.discountRate };
    return data.ok === false && data.message ? data : failed;
  } catch {
    return failed;
  }
}

/* ---------- owner dashboard ---------- */

export type OwnerPartner = Partner & { link: string | null; blockers: string[] };
export type OwnerPartnerBooking = PartnerBooking & { status?: string; keptGbp?: number };
export type OwnerPartnerState = { settings: PartnerSettings; partners: OwnerPartner[]; totals: Record<string, PartnerTotals>; quotes: PartnerQuote[]; bookings: OwnerPartnerBooking[] };

export const ownerPartnersApi = (key: string) => {
  const headers = { "X-Owner-Key": key.trim() };
  const act = async (path: string, body: unknown = {}) => {
    const { status, data } = await post<Record<string, unknown>>(`${OWNER}${path}`, body, headers).catch(() => ({ status: 0, data: { error: "No connection. Nothing was changed." } }));
    if (status !== 200) throw new Error(data.error || `Request failed (${status})`);
    return data;
  };
  return {
    load: async (): Promise<OwnerPartnerState> => {
      const res = await fetch(OWNER, { headers: { Accept: "application/json", ...headers }, cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as OwnerPartnerState & { error?: string };
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      return data;
    },
    act: (id: string, action: string, body?: unknown) => act(`/${id}/${action}`, body),
    settings: (settings: Partial<PartnerSettings>) => act("/settings", settings),
    photo: async (id: string): Promise<string> => {
      const res = await fetch(`${OWNER}/photo/${id}`, { headers });
      if (!res.ok) throw new Error("Photograph unavailable");
      return URL.createObjectURL(await res.blob());
    },
  };
};
