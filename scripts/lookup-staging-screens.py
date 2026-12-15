"""STAGING ONLY (PR #1196 rehearsal). Phone-sized screenshots of the owner dashboard and driver portal
on the staging site, once through the live code (main) and once through the fix, on the same staging
data. One website build points at the fix's Worker; for the "live" pictures the browser sends the
same API calls to the main-code Worker instead. Every other host is blocked.

LS_SITE, LS_NEW_HOST, LS_PREV_HOST, LS_OWNER_KEY, LS_DRIVER_SESSION, LS_LABEL, LS_REF, LS_OUT
"""
import json, os, re
from playwright.sync_api import sync_playwright

SITE = os.environ["LS_SITE"].rstrip("/")
NEW_HOST = os.environ["LS_NEW_HOST"]
PREV_HOST = os.environ["LS_PREV_HOST"]
KEY = os.environ["LS_OWNER_KEY"]
DRIVER = os.environ.get("LS_DRIVER_SESSION", "")
LABEL = os.environ.get("LS_LABEL", "data")
REF = os.environ.get("LS_REF", "")
OUT = os.environ.get("LS_OUT", "shots")
ENGINE = os.environ.get("LS_ENGINE", "chromium")
os.makedirs(OUT, exist_ok=True)
SITE_HOST = re.sub(r"^https?://", "", SITE).split("/")[0]
SITE_ORIGIN = SITE.split("://")[0] + "://" + SITE_HOST
ALLOWED = "|".join(re.escape(h) for h in (SITE_HOST, NEW_HOST, PREV_HOST))
notes = []


def note(msg):
    print(msg)
    notes.append(msg)


