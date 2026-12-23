import assert from 'node:assert/strict';import {test} from 'node:test';import {world} from './helpers.mjs';
test('SEC-01: a Google sign-in made for another app is refused, for admins above all',async()=>{
  const w=world();assert.equal((await w.call('/me',{token:'cli-evil'})).s,401);assert.equal((await w.call('/admin/users',{token:'own-evil'})).s,401);assert.equal((await w.call('/admin/users',{token:'own'})).s,200);assert.equal((await w.call('/me',{token:'cli'})).s,200);assert.equal((await w.call('/me',{token:'nobody'})).s,401);
});
