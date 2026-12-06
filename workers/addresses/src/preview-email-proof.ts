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
 */

import { handleEmailCentreOwnerRoute, sendCentralEmail, type EmailCentreEnv } from "./email-centre";
import { renderBrandedEmail } from "../shared/branded-email-template";

type ProofEnv = EmailCentreEnv & {
  EMAIL_CENTRE_TEST_HOOKS?: string;
  EMAIL_CENTRE_PROOF_KEY?: string;
  PREVIEW_EMAIL_ALLOWLIST?: string;
};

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

  if (url.pathname === "/__proof/email-centre/owner" && request.method === "GET") {
    const path = url.searchParams.get("path") ?? "";
    if (!/^\/owner\/email-centre(\/detail)?\?[A-Za-z0-9_=&%.:-]*$/.test(path)) return json({ error: "Invalid path" }, 400);
    // The real owner Email Centre route, authorised with the proof key for this call only.
    const inner = new Request(new URL(path, url.origin).toString(), { headers: { "X-Owner-Key": key } });
    const res = await handleEmailCentreOwnerRoute(inner, { ...env, OWNER_ACCESS_KEY: key } as EmailCentreEnv, null);
    return res ?? json({ error: "Not found" }, 404);
  }

  return json({ error: "Not found" }, 404);
}
