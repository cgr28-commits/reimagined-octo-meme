/**
 * Safety net for a page that could not load its own scripts or styles, so its quote form would not respond.
 * Releases keep the previous releases' files (scripts/keep-previous-release-files.mjs), so this should
 * rarely be needed: a very old copy of a page, or a file lost on a weak connection.
 *
 * Runs in <head>, before anything else on the page, and does nothing unless a file fails.
 * - Refreshes by itself only while the page is still loading and the customer has not touched it, so no
 *   entered details can be lost. The address, with any ad click ID or private link in it, stays the same.
 * - At most once per tab in ten minutes. If that can't be remembered (storage blocked), never.
 * - Otherwise it shows a short message with a Refresh button and leaves the choice to the customer.
 * - Never write a path starting with a slash in this script: scripts/fix-github-pages-paths.mjs rewrites such
 *   paths in the built pages, which breaks the page data React reads and leaves every page blank.
 * - Once the page has loaded it never acts: a part that fails later is handled where it is used.
 */
export const PAGE_RECOVERY_KEY = "matni-page-recovery";
export const PAGE_RECOVERY_WAIT_MS = 10 * 60 * 1000;

export const PAGE_RECOVERY_SCRIPT = `(function(){try{var w=window,d=document,K="${PAGE_RECOVERY_KEY}",used=0,done=0;
["input","change","click","submit"].forEach(function(n){w.addEventListener(n,function(){used=1},true)});
function note(){if(d.getElementById(K))return;var b=d.createElement("div"),t=d.createElement("span"),r=d.createElement("button");b.id=K;b.setAttribute("role","alert");b.style.cssText="position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483000;display:flex;gap:12px;align-items:center;justify-content:center;flex-wrap:wrap;padding:14px 16px;border-radius:14px;background:#fff;color:#071c38;font:600 16px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35)";t.textContent="This page didn't finish loading.";r.type="button";r.textContent="Refresh page";r.style.cssText="min-height:44px;padding:0 18px;border:0;border-radius:10px;background:#071c38;color:#fff;font:inherit;cursor:pointer";r.onclick=function(){location.reload()};b.appendChild(t);b.appendChild(r);d.body.appendChild(b)}
function show(){d.readyState==="complete"?note():w.addEventListener("load",note)}
w.addEventListener("error",function(e){var t=e.target;if(done||!t||!t.tagName||d.readyState==="complete")return;var css=t.tagName==="LINK"&&t.rel==="stylesheet";if(!css&&t.tagName!=="SCRIPT")return;if(String(t.src||t.href||"").indexOf("_next/static/")<0)return;done=1;
var ok=0;try{var now=Date.now(),last=Number(sessionStorage.getItem(K))||0;if(!used&&navigator.onLine!==false&&!(now-last<${PAGE_RECOVERY_WAIT_MS})){sessionStorage.setItem(K,String(now));ok=sessionStorage.getItem(K)===String(now)}}catch(x){}
ok?location.reload():show()},true)}catch(e){}})();`;
