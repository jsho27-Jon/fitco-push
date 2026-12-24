import assert from 'node:assert/strict';import {test} from 'node:test';import {unseal,phone,world} from './helpers.mjs';
const un=v=>new Uint8Array(Buffer.from(v,'base64url'));
test('PUSH-01: the phone side of these tests follows the standard (the example in RFC 8291)',async()=>{
  const pub=un('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),x=Buffer.from(pub.slice(1,33)).toString('base64url'),y=Buffer.from(pub.slice(33)).toString('base64url');
  const priv=await crypto.subtle.importKey('jwk',{kty:'EC',crv:'P-256',x,y,d:'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',ext:true},{name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
  const body=un('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  assert.equal(await unseal({priv,pub,auth:un('BTBZMqHH6r4Tts7J_aSIgg')},body),'When I grow up, I want to be a watermelon');
});
test('PUSH-01: a test push carries its text, encrypted for that phone only',async()=>{
  const w=world(),a=await phone('a'),b=await phone('b');await w.call('/subscribe',{token:'cli',sub:a.sub,settings:{},tz:'America/Chicago'}).then(r=>assert.equal(r.s,403,'needs access'));
  await w.env.PUSH.put('flags:client@example.com',JSON.stringify({weight:true}));assert.equal((await w.call('/subscribe',{token:'cli',sub:a.sub,settings:{},tz:'America/Chicago'})).s,200);
  assert.equal((await w.call('/test',{token:'cli',endpoint:a.sub.endpoint,payload:true})).s,200);const p=w.sent[0];assert.equal(p.headers['Content-Encoding'],'aes128gcm');assert.ok(!Buffer.from(p.body).toString('latin1').includes('reminder'));assert.equal((await a.read(p.body)).title,'Test reminder');await assert.rejects(b.read(p.body));
  assert.equal([...w.env.PUSH.m.keys()].some(k=>k.startsWith('next:')),false,'nothing readable is left on the server');
  await w.call('/test',{token:'cli',endpoint:a.sub.endpoint});assert.equal(w.sent[1].body,null,'an older app still gets the empty push');assert.equal([...w.env.PUSH.m.keys()].some(k=>k.startsWith('next:')),true);
});
