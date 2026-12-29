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
/* What this server can do. The app asks, so a newer app on an older server keeps quiet instead of promising something. */
const CAN = ['payload','nudges','drift'];
const cut = (x,n) => String(x == null ? '' : x).slice(0,n);
const validEmail = x => typeof x === 'string' && x.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
const validCode = x => /^[a-zA-Z0-9_-]{6,40}$/.test(x || '');
const uuid = () => crypto.randomUUID().replace(/-/g, '');
const invalid = (error, status=400) => [{error},status];
const tooMany = () => invalid('Request limit reached. Please try again later.',429);
const miss = () => invalid('Not found.',404);
const ok = () => [{ok:true},200];
// Existing PUSH storage. Serialize operations in one isolate. KV replication is
// asynchronous, so cross-region simultaneous writes are still best effort.
const localLocks=new Map();
async function serial(key,task){
  const previous=localLocks.get(key)||Promise.resolve();
  const tail=previous.catch(()=>{}).then(task);
  localLocks.set(key,tail);
  try{return await tail}finally{if(localLocks.get(key)===tail)localLocks.delete(key)}
}
async function readAccess(env,email){
  const flags=await env.PUSH.get('flags:'+email,'json')||{};
  const rev=flags._revision;
  delete flags._revision;
  return {flags,revision:Number.isSafeInteger(rev)?rev:Object.keys(flags).length?1:0};
}
const getFlags=async(env,email)=>(await readAccess(env,email)).flags;
function changeAccess(env,email,change){
  return serial('flags:'+email,async()=>{
    const current=await readAccess(env,email);
    const next=revise(current,change);
    if(next.conflict)return next;
    // Never re-enable a module from previously revoked, retained totals.
    // Prune before restoring a permission and again after revoking one.
    const changed=['nutrition','workouts'].some(k=>can(env,email,current.flags,k)!==can(env,email,next.flags,k));
    if(changed)await pruneDrift(env,email,current.flags);
    await env.PUSH.put('flags:'+email,JSON.stringify({...next.flags,_revision:next.revision}));
    if(changed)await pruneDrift(env,email,next.flags);
    return next;
  });
}
function scanLimits(env){
  // An omitted variable retains the installed shared ceiling. No paid fallback.
  return new Map(Object.entries({'10/100':[10,100],'30/300':[30,300],'shared':[300,300]})).get(env.SCAN_POLICY??'shared')||[];
}
async function reserveAttempt(env,uid,admin){
  const [limit,shared]=scanLimits(env);
  const personal=env.SCAN_POLICY==null&&!admin?100:limit;
  return serial('scan',async()=>{
    if(!personal||!shared)return {blocked:'config'};
    const day=dayKey(),prefix='scan:'+day+':';
    const [asked,old,historic,total,person]=await Promise.all([
      env.PUSH.get('ask:'+day,'json'), env.PUSH.get('ai:'+day), countKeys(env,'successful:'+day+':',shared),
      countKeys(env,prefix,shared),countKeys(env,prefix+uid+':',personal)
    ]);
    const state={day,total:total+historic+(Number(old)||0)+(asked?.n||0),people:{[uid]:person}};
    const result=attempt(state,uid,day,personal,shared);
    if(result.blocked)return result;
    await env.PUSH.put(prefix+uid+':'+uuid(),'1',{expirationTtl:DAY_TTL});
    return {remaining:result.remaining};
  });
}
function reminderRecord(env,key,req){
  const id='delivery:'+key+':'+req.day;
  return serial(id,async()=>{
    const prev=await env.PUSH.get(id,'json')||{};
    if(req.status==null){
      for(const k of req.kinds){
        const x=prev[k];if(!x)continue;
        const receipt=await env.PUSH.get(id+':result:'+x.claim,'json');
        if(receipt?.[k]?.claim===x.claim)prev[k]=receipt[k];
      }
    }
    const result=reminderStep(prev,req);
    if(req.status==null){
      if(result.accepted.length)await env.PUSH.put(id,JSON.stringify(result.state),{expirationTtl:DAY_TTL});
    }else{
      // Separate receipt avoids writing the claim key twice in a second.
      await env.PUSH.put(id+':result:'+req.claim,JSON.stringify(result.state),{expirationTtl:DAY_TTL});
    }
    return result;
  });
}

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
  async fetch(req,env,ctx) {
    const url=new URL(req.url), path=url.pathname, origin=req.headers.get('Origin')||'';
    const cors={'Access-Control-Allow-Origin':ALLOWED_ORIGINS.includes(origin)?origin:ALLOWED_ORIGINS[0],'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type','Vary':'Origin'};
    const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{...cors,'Content-Type':'application/json','Cache-Control':'no-store'}});
    if(origin && !ALLOWED_ORIGINS.includes(origin))return json(...invalid('Origin not allowed.',403));
    if(req.method==='OPTIONS')return new Response(null,{headers:cors});
    // DS-02: fail closed even for older app revisions or remembered consent.
    // Reject before reading the body, identifying the account or using storage/provider.
    if(req.method==='POST'&&path==='/ask')return json(...invalid('Wording help is paused for privacy. The questions you can tap still work.',410));
    if(!env.PUSH)return json(...invalid('Worker storage is unavailable.',503));
    try{
      if(path==='/')return new Response('ok',{headers:cors});
      if(req.method==='GET'){
        if(path==='/version')return json({service:'fitco-push',version:'3.2.5',build:1,can:CAN});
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
      const b=await readBody(req,path==='/read-photo'?4010000:path==='/subscribe'?32768:16384);
      if(!b)return json(...invalid('Invalid or oversized request.'));
      const isAdminPath=path.startsWith('/admin/');
      const who=b.token ? await whoIs(env,b.token,isAdminPath) : null;
      if(path==='/log' && !who && !b.token){
        const ipHash=await hash(dayKey()+':'+(req.headers.get('CF-Connecting-IP')||'unknown'));
        return json(...await addLog(env,b,null,'anon-'+ipHash,ctx));
      }
      if(!who)return json(...invalid('Sign in again.',401));
      const email=who.email, admin=admins(env).includes(email);
      if(isAdminPath && !admin)return json(...invalid('Admins only.',403));
      // Authenticated opt-out does not depend on the permission record.
      if(path==='/drift'&&b.on===false)return json(...await driftSave(env,b,email,null));
      const f=await getFlags(env,email);
      if(path==='/me')return json(...await me(env,b,who,f,admin));
      if(path==='/admin/access')return json(...await adminAccess(env,b));
      if(path==='/admin/users')return json(...await adminUsers(env));
      if(['/admin/flag','/admin/invite'].includes(path)&&f.accessEdits===false)return json(...invalid('Permission editing is paused for this admin.',403));
      if(path==='/admin/flag')return json(...await adminFlag(env,{...b,editor:email}));
      if(path==='/admin/invites'&&enhanced(f,'invitePages'))return json(await invitationPage(env,b.cursor));
      if(path.startsWith('/admin/support')){
        if(!enhanced(f,'supportInbox'))return json(...invalid('Support inbox is paused.',403));
        if(path==='/admin/support')return json(...await supportPage(env,b,email,f));
        if(path==='/admin/support/status')return json(...await reportStatus(env,b.id,b.status));
        if(path==='/admin/support/alerts'){
          if(!enhanced(f,'supportAlerts'))return json(...invalid('Support alerts are paused.',403));
          if(typeof b.alerts!=='boolean')return json(...invalid('Choose whether to receive alerts.'));
          await env.PUSH.put('support-pref:'+email,JSON.stringify(b.alerts));
          return json(...ok());
        }
        return json(...miss());
      }
      if(path==='/admin/logs')return json(...await adminLogs(env,b,f));
      if(path==='/admin/log/resolve' && enhanced(f,'logTools'))return json(...await resolveLog(env,b));
      if(path==='/admin/invite')return json(...await adminInvite(env,b,who,f));
      if(path==='/admin/invite/update' && enhanced(f,'inviteTracking'))return json(...await updateInvite(env,b));
      if(path==='/invite/step')return json(...await markStep(env,who,b.invite,b.step,f));
      if(path==='/log')return json(...await addLog(env,b,who,await hash(email),ctx));
      if(path==='/unsubscribe')return json(...await pushAction(env,b,path,email,f));
      if(path==='/leave')return json(...await leave(env,b,email,admin));
      if(f.workerControls===false)return json(...invalid('Your coach paused photo reading and reminders.',403));
      if(path==='/read-photo'){
        if(!can(env,email,f,'nutrition')||f.photoRead===false||f.scanBudget===false||['manual','muse'].includes(f.aiMode))return json(...invalid('Photo reading is unavailable for this account.',403));
        return json(...await readPhoto(env,b,who,f));
      }
      if(path==='/drift')return json(...await driftSave(env,b,email,f));
      if(['/subscribe','/done','/test','/status'].includes(path))return json(...await pushAction(env,b,path,email,f));
      return json(...miss());
    }catch(e){
      console.error('FitCo request failure',cut(e?.name,50));
      return json(...invalid('This request could not finish. Try again shortly.',503));
    }
  },
  async scheduled(event,env,ctx){
    if(!env.PUSH)return;
    // One invocation owns its diagnostic/sent snapshots and VAPID signatures.
    // No mutable state is shared across invocations or isolates.
    const tick={at:Date.now(),attempts:new Map(),sent:new Map(),plans:[],dead:new Set(),clocks:new Map(),jwt:new Map(),ordinary:[]};
    const jobs=[];
    try{
      let cursor,scanError=null;
      try{
        do{
          const page=await env.PUSH.list({prefix:'sub:',cursor});
          for(const k of page.keys)jobs.push(checkOne(env,k.name,tick).catch(e=>console.error('Reminder failure',cut(e?.name,50))));
          cursor=page.list_complete?null:page.cursor;
        }while(cursor)
      }catch(e){scanError=e}
      // Normal and Smart Drift work starts first and has independent capacity.
      // Do not wait for an unrelated slow provider response before nudges start.
      // The time and time zone sit next to each name, so a check that is not due costs no read.
      try{for await(const {name,metadata} of listed(env,'drift:'))if(driftDue(metadata))tick.ordinary.push(checkDrift(env,name,tick).catch(e=>console.error('Drift failure',cut(e?.name,50))))}
      catch(e){scanError??=e}
      await Promise.all(jobs);
      await sendNudges(env,tick);
      if(scanError)throw scanError;
    }finally{
      // A failed list/read cannot leave already-started delivery work unobserved.
      await Promise.all(jobs);await Promise.all(tick.ordinary);
      const writes=[];
      for(const [key,state] of tick.sent)if(state.changed)writes.push(env.PUSH.put('sent:'+key,JSON.stringify(state.sent),{expirationTtl:DAY_TTL}));
      for(const [key,result] of tick.attempts)writes.push(env.PUSH.put(key,JSON.stringify(result),{expirationTtl:LOG_TTL}));
      await Promise.all(writes.map(p=>p.catch(e=>console.error('Reminder status write failed',cut(e?.name,50)))));
    }
  }
};

