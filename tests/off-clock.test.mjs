/* Put in fitco-push/tests/. Fails on 811bfb8, passes with B1-smart-drift-off.diff. Synthetic only. */
import assert from 'node:assert/strict';import {test} from 'node:test';import {world,phone,as} from './helpers.mjs';
const D='2026-12-24',at=t=>D+'T'+t+'-06:00',email='client@example.com';
const day={date:D,phase:'cut',maint:false,kcal:0,kcalGoal:2050,protein:0,proteinGoal:160,foods:0,supper:false,train:true,session:'none'};
test('B1: OFF without a time (the live app) removes totals from a fast phone, and a later ON still works',async()=>{
 for(const [skew,gap] of [[5000,3000],[90000,61000],[300000,120000]]){
  const w=world(),p=await phone('fixture-a'),t=Date.parse(at('12:00:00')),iso=ms=>new Date(ms).toISOString();
  await w.env.PUSH.put('flags:'+email,JSON.stringify({nutrition:true,workouts:true,smartDrift:true}));
  await w.call('/subscribe',{token:'cli',sub:p.sub,settings:{},tz:'America/Chicago'});
  const send=(ms,b)=>as(iso(ms),()=>w.call('/drift',{token:'cli',...b})),on=ms=>send(ms,{on:true,day,time:'18:00',tz:'America/Chicago',at:ms+skew,endpoint:p.sub.endpoint});
  const stored=()=>[...w.env.PUSH.m.keys()].some(k=>k.startsWith('drift:'));
  assert.equal((await on(t)).s,200);assert.equal((await send(t+gap,{on:false})).s,200);
  assert.equal(stored(),false,`totals stayed after off, phone ${skew/1000} s fast`);
  await w.cron(at('18:00:00'));assert.equal(w.sent.length,0);
  assert.equal((await on(t+gap+60000)).s,200,'a real new ON is accepted');assert.equal(stored(),true);
 }
});
