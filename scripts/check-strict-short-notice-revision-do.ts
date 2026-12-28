/** Actual isolated workerd decision-coordinator CAS; no live storage/services. */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { existsSync } from "node:fs";

async function main() {
  const modulePath = "workers/addresses/node_modules/miniflare/dist/src/index.js";
  assert.ok(existsSync(modulePath), "install worker dependencies before strict revision runtime check");
  const { Miniflare } = await import(`../${modulePath}`);
  const bundle = await build({
    stdin:{contents:`
      export { ShortNoticeDecisionCoordinator } from "./workers/addresses/src/short-notice-decision-coordinator";
      export default { async fetch(request,env) {
        const ref = new URL(request.url).pathname;
        const stub = env.DECISIONS.get(env.DECISIONS.idFromName(ref));
        return stub.fetch("https://isolated.invalid/",{method:"POST",body:await request.text()});
      }};`,resolveDir:process.cwd(),loader:"ts"},
    bundle:true,format:"esm",platform:"neutral",target:"es2022",write:false,logLevel:"silent",
  });
  const mf=new Miniflare({modules:true,cf:false,script:bundle.outputFiles[0].text,compatibilityDate:"2024-09-23",
    durableObjects:{DECISIONS:{className:"ShortNoticeDecisionCoordinator",useSQLite:true}}});
  try {
    const call=async(ref:string,body:object)=>{
      const response=await mf.dispatchFetch(`http://localhost/${ref}`,{method:"POST",body:JSON.stringify(body)});
      return response.json() as Promise<any>;
    };
    const future=new Date(Date.now()+60_000).toISOString();
    const initial={revision:"initial",status:"SHORT_NOTICE_AWAITING_APPROVAL",awaitingCardHold:true,deadlineAt:future};
    assert.equal((await call("race",{op:"strict-revision-save",expected:null,next:initial,reference:"fictional-race",recoveryAt:Date.now()+60_000})).ok,true);
    const candidates=Array.from({length:30},(_,i)=>({
      revision:`fictional-revision-${i}`,status:i%2?"SHORT_NOTICE_APPROVED":"SHORT_NOTICE_ALTERNATIVE_OFFERED",awaitingCardHold:false,
    }));
    const responses=await Promise.all(candidates.map(next=>call("race",{op:"strict-revision-save",expected:"initial",next})));
    assert.equal(responses.filter(r=>r.ok).length,1);
    const winner=candidates[responses.findIndex(r=>r.ok)];
    assert.deepEqual((await call("race",{op:"strict-revision-read"})).current,winner);
    // A stale retry cannot undo the winning revision; a valid next mutation can proceed.
    assert.equal((await call("race",{op:"strict-revision-save",expected:"initial",next:{...winner,revision:"stale"}})).ok,false);
    assert.equal((await call("race",{op:"strict-revision-save",expected:winner.revision,next:{...winner,revision:"next"}})).ok,true);
    const overdue={...initial,deadlineAt:new Date(Date.now()-1000).toISOString()};
    assert.equal((await call("deadline",{op:"strict-revision-save",expected:null,next:overdue})).ok,true);
    assert.equal((await call("deadline",{op:"strict-revision-save",expected:"initial",next:{...initial,revision:"late",awaitingCardHold:false}})).ok,false);
    assert.equal((await call("deadline",{op:"strict-revision-save",expected:"initial",next:{...initial,revision:"expired",status:"SHORT_NOTICE_EXPIRED"}})).ok,true);
    console.log("PASS real runtime: 30 concurrent strict transitions have one winner; stale retries refuse, valid next revision succeeds, late authorisation refuses");
  } finally { await mf.dispose(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
