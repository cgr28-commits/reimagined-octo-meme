/** Executes the real Durable Object with isolated strongly-consistent in-memory storage. */
import {QuoteLeadCoordinator} from "../../workers/addresses/src/quote-lead-coordinator";

type Stub={fetch:(input:string|Request,init?:RequestInit)=>Promise<Response>};

/**
 * The owner's availability record for scripts about something else: not switched on, so his settings are whatever the
 * script puts in the ordinary store. The real record is run in check-availability-settings-failsafe.ts.
 */
export const settledAvailability:Stub={fetch:async(input,init)=>{
  const action=new URL(new Request(input,init).url).pathname;
  if(action.endsWith("/availability-fence")) return Response.json({intact:true,on:false});
  if(action.endsWith("/availability-note")) return Response.json({active:false});
  return Response.json({active:false,revision:"",records:{"smart-ops:state":{confirmed:false},"booking:settings":{confirmed:false}}});
}};

/** Lets a script's own stand-in coordinator answer for his availability too. */
export const withSettledAvailability=(ns:object):DurableObjectNamespace=>{
  const own=ns as {idFromName:(name:string)=>unknown;get:(id:unknown)=>unknown};
  return {...own,idFromName:(name:string)=>name.startsWith("availability-")?name:own.idFromName(name),get:(id:unknown)=>String(id).startsWith("availability-")?settledAvailability:own.get(id)} as unknown as DurableObjectNamespace;
};

export function isolatedPaymentCoordinator(): DurableObjectNamespace {
  const objects=new Map<string, QuoteLeadCoordinator>();
  return {
    idFromName:(name:string)=>name,
    get:(id:string)=>{
      if(id.startsWith("availability-")) return settledAvailability;
      if(!objects.has(id)) {
        const data=new Map<string,unknown>(); let queue=Promise.resolve();
        const state={storage:{get:async(k:string)=>data.get(k),put:async(k:string,v:unknown)=>{data.set(k,structuredClone(v));},delete:async(k:string)=>data.delete(k),deleteAll:async()=>data.clear(),setAlarm:async()=>{}},blockConcurrencyWhile:<T>(fn:()=>Promise<T>):Promise<T>=>{const next=queue.then(fn);queue=next.then(()=>{},()=>{});return next;}};
        objects.set(id,new QuoteLeadCoordinator(state as unknown as DurableObjectState));
      }
      return {fetch:(input:string|Request,init?:RequestInit)=>objects.get(id)!.fetch(new Request(input,init))};
    },
  } as unknown as DurableObjectNamespace;
}
