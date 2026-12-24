/* Smart Drift (REQ-20261221-39QB). One look a day. Silence when on track or unsure. */
import assert from 'node:assert/strict';import fs from 'node:fs';import {test} from 'node:test';import {world,phone,as} from './helpers.mjs';
const src=fs.readFileSync('worker.js','utf8'),drift=Function(src.split('/* drift:start */')[1].split('/* drift:end */')[0]+';return drift')(),cases=JSON.parse(fs.readFileSync('tests/drift-cases.json','utf8'));
const D='2026-12-24',good=cases[0].day,DAY=o=>({...good,...o}),ALL={log:true,kcal:true,protein:true,session:true},at=(t,z='-06:00')=>D+'T'+t+':00'+z;
const setup=async(o={})=>{const w=world(),a=await phone('a'),b=await phone('b');const flags=f=>w.env.PUSH.put('flags:client@example.com',JSON.stringify({nutrition:true,workouts:true,smartDrift:true,...f}));await flags(o.flags);
  for(const p of [a,b])assert.equal((await w.call('/subscribe',{token:'cli',sub:p.sub,settings:o.settings||{},tz:'America/Chicago'})).s,200);
  const send=(day,when,p=a,x={})=>as(when,()=>w.call('/drift',{token:'cli',on:true,day:DAY(day),time:'18:00',tz:'America/Chicago',rules:ALL,at:Date.parse(when),endpoint:p?.sub.endpoint,...x}));
  const got=async()=>Promise.all(w.sent.splice(0).map(async x=>({to:x.to.slice(-1),...await (x.to.endsWith('/a')?a:b).read(x.body)})));const evening=async()=>{for(const t of ['17:45','18:00','18:15','18:30','18:45','19:00'])await w.cron(at(t));return got()};return {w,a,b,flags,send,got,evening}};
