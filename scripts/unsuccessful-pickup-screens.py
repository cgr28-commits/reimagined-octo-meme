"""Walks the whole unsuccessful-pickup workflow in a phone-sized browser against the isolated harness,
checks each step, and saves screenshots. Never touches the live site: every request that is not to
localhost is blocked.  UP_OUT=/tmp/shots python3 scripts/unsuccessful-pickup-screens.py
On staging, the workflow sets UP_SITE, UP_API_HOST, UP_OWNER_KEY, UP_DRIVER_SESSION and UP_ENGINE (webkit = Safari's engine)."""
import datetime, json, os, re, sys, time, urllib.request, zoneinfo
from playwright.sync_api import sync_playwright, expect

SITE = os.environ.get("UP_SITE", "http://localhost:3007")
OUT = os.environ.get("UP_OUT", "/tmp/up-shots")
os.makedirs(OUT, exist_ok=True)
KEY = os.environ.get("UP_OWNER_KEY", "isolated-owner-key")
DRIVER = os.environ.get("UP_DRIVER_SESSION", "dacc_isolated")
ENGINE = os.environ.get("UP_ENGINE", "chromium")
ALLOWED = "|".join(["localhost"] + [re.escape(h) for h in (re.sub(r"^https?://", "", SITE).split("/")[0], os.environ.get("UP_API_HOST", "")) if h and not h.startswith("localhost")])
fails = []
pages = []

def check(name, ok):
    print(("ok   " if ok else "FAIL ") + name)
    if not ok: fails.append(name)

def settle(page):
    """On Cloudflare a saved booking can take a minute to show everywhere. Locally there is nothing to wait for."""
    if os.environ.get("UP_API_HOST"): page.wait_for_timeout(65000)

def api(path, body=None):
    """The dashboard's own requests, for setting up the failed-refund incident without filling the form in twice."""
    base = "https://" + os.environ["UP_API_HOST"] if os.environ.get("UP_API_HOST") else "http://localhost:8788"
    req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None, headers={"X-Owner-Key": KEY, "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 rehearsal"})
    return json.load(urllib.request.urlopen(req))

def quiet(page):
    """Let the page finish its requests before leaving it: Safari reports every request a reload cuts off as an error."""
    page.wait_for_load_state("load"); page.wait_for_timeout(5000 if os.environ.get("UP_API_HOST") else 800)

