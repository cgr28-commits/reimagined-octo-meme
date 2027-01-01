/**
 * Creates SAVED_QUOTE_OFFER_HASH_SECRET on the production Worker (#1407, #1398), once, for
 * .github/workflows/set-saved-quote-offer-key.yml. It writes only when the Worker's own list has been read in full
 * and the key is certainly not in it. A failed, empty, odd or unreadable list means stop: a key that is already there
 * must never be replaced. The value goes to Wrangler by its input only and is never printed.
 */
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

const KEY = "SAVED_QUOTE_OFFER_HASH_SECRET";
/** Always on the live Worker, so a list without it is not that Worker's full list. */
const ALWAYS_THERE = "QUOTE_RECEIPT_SECRET";
const stop = (why) => { console.log(`::error::${why}`); process.exit(1); };
const wrangler = (args, input) => spawnSync("npx", ["--no-install", "wrangler", ...args], { encoding: "utf8", input: input ?? "", timeout: 120_000 });

/** True or false only when the list is certain; otherwise the reason it isn't. */
function keyListed() {
  const run = wrangler(["secret", "list"]);
  if (run.error || run.status !== 0) return "the list could not be read";
  let rows;
  try { rows = JSON.parse(run.stdout); } catch { return "the list was not readable"; }
  if (!Array.isArray(rows) || !rows.every((row) => row && typeof row === "object" && typeof row.name === "string" && row.name)) return "the list was not in the expected form";
  if (!rows.some((row) => row.name === ALWAYS_THERE)) return `the list has no ${ALWAYS_THERE}, so it is not the live Worker's full list`;
  return rows.some((row) => row.name === KEY);
}

if (process.env.GITHUB_REF !== "refs/heads/main") stop("Only from main. Nothing was written.");
if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) stop("Missing Cloudflare credentials. Nothing was written.");
const before = keyListed();
if (typeof before === "string") stop(`Not certain whether ${KEY} exists: ${before}. Nothing was written.`);
if (before) {
  console.log(`${KEY} is already there. Not replaced.`);
  process.exit(0);
}
const put = wrangler(["secret", "put", KEY], randomBytes(32).toString("base64"));
const after = keyListed();
if (after === true && !put.error && put.status === 0) console.log(`${KEY} created.`);
else stop(after === true ? `${KEY} is there, but Wrangler reported a problem while creating it. Check before using it.` : `${KEY} could not be confirmed after creating it. Check the Worker's list by hand.`);
