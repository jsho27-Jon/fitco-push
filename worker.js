/* FitCo. Worker. Deploy the existing PUSH binding, 15-minute cron and GEMINI_API_KEY.
   The browser keeps the Google pop-up flow. This Worker never writes to Drive or Sheets.
   Requests use a short-lived Google access token. Store no bearer tokens, photos or meal text. */
const ALLOWED_ORIGINS = ['https://jsho27-jon.github.io'];
const CONTACT = 'mailto:jsho27@gmail.com';
const APP_URL = './';
const ADMINS = ['jsho27@gmail.com', 'fitco.jbs@gmail.com'];
const admins = env => (env.ADMIN_EMAILS ? String(env.ADMIN_EMAILS).split(',') : ADMINS).map(x => x.trim().toLowerCase()).filter(Boolean);
const MODULES = ['combined', 'nutrition', 'workouts', 'weight', 'photos'];
const BASE_FLAGS = [...MODULES, 'aiMode', 'photoRead','restTimer','specialization','smartTargets','reminders','swipeDays','workerControls'];
const LOG_TTL = 30 * 86400;
const DAY_TTL = 3 * 86400;
const dayKey = () => new Date().toISOString().slice(0,10);
const cut = (x,n) => String(x == null ? '' : x).slice(0,n);
const validEmail = x => typeof x === 'string' && x.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
const validCode = x => /^[a-zA-Z0-9_-]{6,40}$/.test(x || '');
const uuid = () => crypto.randomUUID().replace(/-/g, '');
const invalid = (error, status=400) => [{error},status];
const tooMany = () => invalid('Request limit reached. Please try again later.',429);
const miss = () => invalid('Not found.',404);
const ok = () => [{ok:true},200];
const getFlags = async (env,email) => (await env.PUSH.get('flags:'+email,'json')) || {};
const can = (env,email,flags,k) => flags[k] === true || (flags[k] == null && admins(env).includes(email));
const enhanced = (flags,k) => flags.pauseEnhancements !== true && flags[k] !== false;
function pushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length>4096) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.hash &&
      u.pathname.length>1 && /^(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/.test(u.hostname);
  } catch { return false; }
}
async function readBody(req,max) {
  if(!req.body || Number(req.headers.get('content-length')) > max) return null;
  const reader=req.body.getReader(), decoder=new TextDecoder();
  let text='', size=0;
  while(true){
    const {done,value}=await reader.read(); if(done) break;
    size += value.byteLength;
    if(size>max){await reader.cancel();return null}
    text+=decoder.decode(value,{stream:true});
  }
  try {const b=JSON.parse(text+decoder.decode());return b && typeof b==='object' && !Array.isArray(b) ? b : null} catch{return null}
}
export default {
  async fetch(req,env) {
    const url=new URL(req.url), path=url.pathname, origin=req.headers.get('Origin')||'';
    const cors={'Access-Control-Allow-Origin':ALLOWED_ORIGINS.includes(origin)?origin:ALLOWED_ORIGINS[0],'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type','Vary':'Origin'};
    const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{...cors,'Content-Type':'application/json','Cache-Control':'no-store'}});
    if(origin && !ALLOWED_ORIGINS.includes(origin))return json(...invalid('Origin not allowed.',403));
    if(req.method==='OPTIONS')return new Response(null,{headers:cors});
    if(!env.PUSH)return json(...invalid('Worker storage is unavailable.',503));
    try{
      if(path==='/')return new Response('ok',{headers:cors});
      if(req.method==='GET'){
        if(path==='/version')return json({service:'fitco-push',version:'2.0.1',build:1});
        if(path==='/vapid')return json({publicKey:(await vapidKeys(env)).publicKey});
        if(path==='/next'){
          const endpoint=url.searchParams.get('endpoint');
          if(!pushEndpoint(endpoint))return json(...miss());
          const k='sub:'+await hash(endpoint);
          const msg=await env.PUSH.get('next:'+k,'json');
          return json(msg || {title:'The Fit Company',body:'Time for your check-in.',url:APP_URL,tag:'fitco'});
        }
        if(path==='/invite'){
          const c=url.searchParams.get('c'), inv=validCode(c)&&await env.PUSH.get('inv:'+c,'json');
          return inv?json({name:inv.name||''}):json(...invalid('This invite has expired. Ask your coach for a new one.',404));
        }
        return json(...miss());
      }
      if(req.method!=='POST')return json(...miss());
      const b=await readBody(req,path==='/read-photo'?4010000:16384);
      if(!b)return json(...invalid('Invalid or oversized request.'));
      const isAdminPath=path.startsWith('/admin/');
      const who=b.token ? await whoIs(env,b.token,isAdminPath) : null;
      if(path==='/log' && !who && !b.token){
        const ipHash=await hash(dayKey()+':'+(req.headers.get('CF-Connecting-IP')||'unknown'));
        return json(...await addLog(env,b,null,'anon-'+ipHash));
      }
      if(!who)return json(...invalid('Sign in again.',401));
      const email=who.email, admin=admins(env).includes(email);
      if(isAdminPath && !admin)return json(...invalid('Admins only.',403));
      const f=await getFlags(env,email);
      if(path==='/me')return json(...await me(env,b,who,f,admin));
      if(path==='/admin/users')return json(...await adminUsers(env));
      if(path==='/admin/flag')return json(...await adminFlag(env,b));
      if(path==='/admin/logs')return json(...await adminLogs(env,b,f));
      if(path==='/admin/log/resolve' && enhanced(f,'logTools'))return json(...await resolveLog(env,b));
      if(path==='/admin/invite')return json(...await adminInvite(env,b,who,f));
      if(path==='/admin/invite/update' && enhanced(f,'inviteTracking'))return json(...await updateInvite(env,b));
      if(path==='/invite/step')return json(...await markStep(env,who,b.invite,b.step,f));
      if(path==='/log')return json(...await addLog(env,b,who,await hash(email),f));
      if(path==='/unsubscribe')return json(...await pushAction(env,b,path,email,f));
      if(f.workerControls===false)return json(...invalid('Your coach paused photo reading and reminders.',403));
      if(path==='/read-photo'){
        if(!can(env,email,f,'nutrition')||f.photoRead===false||['manual','muse'].includes(f.aiMode))return json(...invalid('Photo reading is unavailable for this account.',403));
        return json(...await readPhoto(env,b,who,f));
      }
      if(['/subscribe','/done','/test','/status'].includes(path))return json(...await pushAction(env,b,path,email,f));
      return json(...miss());
    }catch(e){
      console.error('FitCo request failure',cut(e?.name,50));
      return json(...invalid('This request could not finish. Try again shortly.',503));
    }
  },
  async scheduled(event,env,ctx){
    if(!env.PUSH)return;
    let cursor;
    do{
      const page=await env.PUSH.list({prefix:'sub:',cursor});
      for(const k of page.keys)ctx.waitUntil(checkOne(env,k.name).catch(e=>console.error('Reminder failure',cut(e?.name,50))));
      cursor=page.list_complete?null:page.cursor;
    }while(cursor)
  }
};

