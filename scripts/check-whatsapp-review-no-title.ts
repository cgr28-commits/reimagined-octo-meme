/**
 * Google review request without Meta's automatic title (owner request, 21 Dec 2026).
 * Every name and number is made up. WhatsApp is a stand-in; nothing is sent anywhere.
 *
 * Run: npx tsx scripts/check-whatsapp-review-no-title.ts
 */
import assert from "node:assert/strict";
import {
  REVIEW_REQUEST_NO_TITLE_TEMPLATE,
  allWhatsAppTemplateDefinitions,
  reviewRequestNoTitleDefinition,
  sendReviewRequestWhatsApp,
} from "../workers/addresses/src/whatsapp-templates";
import { handleOwnerWhatsAppCentre } from "../workers/addresses/src/whatsapp-message-centre";

function memoryKv() {
  const data = new Map<string, { value: string; metadata?: unknown }>();
  return {
    async get(k: string, t?: string) {
      const h = data.get(k);
      return h ? (t === "json" ? JSON.parse(h.value) : h.value) : null;
    },
    async getWithMetadata(k: string) {
      const h = data.get(k);
      return { value: h?.value ?? null, metadata: h?.metadata ?? null };
    },
    async put(k: string, v: string, o?: { metadata?: unknown }) {
      data.set(k, { value: v, metadata: o?.metadata });
    },
    async delete(k: string) {
      data.delete(k);
    },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;
}

function provider(statuses: Record<string, string>) {
  const posts: { url: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = String(url);
    if (u.includes("/configs/templates") && (init.method ?? "GET") === "GET") {
      return Response.json({ waba_templates: Object.entries(statuses).map(([name, status]) => ({ name, status: status.toUpperCase(), language: "en_GB" })) });
    }
    posts.push({ url: u, body: JSON.parse(String(init.body ?? "{}")) });
    if (u.includes("/configs/templates")) {
      statuses[REVIEW_REQUEST_NO_TITLE_TEMPLATE] = "pending";
      return Response.json({ id: "1", status: "PENDING" });
    }
    return Response.json({ messages: [{ id: `wamid.${posts.length}` }] });
  }) as unknown as typeof fetch;
  return { posts, fetchImpl };
}

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
  await check("the prepared copy has exactly the same banner, words and button as the approved one; only Meta's automatic changes are switched off", () => {
    const v2 = allWhatsAppTemplateDefinitions().find((d) => d.name === "mat_review_request_v2")!;
    const v3 = reviewRequestNoTitleDefinition();
    assert.equal(v3.name, "mat_review_request_v3");
    assert.equal(v3.category, "MARKETING");
    assert.deepEqual(v3.components, v2.components);
    const spec = (v3.degrees_of_freedom_spec as any).creative_features_spec;
    assert.equal(spec.text_extraction_for_tap_target.enroll_status, "OPT_OUT");
    assert.ok(Object.values(spec).every((f: any) => f.enroll_status === "OPT_OUT"));
    assert.ok(!allWhatsAppTemplateDefinitions().some((d) => d.name === REVIEW_REQUEST_NO_TITLE_TEMPLATE), "never in the bulk submission");
  });

  await check("until Meta approves it, the review request goes exactly as now (v2); once approved, v3 with the same words, banner and button; once only", async () => {
    for (const [v3, expected] of [["pending", "mat_review_request_v2"], ["approved", "mat_review_request_v3"]] as const) {
      const store = memoryKv();
      const env = { TRACKING_STORE: store, D360_API_KEY: "test-key" };
      const wa = provider({ mat_review_request: "approved", mat_review_request_v2: "approved", mat_review_request_v3: v3 });
      const input = { jobKey: "tok-0201-example", customerName: "Alex Example", mobile: "07700 900101", tripDate: "2027-02-10" };
      await sendReviewRequestWhatsApp(env as never, input, wa.fetchImpl);
      await sendReviewRequestWhatsApp(env as never, input, wa.fetchImpl);
      assert.equal(wa.posts.length, 1, "once");
      const t = wa.posts[0]!.body.template;
      assert.equal(t.name, expected);
      assert.equal(t.components[0].parameters[0].image.link, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
      assert.deepEqual(t.components[1].parameters.map((p: any) => p.text), ["Alex", "Wed 10 Feb"]);
    }
  });

  await check("owner route: shows what is prepared; submits only when confirmed, once, sending the no-automatic-changes setting; never resubmits", async () => {
    const store = memoryKv();
    const statuses: Record<string, string> = { mat_review_request: "approved", mat_review_request_v2: "approved" };
    const wa = provider(statuses);
    const realFetch = globalThis.fetch;
    globalThis.fetch = wa.fetchImpl;
    try {
      const env = { TRACKING_STORE: store, D360_API_KEY: "test-key" };
      const path = "/owner/whatsapp-centre/review-template";
      const state = (await (await handleOwnerWhatsAppCentre(new Request(`https://x${path}`), env as never, path)).json()) as any;
      assert.equal(state.current, "approved");
      assert.equal(state.prepared, "not_submitted");
      assert.equal(wa.posts.length, 0, "looking submits nothing");
      assert.equal((await handleOwnerWhatsAppCentre(new Request(`https://x${path}`, { method: "POST", body: "{}" }), env as never, path)).status, 400);
      assert.equal(wa.posts.length, 0);
      const done = (await (await handleOwnerWhatsAppCentre(new Request(`https://x${path}`, { method: "POST", body: JSON.stringify({ confirm: true }) }), env as never, path)).json()) as any;
      assert.equal(done.ok, true);
      assert.equal(wa.posts.length, 1);
      assert.equal(wa.posts[0]!.body.name, "mat_review_request_v3");
      assert.equal(wa.posts[0]!.body.degrees_of_freedom_spec.creative_features_spec.text_extraction_for_tap_target.enroll_status, "OPT_OUT");
      const again = (await (await handleOwnerWhatsAppCentre(new Request(`https://x${path}`, { method: "POST", body: JSON.stringify({ confirm: true }) }), env as never, path)).json()) as any;
      assert.match(again.detail, /Already with Meta/);
      assert.equal(wa.posts.length, 1, "never resubmitted");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  console.log(`\n${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
