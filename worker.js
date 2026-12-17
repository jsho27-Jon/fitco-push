/* FitCo push Worker — sends weigh-in and progress-photo reminders to phones, on a schedule.
   ONE file. Paste it whole into the Cloudflare dashboard editor (see PUSH-SETUP.md).
   It is separate from the sign-in Worker (fitco-auth) and never touches Google sign-in or the Sheet.

   Needs only two things in the dashboard:
     1. a KV namespace bound as  PUSH
     2. a Cron Trigger           *​/15 * * * *   (every 15 minutes)
   No secrets to paste: the push keys (VAPID) are made by this Worker on first use and kept in KV.

   Endpoints (called by the Food and Weight app):
     GET  /            → "ok" (health check)
     GET  /vapid       → { publicKey }
     POST /subscribe   { sub, settings, tz, done }   → saves this phone's reminder settings
     POST /unsubscribe { endpoint }
     POST /done        { endpoint, kind: "weigh" | "photo", date: "YYYY-MM-DD" }  → skip that reminder today
     POST /test        { endpoint }                  → sends a test reminder now
     GET  /next?endpoint=…   → the reminder text for the push that just arrived (asked by the phone)
     POST /read-photo  { kind: "label" | "meal", image: "data:image/jpeg;base64,…", hint }
                       → numbers read from the photo by Google Gemini (needs the GEMINI_API_KEY secret)
     POST /me          { token, app, sheet }   → { email, admin, flags }  (1.5.9: who is signed in + their feature flags)
     POST /admin/users { token }               → { users: [...] }        (admins only)
     POST /admin/flag  { token, email, key, on }  on = true | false | null (null = back to the default)
                       key "aiMode" takes value: "gemini" | "muse" | "both" (1.6.1)
     POST /log         { token?, kind: error | activity | report, app, version, msg, detail, note }  (1.6.1)
     POST /admin/logs  { token, kind? }       → { logs: [...] } newest first, last 30 days (admins only)
     POST /admin/invite { token, name, email } → { code }  personal invite, good for 30 days (admins only)
     GET  /invite?c=CODE                     → { name }   so the welcome page can greet them by name

   Who someone is comes from their own Google sign-in: the app sends its Google access token, and this
   Worker asks Google Drive whose it is. Nobody can claim to be an admin; the token decides.

   Built to serve clients later: every phone that turns notifications on gets its own record. */