with sync_playwright() as p:
    browser = p.webkit.launch() if ENGINE == "webkit" else p.chromium.launch(args=["--lang=en-GB"], env={**os.environ, "LANGUAGE": "en_GB", "LANG": "en_GB.UTF-8"})
    agent = {"user_agent": p.devices["iPhone 14"]["user_agent"]} if ENGINE == "webkit" else {}
    def phone(width=390, height=844):
        ctx = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="en-GB", timezone_id="Europe/London", accept_downloads=True, geolocation={"latitude": 54.5975, "longitude": -5.9303, "accuracy": 14}, permissions=["geolocation"], **agent)
        blocked = []
        ctx.route(re.compile(rf"^https?://(?!(?:{ALLOWED})[/:])"), lambda r: (blocked.append(r.request.url), r.abort()))
        ctx.add_init_script(f"sessionStorage.setItem('matni-owner-key',{json.dumps(KEY)});localStorage.setItem('matni-driver-account-session',{json.dumps(DRIVER)});")
        ctx.add_init_script("""document.addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent='nextjs-portal{display:none!important}';document.head.append(s)});""")
        page = ctx.new_page()
        page.errors = []
        # The site header's menu button already gives a dev-only aria-controls id warning on every page now and then.
        known = lambda t: "ERR_FAILED" in t or "Failed to load resource" in t or "Blocked by" in t or "due to access control" in t or ("hydrated" in t and "aria-controls" in t)
        page.on("console", lambda m: m.type == "error" and not known(m.text) and page.errors.append(m.text[:6000]))
        page.bad = []
        page.asked = []
        page.on("requestfinished", lambda r: "workers.dev" in r.url and page.asked.append(f"{r.method} {r.url.split('workers.dev')[-1].split('?')[0]}"))
        page.on("requestfailed", lambda r: "workers.dev" in r.url and page.asked.append(f"FAILED {r.method} {r.url.split('workers.dev')[-1].split('?')[0]} {r.failure}"))
        page.on("response", lambda r: r.status >= 400 and page.bad.append(f"{r.status} {r.request.method} {r.url.split('?')[0]}"))
        pages.append(page)
        page.on("pageerror", lambda e: page.errors.append(str(e)))
        return page
    def shot(page, name, full=True):
        page.wait_for_timeout(350)
        over = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
        check(f"{name}: no sideways scrolling", over <= 1)
        # A fixed footer would be drawn across the middle of a full-page picture, so it is pinned to the end.
        page.screenshot(path=f"{OUT}/{name}.png", full_page=full)
    def cookies(page):
        b = page.get_by_role("button", name=re.compile("decline|reject|necessary", re.I))
        if b.count() and b.first.is_visible(): b.first.click()

    def walk():
        # ---- driver reports
        d = phone()
        d.goto(f"{SITE}/driver-portal/"); cookies(d)
        d.locator("[data-report-pickup]").wait_for(timeout=90000)
        d.locator("[data-job]").scroll_into_view_if_needed()
        shot(d, "01-driver-job")
        d.locator("[data-report-pickup]").click()
        cont = d.locator("[data-up-continue]")
        check("driver can't continue with an empty form", cont.is_disabled())
        d.get_by_text("Customer no-show").click()
        for _ in range(2): d.locator("[data-up-add-attempt]").click()
        d.locator("[data-up-attempt]").nth(1).get_by_label("How").select_option("whatsapp")
        d.locator("[data-up-attempt]").nth(1).get_by_label("Result").select_option("sent_no_reply")
        d.get_by_label("No response").check()
        d.get_by_label(re.compile("What happened, step by step")).fill("Waited outside number 22 with the car in view of the front door. Rang the bell twice and nobody came. The house was dark.")
        shot(d, "02-driver-form")
        cont.click()
        shot(d, "03-driver-check", False)
        d.locator("[data-up-submit]").click()
        d.locator("[data-pickup-reported]").wait_for(timeout=20000)
        check("driver sees it is with the office", True)
        check("driver can't complete a reported job", d.get_by_role("button", name="Complete job").count() == 0)
        check("driver never sees the fare", "£92" not in d.content())
        shot(d, "04-driver-sent")

        # ---- owner reviews it
        o = phone()
        o.goto(f"{SITE}/owner/?ui=mobile"); cookies(o)
        o.locator("[data-incidents-banner]").wait_for(timeout=90000)
        shot(o, "05-owner-home", False)
        o.locator("[data-incidents-banner]").click()
        o.locator("[data-incident]").first.click()
        o.locator("[data-incident-review]").wait_for()
        check("no refund choice before review", o.locator("[data-incident-money]").count() == 0)
        shot(o, "06-owner-review")
        o.locator("[data-incident-start-confirm]").click()
        o.locator("[data-incident-confirm]").click()
        o.locator("[data-incident-money]").wait_for(timeout=20000)
        check("starts as refund decision pending", o.get_by_text("Decision pending").count() > 0)

        # ---- owner records one directly
        settle(o); o.goto(f"{SITE}/owner/?ui=mobile#bookings"); quiet(o); o.reload()
        card = o.locator("[data-owner-booking-card]").filter(has_text="Casey Example"); card.wait_for(timeout=60000)
        check("closed driver job left the to-do list and is labelled", o.locator("[data-owner-booking-card]").filter(has_text="Robin Sample").get_by_text("Unsuccessful pickup").count() == 1)
        card.click()
        o.locator("[data-record-incident]").wait_for()
        shot(o, "07-owner-booking", False)
        o.locator("[data-record-incident]").click()
        o.locator("[data-up-form]").wait_for(timeout=30000)
        o.get_by_text("Customer denies making booking").click()
        o.get_by_label("Driver", exact=True).fill("Sam Owner")
        o.locator("[data-up-add-attempt]").click()
        o.locator("[data-up-attempt]").first.get_by_label("How").select_option("in_person")
        o.locator("[data-up-attempt]").first.get_by_label("Result").select_option("spoke")
        o.get_by_label("Customer's response").fill("Said they had not booked a taxi and did not recognise the booking.")
        o.get_by_label(re.compile("What happened, step by step")).fill("A person answered the door at the booked address and said they had not made a booking. I read out the name on the booking. They said they did not need a taxi and closed the door.")
        o.get_by_label(re.compile("Private notes")).fill("Same mobile number as an earlier booking.")
        shot(o, "08-owner-form")
        o.locator("[data-up-continue]").click()
        shot(o, "09-owner-check", False)
        o.locator("[data-up-submit]").click()
        o.locator("[data-incident-money]").wait_for(timeout=20000)
        shot(o, "10-owner-incident")
        # decision, then refund
        o.get_by_text("Partial refund", exact=True).click()
        o.get_by_label(re.compile("Amount to refund")).fill("30")
        o.locator("[data-incident-money]").scroll_into_view_if_needed()
        shot(o, "11-decision", False)
        o.locator("[data-incident-save-decision]").click()
        o.locator("[data-incident-open-refund]").wait_for(timeout=20000)
        check("saving the decision refunded nothing", "£0.00" in o.locator("[data-incident-money]").inner_text())
        o.locator("[data-incident-open-refund]").click()
        check("refund button needs the tick and the key", o.locator("[data-incident-send-refund]").is_disabled())
        o.get_by_label("I want to send this refund").check()
        o.get_by_label("Re-enter your owner key").fill(KEY)
        o.locator("[data-incident-refund]").scroll_into_view_if_needed()
        shot(o, "12-refund", False)
        o.locator("[data-incident-send-refund]").dblclick()
        money = o.locator("[data-incident-money]")
        o.locator('[data-refund-status="pending"]').wait_for(timeout=30000)
        check("pending refund: says pending, refunded total still £0.00", o.locator("[data-refunded-total]").inner_text() == "£0.00" and o.locator("[data-refund-pending-total]").inner_text() == "£30.00")
        check("pending refund: never called successful, complete or refunded", not re.search("successful|complete|part refunded", o.locator("main").inner_text() + o.locator("[data-owner-mobile-header]").last.inner_text(), re.I))
        check("pending refund: can't be sent again or changed", o.locator("[data-incident-open-refund]").count() == 0 and o.get_by_role("button", name="Change decision").count() == 0)
        money.scroll_into_view_if_needed(); shot(o, "12a-refund-pending", False)
        o.locator('[data-refund-status="successful"]').wait_for(timeout=360000 if os.environ.get("UP_API_HOST") else 60000)
        check("it turns successful by itself once Stripe confirms", o.locator("[data-refunded-total]").inner_text() == "£30.00" and o.locator("[data-refund-pending-total]").count() == 0)
        check("a double tap refunded £30 once", "£60.00" not in money.inner_text())
        # customer message: preview only
        o.locator("[data-incident-open-notice]").click()
        notice = o.locator("[data-incident-notice]"); text = notice.inner_text()
        check("message leaves out the account and private notes", not re.search("Same mobile|door|denies|did not recognise", text))
        check("message can't be sent while switched off", notice.locator("[data-incident-send-notice]").count() == 0 and "switched off" in text)
        notice.scroll_into_view_if_needed(); shot(o, "13-customer-message", False)
        # report
        o.locator("[data-incident-read-report]").click()
        o.locator("[data-incident-report]").scroll_into_view_if_needed()
        shot(o, "14-after-refund")
        check("private notes are not in the report", "Same mobile" not in o.locator("[data-incident-report]").inner_text())
        o.locator("[data-incident-download]").click()
        o.locator("[data-incident-save-report]").wait_for(timeout=20000)
        with o.expect_download() as dl: o.locator("[data-incident-save-report]").click()
        dl.value.save_as(f"{OUT}/evidence-report.pdf")
        check("PDF downloads", open(f"{OUT}/evidence-report.pdf", "rb").read(5) == b"%PDF-")
        o.goto(f"{SITE}/owner/?ui=mobile#incidents"); quiet(o); o.reload()
        o.locator("[data-incident]").nth(1).wait_for(timeout=60000); shot(o, "15-owner-list", False)
        settle(o); o.goto(f"{SITE}/owner/?ui=mobile#bookings"); quiet(o); o.reload()
        o.locator("[data-owner-booking-card]").first.wait_for(timeout=60000); shot(o, "16-bookings-after")

        # ---- a refund that Stripe accepts and then fails
        uk = zoneinfo.ZoneInfo("Europe/London"); t = lambda m: (datetime.datetime.now(uk) - datetime.timedelta(minutes=m)).strftime("%Y-%m-%dT%H:%M")
        made = api("/owner/unsuccessful-pickups", {"paymentReference": os.environ.get("UP_FAIL_REF", "matni-test-4"), "leg": "outbound", "reason": "incorrect_pickup_address", "arrivedAt": t(50), "incidentAt": t(20), "customerResponse": "Gave a different address by phone", "statement": "The customer was at another address and did not want to wait for me to drive there.", "contactAttempts": [{"method": "call", "at": t(40), "outcome": "spoke"}], "driverName": "Sam Owner", "idempotencyKey": f"walk-{int(time.time())}-fail"})["incident"]
        api("/owner/unsuccessful-pickups/decision", {"id": made["id"], "decision": "partial", "amount": 15})
        def open_failing():
            settle(o); o.goto(f"{SITE}/owner/?ui=mobile#incidents"); quiet(o); o.reload()
            o.locator("[data-incident]").filter(has_text="Morgan Invented").first.click(timeout=60000)
            o.locator("[data-incident-money]").wait_for(timeout=30000)
        def send_it():
            o.locator("[data-incident-open-refund]").click(); o.get_by_label("I want to send this refund").check(); o.get_by_label("Re-enter your owner key").fill(KEY)
            o.locator("[data-incident-send-refund]").click()
        open_failing(); send_it()
        o.locator("[data-refund-status]").wait_for(timeout=30000)
        for _ in range(12):
            if not os.environ.get("UP_API_HOST"): o.wait_for_timeout(11000)
            open_failing()
            if o.locator('[data-refund-status="failed"]').count(): break
        check("failed refund: says failed and that the customer didn't get it", "didn’t reach the customer" in o.locator('[data-refund-status="failed"]').inner_text())
        check("failed refund: nothing counted as refunded", o.locator("[data-refunded-total]").inner_text() == "£0.00")
        o.locator("[data-incident-money]").scroll_into_view_if_needed(); shot(o, "12b-refund-failed", False)
        o.wait_for_timeout(125000)
        check("failed refund: one press tries again", o.locator("[data-incident-open-refund]").inner_text() == "Try the refund again"); send_it()
        o.get_by_text("pay the customer another way").first.wait_for(timeout=40000)
        check("failed refund: Stripe refuses the card again; told what to do, no dead-end button, no Stripe codes", o.locator("[data-incident-open-refund]").count() == 0 and o.get_by_role("button", name="Change decision").count() == 1 and not re.search("ch_|card_", o.locator("main").inner_text()))
        o.locator("[data-incident-money]").scroll_into_view_if_needed(); shot(o, "12c-refund-another-way", False)
        tries = api(f"/owner/unsuccessful-pickups/detail?id={made['id']}")["incident"]["refunds"]
        check("failed refund: nothing was sent twice", len(tries) == 1 and tries[0]["status"] == "failed")

        # ---- closed by mistake: correct the driver's one
        o.goto(f"{SITE}/owner/?ui=mobile#incidents"); quiet(o); o.reload()
        o.locator("[data-incident]").filter(has_text="Robin Sample").filter(has_text="Decision pending").first.click(timeout=60000)
        o.locator("[data-incident-open-correct]").click()
        send = o.locator("[data-incident-send-correct]")
        check("a correction needs a reason and the key", send.is_disabled())
        o.get_by_label("What was wrong?").fill("The customer came out just after the driver sent the report.")
        check("a reason alone is not enough", send.is_disabled())
        o.locator("[data-incident-correct]").get_by_label("Re-enter your owner key").fill(KEY)
        o.locator("[data-incident-correct]").scroll_into_view_if_needed(); shot(o, "20-correct", False)
        send.click()
        o.locator("[data-incident-corrected]").wait_for(timeout=20000)
        check("no refund choices after a correction", o.locator("[data-incident-money]").count() == 0)
        shot(o, "21-corrected")
        d.goto(f"{SITE}/driver-portal/"); quiet(d); d.reload(); d.get_by_role("button", name="Complete job").wait_for(timeout=60000)
        check("the driver has the job back, once", d.locator("[data-job]").count() == 1)

        # ---- other widths
        for w, name in ((320, "17-narrow-320"), (1280, "18-desktop-1280")):
            x = phone(w, 800 if w > 600 else 640)
            x.goto(f"{SITE}/owner/?ui=mobile#incidents"); x.locator("[data-incident]").filter(has_text="Casey Example").first.click(timeout=60000)
            x.locator("[data-incident-money]").wait_for(timeout=20000); cookies(x); shot(x, name)
        dd = phone(); dd.goto(f"{SITE}/driver-portal/"); dd.locator("[data-job]").wait_for(timeout=60000); shot(dd, "19-driver-job-back")
        check("no page errors", not (d.errors or o.errors)); print(d.errors, o.errors)
    try:
        walk()
    except Exception as e:
        fails.append("walk-through stopped")
        print("STOPPED", str(e).splitlines()[0], "line", e.__traceback__.tb_next.tb_lineno if e.__traceback__.tb_next else "")
        for n, x in enumerate(pages):
            try:
                print(f"page {n}", x.url, "| errors", x.errors[:4], "| bad", sorted(set(x.bad))[:12])
                print("   text:", " / ".join(x.locator("body").inner_text().split("\n"))[:900])
                x.screenshot(path=f"{OUT}/stopped-{n}.png")
                if "/owner" in x.url:
                    print("   list:", x.evaluate("""async ([api,key]) => { try { const r = await fetch(api + '/owner/unsuccessful-pickups', {headers: {'X-Owner-Key': key}}); const t = await r.text(); return r.status + ' ' + t.slice(0, 200); } catch (e) { return String(e); } }""", ["https://" + os.environ.get("UP_API_HOST", "localhost:8788"), KEY]))
                    print("   asked:", x.asked[-30:])
            except Exception as again:
                print("   ", str(again)[:120])
    browser.close()
print(f"\n{len(fails)} failed"); sys.exit(bool(fails))