with sync_playwright() as p:
    browser = p.webkit.launch() if ENGINE == "webkit" else p.chromium.launch(args=["--lang=en-GB"])

    def phone(target):
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="en-GB", timezone_id="Europe/London")
        ctx.route(re.compile(rf"^https?://(?!(?:{ALLOWED})[/:])"), lambda r: r.abort())

        def api(route):
            # The Workers only accept browser calls from main's own staging websites (CORS), and this
            # rehearsal must not change the Worker. So the test browser makes the API call itself and
            # adds the permission for this staging site. For the "live" pictures the same call goes to
            # the Worker running main's code. Nothing is changed in either Worker.
            req = route.request
            cors = {
                "access-control-allow-origin": SITE_ORIGIN,
                "access-control-allow-credentials": "true",
                "access-control-allow-headers": req.headers.get("access-control-request-headers", "*"),
                "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
                "vary": "Origin",
            }
            if req.method == "OPTIONS":
                route.fulfill(status=204, headers=cors)
                return
            url = req.url if target == "fix" else req.url.replace(NEW_HOST, PREV_HOST, 1)
            try:
                resp = route.fetch(url=url, timeout=120000)
            except Exception as e:
                note(f"api call failed: {req.method} {url.split('.dev')[-1].split('?')[0]} ({str(e)[:80]})")
                route.abort()
                return
            headers = {k: v for k, v in resp.headers.items() if not k.lower().startswith("access-control-")}
            route.fulfill(response=resp, headers={**headers, **cors})

        ctx.route(re.compile(rf"^https?://{re.escape(NEW_HOST)}/"), api)
        ctx.add_init_script(f"sessionStorage.setItem('matni-owner-key',{json.dumps(KEY)});localStorage.setItem('matni-driver-account-session',{json.dumps(DRIVER)});")
        page = ctx.new_page()
        page.failed = []
        page.on("response", lambda r: (NEW_HOST in r.url or PREV_HOST in r.url) and r.status >= 400 and page.failed.append(f"{r.status} {r.url.split('.dev')[-1].split('?')[0]}"))
        page.on("requestfailed", lambda r: (NEW_HOST in r.url or PREV_HOST in r.url) and page.failed.append(f"failed {r.url.split('.dev')[-1].split('?')[0]}"))
        return page

    def loaded(page, ms=240000):
        # Staging storage is cold, so lists can take a minute or more: wait until nothing says it is
        # still loading or updating (or give up after 4 minutes and say so in the notes).
        try:
            page.wait_for_function(r"""() => !/Updating…|Loading…|Loading\.\.\./.test(document.body.innerText)""", timeout=ms)
        except Exception:
            note("  (still loading after 4 minutes when the picture was taken)")
        page.wait_for_timeout(1500)

    def shot(page, name):
        loaded(page)
        # The fixed bottom bar would be drawn across the middle of a full-page picture.
        page.add_style_tag(content='nav[aria-label="Owner dashboard"]{position:static!important}')
        page.wait_for_timeout(800)
        page.screenshot(path=f"{OUT}/{name}.png", full_page=True)
        bad = sorted(set(page.failed))
        note(f"{name}: {'failed requests: ' + ', '.join(bad) if bad else 'no failed requests'}")
        page.failed.clear()

    def cookies(page):
        b = page.get_by_role("button", name=re.compile("decline|reject|necessary", re.I))
        if b.count() and b.first.is_visible():
            b.first.click()

    def settle(page, ms=12000):
        try:
            page.wait_for_load_state("networkidle", timeout=ms)
        except Exception:
            pass
        page.wait_for_timeout(1500)

    def open_tool(page, label):
        page.get_by_role("button", name=re.compile(r"^More$")).first.click()
        page.wait_for_timeout(800)
        page.get_by_text(label, exact=True).first.click()
        settle(page, 30000)

    for target in ("live", "fix"):
        tag = f"{LABEL}-{target}"
        o = phone(target)
        try:
            o.goto(f"{SITE}/owner/?ui=mobile", timeout=60000)
            cookies(o)
            settle(o, 30000)
            shot(o, f"{tag}-1-home")
        except Exception as e:
            note(f"{tag}-1-home: could not load ({str(e)[:120]})")
        for n, label in (("2-money", "Revenue & driver pay"), ("3-past-jobs", "Past jobs")):
            try:
                o.goto(f"{SITE}/owner/?ui=mobile", timeout=60000)
                settle(o, 20000)
                open_tool(o, label)
                if n == "3-past-jobs":
                    for _ in range(4):
                        more = o.get_by_role("button", name=re.compile("Load earlier jobs"))
                        if not more.count() or not more.first.is_visible():
                            break
                        more.first.click()
                        settle(o, 30000)
                        loaded(o)
                shot(o, f"{tag}-{n}")
                if n == "3-past-jobs" and REF:
                    box = o.get_by_placeholder("Search a reference")
                    if box.count():
                        box.first.fill(REF)
                        o.get_by_role("button", name="Find").first.click()
                        settle(o, 20000)
                        hit = o.get_by_text(REF).first
                        if hit.count():
                            hit.scroll_into_view_if_needed()
                        shot(o, f"{tag}-4-booking-{REF}")
                    else:
                        note(f"{tag}-4-booking: search box not found")
            except Exception as e:
                note(f"{tag}-{n}: step failed ({str(e)[:160]})")
                try:
                    shot(o, f"{tag}-{n}-error")
                except Exception:
                    pass
        o.context.close()

        if DRIVER:
            d = phone(target)
            try:
                d.goto(f"{SITE}/driver-portal/", timeout=60000)
                cookies(d)
                settle(d, 30000)
                shot(d, f"{tag}-5-driver-portal")
                job = d.locator("[data-job]").first
                if job.count():
                    job.click()
                    settle(d, 15000)
                    shot(d, f"{tag}-6-driver-job")
            except Exception as e:
                note(f"{tag}-driver: step failed ({str(e)[:160]})")
            d.context.close()
    browser.close()

with open(f"{OUT}/{LABEL}-notes.txt", "w") as f:
    f.write("\n".join(notes) + "\n")
