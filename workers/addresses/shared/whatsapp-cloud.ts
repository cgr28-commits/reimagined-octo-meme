/**
 * WhatsApp Business Platform (Cloud API) helpers — webhook parsing, signature
 * verification and outbound text messages.
 *
 * Two ways to connect (selected by WHATSAPP_PROVIDER, with backwards-compatible default):
 * - Meta direct: access token + phone number ID; webhooks signed with the App secret.
 *   Supports Coexistence (owner app replies arrive as `smb_message_echoes`).
 * - 360dialog: one API key (D360_API_KEY). Sends via waba-v2.360dialog.io and the
 *   webhook carries a shared secret header derived from that key.
 *
 * When WHATSAPP_PROVIDER is set explicitly, missing credentials for that provider never
 * fall back to the other provider.
 */

export const WHATSAPP_DEFAULT_GRAPH_VERSION = "v23.0";
export const D360_API_BASE = "https://waba-v2.360dialog.io";
/** Header 360dialog adds to every webhook POST (set by /whatsapp/connect). */
export const D360_WEBHOOK_SECRET_HEADER = "X-Webhook-Secret";

export type WhatsAppProvider = "360dialog" | "meta";

export type WhatsAppCloudEnv = {
  /**
   * Explicit provider: "360dialog" | "meta".
   * When unset: keep legacy behaviour (D360_API_KEY wins, else Meta if fully configured).
   */
  WHATSAPP_PROVIDER?: string;
  /** Permanent System User access token (Worker secret). */
  WHATSAPP_ACCESS_TOKEN?: string;
  /** Phone number ID from WhatsApp Manager → API Setup (not the phone number). */
  WHATSAPP_PHONE_NUMBER_ID?: string;
  /** Meta App secret — verifies X-Hub-Signature-256 on webhook POSTs (Worker secret). */
  WHATSAPP_APP_SECRET?: string;
  /** Any random string; must match the Verify Token entered in the Meta App webhook settings. */
  WHATSAPP_VERIFY_TOKEN?: string;
  /** WhatsApp Business Account ID — Meta template list/create (Worker secret / var). */
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  /** Optional Graph API version override, e.g. "v23.0". */
  WHATSAPP_GRAPH_VERSION?: string;
  /** 360dialog API key (Worker secret). */
  D360_API_KEY?: string;
};

/** Reply button: tapping it sends `id` back; ids starting "txt:" act as typed text. */
export type WhatsAppReplyButton = { id: string; title: string };
export const WHATSAPP_BUTTON_TEXT_PREFIX = "txt:";

/** Tap-to-choose list (up to 10 rows) behind one "open" button; rows use the same "txt:" ids. */
export type WhatsAppReplyList = {
  /** Label on the button that opens the list (max 20 characters). */
  button: string;
  rows: Array<{ id: string; title: string; description?: string }>;
};

export type WhatsAppInboundMessage = {
  id: string;
  /** Customer number, digits only in international format (e.g. 447700900123). */
  from: string;
  profileName?: string;
  /** Unix seconds as sent by Meta. */
  timestamp: number;
  type: string;
  /** Text body (or button / list reply title, or a photo / file caption). Empty for other types. */
  text: string;
  /** type "edit": the id of the customer's original message that they changed. */
  editOf?: string;
  /** type "edit": the kind of message that was edited ("text", "image", ...). */
  editedType?: string;
  /** type "reaction": the emoji (empty when the customer removed their reaction). */
  reactionEmoji?: string;
  /** type "quote_form": the submitted WhatsApp form's flow token (see whatsapp-quote-form.ts). */
  formToken?: string;
};

export type WhatsAppOwnerEcho = {
  id: string;
  /** Customer number the owner messaged from the WhatsApp Business app. */
  to: string;
  timestamp: number;
  /** What the owner wrote (text, or a photo caption); empty for other kinds of message. */
  text: string;
  type: string;
};

/** A sent message WhatsApp later reported as undelivered (statuses[].status === "failed"). */
export type WhatsAppDeliveryFailure = {
  id: string;
  to: string;
  timestamp: number;
  code?: number;
  error: string;
};

