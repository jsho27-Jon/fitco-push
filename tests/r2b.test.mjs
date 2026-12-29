/* NEW-01/LIMIT-01: real Worker, fake Google/KV/phone; no network. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {world,phone,as,invite,SHEET} from './helpers.mjs';
const email='client@example.com',other='other@example.com',D='2026-12-24',stamp=t=>Date.parse(D+'T'+t+'-06:00'),iso=t=>new Date(t).toISOString();
const day={date:D,phase:'cut',maint:false,kcal:0,kcalGoal:2050,protein:0,proteinGoal:160,foods:0,supper:false,train:true,session:'none'};
const key=(w,p)=>[...w.env.PUSH.m.keys()].find(k=>k.startsWith(p));
const row=(w,p)=>JSON.parse(w.env.PUSH.m.get(key(w,p))?.v||'null');
const totalOps=kv=>Object.values(kv.c).reduce((a,b)=>a+b,0);
async function setup(settings={}){
 const w=world(),p=await phone('r2b-synthetic');
 await w.env.PUSH.put('flags:'+email,JSON.stringify({nutrition:true,workouts:true,weight:true,smartDrift:true,coachNudge:true}));
 assert.equal((await w.call('/subscribe',{token:'cli',sub:p.sub,settings,tz:'America/Chicago'})).s,200);
 const req=(when,b)=>as(iso(when),()=>w.call('/drift',{token:'cli',...b}));
 const on=(when,at=when)=>req(when,{on:true,day,time:'18:00',tz:'America/Chicago',at,endpoint:p.sub.endpoint});
 const off=(when,cancelThrough=0,cancelId='fixture-01')=>req(when,{on:false,cancelThrough,cancelId});
 return {w,req,on,off};
}
test('NEW-01: lost ON write response, fast clock then reversal; explicit OFF covers saved timestamp and actual attempt',async()=>{
 const s=await setup(),t=stamp('12:00:00'),future=t+300000;
 await s.on(t,future); // response not seen by phone
 const r=await s.off(t-60000,0); // no known attempt, still cover actual saved ON
 assert.deepEqual(r,{s:200,j:{ok:true,cancelId:'fixture-01',cancelledThrough:future}});
 assert.equal(row(s.w,'drift:'),null);
 for(const a of [future-1,future])assert.equal((await s.on(t,a)).s,409);
 await s.w.cron(D+'T18:00:00-06:00');assert.equal(s.w.sent.length,0);
});
test('NEW-01: actual in-flight future ON is fenced even before it reaches storage; later real ON allowed',async()=>{
 const s=await setup(),t=stamp('12:00:00'),future=t+300000,kv=s.w.env.PUSH;
 const put=kv.put.bind(kv);let arrived,release;
 const blocked=new Promise(r=>arrived=r),hold=new Promise(r=>release=r);
 kv.put=async(k,v,o)=>{if(k.startsWith('drift:')){arrived();await hold;}return put(k,v,o)};
 await as(iso(t),async()=>{
  const request=s.w.call('/drift',{token:'cli',on:true,day,time:'18:00',tz:'America/Chicago',at:future});
  await blocked;
  let r;try{r=await s.w.call('/drift',{token:'cli',on:false,cancelThrough:future,cancelId:'flight'});}finally{release()}
  assert.equal((await request).s,409);
  assert.deepEqual(r,{s:200,j:{ok:true,cancelId:'flight',cancelledThrough:future}});
 });
 assert.equal(row(s.w,'drift:'),null);
 kv.put=put;assert.equal((await s.on(future+1,future+1)).s,200);
 assert.ok(row(s.w,'drift:'));
});
test('NEW-01: retry is authenticated, independent of flags, cannot lower marker; retains Nudge/ordinary reminders',async()=>{
 const s=await setup({weigh:{on:true,time:'18:00',days:[4]},nudges:[{id:'n1',name:'Test',message:'Test nudge',on:true,time:'18:00',days:[4]}]}),t=stamp('12:00:00');
 const sub=key(s.w,'sub:'),subBefore=s.w.env.PUSH.m.get(sub).v;
 await s.on(t,t+5000);
 const first=await s.off(t,t+5000);
 assert.equal(first.j.cancelledThrough,t+5000); // response lost
 await s.w.env.PUSH.put('flags:'+email,JSON.stringify({smartDrift:false,workerControls:false,reminders:false}));
 const r=await s.off(t-10000,t-10000);
 assert.deepEqual(r,{s:200,j:{ok:true,cancelId:'fixture-01',cancelledThrough:t+5000}});
 assert.equal(s.w.env.PUSH.m.get(sub).v,subBefore);
 assert.equal((await s.w.call('/drift',{on:false,cancelThrough:t,cancelId:'noauth'})).s,401);
 assert.equal((await s.w.call('/drift',{token:'cl2',on:false,cancelThrough:t,cancelId:'other'})).s,200);
 assert.equal(row(s.w,'drift-off:').at,t+5000);
});
test('NEW-01: malformed durable cancellation rejected before any drift mutation',async()=>{
 const s=await setup(),t=stamp('12:00:00');await s.on(t,t+5000);
 const before=s.w.env.PUSH.m.get(key(s.w,'drift:')).v;
 for(const b of [{cancelId:'x'},{cancelThrough:t},{cancelId:'',cancelThrough:t},{cancelId:'x'.repeat(81),cancelThrough:t},{cancelId:'x\n',cancelThrough:t},{cancelId:'x',cancelThrough:-1},{cancelId:'x',cancelThrough:1.1},{cancelId:'x',cancelThrough:'1'},{cancelId:'x',cancelThrough:null}]){
  assert.equal((await s.req(t,{on:false,...b})).s,400,JSON.stringify(b));
  assert.equal(s.w.env.PUSH.m.get(key(s.w,'drift:')).v,before);
  assert.equal(key(s.w,'drift-off:'),undefined);
 }
});
test('NEW-01: failed KV marker/delete has no durable ack, retry completes',async()=>{
 const s=await setup(),t=stamp('12:00:00'),kv=s.w.env.PUSH;await s.on(t,t+10000);
 const put=kv.put.bind(kv),del=kv.delete.bind(kv);
 kv.put=async(k,v,o)=>{if(k.startsWith('drift-off:'))throw Error('fixture');return put(k,v,o)};
 let r=await s.off(t,t+10000);assert.equal(r.s,503);assert.equal(r.j.cancelId,undefined);
 kv.put=put;kv.delete=async k=>{if(k.startsWith('drift:'))throw Error('fixture');return del(k)};
 r=await s.off(t,t+10000);assert.equal(r.s,503);assert.equal(r.j.cancelId,undefined);
 kv.delete=del;r=await s.off(t,t+10000);assert.deepEqual(r,{s:200,j:{ok:true,cancelId:'fixture-01',cancelledThrough:t+10000}});assert.equal(row(s.w,'drift:'),null);
});
test('LIMIT-01: explicit terminal only after complete cleanup; account-bound cursors, lost replies, empty intermediate page and bystanders',async()=>{
 const w=world(),kv=w.env.PUSH,code=await invite(w);
 await w.call('/me',{token:'cli',invite:code,app:'tracker',sheet:SHEET});
 await w.call('/me',{token:'cl2',app:'tracker'});
 for(let i=0;i<601;i++)await kv.put('log:'+String(i).padStart(5,'0'),JSON.stringify({email:i%2?email:other}));
 const list=kv.list.bind(kv);let empty=false;
 kv.list=async o=>{if(!empty&&o.prefix==='sub:'){empty=true;return {keys:[],list_complete:false,cursor:'synthetic-empty-page'}}return list(o)};
 const first=await w.call('/leave',{token:'cli',confirm:true}),cursor=first.j.cursor;assert.equal(first.s,200);assert.equal(first.j.more,true);
 // Lost response: retry from beginning; use only originally returned synthetic cursor after that.
 const retry=await w.call('/leave',{token:'cli',confirm:true});assert.equal(retry.j.more,true);
 let r=retry,rounds=0;
 while(r.j.more){const before=totalOps(kv);assert.match(r.j.cursor,/^leave-v1-[a-f0-9]{32}$/);r=await w.call('/leave',{token:'cli',confirm:true,cursor:r.j.cursor});assert.equal(r.s,200);assert.ok(totalOps(kv)-before<=900);assert.ok(++rounds<40)}
 assert.deepEqual(r.j,{ok:true,more:false});assert.equal([...kv.m].filter(([k,v])=>k.startsWith('log:')&&JSON.parse(v.v).email===email).length,0);
 assert.equal([...kv.m].filter(([k,v])=>k.startsWith('log:')&&JSON.parse(v.v).email===other).length,301);
 assert.equal(kv.m.has('user:'+other),true);
 // Retry stale account-bound cursor must re-scan safely rather than declare an implicit success.
 const again=await w.call('/leave',{token:'cli',confirm:true,cursor});assert.equal(again.s,200);assert.equal(typeof again.j.more,'boolean');
});
test('LIMIT-01: storage failures and admin/unauth refusal never emit terminal proof',async()=>{
 const w=world(),kv=w.env.PUSH;await w.call('/me',{token:'cli'});const del=kv.delete.bind(kv);
 kv.delete=async k=>{if(k==='user:'+email)throw Error('fixture');return del(k)};
 let r=await w.call('/leave',{token:'cli',confirm:true});assert.equal(r.s,503);assert.notEqual(r.j.more,false);
 kv.delete=del;r=await w.call('/leave',{token:'cli',confirm:true});assert.deepEqual(r,{s:200,j:{ok:true,more:false}});
 for(const b of [{confirm:true},{token:'cli'},{token:'own',confirm:true}]){r=await w.call('/leave',b);assert.ok(r.s>=400);assert.notEqual(r.j.more,false)}
});
test('NEW-01: visible newer racing ON returns 409, retry covers it without falsely acknowledging',async()=>{
 const s=await setup(),t=stamp('12:00:00'),kv=s.w.env.PUSH;await s.on(t);
 const k=key(s.w,'drift:'),get=kv.get.bind(kv);let reads=0;
 kv.get=async(name,type)=>{if(name===k&&++reads===2){const old=JSON.parse(kv.m.get(k).v);old.at=t+10000;kv.m.get(k).v=JSON.stringify(old)}return get(name,type)};
 const r=await s.off(t+5000,t);
 assert.equal(r.s,409);assert.equal(r.j.cancelId,undefined);assert.equal(row(s.w,'drift:').at,t+10000);
 kv.get=get;assert.deepEqual(await s.off(t+6000,t),{s:200,j:{ok:true,cancelId:'fixture-01',cancelledThrough:t+10000}});
 assert.equal(row(s.w,'drift:'),null);
});
test('LIMIT-01: continuation token for a different account restarts an independent scan; deletion does not cross accounts',async()=>{
 const w=world(),kv=w.env.PUSH;
 for(let i=0;i<550;i++)await kv.put('log:'+String(i).padStart(5,'0'),JSON.stringify({email:i%2?email:other}));
 const first=await w.call('/leave',{token:'cli',confirm:true});assert.equal(first.j.more,true);
 const original=[...kv.m].filter(([k,v])=>k.startsWith('log:')&&JSON.parse(v.v).email===email);
 let r=await w.call('/leave',{token:'cl2',confirm:true,cursor:first.j.cursor}),n=0;
 while(r.j.more){assert.equal(r.s,200);assert.ok(++n<40);r=await w.call('/leave',{token:'cl2',confirm:true,cursor:r.j.cursor})}
 assert.deepEqual(r.j,{ok:true,more:false});assert.deepEqual([...kv.m].filter(([k,v])=>k.startsWith('log:')&&JSON.parse(v.v).email===email),original);
});