const ALLOWED_ORIGINS = ['https://jsho27-jon.github.io'];   // add a client site here if the app moves
const CONTACT = 'mailto:jsho27@gmail.com';                    // shown to push services, required by the standard
const APP_URL = './';                                         // relative to the app the notification opens

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0], 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (!env.PUSH) return json({ error: 'KV namespace PUSH is not bound to this Worker (PUSH-SETUP.md, step 3).' }, 500);
    try {
      if (url.pathname === '/' ) return new Response('ok', { headers: cors });
      if (url.pathname === '/vapid') { const k = await vapidKeys(env); return json({ publicKey: k.publicKey }); }
      if (url.pathname === '/next') {
        const rec = await getRec(env, url.searchParams.get('endpoint') || '');
        return json(rec && rec.last ? rec.last : { title: 'The Fit Company', body: 'Time for your check-in.', url: APP_URL, tag: 'fitco' });
      }
      if (url.pathname === '/invite' && req.method === 'GET') { const inv = await env.PUSH.get('inv:' + String(url.searchParams.get('c') || '').slice(0, 40), 'json'); return inv ? json({ name: inv.name || '' }) : json({ error: 'This invite has expired. Ask your coach for a new one.' }, 404); }
      if (req.method !== 'POST') return json({ error: 'not found' }, 404);
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: 'origin not allowed' }, 403);
      const b = await req.json().catch(() => ({}));
      if (url.pathname === '/read-photo') return json(...(await readPhoto(env, b)));
      if (url.pathname === '/me') return json(...(await me(env, b)));
      if (url.pathname === '/admin/users') return json(...(await adminUsers(env, b)));
      if (url.pathname === '/admin/flag') return json(...(await adminFlag(env, b)));
      if (url.pathname === '/log') return json(...(await addLog(env, b)));
      if (url.pathname === '/admin/logs') return json(...(await adminLogs(env, b)));
      if (url.pathname === '/admin/invite') return json(...(await adminInvite(env, b)));
      if (url.pathname === '/subscribe') {
        if (!b.sub || !b.sub.endpoint || !b.sub.keys) return json({ error: 'missing subscription' }, 400);
        if (!/^https:\/\//.test(b.sub.endpoint)) return json({ error: 'bad endpoint' }, 400);
        const id = await hash(b.sub.endpoint), old = (await env.PUSH.get('sub:' + id, 'json')) || {};
        const rec = { sub: b.sub, settings: clean(b.settings), tz: validTz(b.tz) ? b.tz : 'America/Chicago', done: { ...(old.done || {}), ...pickDone(b.done) }, sent: old.sent || {}, last: old.last || null, updated: Date.now() };
        await env.PUSH.put('sub:' + id, JSON.stringify(rec));
        return json({ ok: true });
      }
      if (url.pathname === '/unsubscribe') { await env.PUSH.delete('sub:' + await hash(b.endpoint || '')); return json({ ok: true }); }
      if (url.pathname === '/done') {
        const id = await hash(b.endpoint || ''), rec = await env.PUSH.get('sub:' + id, 'json');
        if (!rec) return json({ error: 'not subscribed' }, 404);
        if (!['weigh', 'photo'].includes(b.kind) || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return json({ error: 'bad request' }, 400);
        rec.done = { ...(rec.done || {}), [b.kind]: b.date }; await env.PUSH.put('sub:' + id, JSON.stringify(rec));
        return json({ ok: true });
      }
      if (url.pathname === '/test') {
        const id = await hash(b.endpoint || ''), rec = await env.PUSH.get('sub:' + id, 'json');
        if (!rec) return json({ error: 'not subscribed' }, 404);
        rec.last = { title: 'Test reminder', body: 'Phone notifications are working.', url: APP_URL, tag: 'fitco-test' };
        await env.PUSH.put('sub:' + id, JSON.stringify(rec));
        const r = await sendPush(env, rec.sub);
        return r.ok ? json({ ok: true }) : json({ error: 'push service said ' + r.status }, 502);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
  },

  /* Cron (every 15 min): for each phone, send any reminder that is due in ITS time zone. */
  async scheduled(event, env, ctx) {
    if (!env.PUSH) return;
    let cursor;
    do {
      const page = await env.PUSH.list({ prefix: 'sub:', cursor });
      for (const k of page.keys) ctx.waitUntil(checkOne(env, k.name).catch(() => {}));
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  }
};

async function checkOne(env, key) {
  const rec = await env.PUSH.get(key, 'json'); if (!rec || !rec.settings) return;
  const { date, mins, dow } = localNow(rec.tz), s = rec.settings, sent = rec.sent || {}, done = rec.done || {};
  const due = [];
  /* Send only in the hour after the set time. Before 1.5.7 a reminder that was "missed" (e.g. a time already
     past when the setting was saved) went out at the next 15-minute check, even late at night. */
  const inWindow = (t) => mins >= hm(t) && mins < hm(t) + 60;
  if (s.weigh.on && s.weigh.days.includes(dow) && inWindow(s.weigh.time) && sent.weigh !== date && !(s.skipIfDone && done.weigh === date))
    due.push(['weigh', { title: 'Time to weigh in', body: 'Fasted, after the bathroom, before food.', url: APP_URL + '#remind=weigh', tag: 'fitco-weigh' }]);
  if (s.photo.on && isPhotoDay(s.photo, date) && inWindow(s.photo.time) && sent.photo !== date && !(s.skipIfDone && done.photo === date))
    due.push(['photo', { title: 'Progress photos today', body: 'Front, side and back. Bathroom mirror, fasted.', url: APP_URL + '#remind=photo', tag: 'fitco-photo' }]);
  if (!due.length) return;
  /* Both due at once: one notification for both (the phone reads ONE message per push). */
  const msg = due.length === 1 ? due[0][1] : { title: 'Weigh-in and progress photos', body: 'Weigh in fasted, then front, side and back photos.', url: APP_URL + '#remind=weigh', tag: 'fitco-both' };
  rec.last = msg; rec.sent = { ...(rec.sent || {}) }; for (const [kind] of due) rec.sent[kind] = date;
  await env.PUSH.put(key, JSON.stringify(rec));              // saved BEFORE sending, so the phone can read it
  const r = await sendPush(env, rec.sub);
  if (r.status === 404 || r.status === 410) await env.PUSH.delete(key);   // phone unsubscribed
}

/* ---- settings ---- */
function clean(x) {
  x = x || {}; const w = x.weigh || {}, p = x.photo || {};
  const t = (v, d) => /^\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v) : d;
  return { weigh: { on: !!w.on, time: t(w.time, '07:00'), days: (Array.isArray(w.days) ? w.days : []).map(Number).filter((n) => n >= 0 && n <= 6) },
    photo: { on: !!p.on, time: t(p.time, '08:00'), anchor: /^\d{4}-\d{2}-\d{2}$/.test(p.anchor || '') ? p.anchor : '', every: Math.max(1, Math.min(60, Number(p.every) || 14)) },
    skipIfDone: x.skipIfDone !== false };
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
  const k = await vapidKeys(env), aud = new URL(sub.endpoint).origin;
  const jwt = await signJwt(k, { aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACT });
  return fetch(sub.endpoint, { method: 'POST', headers: { Authorization: `vapid t=${jwt}, k=${k.publicKey}`, TTL: '3600', Urgency: 'normal', 'Content-Length': '0' } });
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
  label: { type: 'OBJECT', properties: { readable: { type: 'BOOLEAN' }, name: { type: 'STRING' }, brand: { type: 'STRING' }, servingLabel: { type: 'STRING' }, servingGrams: NUM,
    kcal: NUM, protein: NUM, carbs: NUM, fat: NUM, fiber: NUM, notes: { type: 'STRING' } }, required: ['readable'] },
  meal: { type: 'OBJECT', properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, grams: NUM, protein: NUM, carbs: NUM, fat: NUM, fiber: NUM }, required: ['name'] } },
    confidence: { type: 'STRING', enum: ['low', 'medium', 'high'] }, notes: { type: 'STRING' } }, required: ['items'] }
};
const PROMPTS = {
  label: `This is a photo of a food package's Nutrition Facts panel. Read it exactly as printed.
Return values PER ONE SERVING as printed on the label (not per container, not per 100 g):
- servingLabel: the serving size words, e.g. "2/3 cup" or "1 bar".
- servingGrams: the serving weight in grams if printed (e.g. "2/3 cup (55g)" → 55). If only ml is printed, use the ml number. If no weight is printed, null.
- kcal: Calories. protein, carbs (Total Carbohydrate), fat (Total Fat), fiber (Dietary Fiber), all in grams.
- name and brand only if visible on the photo; otherwise empty strings.
Never guess a number you can't read: use null. Set readable=false if the panel isn't legible.`,
  meal: `Estimate the food in this meal photo for a calorie and macro tracker.
List each distinct food as an item with a short plain name, its estimated cooked/served weight in grams, and the protein, carbs, fat and fiber grams for that weight.
Use typical USDA values. Judge portion sizes from the plate, utensils and hands. Include visible sauces, oils and drinks as their own items.
confidence: low, medium or high for the overall estimate. notes: one short sentence on anything uncertain (hidden oil, unclear portions).`
};
async function readPhoto(env, b) {
  if (!env.GEMINI_API_KEY) return [{ error: 'Photo reading is not set up: add the GEMINI_API_KEY secret to this Worker.' }, 501];
  const kind = b.kind === 'meal' ? 'meal' : b.kind === 'label' ? 'label' : null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ''));
  if (!kind || !m) return [{ error: 'Send kind "label" or "meal" and a JPEG/PNG photo.' }, 400];
  if (m[2].length > 4_000_000) return [{ error: 'That photo is too large.' }, 413];
  const day = new Date().toISOString().slice(0, 10), ck = 'ai:' + day, used = Number(await env.PUSH.get(ck)) || 0;
  if (used >= DAILY_LIMIT) return [{ error: 'Daily photo-reading limit reached. Try again tomorrow.' }, 429];
  const hint = String(b.hint || '').slice(0, 120);
  const body = { contents: [{ role: 'user', parts: [{ text: PROMPTS[kind] + (hint ? `\nContext from the user: ${hint}` : '') }, { inline_data: { mime_type: m[1], data: m[2] } }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMAS[kind] } };
  const models = [...new Set([env.GEMINI_MODEL, ...MODELS].filter(Boolean))];
  /* 1.5.9: a busy model (503), a rate limit (429) or a Google hiccup (500) moves on to the next model, and
     the whole list gets one more go after a short pause. Only a successful read counts toward the daily limit. */
  const tried = [], t0 = Date.now(), PER_MODEL = 25000, BUDGET = 80000;
  for (let round = 0; round < 2; round++) {
    if (round) { if (Date.now() - t0 > BUDGET - 10000) break; await new Promise((r) => setTimeout(r, 1500)); }
    for (const model of models) {
      if (Date.now() - t0 > BUDGET) break;
      let r; const ac = new AbortController(), timer = setTimeout(() => ac.abort(), Math.min(PER_MODEL, BUDGET - (Date.now() - t0)));
      try { r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify(body), signal: ac.signal }); }
      catch (e) { clearTimeout(timer); tried.push(model + (ac.signal.aborted ? ' too slow' : ' unreachable')); continue; }
      clearTimeout(timer);
      if (r.status === 404) { tried.push(model + ' not found'); continue; }                 // retired model name
      const j = await r.json().catch(() => ({}));
      if (r.status === 503 || r.status === 429 || r.status === 500) { tried.push(model + ' ' + r.status); continue; }   // busy: try the next one
      if (!r.ok) return [{ error: 'Gemini said ' + r.status + (j.error && j.error.message ? ': ' + j.error.message.slice(0, 160) : ''), tried }, 502];
      const text = (((j.candidates || [])[0] || {}).content || { parts: [] }).parts.map((p) => p.text || '').join('');
      let out; try { out = JSON.parse(text); } catch (e) { tried.push(model + ' unreadable'); continue; }
      await env.PUSH.put(ck, String((Number(await env.PUSH.get(ck)) || 0) + 1), { expirationTtl: 3 * 86400 });
      out.model = model; out.tried = tried; return [out, 200];
    }
  }
  return [{ error: 'Google\'s photo reader is busy right now. Try again in a few minutes.', busy: true, tried }, 503];
}