/** Any delivery report for a message we sent (sent / delivered / read / failed). */
export type WhatsAppStatusUpdate = {
  id: string;
  status: "sent" | "delivered" | "read" | "failed";
  to: string;
  timestamp: number;
  /**
   * What WhatsApp says it charges for this message (status webhooks' "pricing" object), when given:
   * billable, pricing category (marketing, utility, service…) and type (regular, free_customer_service…).
   * Recorded for the WhatsApp Message Centre's actual-usage figures (20 Dec 2026).
   */
  pricing?: { billable: boolean; category: string; type: string };
};

export type ParsedWhatsAppWebhook = {
  messages: WhatsAppInboundMessage[];
  echoes: WhatsAppOwnerEcho[];
  failures: WhatsAppDeliveryFailure[];
  /** Every delivery report, so a sender can record whether its message really arrived (14 Dec 2026). */
  statuses: WhatsAppStatusUpdate[];
};

export function metaWhatsAppCredentialsPresent(env: WhatsAppCloudEnv): boolean {
  return Boolean(
    env.WHATSAPP_ACCESS_TOKEN?.trim() &&
      env.WHATSAPP_PHONE_NUMBER_ID?.trim() &&
      env.WHATSAPP_APP_SECRET?.trim() &&
      env.WHATSAPP_VERIFY_TOKEN?.trim(),
  );
}

/**
 * Resolve which provider the Worker should use.
 * Returns null when an explicit provider is selected but that provider's credentials
 * are missing — callers must not fall back to the other provider.
 */
export function resolveWhatsAppProvider(env: WhatsAppCloudEnv): WhatsAppProvider | null {
  const explicit = env.WHATSAPP_PROVIDER?.trim().toLowerCase();
  if (explicit === "meta") {
    return metaWhatsAppCredentialsPresent(env) ? "meta" : null;
  }
  if (explicit === "360dialog") {
    return env.D360_API_KEY?.trim() ? "360dialog" : null;
  }
  // Backwards compatible default: 360dialog when its key is set, else Meta.
  if (env.D360_API_KEY?.trim()) return "360dialog";
  if (metaWhatsAppCredentialsPresent(env)) return "meta";
  return null;
}

export function whatsAppUses360dialog(env: WhatsAppCloudEnv): boolean {
  return resolveWhatsAppProvider(env) === "360dialog";
}

export function whatsAppCloudConfigured(env: WhatsAppCloudEnv): boolean {
  return resolveWhatsAppProvider(env) !== null;
}

export function whatsAppGraphVersion(env: WhatsAppCloudEnv): string {
  return env.WHATSAPP_GRAPH_VERSION?.trim() || WHATSAPP_DEFAULT_GRAPH_VERSION;
}

/** Graph API base for the configured version, e.g. https://graph.facebook.com/v23.0 */
export function whatsAppGraphBase(env: WhatsAppCloudEnv): string {
  return `https://graph.facebook.com/${whatsAppGraphVersion(env)}`;
}

/** Transient HTTP statuses that are safe to retry within a single send attempt. */
export function isRetriableWhatsAppHttpStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * WhatsApp answered and definitely did not take the message, so another form of it may be sent: a bad
 * request, sign-in or permission, unknown address, too large, wrong type, not allowed, or too many
 * requests. Anything else (5xx, 408, a gateway's own code, no answer) may have been taken.
 */
export function whatsAppRejected(error: string | undefined): boolean {
  return /^HTTP (?:400|401|403|404|413|415|422|429)\b/.test(error ?? "");
}

const SEND_MAX_ATTEMPTS = 3;
const SEND_RETRY_BASE_MS = 200;

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Digits only, international format without "+" — the form Meta uses for wa_id. */
export function normalizeWhatsAppNumber(value: string): string {
  return String(value ?? "").replace(/\D/g, "");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Verify Meta's `X-Hub-Signature-256: sha256=<hex>` header over the raw request body. */
export async function verifyWhatsAppSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string,
): Promise<boolean> {
  const header = signatureHeader?.trim() ?? "";
  if (!header.startsWith("sha256=") || !appSecret) return false;
  const expected = await hmacSha256Hex(appSecret, rawBody);
  return timingSafeEqualHex(header.slice("sha256=".length).toLowerCase(), expected);
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Webhook secret for 360dialog, derived from the API key so no extra secret is needed. */
export function derive360dialogWebhookSecret(apiKey: string): Promise<string> {
  return hmacSha256Hex(apiKey.trim(), "matni-whatsapp-webhook-v1");
}

export async function verify360dialogWebhookSecret(
  headerValue: string | null,
  apiKey: string,
): Promise<boolean> {
  if (!headerValue || !apiKey.trim()) return false;
  return timingSafeEqualHex(headerValue.trim().toLowerCase(), await derive360dialogWebhookSecret(apiKey));
}

/** Point the 360dialog number's webhook at `webhookUrl`, with the shared secret header. */
export async function register360dialogWebhook(
  apiKey: string,
  webhookUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const res = await fetchImpl(`${D360_API_BASE}/v1/configs/webhook`, {
      method: "POST",
      headers: { "D360-API-KEY": apiKey.trim(), "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        headers: { [D360_WEBHOOK_SECRET_HEADER]: await derive360dialogWebhookSecret(apiKey) },
      }),
    });
    if (res.ok) return { ok: true, status: res.status };
    const text = (await res.text().catch(() => "")).slice(0, 300);
    return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : "Request failed" };
  }
}

