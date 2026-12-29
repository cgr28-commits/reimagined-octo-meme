/** Runs one script behind the test safety guard:  npm run test:safe -- scripts/check-loyalty-offer.ts */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const [file, ...args] = process.argv.slice(2);
if (!file) {
  console.error("Usage: npm run test:safe -- scripts/<check>.ts");
  process.exit(2);
}
const guard = fileURLToPath(new URL("./guard.cjs", import.meta.url));
const result = spawnSync(process.execPath, [...(/\.(mjs|cjs)$/.test(file) ? [] : ["--import", "tsx"]), file, ...args], {
  stdio: "inherit",
  env: { ...process.env, NODE_OPTIONS: `--require=${guard} ${process.env.NODE_OPTIONS ?? ""}`.trim() },
});
process.exit(result.status ?? 1);
