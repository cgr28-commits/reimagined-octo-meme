import { PREVIEW_WRITE_BLOCKED_CODE, PREVIEW_WRITE_BLOCKED_MESSAGE, previewWriteBlocked } from "../../shared/preview-write-guard";
import { hostnameIsPricingPreview } from "../../shared/pricing-preview-isolation";

/**
 * Wraps the page's own requests on a preview copy of the site. Does nothing at all on the live website.
 * localhost counts only while developing (`next dev`): browser tests serve the built site there with every
 * request mocked, and are kept off the live system by scripts/test-safety.
 */
export function installPreviewWriteGuard(target: Window & typeof globalThis = window, developing = process.env.NODE_ENV === "development"): boolean {
  const host = target.location.hostname;
  if (!hostnameIsPricingPreview(host)) return false;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/.test(host) && !developing) return false;
  const blocked = (method: string, url: string) => previewWriteBlocked(host, method, url, target.location.href);

  const realFetch = target.fetch.bind(target);
  target.fetch = async (input, init) => {
    const request = typeof input === "object" && "url" in input ? input : null;
    if (!blocked(init?.method ?? request?.method ?? "GET", request?.url ?? String(input))) return realFetch(input, init);
    return new Response(JSON.stringify({ ok: false, error: PREVIEW_WRITE_BLOCKED_MESSAGE, code: PREVIEW_WRITE_BLOCKED_CODE }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  };
  if (target.navigator.sendBeacon) {
    const realBeacon = target.navigator.sendBeacon.bind(target.navigator);
    target.navigator.sendBeacon = (url, data) => (blocked("POST", String(url)) ? true : realBeacon(url, data));
  }
  const xhr = target.XMLHttpRequest?.prototype;
  if (xhr) {
    const open = xhr.open as (...args: unknown[]) => void;
    xhr.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      if (blocked(method, String(url))) throw new Error(PREVIEW_WRITE_BLOCKED_MESSAGE);
      open.call(this, method, url, ...rest);
    } as typeof xhr.open;
  }
  return true;
}