/* ---- Who is signed in, admins, and feature flags (1.5.9) ----
   KV keys:  user:<email>  { email, name, sheet, apps: { tracker, fitness }, first, last }
             flags:<email> { featureKey: true | false }   (only switches you changed; the rest use the app's default)
             tok:<hash>    { email, name } for 50 minutes, so Google is asked once per sign-in, not every call.
   Admins: the emails below, or a comma list in the plain variable ADMIN_EMAILS. */
const ADMINS = ['jsho27@gmail.com', 'fitco.jbs@gmail.com'];
const admins = (env) => (env.ADMIN_EMAILS ? String(env.ADMIN_EMAILS).split(',') : ADMINS).map((x) => x.trim().toLowerCase()).filter(Boolean);
async function whoIs(env, token) {
  if (!token || typeof token !== 'string' || token.length > 4096) return null;
  const tk = 'tok:' + await hash(token), have = await env.PUSH.get(tk, 'json'); if (have) return have;
  const r = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)', { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({})), u = j.user || {};
  if (!u.emailAddress) return null;
  const who = { email: String(u.emailAddress).toLowerCase(), name: String(u.displayName || '').slice(0, 80) };
  await env.PUSH.put(tk, JSON.stringify(who), { expirationTtl: 3000 });
  return who;
}
async function me(env, b) {
  const who = await whoIs(env, b.token); if (!who) return [{ error: 'Sign in again.' }, 401];
  const uk = 'user:' + who.email, u = (await env.PUSH.get(uk, 'json')) || { email: who.email, first: Date.now(), apps: {} };
  const now = Date.now(), app = ['tracker', 'fitness'].includes(b.app) ? b.app : null;
  u.name = who.name || u.name || ''; u.last = now; if (app) u.apps = { ...(u.apps || {}), [app]: now };
  if (typeof b.sheet === 'string' && /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(b.sheet)) u.sheet = b.sheet.slice(0, 200);
  await env.PUSH.put(uk, JSON.stringify(u));
  const flags = (await env.PUSH.get('flags:' + who.email, 'json')) || {};
  return [{ email: who.email, name: u.name, admin: admins(env).includes(who.email), flags }, 200];
}
async function needAdmin(env, b) { const who = await whoIs(env, b.token); return who && admins(env).includes(who.email) ? who : null; }
async function adminUsers(env, b) {
  if (!await needAdmin(env, b)) return [{ error: 'Admins only.' }, 403];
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
  if (!await needAdmin(env, b)) return [{ error: 'Admins only.' }, 403];
  const email = String(b.email || '').toLowerCase(), key = String(b.key || '');
  if (!/^[^@\s]+@[^@\s]+$/.test(email) || !/^[a-zA-Z0-9_-]{1,40}$/.test(key)) return [{ error: 'bad request' }, 400];
  const fk = 'flags:' + email, f = (await env.PUSH.get(fk, 'json')) || {};
  if (key === 'aiMode') { if (['gemini', 'muse', 'both'].includes(b.value)) f.aiMode = b.value; else delete f.aiMode; }
  else if (b.on === null || b.on === undefined) delete f[key]; else f[key] = !!b.on;
  await env.PUSH.put(fk, JSON.stringify(f));
  return [{ ok: true, flags: f }, 200];
}


