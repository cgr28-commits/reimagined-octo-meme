/** Actual Worker bundles differing only in compile-time admission.
 * Current checkout is compiled without substitution; opposite build changes
 * the exact one-line activation/compatibility literal. Isolated tests only.
 */
import { build } from "esbuild";
import { REQUIRE_NEW_SHORT_NOTICE_CARD } from "../../workers/addresses/src/strict-short-notice-admission";
type WorkerModule = typeof import("../../workers/addresses/src/index");
export async function loadShortNoticeWorkerBuild(admission: boolean): Promise<WorkerModule> {
  const result = await build({
    entryPoints: ["workers/addresses/src/index.ts"],
    bundle: true, format: "esm", platform: "node", target: "es2022",
    write: false, logLevel: "silent",
    plugins: admission === REQUIRE_NEW_SHORT_NOTICE_CARD ? [] : [{
      name: "strict-admission-build",
      setup(b) {
        b.onLoad({ filter: /strict-short-notice-admission\.ts$/ }, () => ({
          contents: `export const REQUIRE_NEW_SHORT_NOTICE_CARD = ${admission};`, loader: "ts",
        }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`) as Promise<WorkerModule>;
}