/**
 * GET webhook verification handshake. Returns the challenge to echo back, or null
 * when the mode / token do not match.
 */
export function whatsAppVerifyChallenge(url: URL, verifyToken: string): string | null {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const challenge = url.searchParams.get("hub.challenge");
  if (mode !== "subscribe" || !challenge || !verifyToken) return null;
  if (!timingSafeEqualHex(token, verifyToken)) return null;
  return challenge;
}

type RawMessage = {
  id?: string;
  from?: string;
  to?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string };
    /** A submitted WhatsApp form (Flow): its answers as a JSON string, including flow_token. */
    nfm_reply?: { name?: string; body?: string; response_json?: string };
  };
  image?: { caption?: string };
  video?: { caption?: string };
  document?: { caption?: string; filename?: string };
  reaction?: { message_id?: string; emoji?: string };
  /** A customer edited an earlier message: the new content, and which message it replaces. */
  edit?: { original_message_id?: string; message?: RawMessage };
};

function messageText(message: RawMessage): string {
  if (message.type === "text") return message.text?.body ?? "";
  if (message.type === "button") return message.button?.text ?? "";
  // A photo, video or file sent with words: the words are the message (7 Nov 2026).
  if (message.type === "image") return message.image?.caption ?? "";
  if (message.type === "video") return message.video?.caption ?? "";
  if (message.type === "document") return message.document?.caption ?? "";
  if (message.type === "edit") {
    const edited = message.edit?.message;
    return edited && edited.type !== "edit" ? messageText(edited) : "";
  }
  if (message.type === "interactive") {
    // Our reply buttons carry the command in the id ("txt:yes"), so the title can be friendly.
    const id = message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id ?? "";
    if (id.startsWith(WHATSAPP_BUTTON_TEXT_PREFIX)) return id.slice(WHATSAPP_BUTTON_TEXT_PREFIX.length);
    return (
      message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? ""
    );
  }
  return "";
}

/** The flow token of a submitted WhatsApp form (nfm_reply), or undefined. */
function formTokenOf(message: RawMessage): string | undefined {
  const raw = message.type === "interactive" ? message.interactive?.nfm_reply?.response_json : undefined;
  if (!raw) return undefined;
  try {
    const token = (JSON.parse(raw) as { flow_token?: unknown }).flow_token;
    return typeof token === "string" && token ? token : undefined;
  } catch {
    return undefined;
  }
}

