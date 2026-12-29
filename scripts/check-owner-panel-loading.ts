/**
 * Owner Dashboard panels that load their settings before their buttons unlock (29 Dec 2026).
 *
 *   npm run test:safe -- scripts/check-owner-panel-loading.ts
 *
 * No outside request: fetch is a stand-in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OWNER_PANEL_RETRY_DELAYS_MS, OWNER_PANEL_SAVE_UNCONFIRMED, OWNER_PANEL_UNREACHABLE, readOwnerPanel, saveOwnerPanel } from "../src/lib/owner-panel-fetch";

type Answer = number | "no reply";
function answers(list: Answer[]) {
  const asked: string[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    asked.push(init?.method ?? "GET");
    const next = list.shift();
    if (next === undefined) throw new Error("asked more often than expected");
    if (next === "no reply") throw new TypeError("Load failed");
    return new Response("{}", { status: next });
  }) as typeof fetch;
  return asked;
}
const waits: number[] = [];
const sleep = async (ms: number) => { waits.push(ms); };
const read = () => readOwnerPanel("https://worker.invalid/x", {}, sleep);

async function main() {
  // A reply first time: asked once, nothing waited for.
  let asked = answers([200]);
  assert.equal((await read()).status, 200);
  assert.deepEqual([asked.length, waits.length], [1, 0]);

  // No reply, then briefly unavailable, then a reply.
  asked = answers(["no reply", 503, 200]);
  assert.equal((await read()).status, 200);
  assert.deepEqual([asked, waits], [["GET", "GET", "GET"], OWNER_PANEL_RETRY_DELAYS_MS.slice(0, 2)]);

  // Never a reply: it stops, and says so in plain words rather than "Load failed".
  asked = answers(["no reply", "no reply", "no reply", "no reply"]);
  await assert.rejects(read, { message: OWNER_PANEL_UNREACHABLE });
  assert.equal(asked.length, 1 + OWNER_PANEL_RETRY_DELAYS_MS.length);

  // The server's own refusals are not asked again.
  for (const status of [400, 401, 403, 404]) {
    asked = answers([status]);
    assert.equal((await read()).status, status);
    assert.equal(asked.length, 1);
  }

  // A save is sent once, whatever happens, and never claims that nothing changed.
  for (const answer of ["no reply", 503] as const) {
    asked = answers([answer]);
    const saved = saveOwnerPanel("https://worker.invalid/x", {}, {});
    if (answer === "no reply") await assert.rejects(saved, { message: OWNER_PANEL_SAVE_UNCONFIRMED });
    else assert.equal((await saved).status, 503);
    assert.deepEqual(asked, ["POST"]);
  }

  // Both panels: loading and failure are shown above the locked buttons, with Try again beside the message.
  for (const file of ["OwnerFareExplanation", "OwnerWhatsAppPictureCards"]) {
    const source = readFileSync(`src/components/${file}.tsx`, "utf8");
    const failed = source.indexOf("data-panel-load-failed");
    assert.ok(failed > 0 && failed < source.indexOf('role="radiogroup"'), file);
    assert.ok(source.indexOf("Try again", failed) < source.indexOf('role="radiogroup"'), file);
    assert.equal(source.match(/Try again\n/g)?.length, 1, file);
  }
  for (const file of ["fare-explanation-api", "whatsapp-picture-cards-api"]) {
    assert.match(readFileSync(`src/lib/${file}.ts`, "utf8"), /await readOwnerPanel\([\s\S]*await saveOwnerPanel\(/, file);
  }
  console.log("Owner panel loading checks passed.");
}
main().catch((error) => { console.error(error); process.exit(1); });
