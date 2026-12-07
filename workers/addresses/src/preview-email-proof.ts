/**
 * PREVIEW-ONLY Email Centre proof routes (imported only by src/preview-entry.ts, so they
 * are never part of the production Worker).
 *
 * Lets the staging proof drive the REAL Email Centre code on Cloudflare (Worker, the
 * EmailLedger Durable Objects, KV, the signed delivery-webhook route and the owner
 * Email Centre routes) with one difference: the call to Resend is answered by a
 * stand-in that returns a chosen email id. No email is sent, and the proof can send
 * a signed "Delivered" notice for that id BEFORE the email is logged.
 *
 * Off unless EMAIL_CENTRE_TEST_HOOKS = "1" and the secret EMAIL_CENTRE_PROOF_KEY (32+
 * characters) is presented. Only send keys starting "proof:" are accepted.
 *
 *   POST /__proof/email-centre/send   { sendKey, providerId }  → send through the ledger
 *   GET  /__proof/email-centre/owner?path=/owner/email-centre…    → the real owner route
 *   POST /__proof/email-centre/real-send { sendKey }              → ONE real email (isolated test)
 *
 * real-send (owner-approved isolated Resend test): sends through REAL Resend using the
 * key of a SEPARATE Resend team (EMAIL_TEST_RESEND_API_KEY), from onboarding@resend.dev
 * (Resend's test domain: Resend only delivers it to that team's own login address) to
 * EMAIL_TEST_INBOX only. Never uses the live Resend key or the live domain. The three
 * test secrets exist on the staging Worker only during the approved run.
 */

import { handleEmailCentreOwnerRoute, sendCentralEmail, type EmailCentreEnv } from "./email-centre";
import { renderBrandedEmail } from "../shared/branded-email-template";

type ProofEnv = EmailCentreEnv & {
  EMAIL_CENTRE_TEST_HOOKS?: string;
  EMAIL_CENTRE_PROOF_KEY?: string;
  PREVIEW_EMAIL_ALLOWLIST?: string;
  EMAIL_TEST_RESEND_API_KEY?: string;
  EMAIL_TEST_INBOX?: string;
};

