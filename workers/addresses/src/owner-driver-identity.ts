/**
 * The owner's own driver profile (owner decision, 18 Dec 2026).
 *
 * The owner also drives under a driver profile of his own, so that his jobs get the driver steps (Arrived at
 * pickup, Customer collected, Complete). A job he accepts that way is still HIS time and HIS car. Before this,
 * accepting one moved its reservation to a separate driver and car, so his own diary looked free at that time,
 * and the quote-time clash check and the Smart Journey diary treated it as another driver's job.
 *
 * A driver counts as the owner when the profile shares a strong detail with the owner's account: the same
 * mobile number, the same car registration or the same email, or exactly the same full name. A first name
 * alone is never enough, because another driver may share it.
 *
 * When this can't be worked out (storage unavailable), callers keep the job on the owner. Holding his time when
 * in doubt can only turn a customer away. Freeing it could double-book him.
 */
import { getOwnerAccountProfile } from "./owner-profile-store";
import { getDriverVehicleProfile } from "./driver-vehicle-store";
import { ledgerKey, OWNER_DRIVER } from "../shared/booking-occupancy";
import { PRIMARY_DRIVER_LABEL } from "../shared/paid-booking-record";

export type DriverIdentity = {
  name?: string | null;
  profileKey?: string | null;
  email?: string | null;
  mobile?: string | null;
  registration?: string | null;
};

type OwnerFacts = { email: string; mobile: string; registration: string; fullName: string; firstName: string };

const text = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** UK mobile digits in one form (07..., whether written +44 7..., 0044 7... or 07...). Empty unless plausible. */
export function mobileDigits(value: unknown): string {
  let d = String(value ?? "").replace(/\D/g, "");
  if (d.startsWith("0044") || d.startsWith("44")) {
    // International form, with or without the "(0)" trunk digit: +44 7700…, +44 (0)7700…, 0044 7700….
    d = d.slice(d.startsWith("0044") ? 4 : 2).replace(/^0/, "");
    d = `0${d}`;
  }
  return d.length >= 10 ? d : "";
}

/** A registration without spaces or punctuation, upper case. Empty unless plausible. */
export function registrationKey(value: unknown): string {
  const r = String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return r.length >= 2 ? r : "";
}

/** The name alone says it is the owner (the owner's key, or the dashboard's "Owner / Primary Driver" label). */
export function namedAsOwner(d: DriverIdentity): boolean {
  const name = String(d.name ?? "").trim();
  return (
    (!!name && ledgerKey(name, "") === OWNER_DRIVER) ||
    text(d.profileKey) === OWNER_DRIVER ||
    (!!name && text(name) === text(PRIMARY_DRIVER_LABEL))
  );
}

/** A driver profile that exists but can't be read just now. */
const UNREADABLE = Symbol("unreadable driver profile");

/**
 * Who accepted a job, as far as can be told: the owner himself, another driver, or not known just now (his account or
 * that driver's profile couldn't be read).
 */
export type OwnerDriverVerdict = "owner" | "other" | "unknown";

/**
 * The verdict, bound to one store and remembering what it has read (the owner's account once, each driver profile
 * once), for callers that test several jobs. Throws if the owner's account can't be read: the caller decides. A driver
 * profile that exists but can't be read is "unknown" (independent review of #1243, round 2: treated as no profile, it
 * could say "not the owner" about his own).
 */
