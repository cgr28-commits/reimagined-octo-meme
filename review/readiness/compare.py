"""Compare preview vs live: all checks, genuine pricing, browser regression tests (review only)."""
import json, re, sys, os
R = 'test-results/readiness'
lines = []
def p(*a): s = ' '.join(str(x) for x in a); print(s); lines.append(s)
def load_tsv(f):
    out = {}
    for l in open(f):
        parts = l.rstrip('\n').split('\t')
        if len(parts) >= 2: out[parts[0]] = int(parts[1])
    return out
b = load_tsv(f'{R}/checks-live/results.tsv'); n = load_tsv(f'{R}/checks-new/results.tsv')
p('== ALL CHECK SCRIPTS ==')
p('total', len(n), '| pass on preview', sum(1 for v in n.values() if v == 0), '| pass on live', sum(1 for v in b.values() if v == 0))
diff = sorted(k for k in set(b) | set(n) if b.get(k) != n.get(k))
p('different outcome:', diff if diff else 'none')
p('fail on both (pre-existing):', sorted(k for k in n if n[k] != 0 and b.get(k, 0) != 0))
# Genuine pricing
p('\n== GENUINE PRICING (live Worker) ==')
VOL = re.compile(r'(receipt|token|signature|expires|issuedAt|createdAt|generatedAt|requestId|quoteId|timestamp|nonce|hmac|heldUntil|now)', re.I)
def clean(o):
    if isinstance(o, dict): return {k: clean(v) for k, v in sorted(o.items()) if not VOL.search(k)}
    if isinstance(o, list): return [clean(x) for x in o]
    return o
try:
    L = {r['id']: r for r in json.load(open(f'{R}/pricing/live-genuine-pricing.json'))}
    N = {r['id']: r for r in json.load(open(f'{R}/pricing/new-genuine-pricing.json'))}
    for jid in N:
        a, c = L.get(jid, {}), N[jid]
        def calls(r): return sorted([(x['request']['vehicleType'], json.dumps(clean(x['response']), sort_keys=True)) for x in r.get('calls', [])])
        same_calls = calls(a) == calls(c)
        same_veh = {k: v['price'] for k, v in (a.get('vehicles') or {}).items()} == {k: v['price'] for k, v in (c.get('vehicles') or {}).items()}
        def bd(r):
            t = r.get('breakdown', '')
            m = re.search(r'(Hide price breakdown|View price breakdown)(.*?)(100% Refund|I agree)', t)
            return (m.group(2) if m else t)[:900]
        same_bd = bd(a) == bd(c)
        p(f"{jid}: live ok={a.get('ok')} preview ok={c.get('ok')} | Worker responses identical={same_calls} | vehicle prices identical={same_veh} | breakdown identical={same_bd}")
        p('   prices shown:', {k: '£' + v['price'] for k, v in (c.get('vehicles') or {}).items()})
        for x in c.get('calls', []):
            r = x['response']
            keys = {k: r.get(k) for k in ('ok', 'amount', 'journeyFareGbp', 'airportFixedCostsGbp', 'nightWeekendSurchargeGbp', 'returnDiscountGbp', 'returnJourney', 'vehicleType', 'error', 'message') if k in r}
            p('   worker:', x['request']['vehicleType'], json.dumps(keys)[:400])
        p('   breakdown (preview):', bd(c)[:500])
        if not c.get('ok'): p('   ERROR:', c.get('error'))
        p('   blocked writes:', [x for x in c.get('blocked', []) if x.startswith('POST')])
except Exception as e:
    p('pricing comparison error:', e)
# Browser regression tests
p('\n== BROWSER REGRESSION TESTS ==')
for f in sorted(os.listdir(R)):
    if f.startswith('browser-') and f.endswith('.tsv'):
        for l in open(f'{R}/{f}'): p(f, l.rstrip())
open(f'{R}/summary.txt', 'w').write('\n'.join(lines) + '\n')
