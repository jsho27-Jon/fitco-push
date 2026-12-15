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
      if (req.method !== 'POST') return json({ error: 'not found' }, 404);
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: 'origin not allowed' }, 403);
      const b = await req.json().catch(() => ({}));
      if (url.pathname === '/read-photo') return json(...(await readPhoto(env, b)));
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
  await env.PUSH.put(ck, String(used + 1), { expirationTtl: 3 * 86400 });
  const hint = String(b.hint || '').slice(0, 120);
  const body = { contents: [{ role: 'user', parts: [{ text: PROMPTS[kind] + (hint ? `\nContext from the user: ${hint}` : '') }, { inline_data: { mime_type: m[1], data: m[2] } }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMAS[kind] } };
  const models = [env.GEMINI_MODEL, ...MODELS].filter(Boolean);
  let last = '';
  for (const model of [...new Set(models)]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify(body) });
    if (r.status === 404) { last = model + ' not found'; continue; }      // retired model name: try the next one
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return [{ error: 'Gemini said ' + r.status + (j.error && j.error.message ? ': ' + j.error.message.slice(0, 160) : '') }, 502];
    const text = (((j.candidates || [])[0] || {}).content || { parts: [] }).parts.map((p) => p.text || '').join('');
    try { const out = JSON.parse(text); out.model = model; return [out, 200]; } catch (e) { return [{ error: 'Gemini sent back something unreadable. Try again.' }, 502]; }
  }
  return [{ error: 'No Gemini model available (' + last + ').' }, 502];
}
