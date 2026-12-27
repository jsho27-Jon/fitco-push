/* A writer sees its own write. A different place can cache value or absence for 60s.
   Shared list stays fresh in this deterministic fixture; real lists may lag too. */
import fs from 'node:fs';
export class Place{
 constructor(kv){this.kv=kv;this.seen=new Map()}
 async get(k,t){let c=this.seen.get(k);if(!c||Date.now()>=c.until){c={v:await this.kv.get(k),until:Date.now()+60000};this.seen.set(k,c)}
 return c.v==null?null:t==='json'?JSON.parse(c.v):c.v}
 async put(k,v,o){await this.kv.put(k,v,o);this.seen.set(k,{v:String(v),until:Date.now()+60000})}
 async delete(k){await this.kv.delete(k);this.seen.set(k,{v:null,until:Date.now()+60000})}
 list(o){return this.kv.list(o)}
}
export const workerCopy=async name=>(await import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync('worker.js','utf8')+'\n//'+name).toString('base64'))).default;
