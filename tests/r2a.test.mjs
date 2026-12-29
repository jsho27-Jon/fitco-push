import assert from 'node:assert/strict';
import {test} from 'node:test';
import {world,phone,as} from './helpers.mjs';
const D='2026-12-24',at=t=>D+'T'+t+'-06:00',email='client@example.com',other='other@example.com';
const flags={nutrition:true,workouts:true,weight:true,photos:true,smartDrift:true,coachNudge:true};
const day={date:D,phase:'cut',maint:false,kcal:0,kcalGoal:2050,protein:0,proteinGoal:160,foods:0,supper:false,train:true,session:'none'};
const key=(w,prefix)=>[...w.env.PUSH.m.keys()].find(k=>k.startsWith(prefix));
const row=(w,prefix)=>JSON.parse(w.env.PUSH.m.get(key(w,prefix))?.v||'null');
async function setup(settings={}){const w=world(),p=await phone('fixture-a');await w.env.PUSH.put('flags:'+email,JSON.stringify(flags));assert.equal((await w.call('/subscribe',{token:'cli',sub:p.sub,settings,tz:'America/Chicago'})).s,200);
 const req=(when,on=true,stamp=when,x={})=>as(at(when),()=>w.call('/drift',{token:'cli',on,day,time:'18:00',tz:'America/Chicago',at:stamp==null?undefined:Date.parse(at(stamp)),endpoint:p.sub.endpoint,...x}));
 const cron=(when='18:00:00')=>w.cron(at(when));const got=async()=>Promise.all(w.sent.splice(0).map(x=>p.read(x.body)));const permission=(x)=>w.env.PUSH.put('flags:'+email,JSON.stringify({...flags,...x}));
 return {w,p,req,cron,got,permission};}
