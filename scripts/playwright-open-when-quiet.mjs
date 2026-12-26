/**
 * Shared helper for Playwright browser checks: open the next page in a tab only once the page being left has
 * stopped fetching.
 *
 * Why (investigation of 26 Dec 2026): Safari's test browser, the Linux build of WebKit that Playwright ships,
 * sometimes loses a navigation that is started while the page being left is still fetching. Our pages preload
 * the pages they link to as soon as they wake up, so a check that opens page after page in one tab leaves
 * each page in the middle of that burst. The lost navigation shows as page.goto failing with "WebKit
 * encountered an internal error" or timing out, and the request never reaches the local server.
 *
 * What it changes: when the next page is opened, nothing more. The same pages are opened and every check
 * proves exactly what it proved before. A tab that is already quiet is not kept waiting.
 */

const watchers = new WeakMap();

/** Follows a tab's requests from the first time the tab is seen here. */
function watcherFor(page) {
  let watcher = watchers.get(page);
  if (watcher) return watcher;
  const inFlight = new Set();
  let lastActivity = 0;
  const touch = () => { lastActivity = Date.now(); };
  page.on('request', (request) => { inFlight.add(request); touch(); });
  const done = (request) => { inFlight.delete(request); touch(); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  watcher = {
    /** True once nothing is being fetched and nothing has been for `quietMs`. Gives up after `limitMs`. */
    async quiet(quietMs, limitMs) {
      const from = Date.now();
      while (Date.now() - from < limitMs) {
        if (inFlight.size === 0 && Date.now() - lastActivity >= quietMs) return true;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return false;
    },
  };
  watchers.set(page, watcher);
  return watcher;
}

/**
 * Waits until the tab has stopped fetching: nothing in flight, and nothing started or finished for `quietMs`.
 *
 * A tab seen here for the first time has fetched nothing this helper knows of, so it counts as quiet at once.
 * If the tab is still fetching after `limitMs` the wait ends anyway (and returns false), so a check carries
 * on exactly as it did before this helper existed.
 */
export function whenQuiet(page, { quietMs = 300, limitMs = 8000 } = {}) {
  return watcherFor(page).quiet(quietMs, limitMs);
}

/** page.goto, once the tab has stopped fetching. */
export async function gotoWhenQuiet(page, url, options = undefined) {
  await whenQuiet(page);
  return page.goto(url, options);
}
