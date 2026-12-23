/**
 * Preview copies of the site may look at the live system but never change it (owner, 22 Dec 2026).
 * One rule, used twice: in the visitor's page (src/instrumentation-client.ts) and again in the live Worker.
 * The live website is never matched. A preview that uses its own staging Worker is not affected.
 */
import { hostnameIsPricingPreview, originIsPricingPreview } from "./pricing-preview-isolation";

export const LIVE_WORKER_HOST = "reimagined-octo-meme.cgr28.workers.dev";

/** Not our Worker, but a post here sends a real email to the business. */
const LIVE_MAIL_HOSTS = ["formsubmit.co", "api.web3forms.com"];

export const PREVIEW_WRITE_BLOCKED_CODE = "preview_read_only";
export const PREVIEW_WRITE_BLOCKED_MESSAGE =
  "This is a preview site, so nothing can be changed, booked, paid, refunded or sent here. Please use www.myairporttaxini.co.uk.";

/** These work out an answer and change no booking, payment, setting or message. */
const ANSWER_ONLY_POSTS = /^(?:\/api)?\/quote\/(?:calculate|availability)\/?$/;

function isChange(method: string, pathname: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) && !ANSWER_ONLY_POSTS.test(pathname);
}

/** In the page: would this request change something live from a preview copy of the site? */
export function previewWriteBlocked(pageHost: string, method: string, target: string, base?: string): boolean {
  if (!hostnameIsPricingPreview(pageHost)) return false;
  let url: URL;
  try {
    url = new URL(target, base);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (host === LIVE_WORKER_HOST && isChange(method, url.pathname)) || (LIVE_MAIL_HOSTS.includes(host) && isChange(method, ""));
}

/** In the live Worker: a change sent by a page on a preview address. Webhooks and apps send no Origin, so they pass. */
export function previewWriteReachedLive(request: Request): boolean {
  const url = new URL(request.url);
  return url.hostname === LIVE_WORKER_HOST && isChange(request.method, url.pathname) && originIsPricingPreview(request.headers.get("Origin"));
}
