/* NEW-06 / same-minute reliability: actual Worker entry points, synthetic phones & strict KV. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {world,phone,as} from './helpers.mjs';
const EVERY=[0,1,2,3,4,5,6],N=(id,o)=>({id:'nudge'+id,name:'Nudge '+id,text:'Text '+id,time:'21:00',on:true,...o});
const record=(w,prefix='sub:')=>JSON.parse([...w.env.PUSH.m].find(([k])=>k.startsWith(prefix))[1].v);
const strict=w=>{
  const kv=w.env.PUSH,put=kv.put.bind(kv),last=new Map(),writes=[],collisions=[];
  kv.put=async(k,v,o)=>{
    if(last.has(k)&&Date.now()-last.get(k)<1000){collisions.push(k);throw Error('KV PUT failed: 429')}
    last.set(k,Date.now());writes.push(k);return put(k,v,o);
  };
  return {writes,collisions};
};
async function setup(list,{at='2026-12-20T12:00:00-06:00',tz='America/Chicago',settings={}}={}){
  const w=world(),p=await phone();
  await w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true,coachNudge:true}));
  const save=(nudges,at2=at,zone=tz)=>as(at2,()=>w.call('/subscribe',{token:'cli',sub:p.sub,settings:{...settings,...(nudges===undefined?{}:{nudges})},tz:zone}));
  assert.equal((await save(list)).s,200);
  const got=async()=>Promise.all(w.sent.splice(0).filter(x=>x.body).map(x=>p.read(x.body)));
  return {w,p,save,got};
}

test('NR-REPAIR-01 strict one-write/key/second: three nudges plus fixed reminder all send once',async()=>{
  const {w,got}=await setup([N(1,{days:EVERY}),N(2,{days:EVERY}),N(3,{days:EVERY})],{settings:{weigh:{on:true,time:'21:00',days:[4]}}});
  const s=strict(w);await w.cron('2026-12-24T21:00:00-06:00');
  assert.equal(w.sent.length,4);assert.equal(w.sent.filter(x=>!x.body).length,1);
  const messages=await got();assert.deepEqual(messages.map(x=>x.tag).sort(),['nudge-nudge1-2026-12-24','nudge-nudge2-2026-12-24','nudge-nudge3-2026-12-24']);
  assert.deepEqual(s.collisions,[]);assert.equal(s.writes.filter(k=>k.startsWith('attempt:')).length,1);
  assert.equal(s.writes.filter(k=>k.startsWith('sent:')).length,1);
  assert.deepEqual(record(w,'sent:'),{weigh:'2026-12-24','n:nudge1':'2026-12-24','n:nudge2':'2026-12-24','n:nudge3':'2026-12-24'});
  await w.cron('2026-12-24T21:15:00-06:00');await w.cron('2026-12-24T21:30:00-06:00');assert.equal(w.sent.length,0);
});
test('NR-REPAIR-02 failed diagnostic write does not lose a successful receipt or starve a second nudge',async()=>{
  const {w,got}=await setup([N(1,{days:EVERY}),N(2,{days:EVERY})]);
  const s=strict(w),put=w.env.PUSH.put.bind(w.env.PUSH);
  w.env.PUSH.put=async(k,v,o)=>{if(k.startsWith('attempt:'))throw Error('diagnostic unavailable');return put(k,v,o)};
  await w.cron('2026-12-24T21:00:00-06:00');assert.equal((await got()).length,2);
  await w.cron('2026-12-24T21:15:00-06:00');assert.equal(w.sent.length,0);assert.deepEqual(s.collisions,[]);
});
test('NR-REPAIR-03 failed send is distinct from accepted; only failure retries, diagnostic is truthful',async()=>{
  const {w,got}=await setup([N(1,{days:EVERY}),N(2,{days:EVERY})]),s=strict(w);
  w.push.push(201,503);await w.cron('2026-12-24T21:00:00-06:00');
  assert.deepEqual(w.sent.map(x=>x.status),[201,503]);assert.deepEqual(record(w,'attempt:'),{at:Date.parse('2026-12-24T21:00:00-06:00'),status:503,ok:false});
  assert.deepEqual(record(w,'sent:'),{'n:nudge1':'2026-12-24'});await got();
  await w.cron('2026-12-24T21:15:00-06:00');assert.deepEqual((await got()).map(x=>x.title),['Nudge 2']);assert.deepEqual(s.collisions,[]);
});
test('NEW06-01 midnight explicit active-list sync retains eligible intent; server prunes exact expiry, old omission preserved',async()=>{
  const n=N(1,{date:'2026-12-24',time:'23:50'}),future=N(2,{date:'2026-12-25',time:'20:00'});
  const {w,save,got}=await setup([n,future]);
  assert.equal((await save([n,future],'2026-12-25T00:01:00-06:00')).s,200);assert.equal(record(w).settings.nudges.length,2);
  await w.cron('2026-12-25T00:15:00-06:00');assert.deepEqual((await got()).map(x=>x.tag),['nudge-nudge1-2026-12-24']);
  assert.equal((await save(undefined,'2026-12-25T00:49:00-06:00')).s,200);assert.equal(record(w).settings.nudges.length,2);
  assert.equal((await save([n,future],'2026-12-25T00:50:00-06:00')).s,200);assert.deepEqual(record(w).settings.nudges.map(x=>x.id),[future.id]);
  await w.cron('2026-12-25T00:50:00-06:00');assert.deepEqual(await got(),[]);
});
test('NEW06-02 explicit empty list cancels, invalid zone/malformed list preserves stored intent',async()=>{
  const n=N(1,{date:'2026-12-24',time:'23:50'}),{w,save,got}=await setup([n]);
  assert.equal((await save([n],'2026-12-25T00:01:00-06:00','Mars/Unknown')).s,400);assert.equal(record(w).tz,'America/Chicago');assert.equal(record(w).settings.nudges.length,1);
  assert.equal((await save(null,'2026-12-25T00:02:00-06:00')).s,400);assert.equal(record(w).settings.nudges.length,1);
  assert.equal((await save([],'2026-12-25T00:03:00-06:00')).s,200);await w.cron('2026-12-25T00:15:00-06:00');assert.deepEqual(await got(),[]);
});
test('NEW06-03 spring nonexistent 02:30 resolves 03:00; retries to elapsed hour, then no backlog',async()=>{
  const n=N(1,{date:'2027-03-14',time:'02:30'}),{w,save,got}=await setup([n],{at:'2027-03-13T12:00:00-06:00'});
  await w.cron('2027-03-14T07:59:00Z');assert.equal(w.sent.length,0);
  w.push.push(503,503);await w.cron('2027-03-14T08:00:00Z');await w.cron('2027-03-14T08:15:00Z');
  assert.equal(w.sent.length,2);w.sent.length=0;
  assert.equal((await save([n],'2027-03-14T08:45:00Z')).s,200);assert.equal(record(w).settings.nudges.length,1);
  await w.cron('2027-03-14T08:45:00Z');assert.deepEqual((await got()).map(x=>x.tag),['nudge-nudge1-2027-03-14']);
  await w.cron('2027-03-14T09:00:00Z');assert.equal(w.sent.length,0);
  assert.equal((await save([n],'2027-03-14T09:00:00Z')).s,200);assert.equal(record(w).settings.nudges.length,0);
});
test('NEW06-04 overlap earlier instant, elapsed retry during backward wall time; second fold cannot reopen',async()=>{
  const n=N(1,{date:'2026-11-01',time:'01:30'}),{w,save,got}=await setup([n],{at:'2026-10-31T12:00:00-05:00'});
  await w.cron('2026-11-01T06:29:00Z');assert.equal(w.sent.length,0);
  w.push.push(503);await w.cron('2026-11-01T06:30:00Z');assert.equal(w.sent.length,1);w.sent.length=0;
  await w.cron('2026-11-01T07:00:00Z');assert.deepEqual((await got()).map(x=>x.tag),['nudge-nudge1-2026-11-01']);
  await w.cron('2026-11-01T07:30:00Z');assert.equal(w.sent.length,0);
  assert.equal((await save([n],'2026-11-01T07:30:00Z')).s,200);assert.equal(record(w).settings.nudges.length,0);
  const t=await setup([n],{at:'2026-10-31T12:00:00-05:00'});await t.w.cron('2026-11-01T07:30:00Z');assert.equal(t.w.sent.length,0,'second fold never creates another window without a receipt');
  const early=await setup([N(2,{date:'2026-11-01',time:'00:50'})],{at:'2026-10-31T12:00:00-05:00'});await early.w.cron('2026-11-01T07:00:00Z');assert.equal(early.w.sent.length,0,'earlier due time expires despite fall-back');
});
test('NEW06-05 Lord Howe 30-minute gap and overlap, Samoa skipped day',async()=>{
  let n=N(1,{date:'2026-10-04',time:'02:10'}),t=await setup([n],{at:'2026-10-03T00:00:00Z',tz:'Australia/Lord_Howe'});
  await t.w.cron('2026-10-03T15:29:00Z');assert.equal(t.w.sent.length,0);
  await t.w.cron('2026-10-03T16:29:00Z');assert.equal((await t.got()).length,1,'02:10 resolves 02:30 local, not 02:40');
  n=N(1,{date:'2026-04-05',time:'01:45'});t=await setup([n],{at:'2026-04-04T00:00:00Z',tz:'Australia/Lord_Howe'});
  await t.w.cron('2026-04-04T15:44:00Z');assert.equal((await t.got()).length,1,'earlier fold starts 14:45Z');
  const late=await setup([n],{at:'2026-04-04T00:00:00Z',tz:'Australia/Lord_Howe'});await late.w.cron('2026-04-04T15:45:00Z');assert.equal(late.w.sent.length,0);
  n=N(1,{date:'2011-12-30',time:'12:00'});t=await setup([n],{at:'2011-12-29T00:00:00Z',tz:'Pacific/Apia'});
  await t.w.cron('2011-12-30T10:15:00Z');await t.w.cron('2011-12-30T22:00:00Z');assert.equal(t.w.sent.length,0);
  assert.equal((await t.save([n],'2011-12-31T00:00:00Z')).s,200);assert.equal(record(t.w).settings.nudges.length,0);
});
test('NEW06-06 claim delays past exact elapsed cutoff cannot dispatch',async()=>{
  const {w}=await setup([N(1,{date:'2026-12-24',time:'23:50'})]);
  const kv=w.env.PUSH,put=kv.put.bind(kv);
  kv.put=async(k,v,o)=>{if(k.startsWith('delivery:')&&!k.includes(':result:'))Date.now=()=>Date.parse('2026-12-25T00:50:00-06:00');return put(k,v,o)};
  await w.cron('2026-12-25T00:49:00-06:00');assert.equal(w.sent.length,0);
  await w.cron('2026-12-25T00:50:00-06:00');assert.equal(w.sent.length,0);
});
test('NEW06-07 quiet ends inside original window, weekly prior-day identity across year',async()=>{
  const n=N(1,{days:[4],time:'23:50'}),{w,got}=await setup([n],{settings:{quiet:{on:true,start:'22:00',end:'00:20'}}});
  await w.cron('2027-01-01T00:15:00-06:00');assert.equal(w.sent.length,0);
  await w.cron('2027-01-01T00:30:00-06:00');assert.deepEqual((await got()).map(x=>x.tag),['nudge-nudge1-2026-12-31']);
  await w.cron('2027-01-01T00:50:00-06:00');assert.equal(w.sent.length,0);
});
test('NR-REPAIR-04 free-tier bounded fair capacity, 10 phones × 20; no backlog or duplicates',async()=>{
  const w=world(),p=[];
  await w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true,coachNudge:true}));
  for(let i=0;i<10;i++){const x=await phone('fake-'+i);p.push(x);
    const r=await as('2026-12-20T12:00:00-06:00',()=>w.call('/subscribe',{token:'cli',sub:x.sub,settings:{nudges:Array.from({length:20},(_,j)=>N(j+1,{days:EVERY}))},tz:'America/Chicago'}));assert.equal(r.s,200)}
  const s=strict(w),seen=new Set(),phones=new Set(),before={...w.env.PUSH.c};
  for(const time of ['21:00','21:15','21:30','21:45']){
    const count=w.sent.length;await w.cron('2026-12-24T'+time+':00-06:00');assert.equal(w.sent.length-count,6,'bounded global attempts');
  }
  for(const x of w.sent){const i=p.findIndex(y=>y.sub.endpoint===x.to),m=await p[i].read(x.body);phones.add(i);const signature=i+':'+m.tag;assert.ok(!seen.has(signature));seen.add(signature)}
  assert.equal(phones.size,10,'round robin plus rotating start serves every phone over the hour');
  assert.equal(seen.size,24);assert.deepEqual(s.collisions,[]);
  await w.cron('2026-12-24T22:00:00-06:00');assert.equal(w.sent.length,24,'deferred expired work is skipped, not caught up');
  const delta=Object.fromEntries(Object.keys(before).map(k=>[k,w.env.PUSH.c[k]-before[k]]));
  assert.ok(delta.get+delta.list+delta.put+delta.delete<1000,'five simulated ticks use fewer than 1000 KV operations');assert.ok(delta.put<=100);
});
test('NR-REPAIR-05 one phone at maximum, all 20 same-time alerts within four checks',async()=>{
  const {w,got}=await setup(Array.from({length:20},(_,i)=>N(i+1,{days:EVERY}))),s=strict(w);
  for(const time of ['21:00','21:15','21:30','21:45','22:00'])await w.cron('2026-12-24T'+time+':00-06:00');
  assert.equal(w.sent.length,20);assert.equal(new Set((await got()).map(x=>x.tag)).size,20);assert.deepEqual(s.collisions,[]);
});
test('NR-REPAIR-06 mixed Smart Drift, fixed reminder and two nudges share only one attempt write; OFF remains effective',async()=>{
  const {w,p,got}=await setup([N(1,{days:EVERY,time:'18:00'}),N(2,{days:EVERY,time:'18:00'})],{settings:{weigh:{on:true,time:'18:00',days:[4]}}});
  await w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true,nutrition:true,workouts:true,coachNudge:true,smartDrift:true}));
  const day={date:'2026-12-24',phase:'cut',maint:false,kcal:0,kcalGoal:2050,protein:0,proteinGoal:160,foods:0,supper:false,train:true,session:'none'};
  assert.equal((await as('2026-12-24T12:00:00-06:00',()=>w.call('/drift',{token:'cli',on:true,day,time:'18:00',tz:'America/Chicago',at:Date.now(),endpoint:p.sub.endpoint,rules:{log:true}}))).s,200);
  const s=strict(w);await w.cron('2026-12-24T18:00:00-06:00');assert.equal(w.sent.length,4);
  const m=await got();assert.deepEqual(m.map(x=>x.tag).sort(),['drift-2026-12-24','nudge-nudge1-2026-12-24','nudge-nudge2-2026-12-24']);
  assert.equal(s.writes.filter(k=>k.startsWith('attempt:')).length,1);assert.deepEqual(s.collisions,[]);
  assert.equal((await as('2026-12-24T18:10:00-06:00',()=>w.call('/drift',{token:'cli',on:false}))).s,200);
  await w.cron('2026-12-24T18:15:00-06:00');assert.equal(w.sent.length,0);
});
test('NEW06-08 acknowledged removal after claim before dispatch prevents a new push',async()=>{
  const n=N(1,{days:EVERY}),{w,save}=await setup([n]);
  const kv=w.env.PUSH,put=kv.put.bind(kv);let removed=false;
  kv.put=async(k,v,o)=>{
    await put(k,v,o);
    if(!removed&&k.startsWith('delivery:')&&!k.includes(':result:')){
      removed=true;assert.equal((await save([],'2026-12-24T21:00:00-06:00')).s,200);
    }
  };
  await w.cron('2026-12-24T21:00:00-06:00');assert.ok(removed);assert.equal(w.sent.length,0);
  await w.cron('2026-12-24T21:15:00-06:00');assert.equal(w.sent.length,0);
});
test('NEW06-MIX ordinary midnight transport and intentional empty-list cancellation still work on old and new Workers',async()=>{
  const n=N(1,{date:'2026-12-24',time:'23:50'}),{w,save,got}=await setup([n]);
  // Older Worker must receive the full active-intent snapshot in the same legacy shape.
  assert.equal((await save([n],'2026-12-25T00:01:00-06:00')).s,200);
  await w.cron('2026-12-25T00:15:00-06:00');assert.deepEqual((await got()).map(x=>x.tag),['nudge-nudge1-2026-12-24']);
  await w.cron('2026-12-25T00:30:00-06:00');assert.equal(w.sent.length,0);
  const t=await setup([n]);assert.equal((await t.save([],'2026-12-25T00:01:00-06:00')).s,200);await t.w.cron('2026-12-25T00:15:00-06:00');assert.equal(t.w.sent.length,0,'do not reconstruct an old client omission as an active nudge');
});
test('NEW06-09 a legacy omission of list and zone preserves the previously verified zone',async()=>{
  const {w,p,got}=await setup([N(1,{days:EVERY})],{tz:'America/Los_Angeles'});
  assert.equal((await w.call('/subscribe',{token:'cli',sub:p.sub,settings:{weigh:{on:false}}})).s,200);
  assert.equal(record(w).tz,'America/Los_Angeles');await w.cron('2026-12-24T21:00:00-06:00');assert.equal(w.sent.length,0);
  await w.cron('2026-12-24T21:00:00-08:00');assert.equal((await got()).length,1);
});