/* Separate the settings, completion, notification payload and delivery records.
   This keeps acknowledgements from overwriting newly saved settings or each other. */
async function pushAction(env,b,path,email,f){
  const endpoint=path==='/subscribe'?b.sub?.endpoint:b.endpoint;
  if(!pushEndpoint(endpoint))return invalid('Unsupported notification endpoint.');
  const k='sub:'+await hash(endpoint), rec=await env.PUSH.get(k,'json');
  if(rec?.email && rec.email!==email)return invalid('Subscription belongs to a different account.',403);
  if(path==='/unsubscribe'){
    await Promise.all(['','next:','attempt:','sent:','done:weigh:','done:photo:'].map(p=>env.PUSH.delete(p+k)));
    return ok();
  }
  if(path==='/status'){
    if(!enhanced(f,'ctPush'))return invalid('Delivery status is disabled.',403);
    return [{subscribed:!!rec,sent:await env.PUSH.get('sent:'+k,'json')||rec?.sent||{},lastAttempt:await env.PUSH.get('attempt:'+k,'json')},200]
  }
  const weigh=can(env,email,f,'weight'), photo=can(env,email,f,'photos');
  if(f.reminders===false||!(weigh||photo))return invalid('Reminders are disabled for this account.',403);
  if(path==='/subscribe'){
    const keys=b.sub.keys;
    if(![keys?.p256dh,keys?.auth].every(v=>typeof v==='string'&&/^[\w-]{16,256}={0,2}$/.test(v)))return invalid('Incomplete subscription.');
    if(!b.settings || typeof b.settings!=='object')return invalid('Missing settings.');
    const settings=clean(b.settings);
    settings.weigh.on&&=weigh;settings.photo.on&&=photo;
    const next={sub:{endpoint,keys:{p256dh:keys.p256dh,auth:keys.auth}},email,settings,tz:validTz(b.tz)?b.tz:'America/Chicago',done:{...(rec?.done||{}),...pickDone(b.done)},sent:rec?.sent||{}};
    if(!rec||['email','settings','tz','done','sub'].some(p=>JSON.stringify(rec[p])!==JSON.stringify(next[p])))await env.PUSH.put(k,JSON.stringify({...next,updated:Date.now()}));
    return ok();
  }
  if(!rec)return invalid('Not subscribed.',404);
  if(path==='/done'){
    if(!['weigh','photo'].includes(b.kind)||!validDate(b.date))return invalid('Check the completion date.');
    await env.PUSH.put('done:'+b.kind+':'+k,b.date,{expirationTtl:DAY_TTL});
    return ok();
  }
  if(!await permit(env,'test',await hash(email),20))return tooMany();
  const msg={title:'Test reminder',body:'Phone notifications are working.',url:APP_URL,tag:'fitco-test'};
  const r=await deliver(env,k,rec,msg);
  return r.ok ? ok() : invalid(r.status?'Push service did not accept the reminder ('+r.status+').':'Could not reach the push service. Check the Worker delivery log.',502)
}
async function deliver(env,key,rec,msg){
  await env.PUSH.put('next:'+key,JSON.stringify(msg),{expirationTtl:3900});
  let result;
  try{const r=await sendPush(env,rec.sub);result={at:Date.now(),status:r.status,ok:r.ok}}
  catch(error){
    // Keep diagnostics in Worker logs. Never store endpoints, auth headers, tokens or keys.
    const diagnostic=String(error?.message||'No message')
      .replace(/https?:\/\/\S+|(?:Bearer|vapid)\s+.*|[\w.-]{24,}|[\w.+-]+@[\w.-]+/gi,'[redacted]')
      .replace(/[\r\n]/g,' ').slice(0,160);
    console.error('Reminder delivery failed',String(error?.name||'Error').slice(0,32),diagnostic);
    result={at:Date.now(),status:0,ok:false}
  }
  if([404,410].includes(result.status))await env.PUSH.delete(key);
  await env.PUSH.put('attempt:'+key,JSON.stringify(result),{expirationTtl:LOG_TTL});
  return result;
}
function isQuiet(s,mins){
  if(s.snoozeUntil>Date.now())return true;
  if(!s.quiet?.on)return false;
  const a=hm(s.quiet.start), b=hm(s.quiet.end);
  return a<b ? mins>=a && mins<b : a>b && (mins>=a || mins<b);
}
async function checkOne(env,key){
  const rec=await env.PUSH.get(key,'json');
  if(!rec?.settings||!pushEndpoint(rec.sub?.endpoint))return;
  const f=rec.email ? await getFlags(env,rec.email) : {};
  if(f.workerControls===false||f.reminders===false)return;
  const {date,mins,dow}=localNow(rec.tz), s=rec.settings;
  if(enhanced(f,'smartReminders')&&isQuiet(s,mins))return;
  const [ack,w,p]=await Promise.all([env.PUSH.get('sent:'+key,'json'),env.PUSH.get('done:weigh:'+key),env.PUSH.get('done:photo:'+key)]);
  const sent=ack||rec.sent||{}, done=rec.done||{},due=[];
  const allowed=(k)=>!rec.email||can(env,rec.email,f,k); // Legacy subscriptions link on next account sync.
  const eligible=(k,t,d)=>mins>=hm(t)&&mins<hm(t)+60&&sent[k]!==date&&!(s.skipIfDone&&(d===date||done[k]===date));
  if(allowed('weight')&&s.weigh.on&&s.weigh.days.includes(dow)&&eligible('weigh',s.weigh.time,w))
    due.push(['weigh',{title:'Time to weigh in',body:'Fasted, after the bathroom, before food.',url:APP_URL+'#remind=weigh',tag:'fitco-weigh'}]);
  if(allowed('photos')&&s.photo.on&&isPhotoDay(s.photo,date)&&eligible('photo',s.photo.time,p))
    due.push(['photo',{title:'Progress photos today',body:'Front, side and back. Bathroom mirror, fasted.',url:APP_URL+'#remind=photo',tag:'fitco-photo'}]);
  if(!due.length)return;
  const msg=due.length===1?due[0][1]:{title:'Weigh-in and progress photos',body:'Weigh in fasted, then front, side and back photos.',url:APP_URL+'#remind=weigh',tag:'fitco-both'};
  const r=await deliver(env,key,rec,msg);
  // Retry only inside the original one-hour window at the next 15-minute tick.
  if(r.ok){
    for(const [k] of due)sent[k]=date;
    await env.PUSH.put('sent:'+key,JSON.stringify(sent),{expirationTtl:DAY_TTL});
  }
}
function validDate(v){
  if(typeof v!=='string'||!/^\d{4}-\d\d-\d\d$/.test(v))return false;
  const d=new Date(v+'T00:00:00Z');
  return Number.isFinite(+d)&&d.toISOString().slice(0,10)===v;
}
/* ---- settings ---- */
function clean(x) {
  x = x || {}; const w = x.weigh || {}, p = x.photo || {};
  const t = (v, d) => /^\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v) : d;
  return { weigh: { on: !!w.on, time: t(w.time, '07:00'), days: (Array.isArray(w.days) ? w.days : []).map(Number).filter((n) => n >= 0 && n <= 6) },
    photo: { on: !!p.on, time: t(p.time, '08:00'), anchor: /^\d{4}-\d{2}-\d{2}$/.test(p.anchor || '') ? p.anchor : '', every: Math.max(1, Math.min(60, Number(p.every) || 14)) },
    quiet:{on:!!x.quiet?.on,start:t(x.quiet?.start,"22:00"),end:t(x.quiet?.end,"06:00")},snoozeUntil:Math.min(Date.now()+86400000,+x.snoozeUntil||0),skipIfDone: x.skipIfDone !== false };
}
const pickDone = (d) => { const o = {}; for (const k of ['weigh', 'photo']) if (d && /^\d{4}-\d{2}-\d{2}$/.test(d[k] || '')) o[k] = d[k]; return o; };
const hm = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : 0; };
function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
function localNow(tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: Number(p.hour) * 60 + Number(p.minute), dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
function isPhotoDay(p, date) {
  if (!p.anchor) return false;
  const n = Math.round((Date.UTC(...date.split('-').map((v, i) => i === 1 ? v - 1 : +v)) - Date.UTC(...p.anchor.split('-').map((v, i) => i === 1 ? v - 1 : +v))) / 864e5);
  return ((n % p.every) + p.every) % p.every === 0;
}

/* ---- Web Push with VAPID (no payload, so no message encryption is needed) ---- */
async function sendPush(env, sub) {
  // Workers with our compatibility date reject redirect:error. Never forward credentials.
  const k = await vapidKeys(env), aud = new URL(sub.endpoint).origin;
  const jwt = await signJwt(k, { aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACT });
  return fetch(sub.endpoint, {redirect:"manual", method: 'POST', headers: { Authorization: `vapid t=${jwt}, k=${k.publicKey}`, TTL: '3600', Urgency: 'normal' } });
}
async function vapidKeys(env) {
  const have = await env.PUSH.get('vapid', 'json'); if (have) return have;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey), raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const keys = { privateJwk: priv, publicKey: b64u(raw) };
  await env.PUSH.put('vapid', JSON.stringify(keys));
  return keys;
}
async function signJwt(k, claims) {
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const data = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc(claims);
  const key = await crypto.subtle.importKey('jwk', k.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(data)));
  return data + '.' + b64u(sig);
}
function b64u(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
async function hash(s) { const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))); return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40); }
async function getRec(env, endpoint) { return endpoint ? env.PUSH.get('sub:' + await hash(endpoint), 'json') : null; }

