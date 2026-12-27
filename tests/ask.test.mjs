/* DS-02: optional external wording is paused. Real Worker, entirely fake Google/storage. */
import assert from 'node:assert/strict';import fs from 'node:fs';import {test} from 'node:test';import {world} from './helpers.mjs';
const ON={coachQuestions:true,coachWording:true,nutrition:true,workouts:true};
function setup(flags=ON,env={}){
 const w=world();Object.assign(w.env,env);w.env.PUSH.m.set('flags:client@example.com',{v:JSON.stringify(flags)});
 const usual=globalThis.fetch;w.sentToGoogle=[];w.reply=[{readable:true,name:'Synthetic label'}];
 globalThis.fetch=async(u,o={})=>{if(!String(u).includes('generativelanguage'))return usual(u,o);
  w.sentToGoogle.push({body:JSON.parse(o.body)});const r=w.reply.length>1?w.reply.shift():w.reply[0];
  if(typeof r==='number')return new Response('no',{status:r});if(r instanceof Error)throw r;return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(r)}]}}]})};
 w.ask=(q,token='cli')=>w.call('/ask',{token,q});return w;
}
const day=()=>new Date().toISOString().slice(0,10);
const paused=async(w,body)=>{const before={...w.env.PUSH.c},calls=w.calls(),sent=w.sentToGoogle.length,r=await w.call('/ask',body);assert.equal(r.s,410);assert.deepEqual(r.j,{error:'Wording help is paused for privacy. The questions you can tap still work.'});assert.deepEqual(w.env.PUSH.c,before);assert.equal(w.calls(),calls);assert.equal(w.sentToGoogle.length,sent)};
test('benign unknown wording never leaves the server boundary',()=>paused(setup(),{token:'cli',q:'how much have I been eating, last quarter?'}));
test('medical, illness and other unknown text never forwarded',async()=>{const w=setup();for(const q of ['I feel feverish today. Should I train?','my shoulder hurts','synthetic personal information'])await paused(w,{token:'cli',q})});
test('nothing is persisted from a rejected question',async()=>{const w=setup();await paused(w,{token:'cli',q:'synthetic zebra question'});assert.ok([...w.env.PUSH.m].every(([k,v])=>!(k+v.v).includes('zebra')))});
test('legacy flags and purported consent cannot enable paused external wording',async()=>{for(const f of [ON,{},{coachQuestions:true},{coachWording:true},{...ON,pauseEnhancements:true},{...ON,aiMode:'manual'},{...ON,aiMode:'muse'},{...ON,workerControls:false}])await paused(setup(f),{token:'cli',q:'x',consent:true})});
test('admin, other account and strangers rejected before account identification',async()=>{const w=setup();for(const token of ['own','cl2','nobody','cli-evil',''])await paused(w,{token,q:'x'});await paused(w,{q:'x'})});
test('empty, malformed and oversized fields never forwarded or echoed',async()=>{const w=setup();for(const q of ['',null,5,{},'x'.repeat(18000)])await paused(w,{token:'cli',q})});
test('unrecognized extra fields or a topic do not bypass the pause',async()=>{const w=setup();for(const topic of ['foodAverage','constructor','none','__proto__'])await paused(w,{token:'cli',topic,q:'x',consentVersion:999})});
test('repeated requests from signed-in users consume no personal or shared quota',async()=>{const w=setup();for(let i=0;i<105;i++)await paused(w,{token:i%2?'cli':'cl2',q:'x'});assert.equal(w.env.PUSH.m.has('ask:'+day()),false)});
test('existing historic wording quota still counts toward photos; rejected wording does not change it',async()=>{
 const photo={token:'cli',kind:'label',image:'data:image/jpeg;base64,'+'A'.repeat(64)},w=setup();
 const past=JSON.stringify({n:100,who:{}});w.env.PUSH.m.set('ask:'+day(),{v:past});
 await paused(w,{token:'cli',q:'x'});assert.equal(w.env.PUSH.m.get('ask:'+day()).v,past);
 for(let i=0;i<199;i++)w.env.PUSH.m.set('scan:'+day()+':z:'+i,{v:'1'});
 assert.equal((await w.call('/read-photo',photo)).s,200);const r=await w.call('/read-photo',photo);assert.equal(r.s,429);assert.match(r.j.error,/shared/);assert.equal(w.sentToGoogle.length,1);
});
test('photo reading still works normally without wording',async()=>{const w=setup();await paused(w,{token:'cli',q:'x'});const r=await w.call('/read-photo',{token:'cli',kind:'label',image:'data:image/jpeg;base64,'+'A'.repeat(64)});assert.equal(r.s,200);assert.equal(r.j.name,'Synthetic label');assert.equal(w.sentToGoogle.length,1)});
test('without a Gemini key wording remains paused',()=>paused(setup(ON,{GEMINI_API_KEY:''}),{token:'cli',q:'x'}));
test('legacy endpoint rejects before touching body or storage even if no binding',async()=>{
 const W=(await import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync('worker.js','utf8')).toString('base64'))).default;
 let reads=0;const req={url:'https://example.test/ask',method:'POST',headers:new Headers(),get body(){reads++;throw Error('Body must not be accessed')}};
 const r=await W.fetch(req,{},{});assert.equal(r.status,410);assert.equal(reads,0);
});
test('origin policy remains enforced',async()=>{
 const W=(await import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync('worker.js','utf8')).toString('base64'))).default;
 const r=await W.fetch(new Request('https://example.test/ask',{method:'POST',headers:{Origin:'https://untrusted.example.test'},body:'{}'}),{},{});assert.equal(r.status,403);
});
