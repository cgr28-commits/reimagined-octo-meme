"""Approves one Revolut Pay payment on Stripe's own TEST page, as a customer would. Used only by the staging
rehearsal. Refuses anything that isn't a Stripe test page, so it can never approve a real payment.
  python3 scripts/authorise-stripe-test-payment.py <url>"""
import re, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

url = sys.argv[1]
host = urlparse(url).hostname or ""
if not (host == "stripe.com" or host.endswith(".stripe.com")): sys.exit("Not a Stripe page.")
with sync_playwright() as p:
    page = p.chromium.launch().new_page()
    page.goto(url, wait_until="load")
    button = page.get_by_role("link", name=re.compile("authorize test payment", re.I)).or_(page.get_by_role("button", name=re.compile("authorize test payment", re.I))).first
    try: button.wait_for(timeout=30000)
    except Exception: sys.exit("No test approval button. Page says: " + page.locator("body").inner_text()[:600])
    button.click(); page.wait_for_timeout(5000)
    print("approved on", host)
