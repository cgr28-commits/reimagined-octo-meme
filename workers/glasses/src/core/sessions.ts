/**
 * Pairing and sessions (reference implementation; not wired to the live Worker).
 *
 * 1. The glasses ask for a pairing and show a short code. They hold a separate long device secret.
 * 2. The owner, already signed in to the dashboard, enters the code and picks who the glasses are for.
 * 3. The glasses swap the device secret for a session, once. The code alone never opens anything.
 *
 * Only hashes of secrets are stored. No key ever travels in a URL.
 */
import type { DenyReason, GlassesRole } from "./contract";
import type { GlassesSettings } from "./settings";

const MIN = 60_000;
export const PAIRING_TTL_MS = 5 * MIN;
export const SESSION_IDLE_MS = 72 * 60 * MIN;
export const SESSION_MAX_MS = 30 * 24 * 60 * MIN;
/** No 0/O, 1/I/L: the code is read off a small display. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE_LENGTH = 8;

export type Wearer = { role: GlassesRole; driverKey: string; name: string };
type PairingRecord = { code: string; secretHash: string; expiresAt: number; wearer: Wearer | null; deviceLabel: string };
export type DeviceRecord = {
  id: string;
  tokenHash: string;
  wearer: Wearer;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
};

/** Must be strongly consistent in production (Durable Object or D1), so revoking works at once. */
export type SessionStore = {
  pairings: Map<string, PairingRecord>;
  devices: Map<string, DeviceRecord>;
};
export const memoryStore = (): SessionStore => ({ pairings: new Map(), devices: new Map() });

function randomToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomCode(): string {
  let out = "";
  while (out.length < PAIRING_CODE_LENGTH) {
    const [b] = crypto.getRandomValues(new Uint8Array(1));
    // Rejection sampling keeps every character equally likely.
    if (b < 256 - (256 % CODE_ALPHABET.length)) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  }
  return out;
}

export async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const normalizeCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const formatCode = (code: string) => `${code.slice(0, 4)} ${code.slice(4)}`;

export async function startPairing(store: SessionStore, now: number, deviceLabel = "Meta Ray-Ban Display") {
  for (const [code, p] of store.pairings) if (p.expiresAt <= now) store.pairings.delete(code);
  let code = randomCode();
  while (store.pairings.has(code)) code = randomCode();
  const deviceSecret = randomToken("gds_");
  const expiresAt = now + PAIRING_TTL_MS;
  store.pairings.set(code, { code, secretHash: await hashSecret(deviceSecret), expiresAt, wearer: null, deviceLabel });
  return { code, deviceSecret, expiresAt };
}

/** Call only after the owner's dashboard sign-in has been checked. */
export function approvePairing(
  store: SessionStore,
  settings: GlassesSettings,
  input: { code: string; wearer: Wearer },
  now: number,
): { ok: true } | { ok: false; error: string } {
  if (!settings.enabled) return { ok: false, error: "Glasses access is switched off." };
  const pairing = store.pairings.get(normalizeCode(input.code));
  if (!pairing || pairing.expiresAt <= now || pairing.wearer) {
    return { ok: false, error: "That code is not valid. Show a new code on the glasses." };
  }
  if (input.wearer.role === "driver" && !settings.eligibleDriverKeys.includes(input.wearer.driverKey)) {
    return { ok: false, error: "That driver is not on the glasses list." };
  }
  pairing.wearer = input.wearer;
  return { ok: true };
}

export async function completePairing(
  store: SessionStore,
  input: { code: string; deviceSecret: string },
  now: number,
): Promise<{ state: "waiting" } | { state: "expired" } | { state: "paired"; sessionToken: string; deviceId: string }> {
  const code = normalizeCode(input.code);
  const hash = await hashSecret(input.deviceSecret);
  const pairing = store.pairings.get(code);
  if (!pairing || pairing.expiresAt <= now || pairing.secretHash !== hash) return { state: "expired" };
  if (!pairing.wearer) return { state: "waiting" };
  store.pairings.delete(code);
  const sessionToken = randomToken("gls_");
  const id = randomToken("gld_").slice(0, 16);
  store.devices.set(id, {
    id,
    tokenHash: await hashSecret(sessionToken),
    wearer: pairing.wearer,
    label: pairing.deviceLabel,
    createdAt: now,
    lastSeenAt: now,
    revokedAt: null,
  });
  return { state: "paired", sessionToken, deviceId: id };
}

export type AuthResult = { ok: true; device: DeviceRecord } | { ok: false; reason: DenyReason };

/** Checked on every request, so a switch or a revocation takes effect on the very next one. */
export async function authenticate(
  store: SessionStore,
  settings: GlassesSettings,
  sessionToken: string | null,
  now: number,
): Promise<AuthResult> {
  if (!sessionToken?.startsWith("gls_")) return { ok: false, reason: "unknown_device" };
  const hash = await hashSecret(sessionToken);
  const device = [...store.devices.values()].find((d) => d.tokenHash === hash);
  if (!device) return { ok: false, reason: "unknown_device" };
  if (device.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (now - device.createdAt >= SESSION_MAX_MS || now - device.lastSeenAt >= SESSION_IDLE_MS) {
    return { ok: false, reason: "expired" };
  }
  if (!settings.enabled) return { ok: false, reason: "glasses_off" };
  if (device.wearer.role === "driver" && !settings.eligibleDriverKeys.includes(device.wearer.driverKey)) {
    return { ok: false, reason: "driver_not_eligible" };
  }
  device.lastSeenAt = now;
  return { ok: true, device };
}

export function revokeDevice(store: SessionStore, deviceId: string, now: number): boolean {
  const device = store.devices.get(deviceId);
  if (!device) return false;
  device.revokedAt ??= now;
  return true;
}