/* Separate the settings, completion, notification payload and delivery records.
   This keeps acknowledgements from overwriting newly saved settings or each other. */
async function pushAction(env,b,path,email,f){
  const endpoint=path==='/subscribe'?b.sub?.endpoint:b.endpoint;
  if(!pushEndpoint(endpoint))return invalid('Unsupported notification endpoint.');
  const k='sub:'+await hash(endpoint);
  if(path==='/subscribe'||path==='/unsubscribe'||path==='/done')return serial(k,()=>pushRecord(env,b,path,email,f,endpoint,k));
  return pushRecord(env,b,path,email,f,endpoint,k);
}
async function pushRecord(env,b,path,email,f,endpoint,k){
  const rec=await env.PUSH.get(k,'json');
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
  const workout=can(env,email,f,'workouts'), phase=can(env,email,f,'nutrition');
  if(f.reminders===false||!(weigh||photo||workout||phase))return invalid('Reminders are disabled for this account.',403);
  if(path==='/subscribe'){
    const keys=b.sub.keys;
    if(![keys?.p256dh,keys?.auth].every(v=>typeof v==='string'&&/^[\w-]{16,256}={0,2}$/.test(v)))return invalid('Incomplete subscription.');
    if(!b.settings || typeof b.settings!=='object')return invalid('Missing settings.');
    // An older open tab does not know the new controls. Preserve this account's choices.
    const old=rec?.email===email?rec.settings:{};
    const explicit=Object.hasOwn(b.settings,'nudges');
    if(explicit&&!Array.isArray(b.settings.nudges))return invalid('Check the reminder list.');
    const zoneOK=typeof b.tz==='string'&&validTz(b.tz);
    // No guessed zone can expire an enabled nudge. An explicit [] still cancels.
    // A legacy client omitting the entire list and zone keeps the known zone.
    const nudgeInput=explicit?b.settings.nudges:old?.nudges;
    const retainedZone=!explicit&&b.tz==null&&typeof rec?.tz==='string'&&validTz(rec.tz)?rec.tz:null;
    if(nudgeInput?.length&&!zoneOK&&!retainedZone)return invalid('Reminder time zone could not be verified.');
    const tz=zoneOK?b.tz:retainedZone||'America/Chicago';
    let expired;
    if(explicit&&nudgeInput.length){
      const at=Date.now(),clock=nudgeClock(tz,at);
      if(!clock)return invalid('Reminder time zone could not be verified.');
      expired=n=>onceExpired(n,clock,at);
    }
    const settings=clean({workout:old?.workout,phase:old?.phase,nudges:old?.nudges,...b.settings},expired);
    settings.weigh.on&&=weigh;settings.photo.on&&=photo;
    settings.workout.on&&=workout;settings.phase.on&&=phase;
    const done={...(rec?.done||{}),...pickDone(b.done)};
    if(!workout){delete done.workoutDays;delete done.workout}
    else if(Array.isArray(b.done?.workoutDays)){
      // A complete snapshot supersedes earlier acknowledgements, including a subsequent undo.
      done.workoutDays=recentWorkouts(b.done.workoutDays);
      delete done.workout;
    }else if(validDate(b.done?.workout))done.workoutDays=recentWorkouts([...(done.workoutDays||[]),b.done.workout]);
    const next={sub:{endpoint,keys:{p256dh:keys.p256dh,auth:keys.auth}},email,settings,tz,done,sent:rec?.sent||{}};
    if(!rec||['email','settings','tz','done','sub'].some(p=>JSON.stringify(rec[p])!==JSON.stringify(next[p])))await env.PUSH.put(k,JSON.stringify({...next,updated:Date.now()}));
    return [{ok:true,can:CAN},200];
  }
  if(!rec)return invalid('Not subscribed.',404);
  if(path==='/done'){
    if(!['weigh','photo','workout'].includes(b.kind)||!validDate(b.date))return invalid('Check the completion date.');
    if(b.kind==='workout'){
      if(!workout)return invalid('Workout reminders are disabled.',403);
      const dates=rec.done?.workoutDays||[];
      if(!dates.includes(b.date)){
        rec.done={...rec.done,workoutDays:recentWorkouts([...dates,b.date])};
        await env.PUSH.put(k,JSON.stringify(rec));
      }
      return ok();
    }
    await env.PUSH.put('done:'+b.kind+':'+k,b.date,{expirationTtl:DAY_TTL});
    return ok();
  }
  if(!await permit(env,'test',await hash(email),20))return tooMany();
  const msg={title:'Test reminder',body:'Phone notifications are working.',url:APP_URL,tag:'fitco-test'};
  const r=await deliver(env,k,rec,msg,b.payload===true);
  return r.ok ? ok() : invalid(r.status?'Push service did not accept the reminder ('+r.status+').':'Could not reach the push service. Check the Worker delivery log.',502)
}
/* sealed: the text travels inside the push, encrypted for this one phone. Used for anything personal, and when two
   reminders are due together, so neither can take the other's place. Otherwise the push is empty and the phone asks /next. */