const OPEN={train:true,session:'none'};
for(const c of cases)test('the rules: '+c.name,()=>{const r=drift(c.day,c.rules);assert.deepEqual(r&&{rules:r.rules,go:r.go,title:r.title,body:r.body},c.want)});
test('on track means no push at all',async()=>{const s=await setup();assert.deepEqual((await s.send({},at('13:00'))).j,{ok:true,push:true,said:''});assert.deepEqual(await s.evening(),[]);assert.equal((await s.send(OPEN,at('19:00'))).j.said,'fine','and Today stays silent too, whatever happens later')});
test('the app hears why a check was silent, so Today speaks up only when a phone could not',async()=>{
  const said=async(day,o={},x={},p)=>{const s=await setup(o);await s.send(day,at('12:00'),p===undefined?s.a:p,x);await s.evening();return (await s.send(day,at('19:10'),p===undefined?s.a:p,x)).j.said};
  assert.equal(await said({}),'fine');assert.equal(await said(OPEN),'sent');assert.equal(await said(OPEN,{},{offFrom:D,offTo:D}),'fine','a day off');assert.equal(await said(OPEN,{},{},null),'quiet','no phone to send to');
  assert.equal(await said(OPEN,{settings:{quiet:{on:true,start:'17:00',end:'06:00'}}}),'quiet','quiet hours stop the push, and the app decides about Today');
});
test('three things at once are one push, at the chosen time, once',async()=>{
  const s=await setup();await s.send({kcal:2100,protein:100,...OPEN},at('17:50'));const m=await s.evening();assert.equal(m.length,1);assert.equal(m[0].title,'Today’s calories are used');assert.match(m[0].body,/2,100 of 2,050.*65 g short.*workout is still open/);assert.equal(m[0].url,'./#remind=food');
  assert.equal((await s.send({kcal:2300,protein:100,...OPEN},at('19:20'))).j.said,'sent','so Today does not repeat it');await s.w.cron(at('19:30'));assert.deepEqual(await s.got(),[],'no second alert when the numbers change');
});
test('the time and the time zone are the person’s own, also across a clock change',async()=>{
  let s=await setup();await s.send(OPEN,at('07:00'),s.a,{time:'08:30'});await s.w.cron(at('08:15'));assert.deepEqual(await s.got(),[]);await s.w.cron(at('08:30'));assert.deepEqual((await s.got()).map(m=>m.url),['./#remind=workout']);
  s=await setup();await s.send(OPEN,at('17:00'),s.a,{tz:'America/Los_Angeles'});await s.w.cron(at('18:00'));assert.deepEqual(await s.got(),[]);await s.w.cron(at('18:00','-08:00'));assert.equal((await s.got()).length,1);
  s=await setup();const day={...OPEN,date:'2027-03-14'};await s.send(day,'2027-03-14T12:00:00-05:00');await s.w.cron('2027-03-14T17:00:00-05:00');assert.deepEqual(await s.got(),[]);await s.w.cron('2027-03-14T18:00:00-05:00');assert.equal((await s.got()).length,1);
});
test('old, missing or unknown numbers are never a warning',async()=>{
  let s=await setup();assert.deepEqual(await s.evening(),[],'nothing was ever sent');await s.send({...OPEN,date:'2026-12-23'},'2026-12-23T20:00:00-06:00');assert.deepEqual(await s.evening(),[],'yesterday');
  s=await setup();assert.equal((await s.send({date:'soon'},at('12:00'))).s,400);await s.send({kcal:null,protein:null,foods:null,train:false},at('12:00'));assert.deepEqual(await s.evening(),[]);
  s=await setup();assert.equal((await s.send(OPEN,at('18:20'))).j.said,'quiet','the app is open, so Today says it');await s.w.cron(at('18:30'));assert.deepEqual(await s.got(),[]);
});
test('the alert goes to the phone used last, and an older message cannot push aside newer numbers',async()=>{
  const s=await setup();await s.send(OPEN,at('12:00'),s.a);await s.send(OPEN,at('15:00'),s.b);const late=await s.send({kcal:100,protein:0},at('15:01'),s.a,{at:Date.parse(at('11:00'))});assert.equal(late.j.kept,'newer');
  const m=await s.evening();assert.deepEqual(m.map(x=>[x.to,x.title]),[['b','Today’s workout is still open']]);
  await s.send(OPEN,'2026-12-25T12:00:00-06:00',null);assert.equal((await s.send({...OPEN,date:'2026-12-25'},'2026-12-25T12:30:00-06:00',null)).j.push,false,'the app knows to show it itself');await s.w.cron('2026-12-25T18:00:00-06:00');assert.deepEqual(await s.got(),[]);
});
test('a day off, a pause over a range, quiet hours and the switches keep it silent',async()=>{
  for(const [name,o,x] of [['one day',{},{offFrom:D,offTo:D}],['a trip',{},{offFrom:'2026-12-20',offTo:'2027-01-02'}],['quiet hours',{settings:{quiet:{on:true,start:'17:00',end:'06:00'}}},{}],['rule off',{},{rules:{...ALL,session:false}}]]){const s=await setup(o);assert.equal((await s.send(OPEN,at('12:00'),s.a,x)).s,200);assert.deepEqual(await s.evening(),[],name)}
  for(const f of [{smartDrift:false},{pauseEnhancements:true},{workerControls:false},{reminders:false}]){const s=await setup();await s.send(OPEN,at('12:00'));await s.flags(f);assert.deepEqual(await s.evening(),[],JSON.stringify(f))}
  const s=await setup({flags:{smartDrift:false}});assert.equal((await s.send(OPEN,at('12:00'))).s,403);assert.equal([...s.w.env.PUSH.m.keys()].some(k=>k.startsWith('drift:')),false);
  const t=await setup();await t.send(OPEN,at('12:00'));await as(at('13:00'),()=>t.w.call('/drift',{token:'cli',on:false}));assert.equal([...t.w.env.PUSH.m.keys()].some(k=>k.startsWith('drift:')),false,'turning it off deletes the numbers');
  const paused=await setup();await paused.send(OPEN,at('12:00'),paused.a,{offFrom:'2026-12-20',offTo:'2026-12-23'});assert.equal((await paused.evening()).length,1,'back after the pause');
});
test('a failed push is tried again within the hour, never after one that worked',async()=>{
  const s=await setup();await s.send(OPEN,at('12:00'));s.w.push.push(503);await s.w.cron(at('18:00'));s.w.sent.length=0;await s.w.cron(at('18:15'));assert.equal((await s.got()).length,1);await s.w.cron(at('18:30'));await s.w.cron(at('18:45'));assert.deepEqual(await s.got(),[]);
});
test('a phone that no longer takes alerts: not tried again, and Today says it instead',async()=>{
  const s=await setup();await s.send(OPEN,at('12:00'));s.w.push.push(410);await s.w.cron(at('18:00'));s.w.sent.length=0;await s.w.cron(at('18:15'));await s.w.cron(at('18:30'));assert.deepEqual(await s.got(),[]);assert.equal((await s.send(OPEN,at('18:40'))).j.said,'quiet');
});
test('what is kept is small, belongs to one person and is gone in two days',async()=>{
  const s=await setup();await as(at('12:00'),()=>s.w.call('/drift',{token:'cli',on:true,time:'18:00',tz:'America/Chicago',rules:ALL,at:Date.now(),day:DAY({name:'Greek yogurt',weight:180,sheet:'x'}),sheet:'secret',weight:180,names:['yogurt']}));
  const [key,v]=[...s.w.env.PUSH.m].find(([k])=>k.startsWith('drift:'));assert.ok(v.ttl<=48*3600&&v.ttl>0);assert.ok(!/yogurt|secret|180/.test(v.v),v.v);assert.deepEqual(Object.keys(JSON.parse(v.v)).sort(),['at','day','email','n','off','rules','sub','time','tz']);assert.ok(!key.includes('@'));assert.deepEqual(v.md,{time:'18:00',tz:'America/Chicago'});
  assert.equal((await s.w.call('/drift',{token:'bad',on:true,day:DAY()})).s,401);await s.w.env.PUSH.put('flags:other@example.com',JSON.stringify({nutrition:true,smartDrift:true}));const other=await as(at('12:00'),()=>s.w.call('/drift',{token:'cl2',on:true,day:DAY(OPEN),time:'18:00',tz:'America/Chicago',rules:ALL,at:Date.now(),endpoint:s.a.sub.endpoint}));assert.equal(other.j.push,false,'and is not told that this phone exists');
  assert.deepEqual(await s.evening(),[],'someone else cannot reach this phone');assert.equal((await s.w.call('/leave',{token:'cli',confirm:true})).s,200);assert.equal(s.w.env.PUSH.m.has(key),false,'leaving deletes it');
});
test('the free daily writes are safe: same numbers cost nothing, a day has a limit, and a quiet check reads nothing',async()=>{
  const s=await setup(),put=()=>s.w.env.PUSH.c.put;await s.send({},at('08:00'));const n=put();for(let i=0;i<20;i++)await s.send({},at('08:'+String(10+i)));assert.equal(put(),n);
  let ok=0;for(let i=0;i<120;i++)if((await s.send({kcal:900+i},at('09:'+String(10+Math.floor(i/3)))+'')).s===200)ok++;assert.ok(ok<=80,'accepted '+ok);
  const reads=s.w.env.PUSH.c.get;await s.w.cron(at('10:00'));assert.ok(s.w.env.PUSH.c.get-reads<=10,'only the two phones’ own reminders: '+(s.w.env.PUSH.c.get-reads));
});

test('321 default availability creates no Drift record until explicit opt-in',async()=>{
 const s=await setup();await s.w.env.PUSH.put('flags:client@example.com',JSON.stringify({nutrition:true,workouts:true}));assert.deepEqual(await s.evening(),[]);assert.equal([...s.w.env.PUSH.m.keys()].some(k=>k.startsWith('drift:')),false);
 assert.equal((await s.send(OPEN,at('12:00'))).s,200);assert.equal((await s.evening()).length,1);
});
