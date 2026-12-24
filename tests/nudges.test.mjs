/* Coaches Nudge (REQ-20261221-S90W). Each nudge is its own push, on time, once. */
import assert from 'node:assert/strict';import {test} from 'node:test';import {world,phone,as} from './helpers.mjs';
const N=(id,o)=>({id:'nudge'+id,name:'Nudge '+id,text:'Text '+id,time:'21:00',on:true,...o}),EVERY=[0,1,2,3,4,5,6];
const setup=async(nudges,{flags={},settings={},tz='America/Chicago',at='2026-12-20T12:00:00-06:00'}={})=>{const w=world(),p=await phone();await w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true,coachNudge:true,...flags}));
  const save=(list,at,tz2=tz)=>as(at,()=>w.call('/subscribe',{token:'cli',sub:p.sub,settings:{...settings,nudges:list},tz:tz2}));const r=await save(nudges,at);assert.equal(r.s,200,JSON.stringify(r.j));assert.ok(r.j.can.includes('nudges'));
  return {w,p,save,got:async()=>Promise.all(w.sent.splice(0).filter(x=>x.body).map(x=>p.read(x.body)))}};
const names=l=>l.map(x=>x.title).sort();
test('two nudges at the same minute, next to a third: each arrives with its own text',async()=>{
  const {w,got}=await setup([N(1,{date:'2026-12-24',name:'Weigh In Tomorrow',text:'Get the scale out.'}),N(2,{date:'2026-12-24'}),N(3,{days:[4]}),N(4,{days:[5]})]);
  await w.cron('2026-12-24T20:45:00-06:00');assert.deepEqual(await got(),[]);await w.cron('2026-12-24T21:00:00-06:00');const m=await got();assert.deepEqual(names(m),['Nudge 2','Nudge 3','Weigh In Tomorrow']);
  assert.deepEqual(m.find(x=>x.title==='Weigh In Tomorrow').body,'Get the scale out.');assert.equal(new Set(m.map(x=>x.tag)).size,3,'none replaces another on the phone');
  for(const t of ['21:15','21:30','21:45','22:00'])await w.cron('2026-12-24T'+t+':00-06:00');assert.deepEqual(await got(),[],'once');
});
test('a one-time nudge ends, a weekly one comes back, a paused or changed one follows the change',async()=>{
  const {w,got,save}=await setup([N(1,{date:'2026-12-24'}),N(2,{days:[4]}),N(3,{days:[4],on:false})]);await w.cron('2026-12-24T21:00:00-06:00');assert.deepEqual(names(await got()),['Nudge 1','Nudge 2']);
  await w.cron('2026-12-31T21:00:00-06:00');assert.deepEqual(names(await got()),['Nudge 2']);
  await save([N(2,{days:[4],time:'06:30',text:'Earlier'}),N(3,{days:[4]})],'2027-01-01T10:00:00-06:00');await w.cron('2027-01-07T06:30:00-06:00');assert.deepEqual((await got()).map(x=>x.body),['Earlier']);await w.cron('2027-01-07T21:00:00-06:00');assert.deepEqual(names(await got()),['Nudge 3']);
});
test('a push that fails is tried again, and only that one',async()=>{
  const {w,got}=await setup([N(1,{days:EVERY}),N(2,{days:EVERY})]);w.push.push(503);await w.cron('2026-12-24T21:00:00-06:00');assert.equal(w.sent.filter(x=>x.status===503).length,1);w.sent.length=0;
  await w.cron('2026-12-24T21:15:00-06:00');const again=await got();assert.equal(again.length,1);await w.cron('2026-12-24T21:30:00-06:00');assert.deepEqual(await got(),[]);
});
test('midnight, clock changes and travel never send one twice or on the wrong day',async()=>{
  let {w,got}=await setup([N(1,{date:'2026-12-24',time:'23:50'}),N(2,{days:[5],time:'23:55'})]);await w.cron('2026-12-24T23:45:00-06:00');assert.deepEqual(await got(),[]);await w.cron('2026-12-25T00:00:00-06:00');assert.deepEqual(names(await got()),['Nudge 1'],'just before midnight still comes');await w.cron('2026-12-25T00:15:00-06:00');assert.deepEqual(await got(),[]);
  await w.cron('2026-12-26T00:00:00-06:00');assert.deepEqual(names(await got()),['Nudge 2'],'Friday’s nudge, a few minutes into Saturday');
  ({w,got}=await setup([N(1,{days:EVERY,time:'01:30'}),N(2,{days:EVERY,time:'02:30'})],{at:'2026-10-30T12:00:00-05:00'}));          // clocks go back on November 1, so 1:30 happens twice
  for(const t of ['01:30:00-05:00','01:45:00-05:00','01:00:00-06:00','01:30:00-06:00','01:45:00-06:00'])await w.cron('2026-11-01T'+t);assert.deepEqual(names(await got()),['Nudge 1']);
  await w.cron('2027-03-14T03:00:00-05:00');assert.ok(names(await got()).includes('Nudge 2'),'2:30 does not exist that night, so it comes at 3:00');
  let save;({w,got,save}=await setup([N(1,{date:'2026-12-24'})]));await w.cron('2026-12-24T21:00:00-06:00');assert.equal((await got()).length,1);await save([N(1,{date:'2026-12-24'})],'2026-12-24T21:20:00-06:00','America/Los_Angeles');await w.cron('2026-12-24T21:00:00-08:00');assert.deepEqual(await got(),[],'flying west does not repeat it');
});
test('the switch, the pause, quiet hours and snooze all stop it, and an older app keeps the list',async()=>{
  for(const flags of [{coachNudge:false},{pauseEnhancements:true},{workerControls:false},{reminders:false}]){const w=world(),p=await phone();await w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true,coachNudge:true}));await w.call('/subscribe',{token:'cli',sub:p.sub,settings:{nudges:[N(1,{days:EVERY})]},tz:'America/Chicago'});
    const f={weight:true,coachNudge:true,...flags};if(f.coachNudge===null)delete f.coachNudge;await w.env.PUSH.put('flags:client@example.com',JSON.stringify(f));await w.cron('2026-12-24T21:00:00-06:00');assert.equal(w.sent.length,0,JSON.stringify(flags))}
  const quiet=await setup([N(1,{days:EVERY})],{settings:{quiet:{on:true,start:'20:00',end:'06:00'}}});await quiet.w.cron('2026-12-24T21:00:00-06:00');assert.deepEqual(await quiet.got(),[]);
  const {w,got,p}=await setup([N(1,{days:EVERY})]);await w.call('/subscribe',{token:'cli',sub:p.sub,settings:{weigh:{on:true,time:'07:00',days:[1]}},tz:'America/Chicago'});await w.cron('2026-12-24T21:00:00-06:00');assert.deepEqual(names(await got()),['Nudge 1'],'an older app does not wipe the list');
  await w.call('/subscribe',{token:'cli',sub:p.sub,settings:{nudges:[]},tz:'America/Chicago'});await w.cron('2026-12-25T21:00:00-06:00');assert.deepEqual(await got(),[],'an empty list does');
});
test('what is not a proper nudge is dropped, and there is a limit',async()=>{
  const {w}=await setup([N(1,{time:'9:00 PM'}),N(2,{date:'2026-02-31'}),N(3,{days:[9]}),N(4,{days:[1],name:'  '}),{id:'<x>',name:'x',time:'09:00',days:[1]},N(5,{days:[1],name:'n'.repeat(99),text:'t'.repeat(999)}),N(5,{days:[2]}),null,...Array.from({length:30},(_,i)=>N(100+i,{days:[1]}))]);
  const rec=JSON.parse([...w.env.PUSH.m].find(([k])=>k.startsWith('sub:'))[1].v),list=rec.settings.nudges;assert.equal(list.length,20);assert.deepEqual([list[0].id,list[0].name.length,list[0].text.length,list[0].days],['nudge5',40,140,[1]]);
});
test('nobody can read, change or trigger another person’s nudges',async()=>{
  const {w,p,got}=await setup([N(1,{days:EVERY,text:'Private words'})]);await w.env.PUSH.put('flags:other@example.com',JSON.stringify({weight:true,coachNudge:true}));
  for(const [path,body] of [['/subscribe',{sub:p.sub,settings:{nudges:[]}}],['/unsubscribe',{endpoint:p.sub.endpoint}],['/status',{endpoint:p.sub.endpoint}],['/test',{endpoint:p.sub.endpoint}]])assert.equal((await w.call(path,{token:'cl2',...body})).s,403,path);assert.equal((await w.call('/subscribe',{token:'bad',sub:p.sub,settings:{nudges:[]}})).s,401);
  await w.cron('2026-12-24T21:00:00-06:00');assert.equal((await got())[0].body,'Private words');const kept=[...w.env.PUSH.m].filter(([k,v])=>v.v.includes('Private words')).map(([k])=>k.split(':')[0]);assert.deepEqual(kept,['sub'],'the words are only in the person’s own settings');
});

test('321 default availability creates no nudges; only explicitly configured reminders are sent',async()=>{
  const s=await setup([]);await s.w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true}));await s.w.cron('2026-12-24T21:00:00-06:00');assert.deepEqual(await s.got(),[]);
  const t=await setup([N(1,{days:EVERY})]);await t.w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true}));await t.w.cron('2026-12-24T21:00:00-06:00');assert.deepEqual(names(await t.got()),['Nudge 1']);
});