async function deliver(env,key,rec,msg,sealed=false,{contextual=false,guard,tick}={}){
  // Only contextual reminders need a safe readable fallback for old phones.
  if(!sealed||contextual)await env.PUSH.put('next:'+key,JSON.stringify(contextual?{title:'The Fit Company',body:'Open the app to see your reminder.',url:APP_URL,tag:'fitco'}:msg),{expirationTtl:3900});
  let result;
  try{const r=await sendPush(env,rec.sub,sealed?msg:null,{contextual,guard,tick});result={at:Date.now(),status:r.status,ok:r.ok}}
  catch(error){
    // Keep diagnostics in Worker logs. Never store endpoints, auth headers, tokens or keys.
    const diagnostic=String(error?.message||'No message')
      .replace(/https?:\/\/\S+|(?:Bearer|vapid)\s+.*|[\w.-]{24,}|[\w.+-]+@[\w.-]+/gi,'[redacted]')
      .replace(/[\r\n]/g,' ').slice(0,160);
    console.error('Reminder delivery failed',String(error?.name||'Error').slice(0,32),diagnostic);
    result={at:Date.now(),status:0,ok:false}
  }
  if([404,410].includes(result.status)){if(tick)tick.dead.add(key);await env.PUSH.delete(key)}
  const attempt=(msg.tag==='fitco-support'?'support-attempt:':'attempt:')+key;
  // Diagnostics do not interrupt another notification or its claim/receipt.
  if(tick){if(!tick.attempts.has(attempt)||tick.attempts.get(attempt).at<=result.at)tick.attempts.set(attempt,result)}
  else await env.PUSH.put(attempt,JSON.stringify(result),{expirationTtl:LOG_TTL});
  return result;
}
function isQuiet(s,mins){
  if(s.snoozeUntil>Date.now())return true;
  if(!s.quiet?.on)return false;
  const a=hm(s.quiet.start), b=hm(s.quiet.end);
  return a<b ? mins>=a && mins<b : a>b && (mins>=a || mins<b);
}
async function checkOne(env,key,tick){
  const rec=await env.PUSH.get(key,'json');
  if(!rec?.settings||!pushEndpoint(rec.sub?.endpoint))return;
  const f=rec.email ? await getFlags(env,rec.email) : {};
  if(f.workerControls===false||f.reminders===false)return;
  const {date,mins,dow}=localNow(rec.tz), s=rec.settings;
  if(enhanced(f,'smartReminders')&&isQuiet(s,mins))return;
  const [ack,w,p]=await Promise.all([env.PUSH.get('sent:'+key,'json'),env.PUSH.get('done:weigh:'+key),env.PUSH.get('done:photo:'+key)]);
  const sent=ack||rec.sent||{}, done=rec.done||{},due=[];
  const allowed=(k)=>!rec.email||can(env,rec.email,f,k); // Legacy subscriptions link on next account sync.
  const state={sent,changed:false};
  tick.sent.set(key,state);
  if(rec.email&&enhanced(f,'coachNudge')&&s.nudges?.length){
    if(!tick.clocks.has(rec.tz))tick.clocks.set(rec.tz,nudgeClock(rec.tz,tick.at));
    const clock=tick.clocks.get(rec.tz);
    if(clock){
      const nudges=nudgesDue(s.nudges,clock,tick.at).filter(n=>sent['n:'+n.id]!==n.day);
      if(nudges.length)tick.plans.push({key,rec,state,nudges,clock});
    }
  }
  const eligible=(k,t,d)=>mins>=hm(t)&&mins<hm(t)+60&&sent[k]!==date&&!(s.skipIfDone&&(d===date||done[k]===date));
  if(allowed('weight')&&s.weigh.on&&s.weigh.days.includes(dow)&&eligible('weigh',s.weigh.time,w))
    due.push(['weigh',{title:'Time to weigh in',body:'Fasted, after the bathroom, before food.',url:APP_URL+'#remind=weigh',tag:'fitco-weigh'}]);
  if(allowed('photos')&&s.photo.on&&isPhotoDay(s.photo,date)&&eligible('photo',s.photo.time,p))
    due.push(['photo',{title:'Progress photos today',body:'Front, side and back. Bathroom mirror, fasted.',url:APP_URL+'#remind=photo',tag:'fitco-photo'}]);
  // Shift calendar labels instead of subtracting 24 hours across DST changes.
  if(rec.email&&allowed('workouts')&&s.workout?.on&&eligible('workout',s.workout.time)){
    const yesterday=shiftDate(date,-1);
    if(yesterday>=s.workout.start&&s.workout.days.includes((dow+6)%7)&&!done.workoutDays?.includes(yesterday))
      due.push(['workout',{title:'No workout logged yesterday',body:'Check your history or plan your next session.',url:APP_URL+'#remind=workout',tag:'fitco-workout'}]);
  }
  if(rec.email&&allowed('nutrition')&&s.phase?.on&&eligible('phase',s.phase.time)&&s.phase.dates.includes(shiftDate(date,1)))
    due.push(['phase',{title:'Diet phase changes tomorrow',body:'Review your calorie and macro targets for tomorrow.',url:APP_URL+'#remind=phase',tag:'fitco-phase'}]);
  if(!due.length)return;
  tick.ordinary.push(sendFixed(env,key,rec,f,due,date,state,tick).catch(e=>console.error('Reminder failure',cut(e?.name,50))));
}
async function sendFixed(env,key,rec,f,due,date,state,tick){
  const recovery=enhanced(f,'reminderRecovery'),{sent}=state;
  const claim=uuid();
  if(recovery){
    const {accepted}=await reminderRecord(env,key,{now:Date.now(),claim,day:date,kinds:due.map(x=>x[0])});
    for(let i=due.length-1;i>=0;i--)if(!accepted.includes(due[i][0]))due.splice(i,1);
    if(!due.length)return;
  }
  const msg=due.length===1?due[0][1]:due.some(([k])=>k==='workout'||k==='phase')?
    {title:'Your reminders',body:due.map(([,m])=>m.title).join(' · '),url:due[0][1].url,tag:'fitco-summary'}:
    {title:'Weigh-in and progress photos',body:'Weigh in fasted, then front, side and back photos.',url:APP_URL+'#remind=weigh',tag:'fitco-both'};
  const contextual=due.some(([kind])=>kind==='workout'||kind==='phase');
  const r=await deliver(env,key,rec,contextual?{...msg,own:true}:msg,contextual,{contextual,tick});
  // Retry only inside the original one-hour window at the next 15-minute tick.
  if(r.ok){for(const [k] of due)sent[k]=date;state.changed=true}
  if(recovery)await reminderRecord(env,key,{now:Date.now(),claim,day:date,kinds:due.map(x=>x[0]),status:r.status});
}
/* ---- Coaches Nudge: reminders a person wrote (switch: coachNudge) ----
   A nudge is {id,name,text,time,date} once, or {…,days} every week. Each one that is due is its own push with its own text and
   tag. Its nominal day identifies the occurrence through retries, clock changes and midnight.
   KV consistency and ambiguous provider replies still permit a rare repeat. */
function cleanNudges(list,expired){
  const seen=new Set(),out=[];
  for(const x of Array.isArray(list)?list.slice(0,40):[]){
    const id=String(x?.id||''),name=cut(x?.name,40).trim(),time=String(x?.time||'');
    if(!/^[a-z0-9]{4,24}$/.test(id)||seen.has(id)||!name||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||x.on===false)continue;
    const days=[...new Set((Array.isArray(x.days)?x.days:[]).filter(d=>Number.isInteger(d)&&d>=0&&d<=6))].sort();
    if(!days.length&&!validDate(x.date))continue;
    const n={id,name,text:cut(x.text,140).trim(),time,...(days.length?{days}:{date:x.date})};
    seen.add(id);if(expired?.(n))continue;out.push(n);
    if(out.length===20)break;
  }
  return out;
}
/* Native zoned calendar, UTC minute precision. Cache offsets by nominal date
   and resolutions by date/time within this request or cron, never across ticks.
   An undefined result is unknown; null means the nominal date was skipped. */