/* ---- Logs and invites (1.6.1) ----
   log:<time>:<rand>  { t, kind, email, app, version, msg, detail, note, ua }   kept 30 days
   inv:<code>         { name, email, by, t, accepted }                         kept 30 days
   A log entry with a token is tagged with that person's email; without one it's "signed out". */
const LOG_TTL = 30 * 86400, cut = (x, n) => String(x == null ? '' : x).slice(0, n);
async function addLog(env, b) {
  const kind = ['error', 'activity', 'report'].includes(b.kind) ? b.kind : null; if (!kind) return [{ error: 'bad kind' }, 400];
  const day = new Date().toISOString().slice(0, 10), ck = 'logn:' + day, n = Number(await env.PUSH.get(ck)) || 0;
  if (n >= 2000) return [{ ok: false, error: 'log full for today' }, 429];          // stops a broken phone flooding the log
  await env.PUSH.put(ck, String(n + 1), { expirationTtl: 3 * 86400 });
  const who = b.token ? await whoIs(env, b.token) : null;
  const e = { t: Date.now(), kind, email: who ? who.email : 'signed out', app: cut(b.app, 20), version: cut(b.version, 20), msg: cut(b.msg, 300), detail: cut(b.detail, 2000), note: cut(b.note, 1000), ua: cut(b.ua, 160) };
  if (kind === 'activity' && b.invite && who) { const ik = 'inv:' + cut(b.invite, 40), inv = await env.PUSH.get(ik, 'json'); if (inv && !inv.accepted) { inv.accepted = { email: who.email, t: e.t }; await env.PUSH.put(ik, JSON.stringify(inv), { expirationTtl: LOG_TTL }); } }
  await env.PUSH.put(`log:${String(9e15 - e.t).padStart(16, '0')}:${Math.random().toString(36).slice(2, 8)}`, JSON.stringify(e), { expirationTtl: LOG_TTL });   // newest first in key order
  return [{ ok: true }, 200];
}
async function adminLogs(env, b) {
  if (!await needAdmin(env, b)) return [{ error: 'Admins only.' }, 403];
  const page = await env.PUSH.list({ prefix: 'log:', limit: 300 }), logs = [];
  for (const k of page.keys) { const e = await env.PUSH.get(k.name, 'json'); if (e && (!b.kind || e.kind === b.kind)) logs.push(e); }
  const invites = [], ip = await env.PUSH.list({ prefix: 'inv:' });
  for (const k of ip.keys) { const v = await env.PUSH.get(k.name, 'json'); if (v) invites.push({ code: k.name.slice(4), ...v }); }
  invites.sort((a, c) => c.t - a.t);
  return [{ logs, invites }, 200];
}
async function adminInvite(env, b) {
  const who = await needAdmin(env, b); if (!who) return [{ error: 'Admins only.' }, 403];
  const name = cut(b.name, 40).trim(); if (!name) return [{ error: 'Enter their first name.' }, 400];
  const code = [...crypto.getRandomValues(new Uint8Array(9))].map((x) => 'abcdefghjkmnpqrstuvwxyz23456789'[x % 31]).join('');
  await env.PUSH.put('inv:' + code, JSON.stringify({ name, email: cut(b.email, 80).toLowerCase(), by: who.email, t: Date.now() }), { expirationTtl: LOG_TTL });
  return [{ code }, 200];
}
