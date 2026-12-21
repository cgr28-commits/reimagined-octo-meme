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
  await check("the prepared copy keeps the banner, words and button label; only the button's page is ours (straight on to Google); Meta's no-changes setting is sent only where accepted", () => {
    const v2 = allWhatsAppTemplateDefinitions().find((d) => d.name === "mat_review_request_v2")!;
    for (const provider of ["meta", "360dialog"] as const) {
      const v3 = reviewRequestNoTitleDefinition(undefined, provider);
      assert.equal(v3.name, "mat_review_request_v3");
      assert.equal(v3.category, "MARKETING");
      assert.deepEqual(v3.components.filter((c) => c.type !== "BUTTONS"), v2.components.filter((c) => c.type !== "BUTTONS"), "banner and words unchanged");
      const button = (v3.components.find((c) => c.type === "BUTTONS") as any).buttons[0];
      assert.equal(button.text, "Leave a review");
      assert.equal(button.url, "https://www.myairporttaxini.co.uk/review/?go=google");
      if (provider === "meta") {
        const spec = (v3.degrees_of_freedom_spec as any).creative_features_spec;
        assert.ok(Object.values(spec).every((f: any) => f.enroll_status === "OPT_OUT"));
      } else {
        assert.equal(v3.degrees_of_freedom_spec, undefined, "360dialog refuses that field");
      }
    }
    assert.ok(!allWhatsAppTemplateDefinitions().some((d) => d.name === REVIEW_REQUEST_NO_TITLE_TEMPLATE), "never in the bulk submission");
  });

  await check("customers keep the current message (v2) until the owner switches over; before approval nobody gets v3; the owner's own phone gets v3 once approved; once only each", async () => {
    const cases = [
      { v3: "pending", mobile: "07700 900101", on: false, expected: "mat_review_request_v2" },
      { v3: "approved", mobile: "07700 900101", on: false, expected: "mat_review_request_v2" },
      { v3: "approved", mobile: "07700 900199", on: false, expected: "mat_review_request_v3" },
      { v3: "pending", mobile: "07700 900199", on: false, expected: "mat_review_request_v2" },
      { v3: "approved", mobile: "07700 900101", on: true, expected: "mat_review_request_v3" },
    ];
    for (const c of cases) {
      const store = memoryKv();
      if (c.on) await store.put("whatsapp:review-template:mode", "on");
      const env = { TRACKING_STORE: store, D360_API_KEY: "test-key", OWNER_APPROVAL_WHATSAPP: "07700 900199" };
      const wa = provider({ mat_review_request: "approved", mat_review_request_v2: "approved", mat_review_request_v3: c.v3 });
      const input = { jobKey: "tok-0201-example", customerName: "Alex Example", mobile: c.mobile, tripDate: "2027-02-10" };
      await sendReviewRequestWhatsApp(env as never, input, wa.fetchImpl);
      await sendReviewRequestWhatsApp(env as never, input, wa.fetchImpl);
      assert.equal(wa.posts.length, 1, "once");
      const t = wa.posts[0]!.body.template;
      assert.equal(t.name, c.expected, JSON.stringify(c));
      assert.equal(t.components[0].parameters[0].image.link, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
      assert.deepEqual(t.components[1].parameters.map((p: any) => p.text), ["Alex", "Wed 10 Feb"]);
    }
  });

  await check("owner test and switch: test goes only to the owner and only once approved; customers can't be switched over before the test; switching back always works", async () => {
    const statuses: Record<string, string> = { mat_review_request: "approved", mat_review_request_v2: "approved", mat_review_request_v3: "pending" };
    const wa = provider(statuses);
    const realFetch = globalThis.fetch;
    globalThis.fetch = wa.fetchImpl;
    try {
      const store = memoryKv();
      const env = { TRACKING_STORE: store, D360_API_KEY: "test-key", OWNER_APPROVAL_WHATSAPP: "07700 900199" };
      const path = "/owner/whatsapp-centre/review-template";
      const post = async (b: unknown) => (await handleOwnerWhatsAppCentre(new Request(`https://x${path}`, { method: "POST", body: JSON.stringify(b) }), env as never, path)).json() as Promise<any>;
      assert.equal((await post({ action: "test" })).ok, false, "not before approval");
      assert.equal((await post({ action: "customers", on: true, confirm: true })).ok, false, "not before a test");
      assert.equal(wa.posts.length, 0);
      statuses.mat_review_request_v3 = "approved";
      assert.equal((await post({ action: "test" })).ok, true);
      assert.equal(wa.posts.length, 1);
      assert.equal(wa.posts[0]!.body.to, "447700900199", "owner's own phone only");
      assert.equal(wa.posts[0]!.body.template.name, "mat_review_request_v3");
      assert.equal((await post({ action: "customers", on: true })).ok ?? false, false, "needs confirmation");
      assert.equal((await post({ action: "customers", on: true, confirm: true })).ok, true);
      assert.equal(await store.get("whatsapp:review-template:mode"), "on");
      assert.equal((await post({ action: "customers", on: false, confirm: true })).ok, true);
      assert.equal(await store.get("whatsapp:review-template:mode"), null);
    } finally {
      globalThis.fetch = realFetch;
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
      assert.equal(wa.posts[0]!.body.degrees_of_freedom_spec, undefined, "360dialog: field left out");
      assert.equal(wa.posts[0]!.body.components.find((c: any) => c.type === "BUTTONS").buttons[0].url, "https://www.myairporttaxini.co.uk/review/?go=google");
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