/* ---- Photo reading with Google Gemini (1.5.4) ----
   Secret GEMINI_API_KEY (Cloudflare → this Worker → Settings → Variables and Secrets → Add → Secret).
   Optional plain variable GEMINI_MODEL to pick a model; Google retires model names often, so we fall back. */
const MODELS = ['gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.6-flash'];
const DAILY_LIMIT = 300;   // photo reads per day for everyone together (cost guard); raise if clients need more
const NUM = { type: 'NUMBER', nullable: true };
const SCHEMAS = {
  label: { type: 'OBJECT', properties: { readable: { type: 'BOOLEAN' }, name: { type: 'STRING' }, brand: { type: 'STRING' }, servingLabel: { type: 'STRING' }, servingMl:NUM, servingGrams: NUM,
    kcal: NUM, protein: NUM, carbs: NUM, fat: NUM, fiber: NUM, notes: { type: 'STRING' } }, required: ['readable'] },
  meal: { type: 'OBJECT', properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, grams: NUM, protein: NUM, carbs: NUM, fat: NUM, fiber: NUM }, required: ['name'] } },
    confidence: { type: 'STRING', enum: ['low', 'medium', 'high'] }, notes: { type: 'STRING' } }, required: ['items'] }
};
const PROMPTS = {
  label: `This is a photo of a food package's Nutrition Facts panel. Read it exactly as printed.
Return values PER ONE SERVING as printed on the label (not per container, not per 100 g):
- servingLabel: the serving size words, e.g. "2/3 cup" or "1 bar".
- servingGrams: the serving weight in grams if printed (e.g. "2/3 cup (55g)" → 55). If only mL is printed, leave servingGrams null and put the mL number in servingMl. If no weight is printed, null.
- kcal: Calories. protein, carbs (Total Carbohydrate), fat (Total Fat), fiber (Dietary Fiber), all in grams.
- name and brand only if visible on the photo; otherwise empty strings.
Never guess a number you can't read: use null. Set readable=false if the panel isn't legible.`,
  meal: `Estimate the food in this meal photo for a calorie and macro tracker.
List each distinct food as an item with a short plain name, its estimated cooked/served weight in grams, and the protein, carbs, fat and fiber grams for that weight.
Use typical USDA values. Judge portion sizes from the plate, utensils and hands. Include visible sauces, oils and drinks as their own items.
confidence: low, medium or high for the overall estimate. notes: one short sentence on anything uncertain (hidden oil, unclear portions).`
};
/* Independent short-lived usage tickets avoid dropping increments on a hot daily KV key.
   KV is eventually consistent. These are best-effort usage guards, not an atomic billing cap. */
