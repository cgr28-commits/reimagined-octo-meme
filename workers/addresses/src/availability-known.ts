/**
 * The payment step takes no payment when it cannot tell whether the owner is available (#1343, 27 Dec 2026).
 * A failed read, or a damaged block, used to count as "nothing closed".
 *
 * Only the payment step uses this. It does not prove that what was read is up to date: the store can answer with the
 * previous record for about a minute after a save. A record that is missing altogether still counts as "nothing
 * saved", as before, because it cannot be told apart from one that was never made. (Nor can a saved JSON null.)
 */
import { normalizeUnavailablePeriod } from "../shared/booking-notice";
import { normalizeSmartAvailabilityException, normalizeSmartAvailabilityRule } from "../shared/smart-availability";

/** A definite "no" (409): the page keeps what was typed, and the customer can try again. */
export const AVAILABILITY_UNKNOWN_BODY = {
  error: "We couldn’t check availability just now, so no payment has been taken. Please try again in a few minutes.",
  code: "availability_unchecked",
  available: false,
};

export class AvailabilityUnknownError extends Error {
  override name = "AvailabilityUnknownError";
}

const RETRY_AFTER_MS = [150, 350];
const paymentStores = new WeakSet<object>();

/** Inside an availability check at the payment step, any failure means "not known". Elsewhere it is as before. */
export function refuseIfTakingPayment(store: KVNamespace, error: unknown): void {
  if (!paymentStores.has(store)) return;
  if (error instanceof AvailabilityUnknownError) throw error;
  throw new AvailabilityUnknownError(error instanceof Error ? error.message : String(error));
}

/** Loading drops an entry it cannot read, so a damaged block would count as no block. A list that was never saved is empty. */
const readable = (list: unknown, load: (entry: never) => unknown) =>
  list === undefined || (Array.isArray(list) && list.every((entry) => entry && typeof entry === "object" && load(entry as never)));
const COMPLETE: Record<string, (saved: Record<string, unknown>) => boolean> = {
  "smart-ops:state": (s) => readable(s.rules, normalizeSmartAvailabilityRule) && readable(s.exceptions, normalizeSmartAvailabilityException),
  "booking:settings": (s) => readable(s.unavailablePeriods, normalizeUnavailablePeriod),
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The same store for the payment step: a read that fails is tried twice more. A read that works takes no longer. */
export function paymentStore(store: KVNamespace): KVNamespace {
  const get = async (key: string, ...rest: unknown[]) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const value: unknown = await (store.get as (...args: unknown[]) => Promise<unknown>).call(store, key, ...rest);
        if (value !== null && COMPLETE[key] && !(isRecord(value) && COMPLETE[key](value))) throw new AvailabilityUnknownError(`${key} is damaged`);
        return value;
      } catch (error) {
        if (attempt < RETRY_AFTER_MS.length && !(error instanceof AvailabilityUnknownError)) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[attempt]));
          continue;
        }
        if (!COMPLETE[key]) throw error;
        console.warn(JSON.stringify({ event: "availability_not_known", error: error instanceof Error ? error.message : String(error) }));
        throw error instanceof AvailabilityUnknownError ? error : new AvailabilityUnknownError(String(error));
      }
    }
  };
  const wrapped = new Proxy(store, {
    get(target, name) {
      if (name === "get") return get;
      const value: unknown = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  paymentStores.add(wrapped);
  return wrapped;
}
