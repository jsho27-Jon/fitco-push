/* DS-02: actual Worker route under fake storage/provider. No network. */
import assert from 'node:assert/strict';import {test} from 'node:test';import {world} from './helpers.mjs';
const ON={coachQuestions:true,coachWording:true,nutrition:true};
test('legacy raw requests rejected before identity lookups, Gemini, storage or quota usage',async()=>{
 const w=world();w.env.PUSH.m.set('flags:client@example.com',{v:JSON.stringify(ON)});
 const fetcher=globalThis.fetch,seen=[];globalThis.fetch=async(u,o={})=>{if(String(u).includes('generativelanguage')){seen.push(JSON.parse(o.body));return Response.json({candidates:[{content:{parts:[{text:'{"topic":"weightAverage"}'}]}}]})}return fetcher(u,o)};
 const before={...w.env.PUSH.c},calls=w.calls();
 for(const body of [{token:'cli',q:'I feel feverish today. Should I train?'},{token:'cli',q:'how big were my dinners lately?'},{token:'cli',q:'synthetic personal information',consent:true},{token:'own',q:'test'},{q:'test'},{token:'bad',q:'test'},{token:'cli',topic:'foodAverage'},{token:'cli',q:''}]){
  const r=await w.call('/ask',body);assert.deepEqual(seen,[],'no provider calls');assert.equal(r.s,410);assert.match(r.j.error,/Wording help is paused/);assert.equal(w.calls(),calls);assert.deepEqual(w.env.PUSH.c,before);
 }
});
