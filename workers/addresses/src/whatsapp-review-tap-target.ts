/**
 * Google review WhatsApp messages: Meta's automatic "tap-target title" (owner request, 20 Dec 2026).
 *
 * The review request is a Marketing template sent through Meta's Marketing Messages API. With
 * automatic creative optimisations on, Meta reads the page behind the "Leave a review" button and
 * shows its title above the button. Google gives its crawler the title "Update your browser to
 * manage your Business Profile", so customers saw that line.
 *
 * The approved words, banner and button are unchanged. Only that one optimisation
 * (text_extraction_for_tap_target) is switched off, per template, through the Message Templates API.
 * Owner-only; the status is read back from Meta before and after so the owner sees whether the
 * template is still approved.
 */
import { resolveWhatsAppProvider, whatsAppGraphBase } from "../shared/whatsapp-cloud";
import type { WhatsAppTemplateEnv } from "./whatsapp-templates";

/** The review messages that carry the "Leave a review" button. */
export const REVIEW_TAP_TARGET_TEMPLATES = ["mat_review_request_v2", "mat_review_request", "mat_review_reminder"] as const;

export const TAP_TARGET_FEATURE = "text_extraction_for_tap_target";

export type ReviewTemplateTapTarget = {
  name: string;
  found: boolean;
  status?: string;
  /** OPT_IN, OPT_OUT, or unknown when Meta does not say. */
  tapTargetTitle?: string;
};

type GraphTemplate = {
  id?: string;
  name?: string;
  status?: string;
  degrees_of_freedom_spec?: { creative_features_spec?: Record<string, { enroll_status?: string } | undefined> };
};

function metaReady(env: WhatsAppTemplateEnv): { token: string; wabaId: string } | null {
  if (resolveWhatsAppProvider(env) !== "meta") return null;
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  return token && wabaId ? { token, wabaId } : null;
}

async function findTemplate(env: WhatsAppTemplateEnv, auth: { token: string; wabaId: string }, name: string, fetchImpl: typeof fetch): Promise<GraphTemplate | null> {
  const url =
    `${whatsAppGraphBase(env)}/${encodeURIComponent(auth.wabaId)}/message_templates` +
    `?name=${encodeURIComponent(name)}&fields=id,name,status,degrees_of_freedom_spec&limit=10`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${auth.token}` } });
  if (!res.ok) throw new Error(`Meta did not answer (HTTP ${res.status})`);
  const data = (await res.json().catch(() => null)) as { data?: GraphTemplate[] } | null;
  return data?.data?.find((t) => t.name === name) ?? null;
}

function describe(name: string, t: GraphTemplate | null): ReviewTemplateTapTarget {
  if (!t) return { name, found: false };
  const enroll = t.degrees_of_freedom_spec?.creative_features_spec?.[TAP_TARGET_FEATURE]?.enroll_status;
  return { name, found: true, status: t.status ?? "unknown", tapTargetTitle: enroll ?? "unknown" };
}

export async function readReviewTapTargets(env: WhatsAppTemplateEnv, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; error?: string; templates: ReviewTemplateTapTarget[] }> {
  const auth = metaReady(env);
  if (!auth) return { ok: false, error: "The business WhatsApp is not connected to Meta's own API.", templates: [] };
  try {
    const templates: ReviewTemplateTapTarget[] = [];
    for (const name of REVIEW_TAP_TARGET_TEMPLATES) templates.push(describe(name, await findTemplate(env, auth, name, fetchImpl)));
    return { ok: true, templates };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Meta did not answer", templates: [] };
  }
}

/** Switches the automatic tap-target title off for the review templates only. Nothing else changes. */
export async function optOutReviewTapTargets(
  env: WhatsAppTemplateEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; error?: string; before: ReviewTemplateTapTarget[]; after: ReviewTemplateTapTarget[]; results: Array<{ name: string; ok: boolean; detail: string }> }> {
  const auth = metaReady(env);
  if (!auth) return { ok: false, error: "The business WhatsApp is not connected to Meta's own API.", before: [], after: [], results: [] };
  const before: ReviewTemplateTapTarget[] = [];
  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  try {
    for (const name of REVIEW_TAP_TARGET_TEMPLATES) {
      const t = await findTemplate(env, auth, name, fetchImpl);
      before.push(describe(name, t));
      if (!t?.id) {
        results.push({ name, ok: true, detail: "not on this WhatsApp account" });
        continue;
      }
      if (t.degrees_of_freedom_spec?.creative_features_spec?.[TAP_TARGET_FEATURE]?.enroll_status === "OPT_OUT") {
        results.push({ name, ok: true, detail: "already off" });
        continue;
      }
      const res = await fetchImpl(`${whatsAppGraphBase(env)}/${encodeURIComponent(t.id)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ degrees_of_freedom_spec: { creative_features_spec: { [TAP_TARGET_FEATURE]: { enroll_status: "OPT_OUT" } } } }),
      });
      const text = (await res.text().catch(() => "")).slice(0, 200);
      results.push({ name, ok: res.ok, detail: res.ok ? "switched off" : `Meta refused (HTTP ${res.status}) ${text}` });
    }
    const after: ReviewTemplateTapTarget[] = [];
    for (const name of REVIEW_TAP_TARGET_TEMPLATES) after.push(describe(name, await findTemplate(env, auth, name, fetchImpl)));
    return { ok: results.every((r) => r.ok), before, after, results };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Meta did not answer", before, after: [], results };
  }
}
