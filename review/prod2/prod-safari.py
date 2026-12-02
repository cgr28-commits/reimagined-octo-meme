"""GENUINE production check in real Safari (macOS, safaridriver): desktop layout on representative
pages, then one real quote journey on the live site (address search, live price, vehicle choice,
booking details). Stops before payment. Cookies are declined, and a page shim blocks quote-lead
and ad-fraud beacons, so nothing is recorded or sent."""
import json, os, time
from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys

BASE = "https://www.myairporttaxini.co.uk"; OUT = os.environ.get("OUT", "test-results/prod2"); os.makedirs(OUT, exist_ok=True)
SHIM = """(()=>{if(window.__shim)return;window.__shim=1;const bad=/quote-leads|ad-fraud|googleadservices|google-analytics|doubleclick/;
const f=window.fetch;window.fetch=function(i,o){const u=String(i&&i.url||i);if(bad.test(u))return Promise.resolve(new Response('{}',{status:204}));return f.apply(this,arguments)};
if(navigator.sendBeacon){const b=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=(u,d)=>bad.test(String(u))?true:b(u,d)}})()"""
PAGES = ["/", "/airports/", "/airports/belfast-international/", "/airports/belfast-city/", "/airports/dublin/", "/locations/", "/locations/lisburn-airport-taxis/",
         "/transfers/belfast-to-dublin-airport/", "/transfers/dublin-airport-to-belfast/", "/long-distance-transfers/", "/belfast-grand-central-station-taxi/", "/events/", "/belfast-cruise-terminal-transfers/"]
MEASURE = """const s=document.querySelector('main > section.homepage-hero');const l=s&&s.querySelector('.homepage-hero-layout');const h1=document.querySelector('h1');
const card=document.querySelector('#quote [data-quote-presentation]');const r=card?card.getBoundingClientRect():null;const img=s&&s.querySelector('.homepage-hero-media img');
const before=s?getComputedStyle(s,'::before').backgroundImage:'';
return {path:location.pathname,viewport:innerWidth,split:!!(s&&s.hasAttribute('data-desktop-split')),cols:l?getComputedStyle(l).gridTemplateColumns:'',h1:h1?h1.textContent.trim().slice(0,60):null,
h1Visible:h1?getComputedStyle(h1).visibility==='visible'&&getComputedStyle(h1).opacity!=='0':false,h1Fill:h1?getComputedStyle(h1).webkitTextFillColor:'',card:r?[Math.round(r.left),Math.round(r.width)]:null,
cardInView:r?r.right<=innerWidth:null,overflowX:document.documentElement.scrollWidth>innerWidth,heroImg:img?(img.complete&&img.naturalWidth>0):null,beforeImg:before&&before!=='none',ua:navigator.userAgent.slice(-40)};"""
d = webdriver.Safari(); report = {"pages": [], "journey": {}}
def js(s, *a): return d.execute_script(s, *a)
def setval(sel, v): js("""const e=document.querySelector(arguments[0]);const p=Object.getPrototypeOf(e);const set=Object.getOwnPropertyDescriptor(p,'value').set;set.call(e,arguments[1]);
e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));""", sel, v)
try:
    d.set_window_size(1440, 980); d.get(BASE + "/"); js("localStorage.setItem('matni-cookie-consent-v1','rejected')")
    for path in PAGES:
        d.get(BASE + path); js(SHIM); time.sleep(5)
        try: report["pages"].append(js(MEASURE))
        except Exception as e: report["pages"].append({"path": path, "error": str(e)[:150]})
    # Real quote journey: local Belfast International, return, 5% discount.
    j = report["journey"]
    d.get(BASE + "/airports/belfast-international/"); js(SHIM); time.sleep(5)
    field = "dropoff" if js("return document.querySelector('#pickup').value") else "pickup"
    js("[...document.querySelectorAll('button')].find(b=>/^\\s*Return/.test(b.textContent)&&b.offsetParent).click()"); time.sleep(1)
    el = d.find_element(By.ID, field); el.click()
    for ch in "Belfast City Hall": el.send_keys(ch); time.sleep(0.06)
    opt = None
    for _ in range(30):
        time.sleep(0.5); opts = [o for o in d.find_elements(By.CSS_SELECTOR, "[role=option]") if "City Hall" in o.text]
        if opts: opt = opts[0]; break
    j["suggestionShown"] = bool(opt)
    if opt: opt.click(); time.sleep(2)
    j["addresses"] = js("return [document.querySelector('#pickup').value, document.querySelector('#dropoff').value]")
    js("""const s=document.querySelectorAll('#passenger-luggage-section select');for(const [i,v] of [[0,'2'],[1,'1']]){const e=s[i];const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;set.call(e,v);e.dispatchEvent(new Event('change',{bubbles:true}));}""")
    for sel, v in [("#date", "2027-01-13"), ("#time", "12:00"), ("#returnDate", "2027-01-20"), ("#returnTime", "15:00")]: setval(sel, v)
    time.sleep(1)
    js("const b=[...document.querySelectorAll('button')].filter(b=>/Get My Fixed Price/.test(b.textContent)&&b.offsetParent);b[b.length-1].click()")
    for _ in range(60):
        time.sleep(1)
        if js("return !!document.querySelector('[data-quote-results=\"ready\"]')"): break
    time.sleep(3)
    j["results"] = js("const e=document.querySelector('[data-quote-results=\"ready\"]');return e?e.innerText.replace(/\\s+/g,' ').slice(0,900):null")
    d.save_screenshot(f"{OUT}/safari-results.png")
    js("const b=[...document.querySelectorAll('button')].find(b=>/Continue to booking details/.test(b.textContent)&&b.offsetParent);b&&b.click()")
    for _ in range(30):
        time.sleep(1)
        if js("return !!document.querySelector('[data-checkout-aside]')"): break
    time.sleep(2)
    js("const t=[...document.querySelectorAll('[data-checkout-aside] *')].find(e=>/View price breakdown/i.test(e.textContent)&&e.children.length<3);t&&t.click()"); time.sleep(1)
    j["checkout"] = js("const e=document.querySelector('[data-checkout-aside]');return e?e.innerText.replace(/\\s+/g,' ').slice(0,1200):null")
    j["payButton"] = js("const b=[...document.querySelectorAll('button')].find(x=>/Pay £/.test(x.textContent)&&x.offsetParent);return b?[b.textContent.trim(),b.disabled]:null")
    d.save_screenshot(f"{OUT}/safari-checkout.png")
except Exception as e:
    report["error"] = str(e)[:300]
finally:
    d.quit()
    with open(f"{OUT}/safari.json", "w") as f: json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
