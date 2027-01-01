import type { GlassesHub } from "./hub";
import type GlassesReader from "./reader";

/** Set to true only by wrangler.staging.toml. Without it every test-room route answers "not found". */
declare const __GLASSES_STAGING__: boolean | undefined;
export const STAGING = typeof __GLASSES_STAGING__ !== "undefined" && __GLASSES_STAGING__ === true;

export type Env = {
  ASSETS: Fetcher;
  HUB: DurableObjectNamespace<GlassesHub>;
  READER: Service<GlassesReader>;
};