export const ISOLATED_TEST_FROM = "onboarding@resend.dev";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function handlePreviewEmailProof(request: Request, env: ProofEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/__proof/email-centre/")) return null;
  const key = String(env.EMAIL_CENTRE_PROOF_KEY ?? "");
  if (env.EMAIL_CENTRE_TEST_HOOKS !== "1" || key.length < 32) return new Response("Not found", { status: 404 });
  if (!sameSecret(request.headers.get("X-Proof-Key") ?? "", key)) return json({ error: "Unauthorized" }, 401);

  if (url.pathname === "/__proof/email-centre/send" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { sendKey?: string; providerId?: string };
    const sendKey = String(body.sendKey ?? "");
    const providerId = String(body.providerId ?? "");
    if (!/^proof:[A-Za-z0-9:._-]{4,120}$/.test(sendKey) || !/^re_proof_[A-Za-z0-9_-]{4,80}$/.test(providerId)) return json({ error: "Invalid proof input" }, 400);
    const to = String(env.PREVIEW_EMAIL_ALLOWLIST ?? "").split(",").map((x) => x.trim()).find(Boolean);
    if (!to) return json({ error: "No tester address" }, 400);
    // Stand-in for Resend: answers with the chosen id. Nothing leaves Cloudflare.
    let providerCalls = 0;
    const standIn = (async () => {
      providerCalls += 1;
      return new Response(JSON.stringify({ id: providerId }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const result = await sendCentralEmail({ ...env, RESEND_API_KEY: "proof-stand-in-not-a-key", EMAIL_CENTRE_ALLOWLIST: to }, { fetchImpl: standIn }, {
      sendKey,
      type: "staging_proof",
      to,
      ref: "MAT-STAGING-PROOF",
      isTest: true,
      email: renderBrandedEmail({
        subject: "STAGING PROOF — not sent",
        eyebrow: "Staging proof",
        headline: "Delivered-before-logged proof",
        paragraphs: ["Staging only. This email was never sent: the email service was a stand-in."],
      }),
    });
    return json({ ...result, providerCalls });
  }

  if (url.pathname === "/__proof/email-centre/real-send" && request.method === "POST") {
    const testKey = String(env.EMAIL_TEST_RESEND_API_KEY ?? "").trim();
    const inbox = String(env.EMAIL_TEST_INBOX ?? "").trim();
    if (!testKey.startsWith("re_") || !/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(inbox)) return json({ error: "Isolated test is not set up" }, 409);
    const body = (await request.json().catch(() => ({}))) as { sendKey?: string };
    const sendKey = String(body.sendKey ?? "");
    if (!/^proof:resend-real:[A-Za-z0-9_-]{4,60}$/.test(sendKey)) return json({ error: "Invalid proof input" }, 400);
    const result = await sendCentralEmail(
      {
        ...env,
        // The separate test team's key and Resend's test domain; never the live key or domain.
        RESEND_API_KEY: testKey,
        BOOKING_FROM_EMAIL: ISOLATED_TEST_FROM,
        EMAIL_CENTRE_ALLOWLIST: inbox,
      },
      {},
      {
        sendKey,
        type: "staging_resend_test",
        to: inbox,
        ref: "MAT-STAGING-RESEND",
        isTest: true,
        email: renderBrandedEmail({
          subject: "TEST — Email Centre delivery check (staging)",
          preheader: "TEST: checking Resend's delivery notice reaches the Email Centre.",
          eyebrow: "Test email",
          headline: "Email Centre delivery check",
          status: { text: "TEST — no booking", tone: "info" },
          paragraphs: [
            "TEST email from the staging Email Centre (PR #1114), sent through a separate Resend test team from Resend's test address.",
            "No booking exists and nothing is owed. You don't need to do anything with this email.",
          ],
        }),
      },
    );
    return json(result);
  }

  // One-off (staging only): copy emails recorded by the old KV design into the new index.
  // Re-reads each email's own record; sends nothing. Production never had KV records.
  if (url.pathname === "/__proof/email-centre/reindex-legacy" && request.method === "POST") {
    const kv = (env as { TRACKING_STORE?: KVNamespace }).TRACKING_STORE;
    if (!kv || !env.EMAIL_LEDGER) return json({ error: "not available" }, 409);
    const ids = new Set<string>();
    let cursor: string | undefined;
    let lists = 0;
    do {
      const page = await kv.list({ prefix: "emailc:day:", limit: 1000, ...(cursor ? { cursor } : {}) });
      lists += 1;
      for (const k of page.keys) {
        const id = k.name.split(":").pop() ?? "";
        if (/^em_[0-9a-f]{16}$/.test(id)) ids.add(id);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && lists < 10);
    const copied: Array<{ id: string; status?: string; version?: number }> = [];
    for (const id of ids) {
      const sendKey = await kv.get(`emailc:key:${id}`);
      if (!sendKey) continue;
      const ns = env.EMAIL_LEDGER;
      const res = await ns.get(ns.idFromName(`email:${sendKey}`)).fetch("https://email-ledger/reindex", { method: "POST", body: "{}" });
      const body = (await res.json().catch(() => ({}))) as { record?: { status?: string; version?: number } };
      copied.push({ id, status: body.record?.status, version: body.record?.version });
    }
    return json({ ok: true, kvLists: lists, found: ids.size, copied });
  }

  if (url.pathname === "/__proof/email-centre/index-stats" && request.method === "GET") {
    if (!env.EMAIL_INDEX) return json({ error: "not available" }, 409);
    const res = await env.EMAIL_INDEX.get(env.EMAIL_INDEX.idFromName("index")).fetch("https://email-index/stats", { method: "POST", body: "{}" });
    return json(await res.json());
  }

  if (url.pathname === "/__proof/email-centre/owner" && request.method === "GET") {
    const path = url.searchParams.get("path") ?? "";
    if (!/^\/owner\/email-centre(\/detail)?\?[A-Za-z0-9_=&%.:-]*$/.test(path)) return json({ error: "Invalid path" }, 400);
    // The real owner Email Centre route, authorised with the proof key for this call only.
    const inner = new Request(new URL(path, url.origin).toString(), { headers: { "X-Owner-Key": key } });
    try {
      const res = await handleEmailCentreOwnerRoute(inner, { ...env, OWNER_ACCESS_KEY: key } as EmailCentreEnv, null);
      return res ?? json({ error: "Not found" }, 404);
    } catch (error) {
      // Staging diagnostics only (this route is never in the live Worker).
      const e = error instanceof Error ? error : new Error(String(error));
      return json({ error: "owner route threw", message: e.message.slice(0, 300), stack: (e.stack ?? "").split("\n").slice(0, 6).join(" | ").slice(0, 900) }, 500);
    }
  }

  return json({ error: "Not found" }, 404);
}