test('N1-2/4/8/CL-2: stale/tied ON is 409 and paused OFF works, with real phone time',async()=>{
 const s=await setup();await s.req('12:00:00',true);assert.equal((await s.req('12:01:00',false,'12:11:00')).s,200);
 for(const stamp of ['12:10:00','12:11:00'])assert.equal((await s.req('12:02:00',true,stamp)).s,409);
 assert.equal(row(s.w,'drift:'),null);assert.equal((await s.req('12:02:00',true,'12:12:00')).s,200);
 await s.permission({workerControls:false});assert.equal((await s.req('12:03:00',false,'12:13:00')).s,200);assert.equal(row(s.w,'drift:'),null);
 await s.cron();assert.deepEqual(await s.got(),[]);
});
test('N1-5/6/7/10: old and repeated OFF cannot lower the marker or kill genuine newer ON',async()=>{
 const s=await setup();await s.req('12:01:00',false);await s.req('12:02:00',false,'12:00:00');
 assert.equal((await s.req('12:03:00',true,'12:00:30')).s,409);
 assert.equal((await s.req('12:03:00',true,'12:02:00')).s,200);
 await s.req('12:04:00',false,'12:01:00');assert.ok(row(s.w,'drift:'));
 await s.permission({smartDrift:false});assert.equal((await s.req('12:05:00',false)).s,200);assert.equal(row(s.w,'drift:'),null);
});
test('N1-20: ON stuck in its put, OFF completes then ON continues; cannot send',async()=>{
 const s=await setup(),kv=s.w.env.PUSH,put=kv.put.bind(kv);let enter,release;
 const arrived=new Promise(r=>enter=r),hold=new Promise(r=>release=r);kv.put=async(k,v,o)=>{if(k.startsWith('drift:')){enter();await hold}return put(k,v,o)};
 await as(at('12:00:00'),async()=>{const on=s.w.call('/drift',{token:'cli',on:true,day,time:'18:00',tz:'America/Chicago',at:Date.now(),endpoint:s.p.sub.endpoint});
 await arrived;assert.equal((await s.w.call('/drift',{token:'cli',on:false,at:Date.now()+1000})).s,200);release();assert.equal((await on).s,409)});
 await s.cron();assert.deepEqual(await s.got(),[]);assert.equal(row(s.w,'drift:'),null);
});
test('N1-40/41: failed marker or delete reports error; confirmed marker prevents dispatch',async()=>{
 const s=await setup(),kv=s.w.env.PUSH,put=kv.put.bind(kv),del=kv.delete.bind(kv);
 await s.req('12:00:00');kv.put=async(k,v,o)=>{if(k.startsWith('drift-off:'))throw Error('fixture');return put(k,v,o)};
 assert.equal((await s.req('12:01:00',false)).s,503);kv.put=put;
 kv.delete=async k=>{if(k.startsWith('drift:'))throw Error('fixture');return del(k)};
 assert.equal((await s.req('12:02:00',false)).s,503);kv.delete=del;
 await s.cron();assert.deepEqual(await s.got(),[]);assert.equal(row(s.w,'drift:'),null);
});
test('N2-2/3/4: permission revoke removes corresponding data and never sends its words',async()=>{
 for(const [patch,want,removed] of [[{nutrition:false},'Today’s workout is still open',['kcal','kcalGoal','protein','proteinGoal','foods','supper','phase','maint']],[{workouts:false},'Nothing logged today',['train','session']],[{workouts:false,nutrition:false},null,[]]]){
 const s=await setup();await s.req('12:00:00');await s.permission(patch);await s.cron();
 const m=await s.got();assert.equal(m[0]?.title??null,want);if(want){assert.equal(m.length,1);const r=row(s.w,'drift:');for(const k of removed)assert.ok(!(k in r.day),k);assert.doesNotMatch(m[0].body,/ Also,/)}else assert.equal(row(s.w,'drift:'),null);
 }
});
test('N2-7/11: admin revoke and restore without new totals cannot restore old Food numbers',async()=>{
 const s=await setup();await s.req('12:00:00');
 assert.equal((await s.w.call('/admin/flag',{token:'own',email,key:'nutrition',on:false,revision:1})).s,200);
 assert.ok(!('kcal' in row(s.w,'drift:').day));
 await s.req('12:02:00');assert.ok(!('kcal' in row(s.w,'drift:').day));
 assert.equal((await s.w.call('/admin/flag',{token:'own',email,key:'nutrition',on:true,revision:2})).s,200);
 await s.cron();assert.equal((await s.got())[0].title,'Today’s workout is still open');
 const disabled=await setup();await disabled.req('12:00:00',true,'12:00:00',{rules:{session:false}});await disabled.permission({nutrition:false});await disabled.cron();assert.deepEqual(await disabled.got(),[]);
});
const workout={on:true,time:'18:00',days:[3],start:'2026-12-01'},phase={on:true,time:'18:00',dates:['2026-12-25']},weigh={on:true,time:'18:00',days:[4]};
test('G4-1–5/10/11: personal contextual pushes encrypted, generic slot only; simple alerts unchanged',async()=>{
 for(const [settings,title,url,tag] of [
 [{workout},'No workout logged yesterday','./#remind=workout','fitco-workout'],
 [{phase},'Diet phase changes tomorrow','./#remind=phase','fitco-phase'],
 [{workout,phase},'Your reminders','./#remind=workout','fitco-summary'],
 [{workout,weigh},'Your reminders','./#remind=weigh','fitco-summary']]){
 const s=await setup(settings),writes=[],put=s.w.env.PUSH.put.bind(s.w.env.PUSH);s.w.env.PUSH.put=async(k,v,o)=>{writes.push([k,v]);return put(k,v,o)};
 await s.cron();assert.equal(s.w.sent.length,1);assert.ok(s.w.sent[0].body);
 const bytes=s.w.sent[0].body,wrong=await phone('fixture-wrong');assert.ok(!Buffer.from(bytes).includes(Buffer.from(title)));await assert.rejects(wrong.read(bytes));
 const m=(await s.got())[0];assert.deepEqual([m.title,m.url,m.tag,m.own],[title,url,tag,true]);
 assert.deepEqual(row(s.w,'next:'),{title:'The Fit Company',body:'Open the app to see your reminder.',url:'./',tag:'fitco'});
 assert.ok(writes.every(([,v])=>!String(v).includes(title)&&!String(v).includes(m.body)));

 }
 const s=await setup({weigh});await s.cron();assert.equal(s.w.sent[0].body,null);assert.equal(row(s.w,'next:').title,'Time to weigh in');
});
test('L1-2–7/30: all namespaces, bounded KV work, malformed cursor and bystanders preserved',async()=>{
 for(const n of [0,1,499,500,501,600,1500]){
 const w=world(),kv=w.env.PUSH;for(const prefix of ['sub:','inv:','log:']){for(let i=0;i<n;i++)await kv.put(prefix+String(i).padStart(5,'0'),JSON.stringify({email:other}));await kv.put(prefix+'zzzzz',JSON.stringify({email:email.toUpperCase()}))}
 const originals=[...kv.m].filter(([k,v])=>/^(sub|inv|log):/.test(k)&&JSON.parse(v.v).email===other);
 let cursor='bogus',round=0,r;do{const before=Object.values(kv.c).reduce((a,b)=>a+b,0);r=await w.call('/leave',{token:'cli',confirm:true,cursor});assert.equal(r.s,200);assert.ok(Object.values(kv.c).reduce((a,b)=>a+b,0)-before<=900);cursor=r.j.cursor;round++;assert.ok(round<=40)}while(r.j.more);
 assert.equal([...kv.m].filter(([k,v])=>/^(sub|inv|log):/.test(k)&&JSON.parse(v.v).email.toLowerCase()===email).length,0);
 for(const [k,v] of originals)assert.deepEqual(kv.m.get(k),v);
 if(n<=1)assert.equal(round,1);
 }
});

