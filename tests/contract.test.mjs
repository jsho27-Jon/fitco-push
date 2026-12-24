/* The app and the server together. from-the-app.json is what version 3.1.0 of the app really sent in its own browser test. */
import assert from 'node:assert/strict';import fs from 'node:fs';import {test} from 'node:test';import {world,phone,as} from './helpers.mjs';
test('what the app sends is what the server understands, down to the last word on the phone',async()=>{
  const {subscribe,drift}=JSON.parse(fs.readFileSync('tests/from-the-app.json','utf8')),w=world(),p=await phone('a'),at=t=>drift.day.date+'T'+t+':00-06:00';
  await w.env.PUSH.put('flags:client@example.com',JSON.stringify({nutrition:true,workouts:true,weight:true,photos:true,coachNudge:true,smartDrift:true}));
  const s=await as(at('15:00'),()=>w.call('/subscribe',{...subscribe,token:'cli',sub:p.sub}));assert.equal(s.s,200);assert.deepEqual(s.j.can,['payload','nudges','drift','ask']);
  const d=await as(at('15:01'),()=>w.call('/drift',{...drift,token:'cli',at:Date.parse(at('15:01')),endpoint:p.sub.endpoint}));assert.deepEqual([d.s,d.j],[200,{ok:true,push:true,said:''}]);
  const got={};for(let m=15*60+15;m<=22*60;m+=15){const t=String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');await w.cron(at(t));for(const x of w.sent.splice(0)){const o=await p.read(x.body);assert.equal(o.own,true);(got[t]??=[]).push(o.title+' | '+o.body+' | '+o.url)}}
  assert.deepEqual(got,{'17:30':['Meal prep | Cook chicken. | ./'],'18:00':['Today’s workout is still open | Train now, or tap Skip on Today. It stays next in line. | ./#remind=workout'],'21:00':['Stretch “hips” | Ten minutes. Slowly… | ./','Weigh In Tomorrow | Get the scale out tonight. | ./']});
});
