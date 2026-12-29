/**
 * Accommodation guest link (/guest-booking/#key). The key is moved from the address bar into this tab only, and only
 * the guest booking page reads it: the rest of the website never knows a guest link was opened.
 */
const KEY = "matni-guest-link";

export const GUEST_LINK_SCRIPT = `(function(){try{var h=String(location.hash||"").slice(1);if(/^[A-Za-z0-9_-]{32}$/.test(h)){window.__matniGuestLink=h;try{sessionStorage.setItem(${JSON.stringify(KEY)},h)}catch(e){}history.replaceState(history.state,"",location.pathname+location.search)}}catch(e){}})();`;

export function readGuestLinkKey(): string {
  try {
    const hash = window.location.hash.slice(1);
    if (/^[A-Za-z0-9_-]{32}$/.test(hash)) {
      try { sessionStorage.setItem(KEY, hash); } catch { /* private browsing: this page view still works */ }
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      return hash;
    }
    return (window as unknown as { __matniGuestLink?: string }).__matniGuestLink || sessionStorage.getItem(KEY) || "";
  } catch {
    return "";
  }
}