const NUDGE_WINDOW=3600000, NUDGE_TICK_CAP=6, MINUTE=60000;
function nudgeClock(tz,at){
  if(typeof tz!=='string')return null;
  try{
    const format=new Intl.DateTimeFormat('en-US',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
    const civil=t=>{
      const p=Object.fromEntries(format.formatToParts(new Date(t)).map(x=>[x.type,x.value]));
      return Date.parse(p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+':00Z');
    };
    const label=t=>new Date(civil(t)).toISOString().slice(0,10);
    const date=label(at),days=[...new Set([date,shiftDate(date,-1),label(at-NUDGE_WINDOW+1)])];
    return {civil,label,date,days,offsets:new Map(),resolved:new Map()};
  }catch{return null}
}
function nudgeOffsets(clock,day){
  if(!clock.offsets.has(day)){
    const midnight=Date.parse(day+'T00:00:00Z');
    // Sample on either side of all normally representable UTC instants for the
    // civil date, and at its UTC midday. Includes non-hour transitions.
    const offsets=[...new Set([-36,12,60].map(h=>{
      const at=midnight+h*NUDGE_WINDOW;
      return clock.civil(at)-at;
    }))];
    clock.offsets.set(day,offsets.every(Number.isFinite)?offsets:[]);
  }
  return clock.offsets.get(day);
}
function resolveNudge(clock,day,time){
  const key=day+'T'+time;
  if(clock.resolved.has(key))return clock.resolved.get(key);
  let result;
  try{
    const target=Date.parse(key+':00Z'),offsets=nudgeOffsets(clock,day);
    const candidates=offsets.map(o=>target-o).sort((a,b)=>a-b);
    const exact=candidates.find(t=>clock.civil(t)===target);
    if(exact!==undefined)result=exact; // earlier fold
    else if(candidates.length>1){
      let lo=candidates[0],hi=candidates.at(-1);
      if(clock.civil(lo)<target&&clock.civil(hi)>target){
        // Forward transition: binary-search first actual minute after the gap.
        while(hi-lo>MINUTE){
          const mid=lo+Math.floor((hi-lo)/(2*MINUTE))*MINUTE;
          if(clock.civil(mid)>=target)hi=mid;else lo=mid;
        }
        if(clock.civil(hi)>=target&&clock.civil(hi-MINUTE)<target)
          result=clock.label(hi)===day?hi:null;
      }
    }
  }catch{/* unknown is distinct from expired */}
  clock.resolved.set(key,result);return result;
}
function onceExpired(n,clock,at){
  if(n.days||n.date>clock.date)return false;
  const start=resolveNudge(clock,n.date,n.time);
  return start===null?n.date<clock.date:Number.isFinite(start)&&at>=start+NUDGE_WINDOW;
}
/* Due from the resolved instant until exactly one elapsed hour later. */
function nudgesDue(list,clock,at){
  const out=[];
  for(const n of list)for(const day of clock.days){
    if(n.days?!n.days.includes(new Date(day+'T00:00:00Z').getUTCDay()):n.date!==day)continue;
    // Most configured times cannot be due. A gap resolves between the
    // candidate instants; this cheap bound avoids resolving every nudge every tick.
    const target=Date.parse(day+'T'+n.time+':00Z'),offsets=nudgeOffsets(clock,day);
    if(!offsets.length||at<target-Math.max(...offsets)||at>=target-Math.min(...offsets)+NUDGE_WINDOW)continue;
    const start=resolveNudge(clock,day,n.time);
    if(Number.isFinite(start)&&at>=start&&at<start+NUDGE_WINDOW)out.push({...n,day,start});
  }
  return out.sort((a,b)=>a.start-b.start);
}
async function sendNudges(env,tick){
  // Round robin over phones with due work; rotate the first phone each tick.
  // At most six actual attempts per check, on the existing free KV service.
  // No backlog: deferred work is reconsidered only while its original window is open.
  const plans=tick.plans.sort((a,b)=>a.key.localeCompare(b.key)),count=plans.length;
  if(!count)return;
  const first=(Math.floor(tick.at/900000)*NUDGE_TICK_CAP)%count;
  let remaining=NUDGE_TICK_CAP;
  while(remaining>0&&plans.some(p=>p.nudges.length&&!tick.dead.has(p.key))){
    for(let i=0;i<count&&remaining>0;i++){
      const plan=plans[(first+i)%count];
      if(tick.dead.has(plan.key)||!plan.nudges.length)continue;
      const n=plan.nudges.shift(),{key,rec,state,clock}=plan,kind='n:'+n.id,claim=uuid();
      if(state.sent[kind]===n.day||Date.now()>=n.start+NUDGE_WINDOW)continue;
      try{
        if(!(await reminderRecord(env,key+':'+n.id,{now:Date.now(),claim,day:n.day,kinds:[kind]})).accepted.length)continue;
        remaining--;
        const guard=async()=>{
          if(Date.now()>=n.start+NUDGE_WINDOW||Date.now()<n.start||tick.dead.has(key))return false;
          const latest=await env.PUSH.get(key,'json');
          if(latest?.email!==rec.email||latest?.tz!==rec.tz||!latest.settings||JSON.stringify(latest.sub)!==JSON.stringify(rec.sub))return false;
          const f=await getFlags(env,rec.email);
          if(f.workerControls===false||f.reminders===false||!enhanced(f,'coachNudge'))return false;
          if(enhanced(f,'smartReminders')&&(latest.settings.snoozeUntil>Date.now()||latest.settings.quiet?.on&&isQuiet(latest.settings,localNow(latest.tz).mins)))return false;
          const {day,start,...original}=n;
          return latest.settings?.nudges?.some(x=>JSON.stringify(x)===JSON.stringify(original))&&Date.now()>=start&&Date.now()<start+NUDGE_WINDOW;
        };
        const r=await deliver(env,key,rec,{title:n.name,body:n.text,url:APP_URL,tag:'nudge-'+n.id+'-'+n.day,own:true},true,{guard,tick});
        if(r.ok){
          state.sent[kind]=n.day;state.changed=true;
          for(const k of Object.keys(state.sent))if(k.startsWith('n:')&&state.sent[k]<shiftDate(clock.date,-2))delete state.sent[k];
        }
        await reminderRecord(env,key+':'+n.id,{now:Date.now(),claim,day:n.day,kinds:[kind],status:r.status});
      }catch(e){console.error('Reminder failure',cut(e?.name,50))}
    }
  }
}
/* ---- Smart Drift: one look a day at whether something is off (switch: smartDrift) ----
   The app sends today's totals after a confirmed save: no names of foods, no weights, no photos, no Sheet. One record per
   person, replaced each time, gone after 48 hours. At the time the person chose, the rules run once. On track, unknown or old
   numbers mean silence. The alert goes to the phone that sent the newest totals. */
const DRIFT_TTL=48*3600,driftKey=async email=>'drift:'+await hash(email),offKey=key=>'drift-off:'+key;
const validDriftTime=at=>typeof at==='number'&&Number.isSafeInteger(at)&&at>0;
const driftConflict=()=>invalid('Smart Drift settings changed. Refresh and try again.',409);
async function offTime(env,key){
  const marker=await env.PUSH.get(offKey(key),'json');
  if(marker==null)return 0;
  if(!validDriftTime(marker.at))throw Error('Invalid Smart Drift marker');
  return marker.at;
}
// Keep only granted modules' fields and never restore a previously disabled rule.
function trimDrift(env,email,f,rec){
  const food=can(env,email,f,'nutrition'),fit=can(env,email,f,'workouts');
  if(!food&&!fit)return null;
  const next={...rec,day:{...rec.day},rules:{...rec.rules}};
  if(!food){
    for(const k of ['kcal','kcalGoal','protein','proteinGoal','foods','supper','phase','maint'])delete next.day[k];
    for(const k of ['log','kcal','protein'])next.rules[k]=false;
  }
  if(!fit){delete next.day.train;delete next.day.session;next.rules.session=false}
  return next;
}
const sameDrift=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function storeTrimmedDrift(env,key,rec,next){
  if(!next)await env.PUSH.delete(key);
  else if(!sameDrift(rec,next)){
    // Do not refresh the full retention window merely because fields were removed.
    const remaining=Math.max(60,Math.min(DRIFT_TTL,Math.ceil((Math.min(rec.at,Date.now())+DRIFT_TTL*1000-Date.now())/1000)));
    await env.PUSH.put(key,JSON.stringify(next),{expirationTtl:remaining,metadata:{time:next.time,tz:next.tz}});
  }
  return next;
}
async function pruneDrift(env,email,f){
  const key=await driftKey(email);
  return serial(key,async()=>{
    const rec=await env.PUSH.get(key,'json');if(!rec)return;
    return storeTrimmedDrift(env,key,rec,trimDrift(env,email,f,rec));
  });
}
function cleanDrift(x){
  const num=(v,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=max?v:null,one=(v,all)=>all.includes(v)?v:null;
  if(!validDate(x?.date))return null;
  return {date:x.date,phase:one(x.phase,['cut','minicut','maintenance','bulk']),maint:x.maint===true,kcal:num(x.kcal,30000),kcalGoal:num(x.kcalGoal,20000),protein:num(x.protein,3000),proteinGoal:num(x.proteinGoal,2000),
    foods:num(x.foods,500),supper:x.supper===true,train:x.train===true,session:one(x.session,['none','started','done','skipped','rest'])};
}
const driftAllowed=(env,email,f)=>enhanced(f,'smartDrift')&&f.workerControls!==false&&f.reminders!==false&&(can(env,email,f,'nutrition')||can(env,email,f,'workouts'));
async function driftSave(env,b,email,f){
  const key=await driftKey(email);
  if(b.on!==true){
    // New clients retain account-local OFF intent until an exact acknowledgment.
    // The highest actual attempted ON time fences even a request whose response
    // was lost or whose put has not finished. Legacy timestamps remain unchanged.
    const durable=Object.hasOwn(b,'cancelId')||Object.hasOwn(b,'cancelThrough');
    if(durable&&(b.on!==false||typeof b.cancelId!=='string'||b.cancelId.length<1||b.cancelId.length>80||/[^A-Za-z0-9_-]/.test(b.cancelId)||!(b.cancelThrough===0||validDriftTime(b.cancelThrough))))return invalid('Invalid Smart Drift cancellation.');
    // Serialize marker writes, not ON writes, so OFF need not wait for a stuck ON.
    return serial(offKey(key),async()=>{
      const rec=await env.PUSH.get(key,'json');
      // Today's app sends no time with OFF. A fast phone's saved ON is then dated after the server's clock, so OFF must cover it.
      const saved=validDriftTime(rec?.at)?rec.at:0;
      const at=durable?Math.max(Date.now(),saved,b.cancelThrough):validDriftTime(b.at)?b.at:Math.max(Date.now(),saved);
      const prior=await offTime(env,key),latest=Math.max(at,prior);
      if(latest>prior)await env.PUSH.put(offKey(key),JSON.stringify({at:latest}),{expirationTtl:DRIFT_TTL});
      const now=await env.PUSH.get(key,'json');
      if(now&&(!validDriftTime(now.at)||now.at<=latest))await env.PUSH.delete(key);
      else if(durable&&now)return driftConflict(); // newer visible ON: retry, do not claim cancellation
      return durable?[{ok:true,cancelId:b.cancelId,cancelledThrough:latest},200]:ok();
    });
  }
  if(!driftAllowed(env,email,f))return invalid('Smart Drift is turned off for this account.',403);
  const day=cleanDrift(b.day),time=/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time||'')?b.time:'18:00',tz=validTz(b.tz)?b.tz:'America/Chicago',at=b.at;
  if(!day||!validDriftTime(at))return invalid('Check today’s totals.');
  const sub=pushEndpoint(b.endpoint)?'sub:'+await hash(b.endpoint):'',mine=sub?(await env.PUSH.get(sub,'json'))?.email===email:false;
  return serial(key,async()=>{
    // Do not cap the phone clock to server time: a fast phone's old ON
    // would otherwise beat an OFF using the same clock.
    if(at<=await offTime(env,key))return driftConflict();
    const permitted=await getFlags(env,email);
    if(!driftAllowed(env,email,permitted))return invalid('Smart Drift is turned off for this account.',403);
    const food=can(env,email,permitted,'nutrition'),fit=can(env,email,permitted,'workouts'),rules={};
    for(const k of ['log','kcal','protein'])rules[k]=food&&b.rules?.[k]!==false;
    rules.session=fit&&b.rules?.session!==false;
    const old=await env.PUSH.get(key,'json'),here=localNow(tz);
    let [on,said='']=String(await env.PUSH.get('drift-done:'+key)||'').split(' ');if(on!==here.date)said='';
    if(old&&old.at>at)return [{ok:true,push:old.sub===sub&&mine,said,kept:'newer'},200];
    if(!said&&day.date===here.date&&here.mins>=hm(time)&&old?.day.date!==day.date){said='quiet';await env.PUSH.put('drift-done:'+key,here.date+' quiet',{expirationTtl:DAY_TTL})}
    const next=trimDrift(env,email,permitted,{at,day,time,tz,rules,off:validDate(b.offFrom)&&validDate(b.offTo)?[b.offFrom,b.offTo]:null,sub:mine?sub:'',email,n:old?.day.date===day.date?(old.n||0)+1:1});
    if(next.n>80)return tooMany();
    const same=o=>JSON.stringify([o.day,o.time,o.tz,o.rules,o.off,o.sub]);
    const beforeWrite=await offTime(env,key);
    if(at<=beforeWrite)return driftConflict();
    if(!old||old.at<=beforeWrite||same(old)!==same(next)||at-old.at>6*3600000)await env.PUSH.put(key,JSON.stringify(next),{expirationTtl:DRIFT_TTL,metadata:{time,tz}});
    // OFF may have finished while this write was in flight; remove the
    // resurrected record and make the stale response an explicit error.
    const marker=await offTime(env,key);
    if(at<=marker){const current=await env.PUSH.get(key,'json');if(current&&current.at<=marker)await env.PUSH.delete(key);return driftConflict()}
    return [{ok:true,push:mine,said},200];
  });
}
function driftDue(m){
  if(!m?.time||!validTz(m.tz))return false;
  const late=localNow(m.tz).mins-hm(m.time);
  return late>=0&&late<60;
}
async function checkDrift(env,key,tick){
  // Always re-read marker and current permissions, including at dispatch.
  // Errors propagate to scheduled() and no notification is sent.
  const readCurrent=()=>serial(key,async()=>{
    const rec=await env.PUSH.get(key,'json');if(!rec)return null;
    if((!validDriftTime(rec.at)||rec.at<=await offTime(env,key))){await env.PUSH.delete(key);return null}
    const f=await getFlags(env,rec.email);
    const trimmed=await storeTrimmedDrift(env,key,rec,trimDrift(env,rec.email,f,rec));
    return trimmed?{rec:trimmed,f}:null;
  });
  const current=await readCurrent();if(!current)return;
  const {rec,f}=current,{date,mins}=localNow(rec.tz),late=mins-hm(rec.time);
  if(late<0||late>=60||String(await env.PUSH.get('drift-done:'+key)).startsWith(date))return;
  const done=(said='quiet')=>env.PUSH.put('drift-done:'+key,date+' '+said,{expirationTtl:DAY_TTL});
  if(!driftAllowed(env,rec.email,f))return;
  const off=rec.off&&date>=rec.off[0]&&date<=rec.off[1];
  if(!off&&rec.day.date!==date)return done();
  const msg=off?null:drift(rec.day,rec.rules);
  if(!msg)return done('fine');
  const phone=rec.sub&&await env.PUSH.get(rec.sub,'json');
  if(!phone||phone.email!==rec.email||!pushEndpoint(phone.sub?.endpoint))return done();
  if(enhanced(f,'smartReminders')&&isQuiet(phone.settings||{},mins))return done();
  const claim=uuid();
  if(!(await reminderRecord(env,key,{now:Date.now(),claim,day:date,kinds:['drift']})).accepted.length)return;
  const guard=async()=>{
    const latest=await readCurrent();
    if(!latest||!sameDrift(latest.rec,rec)||!driftAllowed(env,rec.email,latest.f))return false;
    // OFF can run independently of the record's in-isolate queue.
    return rec.at>await offTime(env,key);
  };
  const r=await deliver(env,rec.sub,phone,{title:msg.title,body:msg.body,url:APP_URL+'#remind='+msg.go,tag:'drift-'+date,own:true},true,{guard,tick});
  await reminderRecord(env,key,{now:Date.now(),claim,day:date,kinds:['drift'],status:r.status});
  if(r.ok||[404,410].includes(r.status))await done(r.ok?'sent':'quiet');
}
/* The rules. The app has the same function in drift.js. tests/drift-cases.json checks that both say the same. */
/* drift:start */
function drift(day,rules){
  const n=x=>Math.round(x).toLocaleString('en-US'),hits=[];
  const food=day.kcal!=null&&day.kcalGoal>0&&day.foods!=null,share=food?day.kcal/day.kcalGoal:0,gap=Math.round((day.proteinGoal||0)-(day.protein||0));
  if(rules.log&&food&&(day.foods===0||share<.25))hits.push({rule:'log',go:'food',title:day.foods===0?'Nothing logged today':'Only '+n(day.kcal)+' calories logged',body:(day.foods===0?'':'Your target is '+n(day.kcalGoal)+'. ')+'Log what you remember. Rough amounts are fine.',short:'food is not logged'});
  if(rules.kcal&&food&&/^(cut|minicut)$/.test(day.phase)&&!day.maint&&day.foods>0&&day.kcal>=day.kcalGoal&&!day.supper)hits.push({rule:'kcal',go:'food',title:'Today’s calories are used',body:n(day.kcal)+' of '+n(day.kcalGoal)+', and supper is not logged. Chicken or fish with vegetables is about 300.',short:'today’s calories are used'});
  if(rules.protein&&food&&day.proteinGoal>0&&day.protein!=null&&share>=.6&&gap>=35)hits.push({rule:'protein',go:'food',title:'Protein is '+gap+' g short',body:n(day.protein)+' of '+n(day.proteinGoal)+' g so far. '+(gap>60?'5 oz of cooked chicken and a scoop of whey is about 70 g.':'5 oz of cooked chicken is about 45 g.'),short:'protein is '+gap+' g short'});
  if(rules.session&&day.train&&day.session==='none')hits.push({rule:'session',go:'workout',title:'Today’s workout is still open',body:'Train now, or tap Skip on Today. It stays next in line.',short:'today’s workout is still open'});
  if(!hits.length)return null;
  const [first,...more]=hits;
  return {rule:first.rule,go:first.go,title:first.title,body:first.body+(more.length?' Also, '+more.map(h=>h.short).join(' and ')+'.':''),rules:hits.map(h=>h.rule)};
}
/* drift:end */
function validDate(v){
  if(typeof v!=='string'||!/^\d{4}-\d\d-\d\d$/.test(v))return false;
  const d=new Date(v+'T00:00:00Z');
  return Number.isFinite(+d)&&d.toISOString().slice(0,10)===v;
}
const recentWorkouts=dates=>[...new Set(dates.filter(validDate))].sort().slice(-3);
const shiftDate=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
/* ---- settings ---- */
function clean(x,expired) {
  x = x || {}; const w = x.weigh || {}, p = x.photo || {}, workout=x.workout||{}, phase=x.phase||{};
  const days=[...new Set((Array.isArray(workout.days)?workout.days:[]).filter(d=>Number.isInteger(d)&&d>=0&&d<=6))].sort();
  const dates=[...new Set((Array.isArray(phase.dates)?phase.dates:[]).filter(validDate))].sort();
  const start=validDate(workout.start)?workout.start:'';
  const t = (v, d) => /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : d;
  return { weigh: { on: !!w.on, time: t(w.time, '07:00'), days: (Array.isArray(w.days) ? w.days : []).map(Number).filter((n) => n >= 0 && n <= 6) },
    photo: { on: !!p.on, time: t(p.time, '08:00'), anchor: /^\d{4}-\d{2}-\d{2}$/.test(p.anchor || '') ? p.anchor : '', every: Math.max(1, Math.min(60, Number(p.every) || 14)) },
    workout:{on:workout.on===true&&!!start&&days.length>0,time:t(workout.time,'08:00'),days,start},
    phase:{on:phase.on===true,time:t(phase.time,'18:00'),dates},
    quiet:{on:!!x.quiet?.on,start:t(x.quiet?.start,"22:00"),end:t(x.quiet?.end,"06:00")},snoozeUntil:Math.min(Date.now()+86400000,+x.snoozeUntil||0),skipIfDone: x.skipIfDone !== false,
    ...(Array.isArray(x.nudges)?{nudges:cleanNudges(x.nudges,expired)}:{}) };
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
async function sendPush(env, sub, msg,{contextual=false,guard,tick}={}) {
  // Workers with our compatibility date reject redirect:error. Never forward credentials.
  const k = await (tick?(tick.vapid??=vapidKeys(env)):vapidKeys(env)), aud = new URL(sub.endpoint).origin;
  const sign=()=>signJwt(k,{aud,exp:Math.floor(Date.now()/1000)+12*3600,sub:CONTACT});
  if(tick&&!tick.jwt.has(aud))tick.jwt.set(aud,sign());
  const jwt=await (tick?tick.jwt.get(aud):sign());
  const headers = { Authorization: `vapid t=${jwt}, k=${k.publicKey}`, TTL: '3600', Urgency: 'normal' };
  let body;
  if(msg){try{body=await seal(sub.keys,JSON.stringify(msg))}catch(e){if(!contextual)throw e}}
  // No contextual plaintext fallback; old or unusable phones get the
  // generic slot via an empty push. Guard AFTER signing and sealing.
  if(guard&&!await guard())return {status:0,ok:false};
  if(!body)return fetch(sub.endpoint,{redirect:"manual",method:'POST',headers});
  return fetch(sub.endpoint,{redirect:"manual",method:'POST',headers:{...headers,'Content-Encoding':'aes128gcm','Content-Type':'application/octet-stream'},body});
}
/* Web Push encryption, RFC 8291 and 8188. Only the phone that made these keys can read the text. Apple and Google cannot. */
async function seal(keys, text) {
  const te = new TextEncoder(), join = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
  const un64 = (v) => Uint8Array.from(atob(v.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const theirs = un64(keys.p256dh), auth = un64(keys.auth), curve = { name: 'ECDH', namedCurve: 'P-256' };
  const mine = await crypto.subtle.generateKey(curve, true, ['deriveBits']), pub = new Uint8Array(await crypto.subtle.exportKey('raw', mine.publicKey));
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('raw', theirs, curve, false, []) }, mine.privateKey, 256);
  const hkdf = async (salt, from, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', from, 'HKDF', false, ['deriveBits']), n * 8));
  const root = await hkdf(auth, secret, join(te.encode('WebPush: info\0'), theirs, pub), 32), salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await hkdf(salt, root, te.encode('Content-Encoding: aes128gcm\0'), 16), iv = await hkdf(salt, root, te.encode('Content-Encoding: nonce\0'), 12);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']), join(te.encode(text), Uint8Array.of(2)));
  return join(salt, Uint8Array.of(0, 0, 16, 0, pub.length), pub, new Uint8Array(body));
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
  const uid=await hash(who.email);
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
      const ticket=await reserveAttempt(env,uid,admins(env).includes(who.email));
      if(ticket.blocked)return invalid(['personal','shared'].includes(ticket.blocked)?
        'Daily '+ticket.blocked+' scan limit reached. Use manual entry or try after midnight UTC.':
        'Scan budget unavailable. Use manual entry.',ticket.blocked==='config'?503:429);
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
        return [{...out,model,remaining:ticket.remaining,tried,...(routed?{timing}:{})},200];
      }
      tried.push(model+' '+(status===404?'not found':status));
      if(status===404)continue;
      if(typeof status==='number' && ![404,429,500,502,503,504].includes(status))return [{error:'Photo reader returned '+status+'. Check the photo or try manual entry.',tried},502];
      break;
  }
  return [{error:"Photo reading is temporarily unavailable. Retry later or enter the values manually.",busy:true,tried,...(routed?{timing}:{})},503];
}
/* The public ID of the FitCo sign-in in Google Cloud. A Google sign-in made for any other app is refused. */
const CLIENT_ID='310670346845-b8l3qdqudq8dokqnmvchhc0ca6pf2ahf.apps.googleusercontent.com';
const checked=new Map();
async function whoIs(env, token, privileged=false) {
  if (!token || typeof token !== 'string' || token.length > 4096) return null;
  /* Remember a checked sign-in in memory for 3 minutes. It used to be saved to storage, which used up the free
     daily writes (1,000) at about 24 an hour for each person with the app open. */
  const tk = await hash(token), have = checked.get(tk); if (!privileged&&have&&have.until>Date.now()) return have.who;
  const about = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token));
  if (!about.ok) return null;
  const app = await about.json().catch(() => ({}));
  if (![app.aud, app.azp].includes(env.GOOGLE_CLIENT_ID || CLIENT_ID)) return null;
  const r = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)', { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({})), u = j.user || {};
  if (!u.emailAddress) return null;
  const who = { email: String(u.emailAddress).toLowerCase(), name: String(u.displayName || '').slice(0, 80) };
  if(!privileged){if(checked.size>500)checked.clear();checked.set(tk,{who,until:Date.now()+180000})}
  return who;
}
async function adminUsers(env) {

  const users = []; let cursor;
  do {
    const page = await env.PUSH.list({ prefix: 'user:', cursor });
    for (const k of page.keys) { const u = await env.PUSH.get(k.name, 'json'); if (u) users.push({ ...u, ...await readAccess(env,u.email), admin: admins(env).includes(u.email) }); }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  users.sort((a, b2) => (b2.last || 0) - (a.last || 0));
  return [{ users }, 200];
}
// All write decisions use the latest record inside the storage adapter.
// An outdated client cannot send a blind permissions update.
function revise(record,change){
  if(change.revision!==record.revision)return {conflict:true};
  const flags={...record.flags};
  if(change.grants){
    for(const k of MODULES)if(typeof change.grants[k]==='boolean')flags[k]=change.grants[k];
  }else{
    const {key,on,value}=change;
    if(key==='resetEnhancements'){
      for(const k of Object.keys(flags))if(!BASE_FLAGS.includes(k))delete flags[k];
    }else if(key==='aiMode'){
      if(['gemini','manual','muse','both'].includes(value))flags.aiMode=value;else delete flags.aiMode;
    }else if(on==null)delete flags[key];else flags[key]=!!on;
  }
  return {revision:record.revision+1,flags};
}
const conflict=()=>invalid('Access changed or this app needs updating. Reopen People & features and review the latest settings.',409);
async function adminAccess(env,b){
  const email=cut(b.email,254).trim().toLowerCase();
  if(!validEmail(email))return invalid('Check the email.');
  const {flags,revision}=await readAccess(env,email);
  return [{revision,grants:Object.fromEntries(MODULES.map(k=>[k,can(env,email,flags,k)]))},200];
}
async function adminFlag(env,b){
  const email=String(b.email||'').trim().toLowerCase(),key=String(b.key||'');
  if(!validEmail(email)||!/^[a-zA-Z][\w-]{0,39}$/.test(key)||['constructor','prototype'].includes(key))return invalid('Check the account or setting.');
  if(key==='accessEdits'&&b.on===false&&admins(env).includes(email)){
    // Avoid a lockout when an admin changes their own access.
    if(email===b.editor)return invalid('Use the other administrator to pause editing.');
  }
  const result=await changeAccess(env,email,{revision:b.revision,key,on:b.on,value:b.value});
  if(result.conflict)return conflict();
  return [{ok:true,...result},200];
}
// Reserve each outbound call, including model fallbacks. Never refund an uncertain result.
function attempt(state,uid,day,personal,shared){
  if(!Number.isSafeInteger(shared)||shared<1||shared>300||!Number.isSafeInteger(personal)||personal<1||personal>shared)return {blocked:'config'};
  if(state?.day>day)return {blocked:'clock'};
  if(state?.day!==day)state={day,total:0,people:{}};
  const n=state.people[uid]||0;
  if(state.total>=shared||n>=personal)return {blocked:state.total>=shared?'shared':'personal'};
  const next={day,total:state.total+1,people:{...state.people,[uid]:n+1}};
  return {next,remaining:Math.min(shared-next.total,personal-n-1)};
}
// Only the claimed kinds may be sent. A lost send response is ambiguous.
function reminderStep(prev,req){
  const {now,claim,day,kinds,status}=req;
  const state={...prev},accepted=[];
  for(const k of kinds){
    const row=state[k]?.day===day?state[k]:{day,count:0};
    if(state[k]?.day>day)continue;
    if(status==null){
      if(row.terminal||row.count>=3||now<row.after)continue;
      state[k]={day,claim,count:row.count+1,after:now+15*60000};accepted.push(k);
    }else if(row.claim===claim&&!row.terminal){
      const retry=[0,408,429,500,502,503,504].includes(status);
      state[k]={...row,terminal:!retry,after:now+(row.count>=2?25:10)*60000};
    }
  }
  return {state,accepted};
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
  // 2.3.3: remember which app version each person last opened, for the admin person summary.
  if(['tracker','fitness'].includes(b.app)&&/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(b.version||''))user.versions={...old.versions,[b.app]:b.version};
  if(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(b.sheet))user.sheet=cut(b.sheet,220);
  if(old.invite!==user.invite||old.sheet!==user.sheet||!old.apps?.[b.app]||old.versions?.[b.app]!==user.versions?.[b.app]||user.last-old.last>6*3600000)
    await env.PUSH.put(key,JSON.stringify(user)).catch(e=>{if(code)throw e;console.error('Usage record skipped',cut(e?.name,50))});   // never block a sign-in over a usage record
  const inv=user.invite?await env.PUSH.get('inv:'+user.invite,'json'):null;
  const access=await readAccess(env,email);
  return [{...who,admin,...access,linked:!!user.sheet,sheet:user.sheet||'',profile:inv?.email===email&&flags.clientProfiles!==false?inv.profile:null},200]
}
/* Someone is leaving: delete every record that names them. Long log lists are cleared over several calls. */
async function leave(env,b,email,admin){
  if(b.confirm!==true)return invalid('Confirm before deleting.');
  if(admin)return invalid('Admin accounts cannot be deleted here.',403);
  // Opaque, account-bound continuation handles. Never pass arbitrary client
  // strings to KV.list; a prior server's raw cursor starts a complete scan.
  const uid=await hash(email),prefix='leave:'+uid+':';
  const sections=['sub:','inv:','log:'];
  return serial('leave:'+uid,async()=>{
    const supplied=typeof b.cursor==='string'&&/^leave-v1-[a-f0-9]{32}$/.test(b.cursor)?prefix+b.cursor:null;
    const saved=supplied?await env.PUSH.get(supplied,'json'):null;
    let section=Number.isInteger(saved?.section)&&saved.section>=0&&saved.section<sections.length?saved.section:0;
    let cursor=section===saved?.section&&typeof saved?.cursor==='string'?saved.cursor:undefined;
    let checking=saved?.checking===true,needsCheck=saved?.needsCheck===true,foundWhileChecking=saved?.foundWhileChecking===true;
    // Count every KV operation in the cleanup loop, reserve generous room
    // for auth, flags, checkpoints, and final deletions outside it.
    let ops=0;
    const call=(method,...args)=>{ops++;return env.PUSH[method](...args)};
    const more=async()=>{
      const token='leave-v1-'+uuid();
      await call('put',prefix+token,JSON.stringify({section,cursor,checking,needsCheck:true,foundWhileChecking}),{expirationTtl:DRIFT_TTL});
      if(supplied&&saved)await call('delete',supplied);
      return [{ok:true,more:true,cursor:token},200];
    };
    for(;;){
    for(;section<sections.length;section++,cursor=undefined){
      const ns=sections[section];
      do{
        // At worst 10 reads/deletes per row, with 50 slots.
        if(ops+501>850)return more();
        const page=await call('list',{prefix:ns,cursor,limit:50});
        for(const k of page.keys){
          const raw=await call('get',k.name);let record;
          try{record=raw==null?null:JSON.parse(raw)}catch{continue}
          if(String(record?.email||'').toLowerCase()!==email)continue;
          if(checking)foundWhileChecking=true;
          if(ns==='sub:')for(const p of ['next:','attempt:','sent:','done:weigh:','done:photo:','support-attempt:'])await call('delete',p+k.name);
          if(ns==='inv:')for(const step of ['verified','tracker','fitness','shared','sync','installed','setup','testReady'])await call('delete','step:'+k.name.slice(4)+':'+step);
          if(ns==='log:')await call('delete','resolved:'+k.name);
          await call('delete',k.name);
        }
        cursor=page.list_complete?undefined:page.cursor;
        if(!page.list_complete&&!cursor)throw Error('Missing cleanup cursor');
      }while(cursor);
    }
    // A multi-round scan can miss a new record inserted before its cursor.
    // Repeat a bounded verification sweep; if it removes anything, repeat
    // once more until a complete sweep found nothing. KV can still lag.
    if((needsCheck&&!checking)||(checking&&foundWhileChecking)){
      section=0;cursor=undefined;checking=true;foundWhileChecking=false;continue;
    }
    break;
    }
    const mine=await driftKey(email);
    for(const key of [mine,offKey(mine),'drift-done:'+mine,'flags:'+email,'user:'+email])await call('delete',key);
    if(supplied&&saved)await call('delete',supplied);
    // Explicit terminal proof for updated clients; old clients still see ok:true.
    return [{ok:true,more:false},200];
  });
}
async function adminInvite(env,b,who,f){
  const name=cut(b.name,40).trim(),email=cut(b.email,254).trim().toLowerCase();
  if(!name||!validEmail(email))return invalid('Enter a name and Gmail address.');
  if(admins(env).includes(email))return invalid('Admins already have access.');
  const code=uuid(), t=Date.now(), profile={};
  if(f.clientProfiles!==false)for(const k of ['kcal','protein','fat','program','phase','training_days','maintenance_days']){
    if(b.profile?.[k])profile[k]=cut(b.profile[k],120);
  }
  const access=await changeAccess(env,email,{revision:b.revision,grants:b.flags||{}});
  if(access.conflict)return conflict();
  await env.PUSH.put('inv:'+code,JSON.stringify({name,email,t,by:who.email,profile,steps:{},testReady:!!b.testReady}),{expirationTtl:LOG_TTL});
  return [{code,revision:access.revision},200];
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
const ANON_DAY=24;
let anon={day:'',n:0};
async function addLog(env,b,who,id,ctx){
  if(!['activity','report','error'].includes(b.kind))return invalid('Invalid log.');
  if(!who&&b.kind==='activity')return ok();
  /* Signed-out reports share a small daily allowance (about 5% of the free writes). Once it is used up they are
     refused from memory, without touching storage. */
  if(!who){
    if(anon.day!==dayKey())anon={day:dayKey(),n:0};
    if(anon.n>=ANON_DAY)return tooMany();
    if(!anon.n)anon.n=await countKeys(env,'usage:anon:'+dayKey()+':',ANON_DAY);
    if(++anon.n>ANON_DAY)return tooMany();
    if(!await permit(env,'anon','all',ANON_DAY))return tooMany();
  }else if(!await permit(env,'logs',id,300))return tooMany();
  if(b.kind==='report'&&!cut(b.note,1000).trim()&&!cut(b.msg,250).trim())return invalid('Add a description.');
  if(await countKeys(env,'usage:logs:'+dayKey()+':',2001)>2000)return tooMany();
  const t=Date.now(),entry={t,kind:b.kind,email:who?.email||'signed out',app:cut(b.app,20),version:cut(b.version,16),msg:scrub(b.msg,250),detail:scrub(b.detail,1000),note:scrub(b.note,1000),ua:cut(b.ua,120),duration:Math.min(+b.duration||0,300000)};
  const key='log:'+(9e15-t)+':'+uuid();
  if(b.kind!=='report'){
    await env.PUSH.put(key,JSON.stringify(entry),{expirationTtl:LOG_TTL});
    return ok();
  }
  await saveReport(env,key,entry,'open');
  // A failed push cannot turn a saved issue into a failed submission.
  const task=alertAdmins(env,id,!!who).catch(e=>console.error('Support notification failed',cut(e?.name,50)));
  if(ctx?.waitUntil)ctx.waitUntil(task);else await task;
  return ok()
}
async function adminLogs(env,b,f){
  const advanced=f.logTools!==false;
  const page=await env.PUSH.list({prefix:'log:',limit:20,cursor:advanced&&b.cursor||undefined});
  const q=advanced?cut(b.query,80).toLowerCase():'';
  const logs=(await Promise.all(page.keys.map(async k=>{
    const x=await env.PUSH.get(k.name,'json');
    if(!x||b.kind&&b.kind!==x.kind||!JSON.stringify(x).toLowerCase().includes(q))return null;
    return {...x,id:k.name,resolved:x.status?x.status==='resolved':!!await env.PUSH.get('resolved:'+k.name)}
  }))).filter(Boolean);
  const invites=b.cursor||b.separate&&enhanced(f,'invitePages')?[]:(await invitationPage(env,null,25)).invites;
  return [{logs,invites,cursor:page.list_complete?null:page.cursor},200]
}
async function invitationPage(env,cursor,limit=10){
  const p=await env.PUSH.list({prefix:'inv:',limit,cursor:cursor||undefined});
  const invites=await Promise.all(p.keys.map(async k=>{
    const code=k.name.slice(4),inv=await env.PUSH.get(k.name,'json');if(!inv)return null;
    const steps=(await env.PUSH.list({prefix:'step:'+code+':'})).keys.map(k=>k.name.split(':').pop());
    return {...inv,code,steps};
  }));
  return {invites:invites.filter(Boolean),cursor:p.list_complete?null:p.cursor};
}
async function resolveLog(env,b){
  if(!/^log:[0-9]+:[\w-]+$/.test(b.id))return miss();
  const entry=await env.PUSH.get(b.id,'json');
  if(!entry)return miss();
  if(entry.kind==='report'&&entry.status)return reportStatus(env,b.id,'resolved');
  await env.PUSH.put('resolved:'+b.id,'1',{expirationTtl:LOG_TTL});return ok()
}


// One copy of each report. Listing sees only status metadata. Retention always
// starts at submission, even if the coach updates the issue several times.
async function saveReport(env,key,entry,status){
  await env.PUSH.put(key,JSON.stringify({...entry,status}),{
    metadata:{status},expiration:Math.floor(entry.t/1000)+LOG_TTL
  });
}
async function reportStatus(env,id,status){
  if(!['open','progress','resolved'].includes(status))return invalid('Unknown report status.');
  if(typeof id!=='string'||!/^log:[0-9]+:[a-f0-9]{32}$/.test(id))return miss();
  return serial(id,async()=>{
    const entry=await env.PUSH.get(id,'json');
    if(entry?.kind!=='report'||!entry.status)return miss();
    if(entry.status!==status)await saveReport(env,id,entry,status);
    return ok();
  });
}
async function supportAllowed(env,email,flags){
  if(!enhanced(flags,'supportInbox')||!enhanced(flags,'supportAlerts'))return false;
  return (await env.PUSH.get('support-pref:'+email,'json'))??(email===ADMINS[0]);
}
async function* listed(env,prefix){
  let cursor;
  do{
    const page=await env.PUSH.list({prefix,cursor,limit:1000});
    yield* page.keys;
    cursor=page.list_complete?null:page.cursor;
  }while(cursor);
}
async function* supportDevices(env,accounts){
  for await(const {name} of listed(env,'sub:')){
    const rec=await env.PUSH.get(name,'json');
    if(rec&&accounts.has(rec.email)&&pushEndpoint(rec.sub?.endpoint))yield {name,rec};
  }
}
async function supportPage(env,b,email,flags){
  const ids=[];
  let unresolved=0,more=false;
  for await(const {name,metadata} of listed(env,'log:')){
    if(!metadata?.status)continue;
    if(metadata.status!=='resolved')unresolved++;
    if(!b.countOnly&&(!b.cursor||name>b.cursor)){
      if(ids.length<20)ids.push(name);else more=true;
    }
  }
  if(b.countOnly)return [{unresolved},200];
  const reports=(await Promise.all(ids.map(async id=>{
    const item=await env.PUSH.get(id,'json');
    return item?.kind==='report'?{...item,id}:null;
  }))).filter(Boolean);
  let subscribed=false;
  for await(const device of supportDevices(env,new Set([email]))){subscribed=true;break}
  return [{reports,unresolved,alerts:await supportAllowed(env,email,flags),subscribed,cursor:more?ids.at(-1):null},200];
}
async function alertAdmins(env,id,signedIn){
  // Limit interruptions independently of saving reports. No reporter identifiers
  // or free text are sent to a phone, including for signed-out submissions.
  if(!await permit(env,'report-push',id,signedIn?5:2))return;
  if(!signedIn&&!await permit(env,'report-anonymous','all',4))return;
  if(!await permit(env,'report-total','all',30))return;
  const recipients=new Set();
  for(const email of admins(env)){
    const flags=await getFlags(env,email);
    if(flags.workerControls!==false&&await supportAllowed(env,email,flags))recipients.add(email);
  }
  if(!recipients.size)return;
  const msg={title:'New support report',body:'Open the support inbox to review.',url:'./?support=1',tag:'fitco-support'};
  for await(const {name,rec} of supportDevices(env,recipients)){
    try{
      const result=await deliver(env,name,rec,msg);
      if(!result.ok)console.error('Support alert rejected',result.status);
    }catch(e){console.error('Support delivery failed',cut(e?.name,50))}
  }
}