/** Extract inbound customer messages and owner app echoes from a webhook payload. */
export function parseWhatsAppWebhook(payload: unknown): ParsedWhatsAppWebhook {
  const out: ParsedWhatsAppWebhook = { messages: [], echoes: [], failures: [], statuses: [] };
  const body = payload as {
    object?: string;
    entry?: Array<{
      changes?: Array<{
        field?: string;
        value?: {
          contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
          messages?: RawMessage[];
          message_echoes?: RawMessage[];
          statuses?: Array<{
            id?: string;
            status?: string;
            recipient_id?: string;
            timestamp?: string;
            errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>;
            pricing?: { billable?: boolean; category?: string; type?: string; pricing_model?: string };
          }>;
        };
      }>;
    }>;
  };
  if (!Array.isArray(body?.entry)) return out;
  if (body.object && body.object !== "whatsapp_business_account") return out;

  for (const entry of body.entry) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;

      if (change.field === "messages") {
        const names = new Map<string, string>();
        for (const contact of value.contacts ?? []) {
          if (contact.wa_id && contact.profile?.name) names.set(contact.wa_id, contact.profile.name);
        }
        for (const message of value.messages ?? []) {
          const from = normalizeWhatsAppNumber(message.from ?? "");
          if (!message.id || !from) continue;
          out.messages.push({
            id: message.id,
            from,
            profileName: names.get(message.from ?? ""),
            timestamp: Number(message.timestamp) || 0,
            type: formTokenOf(message) ? "quote_form" : (message.type ?? "unknown"),
            text: messageText(message).trim(),
            ...(formTokenOf(message) ? { formToken: formTokenOf(message) } : {}),
            ...(message.type === "edit"
              ? { editOf: message.edit?.original_message_id, editedType: message.edit?.message?.type }
              : {}),
            ...(message.type === "reaction" ? { reactionEmoji: message.reaction?.emoji ?? "" } : {}),
          });
        }
        for (const status of value.statuses ?? []) {
          if (
            status.id &&
            (status.status === "sent" || status.status === "delivered" || status.status === "read" || status.status === "failed")
          ) {
            out.statuses.push({
              id: status.id,
              status: status.status,
              to: normalizeWhatsAppNumber(status.recipient_id ?? ""),
              timestamp: Number(status.timestamp) || 0,
              ...(status.pricing && typeof status.pricing.billable === "boolean"
                ? {
                    pricing: {
                      billable: status.pricing.billable,
                      category: String(status.pricing.category ?? "unknown").slice(0, 40),
                      type: String(status.pricing.type ?? "").slice(0, 40),
                    },
                  }
                : {}),
            });
          }
          if (status.status !== "failed" || !status.id) continue;
          const err = status.errors?.[0];
          const detail = err?.error_data?.details || err?.message || err?.title || "Delivery failed";
          out.failures.push({
            id: status.id,
            to: normalizeWhatsAppNumber(status.recipient_id ?? ""),
            timestamp: Number(status.timestamp) || 0,
            code: err?.code,
            error: err?.code ? `(#${err.code}) ${detail}` : detail,
          });
        }
      }

      if (change.field === "smb_message_echoes") {
        for (const echo of value.message_echoes ?? []) {
          const to = normalizeWhatsAppNumber(echo.to ?? "");
          if (!echo.id || !to) continue;
          out.echoes.push({
            id: echo.id,
            to,
            timestamp: Number(echo.timestamp) || 0,
            text: messageText(echo).trim(),
            type: echo.type ?? "unknown",
          });
        }
      }
    }
  }
  return out;
}

export type WhatsAppSendResult = { sent: boolean; messageId?: string; error?: string };

export function whatsAppSendTarget(
  env: WhatsAppCloudEnv,
): { provider: WhatsAppProvider; endpoint: string; auth: Record<string, string> } | null {
  const provider = resolveWhatsAppProvider(env);
  if (provider === "360dialog") {
    const d360Key = env.D360_API_KEY!.trim();
    return { provider, endpoint: `${D360_API_BASE}/messages`, auth: { "D360-API-KEY": d360Key } };
  }
  if (provider === "meta") {
    const token = env.WHATSAPP_ACCESS_TOKEN!.trim();
    const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID!.trim();
    return {
      provider,
      endpoint: `${whatsAppGraphBase(env)}/${encodeURIComponent(phoneNumberId)}/messages`,
      auth: { Authorization: `Bearer ${token}` },
    };
  }
  return null;
}

/**
 * POST a Cloud API message. Retries only on explicit retriable HTTP statuses (429/5xx)
 * before any success acknowledgement — never retries after a successful accept, so
 * notification idempotency markers remain safe.
 */
