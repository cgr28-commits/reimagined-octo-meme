/** Browser client for the Owner Dashboard tour-page controls. The key is sent ONLY in the X-Owner-Key header. */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type { EventTourRecord } from "../../shared/event-tours";

const WORKER_BASE = resolveWorkerBaseUrl();

export class EventToursApiError extends Error {
  constructor(message: string, readonly status: number, readonly errors?: Record<string, string>, readonly record?: EventTourRecord) {
    super(message);
  }
}

async function parse<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; errors?: Record<string, string>; record?: EventTourRecord };
  if (!response.ok) throw new EventToursApiError(data.error || `Request failed (${response.status})`, response.status, data.errors, data.record);
  return data;
}

const headers = (ownerKey: string): HeadersInit => ({ Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() });

export async function fetchOwnerEventTours(ownerKey: string): Promise<{ tours: EventTourRecord[]; publicEnabled: boolean; rebuildConfigured: boolean }> {
  return parse(await fetch(`${WORKER_BASE}/owner/event-tours`, { headers: headers(ownerKey), cache: "no-store" }));
}

export type EventTourOwnerAction = "create" | "save" | "publish" | "unpublish";

export async function postOwnerEventTourAction(
  ownerKey: string,
  input: { action: EventTourOwnerAction; id?: string; expectedVersion?: number; fields?: Record<string, unknown> },
): Promise<{ record: EventTourRecord }> {
  return parse(await fetch(`${WORKER_BASE}/owner/event-tours/action`, { method: "POST", headers: headers(ownerKey), body: JSON.stringify(input) }));
}

export async function postOwnerEventTourHero(
  ownerKey: string,
  input: { id: string; expectedVersion: number; remove?: boolean; contentType?: string; data?: string; alt?: string; licenceConfirmed?: boolean },
): Promise<{ record: EventTourRecord }> {
  return parse(await fetch(`${WORKER_BASE}/owner/event-tours/hero`, { method: "POST", headers: headers(ownerKey), body: JSON.stringify(input) }));
}

/** Ask for the website to be rebuilt for this page's last change (Retry, or "Update the website"). */
export async function requestTourRebuild(ownerKey: string, id: string): Promise<{ ok: boolean; configured: boolean; record: EventTourRecord; error?: string }> {
  return parse(await fetch(`${WORKER_BASE}/owner/event-tours/rebuild`, { method: "POST", headers: headers(ownerKey), body: JSON.stringify({ id }) }));
}

/** Look at the website (and the rebuild itself) and record whether the change has arrived. */
export async function checkTourOnWebsite(ownerKey: string, id: string): Promise<{ record: EventTourRecord }> {
  return parse(await fetch(`${WORKER_BASE}/owner/event-tours/check`, { method: "POST", headers: headers(ownerKey), body: JSON.stringify({ id }) }));
}

/** Owner-only image fetch (for previews); returns an object URL or null. */
export async function fetchOwnerHeroObjectUrl(ownerKey: string, id: string): Promise<string | null> {
  try {
    const response = await fetch(`${WORKER_BASE}/owner/event-tours/hero/${encodeURIComponent(id)}`, { headers: { "X-Owner-Key": ownerKey.trim() }, cache: "no-store" });
    if (!response.ok) return null;
    return URL.createObjectURL(await response.blob());
  } catch {
    return null;
  }
}

/** Shrinks a chosen image in the browser (max 1600px wide, JPEG) so it stays well under the 1.5 MB limit. */
export async function prepareHeroImage(file: File): Promise<{ contentType: "image/jpeg"; data: string; bytes: number; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / bitmap.width);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot prepare the image.");
  ctx.drawImage(bitmap, 0, 0, width, height);
  for (const quality of [0.86, 0.76, 0.66, 0.55]) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= 1_400_000) {
      const buffer = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buffer.length; i += 0x8000) bin += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
      return { contentType: "image/jpeg", data: btoa(bin), bytes: buffer.length, width, height };
    }
  }
  throw new Error("The image is still too large after shrinking. Choose a smaller image.");
}
