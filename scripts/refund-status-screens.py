"""Refund status on the ordinary Cancel / Refund form, through the dashboard itself, phone-sized, against
the isolated harness (scripts/unsuccessful-pickup-harness.ts). Every request not to localhost is blocked.
  UP_OUT=/tmp/shots python3 scripts/refund-status-screens.py"""
import json, os, re, sys
from playwright.sync_api import sync_playwright
SITE = os.environ.get("UP_SITE", "http://localhost:3007"); OUT = os.environ.get("UP_OUT", "/tmp/refund-shots"); os.makedirs(OUT, exist_ok=True)
DRIVER = "dacc_isolated"; KEY = "isolated-owner-key"; fails = []
def check(name, ok):
    print(("ok   " if ok else "FAIL ") + name)
    if not ok: fails.append(name)
with sync_playwright() as p:
    ctx = p.chromium.launch(args=["--lang=en-GB"]).new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="en-GB", timezone_id="Europe/London")
    ctx.route(re.compile(r"^https?://(?!localhost)"), lambda r: r.abort())
    ctx.add_init_script(f"sessionStorage.setItem('matni-owner-key',{json.dumps(KEY)});localStorage.setItem('matni-driver-account-session',{json.dumps(DRIVER)});")
    o = ctx.new_page(); errors = []; o.on("pageerror", lambda e: errors.append(str(e)))
    def cookies():
        b = o.get_by_role("button", name=re.compile("decline|reject|necessary", re.I))
        if b.count() and b.first.is_visible(): b.first.click()
    def open_booking(name):
        o.goto(f"{SITE}/owner/?ui=mobile#bookings"); o.reload(); cookies()
        o.locator("[data-owner-booking-card]").filter(has_text=name).first.click(timeout=60000)
        o.get_by_text("Status, edit, cancel or refund").click(); o.get_by_text("Jobs & calendar").first.wait_for(timeout=30000); o.wait_for_timeout(2500)
    def refund(name, amount):
        box = o.locator("div, article, li").filter(has_text=name).filter(has=o.locator("[data-owner-more-options]")).last
        box.locator("[data-owner-more-options] summary").click()
        box.get_by_role("button", name=re.compile("^(Cancel . Refund|Issue refund)")).click()
        o.get_by_label(re.compile("Partial refund only")).check()
        o.locator("[data-refund-amount-input]").fill(amount); o.locator("[data-refund-owner-notes]").fill("Isolated test")
        o.locator("input[type=password]").last.fill(KEY)
        for c in o.locator("input[type=checkbox]").all():
            if c.is_visible() and not c.is_checked(): c.check()
        o.locator("[data-owner-refund-submit]").click()
    def note(state, timeout=30000): n = o.locator(f'[data-refund-progress="{state}"]').first; n.wait_for(timeout=timeout); return n
    def shot(n): o.screenshot(path=f"{OUT}/{n}.png")
    def walk():
        open_booking("Casey Example"); refund("Casey Example", "30")
        n = note("pending"); n.scroll_into_view_if_needed(); o.wait_for_timeout(400)
        card = n.locator("xpath=ancestor::article|ancestor::li|ancestor::div[contains(@class,'rounded')]").first
        check("pending: says the customer doesn't have it yet", "doesn’t have it yet" in n.inner_text())
        check("pending: nothing says refunded £30 or successful", not re.search(r"refunded £30|refund £30[^ ]* successful|Refund successful", o.locator("body").inner_text()))
        check("pending: counted apart from refunded", "refunded £0.00 · pending £30.00" in o.locator("body").inner_text()); shot("a1-pending")
        note("successful", 60000).scroll_into_view_if_needed(); check("turns successful by itself", "refunded £30.00" in o.locator("body").inner_text()); shot("a2-successful")
        open_booking("Morgan Invented"); refund("Morgan Invented", "15"); o.locator("[data-refund-progress]").first.wait_for(timeout=30000); o.wait_for_timeout(12000)
        open_booking("Morgan Invented"); o.evaluate("""async ([k]) => { await fetch('http://localhost:8788/bookings/refund-status', {method:'POST', headers:{'X-Owner-Key':k,'Content-Type':'application/json'}, body: JSON.stringify({paymentReference:'matni-test-4'})}) }""", [KEY]); open_booking("Morgan Invented")
        n = note("failed"); n.scroll_into_view_if_needed(); o.wait_for_timeout(400); check("failed: plain words and nothing re-sent", "didn’t reach the customer" in n.inner_text() and "Nothing has been sent again" in n.inner_text()); shot("a3-failed")
        o.goto(f"{SITE}/owner/?ui=mobile#bookings"); o.reload(); o.locator("[data-owner-booking-card]").first.wait_for(timeout=60000); shot("a4-list")
        check("the bookings list flags the failed refund", "Refund failed" in o.locator("[data-owner-booking-card]").filter(has_text="Morgan Invented").first.inner_text())
        open_booking("Morgan Invented"); n = note("failed")
        ratio = n.evaluate("""e => { const c = s => s.match(/[\\d.]+/g).slice(0,3).map(v => { v/=255; return v<=.03928 ? v/12.92 : ((v+.055)/1.055)**2.4; }); const l = a => .2126*a[0]+.7152*a[1]+.0722*a[2]; const s = getComputedStyle(e.querySelector('p')); const t = l(c(s.webkitTextFillColor)), b = l(c(getComputedStyle(e).backgroundColor)); return (Math.max(t,b)+.05)/(Math.min(t,b)+.05); }""")
        check(f"readable: contrast {ratio:.1f} to 1", ratio >= 4.5)
        # ---- paid another way
        sent = []; o.on("request", lambda r: r.method == "POST" and sent.append(r.url.split("8788")[-1]))
        o.locator("[data-paid-another-way-open]").first.click(); f = o.locator("[data-paid-another-way]").first; save = f.locator("[data-paid-another-way-save]")
        check("another way: can't be recorded without the tick, name and key", save.is_disabled())
        check("another way: says it sends no money", "doesn't send any money" in f.inner_text())
        f.get_by_label(re.compile("^Reference")).fill("Faster payment"); f.get_by_label("Your name").fill("Sam Owner")
        f.get_by_label("Amount paid (£)").fill("15.01"); check("another way: can't go over the failed refund", "most you can record is £15.00" in f.inner_text() and save.is_disabled()); f.get_by_label("Amount paid (£)").fill("15.00")
        f.get_by_label(re.compile("already paid the customer")).check(); f.get_by_label("Re-enter your owner key").fill(KEY); f.scroll_into_view_if_needed(); o.wait_for_timeout(300); o.screenshot(path=f"{OUT}/b1-form-top.png")
        save.scroll_into_view_if_needed(); shot("b2-form"); save.dblclick()
        n = note("paid_another_way"); n.scroll_into_view_if_needed(); o.wait_for_timeout(400); check("another way: recorded once, with who and when, failed refund kept", o.locator("[data-paid-another-way-row]").count() == 1 and "Sam Owner" in n.inner_text() and "failed and is kept on record" in n.inner_text()); shot("b3-recorded")
        check("another way: only the record was sent", set(u for u in sent if "refund" in u) <= {"/bookings/refund-paid-another-way", "/bookings/refund-status"})
        o.goto(f"{SITE}/owner/?ui=mobile#bookings"); o.reload(); o.locator("[data-owner-booking-card]").first.wait_for(timeout=60000); check("the bookings list shows it", "Refunded another way" in o.locator("[data-owner-booking-card]").filter(has_text="Morgan Invented").first.inner_text()); shot("b4-list")
        check("no sideways scrolling", o.evaluate("document.documentElement.scrollWidth - window.innerWidth") <= 1); check("no page errors", not errors); print(errors)
    try: walk()
    except Exception as e:
        fails.append("stopped"); print("STOPPED", str(e).splitlines()[0], "line", e.__traceback__.tb_next.tb_lineno); shot("stopped"); print(o.locator("body").inner_text()[:1500])
print(f"\n{len(fails)} failed"); sys.exit(1 if fails else 0)