export async function postWhatsAppMessage(
  env: WhatsAppCloudEnv,
  to: string,
  message: Record<string, unknown>,
  fetchImpl: typeof fetch,
  /** 1 = never repeated here, whatever WhatsApp answers. Omitted: a busy or failing service is tried again, as before. */
  maxAttempts: number = SEND_MAX_ATTEMPTS,
): Promise<WhatsAppSendResult> {
  const target = whatsAppSendTarget(env);
  if (!target) {
    const explicit = env.WHATSAPP_PROVIDER?.trim().toLowerCase();
    if (explicit === "meta") return { sent: false, error: "WhatsApp provider is meta but Meta credentials are incomplete" };
    if (explicit === "360dialog") return { sent: false, error: "WhatsApp provider is 360dialog but D360_API_KEY is missing" };
    return { sent: false, error: "WhatsApp Cloud API not configured" };
  }
  const body = JSON.stringify({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppNumber(to),
    ...message,
  });
  let lastError = "WhatsApp send failed";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(target.endpoint, {
        method: "POST",
        headers: { ...target.auth, "Content-Type": "application/json" },
        body,
      });
      const data = (await res.json().catch(() => null)) as {
        messages?: Array<{ id?: string }>;
        error?: {
          message?: string;
          code?: number;
          error_subcode?: number;
          type?: string;
          fbtrace_id?: string;
          error_data?: { details?: string };
        };
      } | null;
      if (res.ok) {
        return { sent: true, messageId: data?.messages?.[0]?.id };
      }
      // Meta's own diagnostics only (never the request, token or recipient): HTTP status,
      // code/subcode, type, details and fbtrace_id so a rejection can be traced in Meta.
      const meta = data?.error;
      lastError = meta?.message
        ? [
            `HTTP ${res.status}: ${meta.message}`,
            meta.code ? `(code ${meta.code}${meta.error_subcode ? `/${meta.error_subcode}` : ""})` : "",
            meta.error_data?.details ? `details: ${meta.error_data.details}` : "",
            meta.fbtrace_id ? `trace ${meta.fbtrace_id}` : "",
          ].filter(Boolean).join(" ").slice(0, 600)
        : `HTTP ${res.status}`;
      if (!isRetriableWhatsAppHttpStatus(res.status) || attempt === maxAttempts) {
        return { sent: false, error: lastError };
      }
    } catch (err) {
      // Network failures before a response are ambiguous; do not retry — safer against duplicates.
      return { sent: false, error: err instanceof Error ? err.message : "WhatsApp send failed" };
    }
    await sleepMs(SEND_RETRY_BASE_MS * attempt);
  }
  return { sent: false, error: lastError };
}

/**
 * Send a free-form text reply. Only valid inside the 24-hour customer service
 * window (i.e. replying to a customer who messaged first) — which is how the
 * quote assistant uses it.
 */
export function sendWhatsAppText(
  env: WhatsAppCloudEnv,
  to: string,
  body: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppSendResult> {
  return postWhatsAppMessage(
    env,
    to,
    { type: "text", text: { preview_url: true, body: body.slice(0, 4096) } },
    fetchImpl,
  );
}

/** Image by public URL, with an optional caption (max 1024 chars). */
export function sendWhatsAppImage(
  env: WhatsAppCloudEnv,
  to: string,
  imageUrl: string,
  caption?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppSendResult> {
  return postWhatsAppMessage(
    env,
    to,
    { type: "image", image: { link: imageUrl, ...(caption ? { caption: caption.slice(0, 1024) } : {}) } },
    fetchImpl,
  );
}

/** Tappable map pin. */
export function sendWhatsAppLocation(
  env: WhatsAppCloudEnv,
  to: string,
  pin: { latitude: number; longitude: number; name?: string; address?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppSendResult> {
  return postWhatsAppMessage(env, to, { type: "location", location: pin }, fetchImpl);
}

/**
 * Text with up to 3 tap-to-reply buttons. Falls back to plain text if the body is too long.
 * headerImageUrl: optional image banner above the text (quotes carry the logo banner, owner 14 Nov 2026).
 */
export function sendWhatsAppButtons(
  env: WhatsAppCloudEnv,
  to: string,
  body: string,
  buttons: WhatsAppReplyButton[],
  fetchImpl: typeof fetch = fetch,
  headerImageUrl?: string,
): Promise<WhatsAppSendResult> {
  if (buttons.length === 0 || body.length > 1024) return sendWhatsAppText(env, to, body, fetchImpl);
  return postWhatsAppMessage(
    env,
    to,
    {
      type: "interactive",
      interactive: {
        type: "button",
        ...(headerImageUrl ? { header: { type: "image", image: { link: headerImageUrl } } } : {}),
        body: { text: body },
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: "reply",
            reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) },
          })),
        },
      },
    },
    fetchImpl,
  );
}