function createOwnerDriverVerdict(store: KVNamespace | undefined): (d: DriverIdentity) => Promise<OwnerDriverVerdict> {
  let owner: Promise<OwnerFacts | null> | null = null;
  const profiles = new Map<string, Promise<{ email?: string; mobile?: string; registration?: string; displayName?: string } | null | typeof UNREADABLE>>();
  const loadOwner = () =>
    (owner ??= (async () => {
      if (!store) return null;
      const o = await getOwnerAccountProfile(store);
      if (!o) return null;
      const fullName = text(o.displayName);
      return {
        email: text(o.email),
        mobile: mobileDigits(o.mobile),
        registration: registrationKey(o.registration),
        // Only a full name proves it: a first name alone may belong to another driver.
        fullName: fullName.includes(" ") ? fullName : "",
        firstName: fullName.split(" ")[0] ?? "",
      };
    })());
  const loadProfile = (key: string) => {
    if (!profiles.has(key)) profiles.set(key, store ? getDriverVehicleProfile(store, key).catch((): typeof UNREADABLE => UNREADABLE) : Promise.resolve(null));
    return profiles.get(key)!;
  };
  return async (d: DriverIdentity) => {
    if (namedAsOwner(d)) return "owner";
    const o = await loadOwner();
    if (!o) return "other";
    // A saved profile is looked up by its key, or by a FULL name (a bare first name could be another driver's key).
    const name = String(d.name ?? "").trim();
    const key = String(d.profileKey ?? "").trim() || (/\s/.test(name) ? name : "");
    const p = key ? await loadProfile(key) : null;
    // It may be his own profile and nothing can be compared.
    if (p === UNREADABLE) return "unknown";
    const emails = [d.email, p?.email].map(text).filter(Boolean);
    const mobiles = [d.mobile, p?.mobile].map(mobileDigits).filter(Boolean);
    const registrations = [d.registration, p?.registration].map(registrationKey).filter(Boolean);
    const names = [d.name, p?.displayName].map(text).filter(Boolean);
    if (
      (!!o.email && emails.includes(o.email)) ||
      (!!o.mobile && mobiles.includes(o.mobile)) ||
      (!!o.registration && registrations.includes(o.registration)) ||
      (!!o.fullName && names.includes(o.fullName))
    )
      return "owner";
    // Nothing to tell them apart (no email, mobile or car known for this driver) and the same first name as the
    // owner: it may be him, so the job keeps his time. Holding it can only turn a customer away; freeing it could
    // double-book him. Any detail that differs from his settles it the other way.
    const nothingToGoOn = !emails.length && !mobiles.length && !registrations.length;
    return nothingToGoOn && !!o.firstName && text(name).split(" ")[0] === o.firstName ? "owner" : "other";
  };
}

/**
 * A check bound to one store, remembering what it has read (the owner's account once, each driver profile once),
 * for callers that test several jobs. Throws if the owner's account can't be read: the caller decides
 * (keep the job on the owner). A driver profile that can't be read counts as the owner's (independent review of
 * #1243, round 2: treated as no profile, it could say "not the owner" about his own).
 */
export function createOwnerDriverCheck(store: KVNamespace | undefined): (d: DriverIdentity) => Promise<boolean> {
  const verdict = createOwnerDriverVerdict(store);
  return async (d: DriverIdentity) => (await verdict(d)) !== "other";
}

/**
 * Who accepted this job: the owner, another driver, or not known just now (his account or the driver's profile can't
 * be read). Never throws. The caller decides what "unknown" means: a job the owner might be driving keeps his time,
 * but one already confirmed with that driver isn't taken from them (review of #1246, round 2).
 */
export async function ownerDriverVerdict(store: KVNamespace | undefined, d: DriverIdentity, log?: (m: string) => void): Promise<OwnerDriverVerdict> {
  try {
    return await createOwnerDriverVerdict(store)(d);
  } catch (error) {
    log?.(`owner driver check: ${error instanceof Error ? error.message : error}; it can't be told whether it is the owner`);
    return "unknown";
  }
}

/**
 * Is this driver the owner himself? When it can't be worked out, the answer is yes: the job then keeps
 * holding the owner's time, which can only turn a customer away, never double-book him.
 */
export async function isOwnersOwnDriver(store: KVNamespace | undefined, d: DriverIdentity, log?: (m: string) => void): Promise<boolean> {
  return (await ownerDriverVerdict(store, d, log)) !== "other";
}

/** The identity details a tracking job carries for its assigned driver. */
export function identityOfTrackingJob(j: {
  assignedDriverName?: string;
  assignedDriverProfileKey?: string;
  assignedDriverEmail?: string;
  assignedDriverMobile?: string;
  assignedDriverReg?: string;
}): DriverIdentity {
  return { name: j.assignedDriverName, profileKey: j.assignedDriverProfileKey, email: j.assignedDriverEmail, mobile: j.assignedDriverMobile, registration: j.assignedDriverReg };
}
