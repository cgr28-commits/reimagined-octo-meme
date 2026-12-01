import json, os, sys
D=os.environ.get("OUT","test-results/prod")
P=json.load(open(f"{D}/prod-crawl.json")); O=json.load(open(f"{D}/old-crawl.json"))
lines=[]; say=lines.append
SEO=["status","title","canonical","description","robots","ogTitle","ogImage","h1","ldHash","linksHash","tagIds","gtagFn","dataLayer"]
IMG=["heroImg","d3img"]
seo_diff=[];img_diff=[];errs=[];split_missing=[];img_broken=[];new_console=[];new_failed=[];allc=set();allf=set()
for u,o in O.items():
  p=P.get(u,{})
  if "error" in p or "error" in o: errs.append((u,p.get("error"),o.get("error"))); continue
  for k in SEO:
    if p.get(k)!=o.get(k): seo_diff.append((u,k,o.get(k),p.get(k)))
  for k in IMG:
    if p.get(k)!=o.get(k): img_diff.append((u,k,o.get(k),p.get(k)))
  if p.get("hero") and p.get("quote") and not p.get("split"): split_missing.append(u)
  if p.get("heroImgLoaded") is False or p.get("beforeImgLoaded") is False: img_broken.append((u,p.get("heroImg"),p.get("beforeImg")))
  c=set(p.get("console",[]))-set(o.get("console",[])); f=set(p.get("failed",[]))-set(o.get("failed",[]))
  allc|=set(p.get("console",[])); allf|=set(p.get("failed",[]))
  if c: new_console.append((u,sorted(c)))
  if f: new_failed.append((u,sorted(f)))
hero_pages=[u for u,p in P.items() if p.get("hero") and p.get("quote")]
say(f"PAGES crawled: prod {len(P)} | old {len(O)} | errors {len(errs)} {errs[:5]}")
say(f"SEO/tracking fields differing (status,title,canonical,description,robots,og,h1,structured data,links,tag IDs,gtag): {len(seo_diff)}")
for d in seo_diff[:30]: say(f"   {d}")
say(f"Hero imagery differing from previous production: {len(img_diff)}")
for d in img_diff[:30]: say(f"   {d}")
say(f"Quote-hero pages: {len(hero_pages)} | missing new desktop layout: {len(split_missing)} {split_missing[:10]}")
say(f"Hero images failing to load on prod: {len(img_broken)} {img_broken[:10]}")
say(f"Console errors on prod not present on previous production: {len(new_console)}")
for d in new_console[:20]: say(f"   {d}")
say(f"Failed requests on prod not present on previous production: {len(new_failed)}")
for d in new_failed[:20]: say(f"   {d}")
say(f"All distinct prod console errors ({len(allc)}): {sorted(allc)[:15]}")
say(f"All distinct prod failed requests ({len(allf)}): {sorted(allf)[:15]}")
say(f"Tag IDs on homepage: {P.get('/',{}).get('tagIds')} gtag={P.get('/',{}).get('gtagFn')}")
RP=json.load(open(f"{D}/prod-rects.json")); RO=json.load(open(f"{D}/old-rects.json"))
same=0; diff=[]
for k in RO:
  if RP.get(k)==RO[k]: same+=1
  else:
    a=RO[k]; b=RP.get(k,[]); n=sum(1 for x,y in zip(a,b) if x!=y)+abs(len(a)-len(b)); diff.append((k,n,len(a)))
say(f"Phone/tablet geometry (390/768/1024/1180) identical: {same}/{len(RO)}")
for d in diff: say(f"   differs: {d}")
open(f"{D}/summary.txt","w").write("\n".join(lines)+"\n"); print("\n".join(lines))
