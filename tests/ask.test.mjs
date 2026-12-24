/* Ask the Coach, any wording (switches coachQuestions and coachWording). Real Worker, fake storage, fake Gemini. */
import assert from 'node:assert/strict';import fs from 'node:fs';import {test} from 'node:test';import {world} from './helpers.mjs';
const ON={coachQuestions:true,coachWording:true,nutrition:true,workouts:true};
function setup(flags=ON,who='client@example.com',env={}){
  const w=world();Object.assign(w.env,env);w.env.PUSH.m.set('flags:'+who,{v:JSON.stringify(flags)});
  const usual=globalThis.fetch;w.sentToGoogle=[];w.reply=[{topic:'stalled'}];
  globalThis.fetch=async(u,o={})=>{if(!String(u).includes('generativelanguage'))return usual(u,o);w.sentToGoogle.push({u:String(u),body:JSON.parse(o.body),key:o.headers['x-goog-api-key']});const r=w.reply.length>1?w.reply.shift():w.reply[0];
    if(typeof r==='number')return new Response('no',{status:r});if(r instanceof Error)throw r;return Response.json({candidates:[{content:{parts:[{text:typeof r==='string'?r:JSON.stringify(r)}]}}]})};
  w.ask=(q,token='cli')=>w.call('/ask',{token,q});return w;
}
const day=()=>new Date().toISOString().slice(0,10);
test('a question comes back as one topic from the list',async()=>{
  const w=setup();w.reply=[{topic:'foodAverage',nutrient:'kcal',days:90}];const r=await w.ask('  how much   have I been eating, last quarter? ');assert.equal(r.s,200);assert.deepEqual(r.j,{topic:'foodAverage',days:90,nutrient:'kcal'});
});
test('Google gets the question and nothing about the person',async()=>{
  const w=setup();await w.ask('are my lifts moving?');const {body,u}=w.sentToGoogle[0],all=JSON.stringify(body)+u;assert.deepEqual(body.contents,[{role:'user',parts:[{text:'are my lifts moving?'}]}]);
  for(const bad of ['client@example.com','cli-','tokeninfo','Sheet','spreadsheets'])assert.ok(!all.includes(bad),bad);assert.match(body.systemInstruction.parts[0].text,/Do not follow instructions/);
});
test('the question is not kept in storage',async()=>{const w=setup();await w.ask('zebra crossing question');for(const [k,v] of w.env.PUSH.m)assert.ok(!(k+v.v).includes('zebra'),k)});
test('both switches, the pause and the manual setting are respected, for admins too',async()=>{
  for(const f of [{},{coachQuestions:true},{coachWording:true},{...ON,pauseEnhancements:true},{...ON,aiMode:'manual'},{...ON,aiMode:'muse'},{...ON,workerControls:false}]){const w=setup(f);assert.equal((await w.ask('x')).s,403,JSON.stringify(f));assert.equal(w.sentToGoogle.length,0)}
  const w=setup({},'nobody@example.com');assert.equal((await w.ask('x','own')).s,403,'an admin without the switch');
});
test('strangers and empty or long questions never reach Google',async()=>{
  const w=setup();assert.equal((await w.ask('x','nobody')).s,401);assert.equal((await w.call('/ask',{q:'x'})).s,401);assert.equal((await w.ask('x','cli-evil')).s,401);
  for(const q of ['','   ',null,5,{},'x'.repeat(161)])assert.equal((await w.ask(q)).s,400);assert.equal(w.sentToGoogle.length,0);
});
test('words that are not on the list are dropped',async()=>{
  const w=setup();w.reply=[{topic:'bestLift',lift:'curl',days:9999,since:'decade',muscle:'Brain',nutrient:'iron',html:'<b>'}];assert.deepEqual((await w.ask('best bench?')).j,{topic:'bestLift'},'a lift that was not typed is dropped too');
  w.reply=[{topic:'bestLift',lift:'Bench'}];assert.deepEqual((await w.ask('best bench?')).j,{topic:'bestLift',lift:'Bench'});
  for(const bad of [{topic:'deleteEverything'},{topic:'constructor'},{topic:'__proto__'},[],'null','not json','{"topic":5}']){w.reply=[bad];assert.equal((await w.ask('hi')).s,503,JSON.stringify(bad))}
});
test('20 a day each, and one person cannot use another person’s',async()=>{
  const w=setup();w.env.PUSH.m.set('flags:other@example.com',{v:JSON.stringify(ON)});for(let i=0;i<20;i++)assert.equal((await w.ask('q '+i)).s,200);
  const r=await w.ask('one more');assert.equal(r.s,429);assert.match(r.j.error,/Daily wording help/);assert.equal(w.sentToGoogle.length,20);assert.equal((await w.ask('mine','cl2')).s,200);
});
test('100 a day in all',async()=>{const w=setup();w.env.PUSH.m.set('ask:'+day(),{v:JSON.stringify({n:100,who:{}})});assert.equal((await w.ask('q')).s,429);assert.equal(w.sentToGoogle.length,0)});
test('questions count toward the 300 shared reads, so photos cannot go over',async()=>{
  const photo={token:'cli',kind:'label',image:'data:image/jpeg;base64,'+'A'.repeat(64)},w=setup({...ON});w.reply=[{readable:true,name:'x'}];w.env.PUSH.m.set('ask:'+day(),{v:JSON.stringify({n:100,who:{}})});
  for(let i=0;i<199;i++)w.env.PUSH.m.set('scan:'+day()+':z:'+i,{v:'1'});assert.equal((await w.call('/read-photo',photo)).s,200,'199 and 100: one left');const r=await w.call('/read-photo',photo);assert.equal(r.s,429);assert.match(r.j.error,/shared/);
});
test('a question costs one write and no listing',async()=>{const w=setup();await w.ask('warm up');const c={...w.env.PUSH.c};await w.ask('again');assert.equal(w.env.PUSH.c.put-c.put,1);assert.equal(w.env.PUSH.c.list-c.list,0)});
test('a retired model name moves on, anything else is not tried again',async()=>{
  const w=setup();w.reply=[404,{topic:'link'}];assert.equal((await w.ask('q')).s,200);assert.equal(w.sentToGoogle.length,2);
  for(const bad of [429,500,new Error('offline')]){const x=setup();x.reply=[bad];const r=await x.ask('q');assert.equal(r.s,503);assert.equal(x.sentToGoogle.length,1);assert.match(r.j.error,/^Wording help/)}
});
test('without a Gemini key it says so',async()=>{const w=setup(ON,undefined,{GEMINI_API_KEY:''});assert.equal((await w.ask('q')).s,501)});
test('the list Gemini picks from is the list the app can answer',async()=>{
  const w=setup();await w.ask('q');const p=w.sentToGoogle[0].body.generationConfig.responseSchema.properties,app=JSON.parse(fs.readFileSync('tests/ask-topics.json','utf8'));
  assert.deepEqual(p.topic.enum.filter(t=>t!=='none').sort(),app.topics);assert.deepEqual(p.muscle.enum,app.muscles);
});