async function countKeys(env,prefix,limit){
  let n=0,cursor;
  do{
    const page=await env.PUSH.list({prefix,cursor,limit:Math.max(1,Math.min(limit-n,1000))});
    n+=page.keys.length;
    cursor=page.list_complete?null:page.cursor;
  }while(cursor && n<limit);
  return n;
}
async function permit(env,kind,who,limit){
  const prefix='usage:'+kind+':'+dayKey()+':'+who+':';
  if(await countKeys(env,prefix,limit)>=limit)return false;
  await env.PUSH.put(prefix+uuid(),'1',{expirationTtl:DAY_TTL}); return true;
}
const modelState = new Map();
function modelResult(model,status,started){
  const old=modelState.get(model), ms=Date.now()-started;
  const bad=status!==200?(old?.bad||0)+1:0;
  const delay=status===404?3600000:bad?Math.min(300000,30000*2**Math.min(bad-1,4)):0;
  modelState.set(model,{ms,bad,status,until:Date.now()+delay});
}
function goodResult(kind,o){
  if(!o || typeof o!=='object')return false;
  const valid=it=>it && ['kcal','protein','carbs','fat','fiber','servingGrams','servingMl','grams'].every(k=>it[k]==null || (Number.isFinite(it[k])&&it[k]>=0));
  if(kind==='label')return typeof o.readable==='boolean' && valid(o);
  return Array.isArray(o.items) && o.items.length>0 && o.items.length<=50 && o.items.every(it=>valid(it)&&typeof it.name==='string');
}
async function readPhoto(env,b,who,f){
  if(!env.GEMINI_API_KEY)return invalid('Photo reading has not been configured.',501);
  const kind=b.kind==='meal'?'meal':b.kind==='label'?'label':null;
  const m=typeof b.image==='string' && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(b.image);
  if(!kind||!m||m[2].length%4===1)return invalid('Send a JPEG, PNG or WebP image and a valid photo type.');
  if(m[2].length>4000000)return invalid('That photo is too large.',413);
  const day=dayKey(), prefix='successful:'+day+':', uid=await hash(who.email);
  const used=(Number(await env.PUSH.get('ai:'+day))||0)+await countKeys(env,prefix,DAILY_LIMIT);
  if(used>=DAILY_LIMIT)return invalid('Daily photo-reading limit reached. Try again tomorrow.',429);
  if(!await permit(env,'photos',uid,admins(env).includes(who.email)?350:100))return tooMany();
  const hint=cut(b.hint,120), body=JSON.stringify({
    contents:[{role:'user',parts:[{text:PROMPTS[kind]+(hint?'\nFood description: '+hint:'')},{inline_data:{mime_type:m[1],data:m[2]}}]}],
    generationConfig:{responseMimeType:'application/json',responseSchema:SCHEMAS[kind]}
  });
  const all=[...new Set([env.GEMINI_MODEL,...MODELS].filter(Boolean))], routed=enhanced(f,'aiRouting');
  const tried=[],timing=[],t0=Date.now(),budget=80000;
  let models=all;
  if(routed){
    const score=k=>{const r=modelState.get(k);return r?.bad?60000+r.bad:(r?.ms??12000)};
    models=all.filter(k=>(modelState.get(k)?.until||0)<=t0).sort((a,b)=>score(a)-score(b));
  }
  // One user action, one model attempt. Only skip a missing model (404).
  // Back off transient failures across requests in this isolate, never repeat a paid read.
  for(const model of models){
      const started=Date.now(), left=t0+budget-started;
      if(left<=0)break;
      const ac=new AbortController(), timer=setTimeout(()=>ac.abort(),Math.min(25000,left));
      let r,j,status;
      try{
        r=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',
          {method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':env.GEMINI_API_KEY},body,signal:ac.signal,redirect:'manual'});
        status=r.status;
        if(r.ok)j=await r.json();
        else if(r.body)await r.body.cancel();
      }catch{
        status=ac.signal.aborted?'too slow':r?.ok?'unreadable':'unreachable';
      }finally{clearTimeout(timer)}
      let out;
      if(status===200){
        try{out=JSON.parse(j.candidates[0].content.parts.map(p=>p.text||'').join(''))}catch{}
        if(!goodResult(kind,out))status='unreadable';
      }
      if(routed)modelResult(model,status,started);
      timing.push({model,status,ms:Date.now()-started});
      if(status===200){
        await env.PUSH.put(prefix+uuid(),'1',{expirationTtl:DAY_TTL});
        return [{...out,model,tried,...(routed?{timing}:{})},200];
      }
      tried.push(model+' '+(status===404?'not found':status));
      if(status===404)continue;
      if(typeof status==='number' && ![404,429,500,502,503,504].includes(status))return [{error:'Photo reader returned '+status+'. Check the photo or try manual entry.',tried},502];
      break;
  }
  return [{error:"Photo reading is temporarily unavailable. Retry later or enter the values manually.",busy:true,tried,...(routed?{timing}:{})},503];
}
async function whoIs(env, token, privileged=false) {
  if (!token || typeof token !== 'string' || token.length > 4096) return null;
  const tk = 'tok:' + await hash(token), have = await env.PUSH.get(tk, 'json'); if (!privileged&&have) return have;
  const r = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)', { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({})), u = j.user || {};
  if (!u.emailAddress) return null;
  const who = { email: String(u.emailAddress).toLowerCase(), name: String(u.displayName || '').slice(0, 80) };
  if(!privileged)await env.PUSH.put(tk, JSON.stringify(who), { expirationTtl: 180 });
  return who;
}
async function adminUsers(env) {

  const users = []; let cursor;
  do {
    const page = await env.PUSH.list({ prefix: 'user:', cursor });
    for (const k of page.keys) { const u = await env.PUSH.get(k.name, 'json'); if (u) users.push({ ...u, flags: (await env.PUSH.get('flags:' + u.email, 'json')) || {}, admin: admins(env).includes(u.email) }); }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  users.sort((a, b2) => (b2.last || 0) - (a.last || 0));
  return [{ users }, 200];
}
async function adminFlag(env, b) {

  const email = String(b.email || '').toLowerCase(), key = String(b.key || '');
  if (!/^[^@\s]+@[^@\s]+$/.test(email) || !/^[a-zA-Z0-9_-]{1,40}$/.test(key)) return [{ error: 'bad request' }, 400];
  const fk = 'flags:' + email, f = (await env.PUSH.get(fk, 'json')) || {};
  if(key==='resetEnhancements'){for(const k of Object.keys(f))if(!BASE_FLAGS.includes(k))delete f[k]}
  else if (key === 'aiMode') { if (['gemini', 'manual', 'muse', 'both'].includes(b.value)) f.aiMode = b.value; else delete f.aiMode; }
  else if (b.on === null || b.on === undefined) delete f[key]; else f[key] = !!b.on;
  await env.PUSH.put(fk, JSON.stringify(f));
  return [{ ok: true, flags: f }, 200];
}
async function me(env,b,who,flags,admin){
  const email=who.email, code=b.invite, key='user:'+email;
  const old=await env.PUSH.get(key,'json')||{email,first:Date.now(),apps:{}};
  const user={...old,name:who.name||old.name||'',last:Date.now(),apps:{...old.apps}};
  if(code){
    const inv=validCode(code)&&await env.PUSH.get('inv:'+code,'json');
    if(!inv)return invalid('Invite expired. Ask for another link.',404);
    if(!inv.email||email!==inv.email.toLowerCase())return invalid('Use the Gmail address on the invitation.',403);
    user.invite=code;
    await markStep(env,who,code,'verified',flags);
  }
  if(['tracker','fitness'].includes(b.app))user.apps[b.app]=user.last;
  if(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(b.sheet))user.sheet=cut(b.sheet,220);
  if(old.invite!==user.invite||old.sheet!==user.sheet||!old.apps?.[b.app]||user.last-old.last>60000)await env.PUSH.put(key,JSON.stringify(user));
  const inv=user.invite?await env.PUSH.get('inv:'+user.invite,'json'):null;
  return [{...who,admin,flags,profile:inv?.email===email&&flags.clientProfiles!==false?inv.profile:null},200]
}
async function adminInvite(env,b,who,f){
  const name=cut(b.name,40).trim(),email=cut(b.email,254).trim().toLowerCase();
  if(!name||!validEmail(email))return invalid('Enter a name and Gmail address.');
  if(admins(env).includes(email))return invalid('Admins already have access.');
  const code=uuid(), t=Date.now(), profile={};
  if(f.clientProfiles!==false)for(const k of ['kcal','protein','fat','program','phase','training_days','maintenance_days']){
    if(b.profile?.[k])profile[k]=cut(b.profile[k],120);
  }
  const flags=await getFlags(env,email);
  for(const k of MODULES)if(typeof b.flags?.[k]==='boolean')flags[k]=b.flags[k];
  await env.PUSH.put('flags:'+email,JSON.stringify(flags));
  await env.PUSH.put('inv:'+code,JSON.stringify({name,email,t,by:who.email,profile,steps:{},testReady:!!b.testReady}),{expirationTtl:LOG_TTL});
  return [{code},200];
}
async function markStep(env,who,code,step,f){
  if(!validCode(code)||!['verified','tracker','fitness','shared','sync','installed','setup'].includes(step))return invalid('Invalid step.');
  const inv=await env.PUSH.get('inv:'+code,'json');
  if(!inv||inv.email!==who.email)return invalid('Invite mismatch.',403);
  if(f.inviteTracking!==false)await env.PUSH.put('step:'+code+':'+step,String(Date.now()),{expirationTtl:LOG_TTL});
  return ok()
}
async function updateInvite(env,b){
  if(!validCode(b.code)||!await env.PUSH.get('inv:'+b.code))return miss();
  await env.PUSH.put('step:'+b.code+':testReady',String(Date.now()),{expirationTtl:LOG_TTL});return ok()
}
const scrub=(s,n)=>cut(s,n).replace(/https?:\/\/[^\s]+|(?:Bearer\s+|ya29\.)[^\s]+|data:image[^\s]+/gi,'[removed]');
async function addLog(env,b,who,id,f={}){
  if(!['activity','report','error'].includes(b.kind))return invalid('Invalid log.');
  if(!who&&b.kind==='activity')return ok();
  if(!await permit(env,'logs',id,who?300:20))return tooMany();
  const prefix='log:'+dayKey()+':';
  if(await countKeys(env,'usage:logs:'+dayKey()+':',2001)>2000)return tooMany();
  const t=Date.now(),entry={t,kind:b.kind,email:who?.email||'signed out',app:cut(b.app,20),version:cut(b.version,16),msg:scrub(b.msg,250),detail:scrub(b.detail,1000),note:scrub(b.note,1000),ua:cut(b.ua,120),duration:Math.min(+b.duration||0,300000)};
  await env.PUSH.put('log:'+(9e15-t)+':'+uuid(),JSON.stringify(entry),{expirationTtl:LOG_TTL});return ok()
}
async function adminLogs(env,b,f){
  const advanced=f.logTools!==false;
  const page=await env.PUSH.list({prefix:'log:',limit:20,cursor:advanced&&b.cursor||undefined});
  const q=advanced?cut(b.query,80).toLowerCase():'';
  const logs=(await Promise.all(page.keys.map(async k=>{
    const x=await env.PUSH.get(k.name,'json');
    if(!x||b.kind&&b.kind!==x.kind||!JSON.stringify(x).toLowerCase().includes(q))return null;
    return {...x,id:k.name,resolved:!!await env.PUSH.get('resolved:'+k.name)}
  }))).filter(Boolean);
  const invites=[];
  if(!b.cursor){
    const p=await env.PUSH.list({prefix:'inv:',limit:25});
    for(const k of p.keys){
      const code=k.name.slice(4),inv=await env.PUSH.get(k.name,'json');if(!inv)continue;
      const steps=(await env.PUSH.list({prefix:'step:'+code+':'})).keys.map(k=>k.name.split(':').pop());
      invites.push({...inv,code,steps})
    }
  }
  return [{logs,invites,cursor:page.list_complete?null:page.cursor},200]
}
async function resolveLog(env,b){
  if(!/^log:[0-9]+:[\w-]+$/.test(b.id))return miss();
  await env.PUSH.put('resolved:'+b.id,'1',{expirationTtl:LOG_TTL});return ok()
}