/** Text with a tap-to-choose list (max 10 rows). Falls back to plain text if the body is too long. */
export function sendWhatsAppList(
  env: WhatsAppCloudEnv,
  to: string,
  body: string,
  list: WhatsAppReplyList,
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppSendResult> {
  if (list.rows.length === 0 || body.length > 1024) return sendWhatsAppText(env, to, body, fetchImpl);
  return postWhatsAppMessage(
    env,
    to,
    {
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: body },
        action: {
          button: list.button.slice(0, 20),
          sections: [
            {
              rows: list.rows.slice(0, 10).map((row) => ({
                id: row.id.slice(0, 200),
                title: row.title.slice(0, 24),
                ...(row.description ? { description: row.description.slice(0, 72) } : {}),
              })),
            },
          ],
        },
      },
    },
    fetchImpl,
  );
}

/**
 * The quote form (a WhatsApp Flow) as a message with one button that opens it.
 * mode "draft" sends an unpublished form (for testing before it's published).
 */
export function sendWhatsAppFlow(
  env: WhatsAppCloudEnv,
  to: string,
  input: { body: string; cta: string; flowId: string; flowToken: string; mode?: "draft" | "published" },
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppSendResult> {
  return postWhatsAppMessage(
    env,
    to,
    {
      type: "interactive",
      interactive: {
        type: "flow",
        body: { text: input.body.slice(0, 1024) },
        action: {
          name: "flow",
          parameters: {
            flow_message_version: "3",
            flow_token: input.flowToken,
            flow_id: input.flowId,
            flow_cta: input.cta.slice(0, 20),
            flow_action: "data_exchange",
            ...(input.mode === "draft" ? { mode: "draft" } : {}),
          },
        },
      },
    },
    fetchImpl,
  );
}

export type WhatsAppBusinessProfile = {
  about?: string;
  description?: string;
  email?: string;
  websites?: string[];
  vertical?: string;
  address?: string;
};

/** 360dialog: update the number's WhatsApp business profile (only fields given). */
export async function update360dialogBusinessProfile(
  apiKey: string,
  profile: WhatsAppBusinessProfile & { profile_picture_handle?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetchImpl(`${D360_API_BASE}/whatsapp_business_profile`, {
      method: "POST",
      headers: { "D360-API-KEY": apiKey.trim(), "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...profile }),
    });
    if (res.ok) return { ok: true };
    return { ok: false, error: (await res.text().catch(() => "")).slice(0, 300) || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Request failed" };
  }
}

/** 360dialog resumable upload → handle for `profile_picture_handle`. */
export async function upload360dialogProfilePicture(
  apiKey: string,
  bytes: ArrayBuffer,
  mimeType: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; handle: string } | { ok: false; error: string }> {
  const key = apiKey.trim();
  try {
    const session = await fetchImpl(
      `${D360_API_BASE}/uploads?file_length=${bytes.byteLength}&file_type=${encodeURIComponent(mimeType)}`,
      { method: "POST", headers: { "D360-API-KEY": key } },
    );
    const sessionData = (await session.json().catch(() => null)) as { id?: string } | null;
    if (!session.ok || !sessionData?.id) {
      return { ok: false, error: `upload session failed (HTTP ${session.status})` };
    }
    const upload = await fetchImpl(`${D360_API_BASE}/${sessionData.id}`, {
      method: "POST",
      headers: { "D360-API-KEY": key, file_offset: "0", "Content-Type": mimeType },
      body: bytes,
    });
    const uploadData = (await upload.json().catch(() => null)) as { h?: string } | null;
    if (!upload.ok || !uploadData?.h) return { ok: false, error: `upload failed (HTTP ${upload.status})` };
    return { ok: true, handle: uploadData.h };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "upload failed" };
  }
}
