/**
 * Reads pass through; writes do nothing. The calculator's background logging cannot store anything.
 * A failed read is reported: the website carries on with defaults or no listed events, a recommendation must not.
 * Each call is a new object, so the listed-events loader (which remembers its answer per store) reads afresh.
 */
export function readOnlyStore(store: KVNamespace, onReadFailure: () => void = () => {}): KVNamespace {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "put" || prop === "delete") return async () => undefined;
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        try {
          return await (value as (...a: unknown[]) => unknown).apply(target, args);
        } catch (error) {
          onReadFailure();
          throw error;
        }
      };
    },
  });
}