test('N1-22: confirmed OFF while scheduler is preparing the push prevents dispatch',async()=>{
 const s=await setup();await s.req('12:00:00');
 const kv=s.w.env.PUSH,get=kv.get.bind(kv);let reached,release;const arrived=new Promise(r=>reached=r),hold=new Promise(r=>release=r);
 kv.get=async(k,t)=>{if(k==='vapid'){reached();await hold}return get(k,t)};
 await as(at('18:00:00'),async()=>{const cron=s.w.cron(at('18:00:00'));await arrived;assert.equal((await s.w.call('/drift',{token:'cli',on:false})).s,200);release();await cron});
 assert.deepEqual(await s.got(),[]);
});

test('N1-42/44: same-key one-second refusal is truthful; unavailable marker fails closed and retry works',async()=>{
 const s=await setup(),kv=s.w.env.PUSH,put=kv.put.bind(kv),get=kv.get.bind(kv),seen=new Map();
 kv.put=async(k,v,o)=>{const prior=seen.get(k);if(prior!=null&&Date.now()-prior<1000)throw Error('synthetic KV same key limit');seen.set(k,Date.now());return put(k,v,o)};
 await s.req('12:00:00',false);
 assert.equal((await s.req('12:00:00',true,'12:00:01')).s,200);
 const final=await s.req('12:00:00',false,'12:00:02');assert.equal(final.s,503);
 assert.equal((await s.req('12:00:03',false,'12:00:02')).s,200);
 await s.req('12:01:00',true,'12:01:00');
 kv.get=async(k,t)=>{if(k.startsWith('drift-off:'))throw Error('synthetic unavailable marker');return get(k,t)};
 await s.cron();assert.deepEqual(await s.got(),[]);
 kv.get=get;await s.cron('18:15:00');assert.equal((await s.got()).length,1);
});
test('CL-3/4/5/6/7/8: clock handling, intentional legacy limits, marker TTL',async()=>{
 const s=await setup();
 assert.equal((await s.req('12:00:00',false,'11:50:00')).s,200);
 assert.equal((await s.req('12:00:35',true,'11:50:35')).s,200);
 assert.equal((await s.req('12:01:00',false,null)).s,200);
 assert.equal((await s.req('12:01:01',true,'11:51:01')).s,409);
 assert.equal((await s.req('12:01:02',true,'12:11:02')).s,200,'CL-5 known legacy fast clock limit');
 assert.equal((await s.req('12:02:00',false,'12:12:00')).s,200);
 assert.equal((await s.req('12:02:00',true,'11:12:00')).s,409);
 for(const bad of [0,-1,'123',null])assert.equal((await s.req('12:03:00',true,'12:03:00',{at:bad})).s,400);
 const far=Date.parse('2030-01-01');assert.equal((await s.req('12:04:00',false,'12:04:00',{at:far})).s,200);
 assert.equal(s.w.env.PUSH.m.get(key(s.w,'drift-off:')).ttl,48*3600);
});
test('N1-8/10/11 and N2-12: OFF not blocked by flags, authenticated only, marker removed by leave; failed permissions suppress tick',async()=>{
 const s=await setup(),kv=s.w.env.PUSH,get=kv.get.bind(kv);
 await s.req('12:00:00');kv.get=async(k,t)=>{if(k==='flags:'+email)throw Error('fixture permission store unavailable');return get(k,t)};
 await s.cron();assert.deepEqual(await s.got(),[]);
 assert.equal((await s.req('18:01:00',false)).s,200);
 assert.equal((await s.w.call('/drift',{token:'bad',on:false})).s,401);
 kv.get=get;assert.ok(key(s.w,'drift-off:'));assert.equal((await s.w.call('/leave',{token:'cli',confirm:true})).s,200);assert.equal(key(s.w,'drift-off:'),undefined);
});
test('G4-13/14/15/19: unusable keys fallback generic, 500 retry, 410 removal, later fixed reminder replaces generic',async()=>{
 const s=await setup({workout,weigh:{...weigh,time:'19:00'}}),rec=row(s.w,'sub:');
 rec.sub.keys={p256dh:'invalid',auth:'invalid'};await s.w.env.PUSH.put(key(s.w,'sub:'),JSON.stringify(rec));
 await s.cron();assert.equal(s.w.sent[0].body,null);assert.equal(row(s.w,'next:').body,'Open the app to see your reminder.');
 await s.cron('19:00:00');assert.equal(row(s.w,'next:').title,'Time to weigh in');
 for(const status of [500,410]){const t=await setup({workout});t.w.push.push(status);await t.cron();assert.equal(row(t.w,'next:').body,'Open the app to see your reminder.');
 if(status===500){await t.cron('18:15:00');assert.equal(t.w.sent.length,2);assert.equal((await t.p.read(t.w.sent[1].body)).title,'No workout logged yesterday')}else assert.equal(row(t.w,'sub:'),null)}
});
test('L1-20/23: failures through a small cleanup never claim done, retry preserves bystander',async()=>{
 for(let failAt=1;failAt<=30;failAt++){
 const w=world(),kv=w.env.PUSH;await kv.put('flags:'+email,JSON.stringify(flags));await kv.put('user:'+email,JSON.stringify({email}));for(const p of ['sub:','inv:','log:']){await kv.put(p+'own',JSON.stringify({email}));await kv.put(p+'other',JSON.stringify({email:other}))}
 let n=0;const methods=['get','put','delete','list'],orig=Object.fromEntries(methods.map(m=>[m,kv[m].bind(kv)]));for(const m of methods)kv[m]=async(...a)=>{if(++n===failAt)throw Error('synthetic single fault');return orig[m](...a)};
 const first=await w.call('/leave',{token:'cli',confirm:true});for(const m of methods)kv[m]=orig[m];
 if(first.s!==200)assert.ok(first.s>=400);else assert.equal([...kv.m.keys()].filter(k=>k.endsWith('own')).length,0);
 const r=await w.call('/leave',{token:'cli',confirm:true});assert.deepEqual(r.j,{ok:true,more:false});
 for(const p of ['sub:','inv:','log:']){assert.ok(kv.m.has(p+'other'));assert.ok(!kv.m.has(p+'own'))}
 }
});
test('L1-21/22/25/30–33: strict opaque storage cursors, retries/restart and cross-account cursor isolated',async()=>{
 const w=world(),kv=w.env.PUSH,baseList=kv.list.bind(kv),issued=new Map();let i=0;
 kv.list=async({prefix='',cursor,limit}={})=>{
   if(cursor&&!issued.has(prefix+':'+cursor))throw Error('invalid strict cursor');
   const r=await baseList({prefix,limit,cursor:cursor?issued.get(prefix+':'+cursor):undefined});
   if(!r.list_complete){const id='opaque'+(++i);issued.set(prefix+':'+id,r.cursor);r.cursor=id}return r;
 };
 for(const p of ['sub:','inv:','log:']){for(let j=0;j<600;j++)await kv.put(p+String(j).padStart(5,'0'),JSON.stringify({email:other}));await kv.put(p+'zzzz',JSON.stringify({email}));}
 await kv.put('flags:'+email,JSON.stringify(flags));await kv.put('user:'+email,JSON.stringify({email}));
 let r=await w.call('/leave',{token:'cli',confirm:true,cursor:'log:000199'});assert.equal(r.s,200);assert.ok(r.j.more);assert.ok(kv.m.has('flags:'+email));assert.ok(kv.m.has('user:'+email));
 const abandoned=r.j.cursor;let rounds=0;
 // Simulate interruption/restart without a cursor, then replay first round with stale cursor.
 r=await w.call('/leave',{token:'cli',confirm:true});assert.ok(r.j.more);
 r=await w.call('/leave',{token:'cli',confirm:true,cursor:abandoned});assert.equal(r.s,200);
 while(r.j.more){r=await w.call('/leave',{token:'cli',confirm:true,cursor:r.j.cursor});assert.equal(r.s,200);assert.ok(++rounds<40)}
 assert.ok(!kv.m.has('flags:'+email));assert.ok(!kv.m.has('user:'+email));for(const p of ['sub:','inv:','log:'])assert.ok(!kv.m.has(p+'zzzz'));
 // Account-bound handles from a different user never bypass this user's scan.
 const next=await w.call('/leave',{token:'cl2',confirm:true,cursor:abandoned});assert.equal(next.s,200);assert.ok(kv.m.has('sub:00000')===false||next.j.more);
});
test('N1-30/31 and N2-13: two-place stale marker/permission cache recorded, never represented as globally immediate',async()=>{
 const {Place,workerCopy}=await import('./places.mjs');
 for(const tick of ['18:00:00','18:15:00']){
 const s=await setup(),a=await workerCopy('a-'+tick),b=await workerCopy('b-'+tick);
 const PA=new Place(s.w.env.PUSH),PB=new Place(s.w.env.PUSH),env=p=>({...s.w.env,PUSH:p});
 const dk='drift:'+Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(email))).toString('hex').slice(0,40);
 const req=(body)=>new Request('https://fixture.invalid/drift',{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':'1.2.3.4'},body:JSON.stringify({token:'cli',...body})});
 const call=async(W,P,body)=>{const waits=[],r=await W.fetch(req(body),env(P),{waitUntil:x=>waits.push(x)});await Promise.all(waits);return r.status};
 await as(at('17:59:40'),async()=>{assert.equal(await PB.get('drift-off:'+dk),null)});
 await as(at('17:59:50'),async()=>assert.equal(await call(a,PA,{on:false,at:Date.now()}),200));
 await as(at('17:59:55'),async()=>assert.equal(await call(b,PB,{on:true,at:Date.parse(at('17:59:40')),day,time:'18:00',tz:'America/Chicago',endpoint:s.p.sub.endpoint}),200));
 const clock=async(t)=>as(at(t),async()=>{const waits=[];await b.scheduled({},env(PB),{waitUntil:x=>waits.push(x)});await Promise.all(waits)});
 await clock(tick);
 if(tick==='18:00:00')assert.equal((await s.got()).length,1,'known stale absence may send one during propagation');
 else{assert.deepEqual(await s.got(),[]);assert.equal(row(s.w,'drift:'),null)}
 }
 // Different module copies and caches: a stale food permission can still
 // travel within propagation window; after expiry no food words may be sent.
 for(const tick of ['18:00:00','18:15:00']){
 const s=await setup(),b=await workerCopy('flags-'+tick),PB=new Place(s.w.env.PUSH),env={...s.w.env,PUSH:PB};
 await s.req('12:00:00');await as(at('17:59:40'),async()=>PB.get('flags:'+email));
 await as(at('17:59:50'),async()=>s.permission({nutrition:false}));
 await as(at(tick),async()=>{const waits=[];await b.scheduled({},env,{waitUntil:x=>waits.push(x)});await Promise.all(waits)});
 const m=(await s.got())[0];assert.equal(m.title,tick==='18:00:00'?'Nothing logged today':'Today’s workout is still open');
 }
});
test('G4-12: current Worker unauthenticated next route exposes generic contextual fallback only',async()=>{
 const {workerCopy}=await import('./places.mjs'),s=await setup({workout});
 await s.cron();const x=await workerCopy('get-next');
 const r=await x.fetch(new Request('https://fixture.invalid/next?endpoint='+encodeURIComponent(s.p.sub.endpoint)),s.w.env);
 assert.equal(r.status,200);assert.deepEqual(await r.json(),{title:'The Fit Company',body:'Open the app to see your reminder.',url:'./',tag:'fitco'});
});
test('L1-32: continuation cannot skip records in another account; interrupted profile remains',async()=>{
 const w=world(),kv=w.env.PUSH;for(let i=0;i<600;i++)await kv.put('sub:'+String(i).padStart(5,'0'),JSON.stringify({email:i===0?other:'bystander@example.com'}));
 await kv.put('sub:zzzz',JSON.stringify({email}));await kv.put('user:'+email,JSON.stringify({email}));
 const r=await w.call('/leave',{token:'cli',confirm:true});assert.ok(r.j.more);
 assert.ok(kv.m.has('user:'+email));
 const otherResult=await w.call('/leave',{token:'cl2',confirm:true,cursor:r.j.cursor});assert.equal(otherResult.s,200);
 assert.equal(kv.m.has('sub:00000'),false);assert.ok(kv.m.has('sub:zzzz'));assert.ok(kv.m.has('user:'+email));
});
test('L1-25: own phone added before prior continuation cursor is swept before completion',async()=>{
 const w=world(),kv=w.env.PUSH;for(let i=0;i<500;i++)await kv.put('sub:'+String(i).padStart(5,'0'),JSON.stringify({email:other}));
 await kv.put('sub:zzzz',JSON.stringify({email}));let r=await w.call('/leave',{token:'cli',confirm:true});assert.ok(r.j.more);
 await kv.put('sub:00000-own',JSON.stringify({email}));let rounds=0;
 while(r.j.more){r=await w.call('/leave',{token:'cli',confirm:true,cursor:r.j.cursor});assert.equal(r.s,200);assert.ok(++rounds<40)}
 assert.ok(!kv.m.has('sub:00000-own'));assert.ok(!kv.m.has('sub:zzzz'));assert.ok(kv.m.has('sub:00000'));
});
