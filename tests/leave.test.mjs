import assert from 'node:assert/strict';import {test} from 'node:test';import {world,invite,SUB,SHEET} from './helpers.mjs';
const named=(w,who)=>[...w.env.PUSH.m].filter(([k,v])=>JSON.stringify([k,v.v]).includes(who)).map(([k])=>k).filter(k=>!k.startsWith('tok:'));   // sign-in cache ends by itself in 3 minutes
test('PRIV-02: leaving deletes every record that names the person, and nobody else',async()=>{
  const w=world(),code=await invite(w);await w.call('/me',{token:'cli',invite:code,app:'tracker',sheet:SHEET});await w.call('/me',{token:'cl2',app:'tracker'});
  await w.call('/subscribe',{token:'cli',sub:SUB,settings:{weigh:{on:true,time:'07:00',days:[1]}},tz:'America/Chicago'});await w.call('/log',{token:'cli',kind:'report',note:'Help'});await w.call('/log',{token:'cl2',kind:'activity',msg:'x'});
  assert.ok(named(w,'client@example.com').length>=5);assert.equal((await w.call('/leave',{token:'cli'})).s,400);
  assert.equal((await w.call('/leave',{token:'cli',confirm:true})).s,200);assert.deepEqual(named(w,'client@example.com'),[]);assert.equal([...w.env.PUSH.m.keys()].some(k=>k.startsWith('step:')),false);assert.ok(named(w,'other@example.com').length>=2);
});
test('PRIV-02: a long log is cleared over several calls',async()=>{
  const w=world();await w.call('/me',{token:'cli'});for(let i=0;i<450;i++)await w.env.PUSH.put('log:'+(1e12+i)+':'+i,JSON.stringify({email:i%2?'client@example.com':'other@example.com'}));
  let r,cursor,n=0;do{r=await w.call('/leave',{token:'cli',confirm:true,cursor});cursor=r.j.cursor;n++}while(r.j.more&&n<9);assert.deepEqual(named(w,'client@example.com'),[]);assert.equal(named(w,'other@example.com').length,225);
});
test('PRIV-02: an admin account cannot be deleted by mistake',async()=>{const w=world();assert.equal((await w.call('/leave',{token:'own',confirm:true})).s,403)});
test('UX-03: a person can see their own Sheet link, and only their own',async()=>{
  const w=world();await w.call('/me',{token:'cli',app:'tracker',sheet:SHEET});assert.equal((await w.call('/me',{token:'cli'})).j.sheet,SHEET);assert.equal((await w.call('/me',{token:'cl2'})).j.sheet,'');
});
