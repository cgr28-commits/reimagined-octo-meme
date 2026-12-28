/** Executes the real Durable Object with isolated strongly-consistent in-memory storage. */
import {QuoteLeadCoordinator} from "../../workers/addresses/src/quote-lead-coordinator";
export function isolatedPaymentCoordinator(): DurableObjectNamespace {
  const objects=new Map<string, QuoteLeadCoordinator>();
  return {
    idFromName:(name:string)=>name,
    get:(id:string)=>{
      if(!objects.has(id)) {
        const data=new Map<string,unknown>(); let queue=Promise.resolve();
        const state={storage:{get:async(k:string)=>data.get(k),put:async(k:string,v:unknown)=>{data.set(k,structuredClone(v));},delete:async(k:string)=>data.delete(k),deleteAll:async()=>data.clear(),setAlarm:async()=>{}},blockConcurrencyWhile:<T>(fn:()=>Promise<T>):Promise<T>=>{const next=queue.then(fn);queue=next.then(()=>{},()=>{});return next;}};
        objects.set(id,new QuoteLeadCoordinator(state as unknown as DurableObjectState));
      }
      return {fetch:(input:string|Request,init?:RequestInit)=>objects.get(id)!.fetch(new Request(input,init))};
    },
  } as unknown as DurableObjectNamespace;
}

/** Isolated real decision coordinator; each request is serialized as with durable storage. */
import { ShortNoticeDecisionCoordinator } from "../../workers/addresses/src/short-notice-decision-coordinator";
export function isolatedShortNoticeCoordinator(): DurableObjectNamespace {
  const objects = new Map<string, ShortNoticeDecisionCoordinator>();
  const queues = new Map<string, Promise<unknown>>();
  return {
    idFromName: (name: string) => name,
    get: (id: string) => {
      if (!objects.has(id)) {
        const values = new Map<string, unknown>();
        objects.set(id, new ShortNoticeDecisionCoordinator({ storage: {
          get: async (key: string) => values.get(key),
          put: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
          delete: async (key: string) => { values.delete(key); },
          setAlarm: async () => undefined,
        } } as unknown as DurableObjectState, {}));
      }
      return { fetch: (input: string | Request, init?: RequestInit) => {
        const next = (queues.get(id) ?? Promise.resolve()).then(() => objects.get(id)!.fetch(new Request(input, init)));
        queues.set(id, next.catch(() => undefined));
        return next;
      } };
    },
  } as unknown as DurableObjectNamespace;
}
