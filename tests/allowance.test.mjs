import assert from 'node:assert/strict';import {test} from 'node:test';import {world} from './helpers.mjs';
const real=Date.now;
test('SEC-04: an hour with the app open costs fewer than 5 writes',async()=>{
  const w=world();let now=real();Date.now=()=>now;try{for(let i=0;i<13;i++){assert.equal((await w.call('/me',{token:'cli-hour',app:'tracker'})).s,200);now+=5*6e4}}finally{Date.now=real}assert.ok(w.env.PUSH.c.put<5,'writes '+w.env.PUSH.c.put);
});
test('SEC-04: a stranger can use at most 5% of the daily allowance',async()=>{
  const w=world(),day=864e5;Date.now=()=>real()+day;try{let okay=0;for(let ip=0;ip<30;ip++)for(let i=0;i<20;i++)if((await w.call('/log',{kind:'error',msg:'x'},{ip:'9.9.9.'+ip})).s===200)okay++;assert.ok(okay>0&&okay<=24,'accepted '+okay)}finally{Date.now=real}
  assert.ok(w.env.PUSH.c.put<=50,'writes '+w.env.PUSH.c.put);assert.ok(w.env.PUSH.c.list<=50,'lists '+w.env.PUSH.c.list);
});
test('SEC-04: sign-in still works when the daily writes run out',async()=>{const w=world();w.env.PUSH.limit=0;assert.equal((await w.call('/me',{token:'cli-full',app:'tracker'})).s,200)});
