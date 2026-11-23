/* ============================================================
   Bida-Vibe payments — Cloudflare Worker
   Holds the payment keys (never in the browser), creates the checkout,
   verifies the "paid" webhook, and stores who has Premium in Cloudflare KV.
   Payment provider: HitPay when HITPAY_API_KEY is set, otherwise PayMongo.

   Premium has two plans, both tied to the Google account (never a device), no auto-charge:
     month  ₱59  → 30 days. Buying again adds 30 days to the time left.
     life   ₱189 → for good. Lifetime owners can't buy "month"; month owners can upgrade.
   Prices live HERE (or in the variables below), never in the browser.

   Bindings (Worker → Settings):
     KV namespace   PREMIUM                  (Variables → KV Namespace Bindings)
     HitPay:
     Secret         HITPAY_API_KEY           from HitPay → Developers → API Keys
     Secret         HITPAY_SALT              the salt of the webhook endpoint you create (Developers → Webhook Endpoints)
     Variable       HITPAY_SANDBOX           1 while testing with sandbox keys; remove (or 0) for live
     PayMongo (if used instead):
     Secret         PAYMONGO_SECRET_KEY      sk_test_… / sk_live_…
     Secret         PAYMONGO_WEBHOOK_SECRET  whsk_…  (from the webhook you create)
     Variable       FIREBASE_PROJECT_ID      bidavibe
     Variable       APP_URL                  https://bida.vows-and-petals.com/
     Variable       ALLOWED_ORIGINS          comma list, e.g. https://bida.vows-and-petals.com,http://localhost:8102
     Variable       PRICE_MONTH_CENTAVOS     5900   (₱59.00 / 30 days)   optional
     Variable       PRICE_LIFE_CENTAVOS      18900  (₱189.00 lifetime)   optional

   Admin test accounts live in Firestore: collection "admins", document ID = the
   Google email in lowercase. The Worker asks Firestore *as the signed-in user*;
   the Firestore rules only let a verified user read their own admin document,
   so nobody can claim admin from the browser.

   Routes:
     GET    /status       (Bearer <Firebase ID token>) → { premium, admin, until }
     POST   /checkout     (Bearer token) { plan: "month" | "life" } → { url }
     POST   /webhook      (from PayMongo, signed)      → 200
     POST   /webhook/hitpay (from HitPay, Hitpay-Signature) → 200
     GET    /pads                                        → list of sound pads (names only)
     GET    /pads/:id     free pad: anyone · premium pad: Bearer token of an active pass or admin
     POST   /pads?name=&tier=   (admin only) body = the audio file
     PATCH  /pads/:id     (admin only) { name?, tier?, move? }
     DELETE /pads/:id     (admin only)
   Every admin action re-verifies the Google ID token server-side; the browser can't fake it.
   ============================================================ */

const DAY = 86400000;
const MONTH_DAYS = 30;
// plan → price in centavos (server-side only) and what the line item says
function plans(env) {
  return {
    month: { amount: parseInt(env.PRICE_MONTH_CENTAVOS || '5900', 10), name: 'Bida-Vibe Premium · 30 days', desc: '30 days ng Premium. Walang auto-charge.' },
    life: { amount: parseInt(env.PRICE_LIFE_CENTAVOS || '18900', 10), name: 'Bida-Vibe Premium · Lifetime', desc: "Isang bayad lang, sa'yo na for good. Walang auto-charge." }
  };
}
const LIFETIME_UNTIL = 253402300799000;        // 9999-12-31: "for good". Kept as a date so older 30-day passes still work.
// Admin test account fingerprint (SHA-256 of the lowercase Google email). Override with ADMIN_EMAIL_HASHES.
const DEFAULT_ADMIN_HASHES = '291b86481ed2c63b356ae7c2bf0649292169d535f061785fc88a829d26cb50bd';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (url.pathname === '/webhook' && req.method === 'POST') return await handleWebhook(req, env);
      if (url.pathname === '/webhook/hitpay' && req.method === 'POST') return await handleHitpayWebhook(req, env);
      if (url.pathname === '/status' && req.method === 'GET') return await handleStatus(req, env, cors);
      if (url.pathname === '/checkout' && req.method === 'POST') return await handleCheckout(req, env, cors);
      if (url.pathname === '/referral' && req.method === 'POST') return await handleReferral(req, env, cors);
      const pm = url.pathname.match(/^\/pads(?:\/(p[a-f0-9]{12}))?$/);
      if (pm) return await handlePads(req, env, cors, pm[1], url);
      return json({ error: 'not_found' }, 404, cors);
    } catch (e) {
      const status = e.status || 500;
      return json({ error: e.code || 'server_error' }, status, cors);
    }
  }
};

/* ---------- routes ---------- */
async function handleStatus(req, env, cors) {
  const user = await requireUser(req, env);
  if (await isAdmin(user, env)) return json({ premium: true, admin: true, until: null }, 200, cors);
  await markSeen(env, user.uid);
  const rec = await env.PREMIUM.get('pro:' + user.uid, 'json');
  const until = rec?.until || 0;
  // The latest payment, for the receipt screen (only this account's own record)
  const receipt = rec?.sessionId ? { plan: rec.plan || 'life', amount: rec.amount || 0, paidAt: rec.lastPaidAt || '', ref: rec.sessionId, method: rec.method || '' } : null;
  const refs = parseInt(await env.PREMIUM.get('refn:' + user.uid) || '0', 10);
  return json({ premium: until > Date.now(), admin: false, until: until || null, lifetime: until >= LIFETIME_UNTIL, receipt, refs, refGoal: REF_GOAL, refMax: REF_MAX_REWARDS }, 200, cors);
}

/* ---------- Referral: 3 NEW Google accounts sign in through your link → 7 days of Premium (max 2 times) ----------
   "New" = this Worker has never seen the account before. The app calls /referral BEFORE its first /status,
   so an account that ever used the app (with payments live) can't be counted later.
   It can't stop one person making extra Gmail accounts (nothing can without phone checks), so the reward
   is capped at REF_MAX_REWARDS × 7 days per account. */
const REF_GOAL = 3, REF_DAYS = 7, REF_MAX_REWARDS = 2;
async function markSeen(env, uid) {
  if (await env.PREMIUM.get('seen:' + uid)) return true;
  await env.PREMIUM.put('seen:' + uid, '1');
  return false;
}
async function handleReferral(req, env, cors) {
  const user = await requireUser(req, env);
  if (user.provider !== 'google.com' || !user.emailVerified) throw err(403, 'google_only');
  const ref = String((await req.json().catch(() => ({})))?.ref || '');
  const wasSeen = await markSeen(env, user.uid);
  if (!/^[A-Za-z0-9]{20,40}$/.test(ref) || ref === user.uid) return json({ ok: false, reason: 'bad_ref' }, 200, cors);
  if (wasSeen) return json({ ok: false, reason: 'not_new' }, 200, cors);
  if (!(await env.PREMIUM.get('seen:' + ref))) return json({ ok: false, reason: 'unknown_ref' }, 200, cors);   // the referrer must be a real user
  if (await env.PREMIUM.get('refby:' + user.uid)) return json({ ok: false, reason: 'already' }, 200, cors);
  await env.PREMIUM.put('refby:' + user.uid, ref);
  const n = parseInt(await env.PREMIUM.get('refn:' + ref) || '0', 10) + 1;
  await env.PREMIUM.put('refn:' + ref, String(n));
  // Every REF_GOAL new sign-ups = 7 more days, up to REF_MAX_REWARDS times. Lifetime owners stay lifetime.
  if (n % REF_GOAL === 0 && n / REF_GOAL <= REF_MAX_REWARDS) {
    const rec = (await env.PREMIUM.get('pro:' + ref, 'json')) || {};
    if ((rec.until || 0) < LIFETIME_UNTIL) {
      rec.until = Math.max(Date.now(), rec.until || 0) + REF_DAYS * DAY;
      rec.refRewards = (rec.refRewards || 0) + 1;
      await env.PREMIUM.put('pro:' + ref, JSON.stringify(rec));
    }
  }
  return json({ ok: true }, 200, cors);
}

// Admin = verified Google email with a document at admins/{email} in Firestore.
// Read with the user's own ID token, so Firestore security rules decide.
async function isAdmin(user, env) {
  if (!user.emailVerified || !user.email) return false;
  if (user.provider !== 'google.com') return false;          // must be a real Google sign-in
  const email = user.email.trim().toLowerCase();
  // 1) SHA-256 fingerprint of the email (ADMIN_EMAIL_HASHES, comma list) — no email stored anywhere
  const hashes = String(env.ADMIN_EMAIL_HASHES || DEFAULT_ADMIN_HASHES).split(',').map(s => s.trim()).filter(Boolean);
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hashes.includes(digest)) return true;
  // 2) or a Firestore admins/{email} document
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/admins/${encodeURIComponent(email)}`;
  try {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + user.token } });
    return r.status === 200;
  } catch (e) { return false; }
}

async function handleCheckout(req, env, cors) {
  const user = await requireUser(req, env);
  // Premium belongs to a Google account (never a device): only verified Google sign-ins can buy
  if (user.provider !== 'google.com' || !user.emailVerified) throw err(403, 'google_only');
  if (await isAdmin(user, env)) return json({ already: true, admin: true }, 200, cors);
  const planId = String((await req.json().catch(() => ({})))?.plan || '');
  const plan = plans(env)[planId];
  if (!plan || !(plan.amount >= 2000)) throw err(400, 'bad_plan');           // payment providers' minimum is about ₱20
  // Lifetime owners are never charged again (for either plan)
  const have = await env.PREMIUM.get('pro:' + user.uid, 'json');
  if ((have?.until || 0) >= LIFETIME_UNTIL) return json({ already: true }, 200, cors);

  // Rate limit: one new checkout per account per minute (KV's shortest expiry is 60 s)
  if (await env.PREMIUM.get('rl:' + user.uid)) throw err(429, 'slow_down');
  await env.PREMIUM.put('rl:' + user.uid, '1', { expirationTtl: 60 });

  const amount = plan.amount;
  const appUrl = env.APP_URL;
  if (env.HITPAY_API_KEY) {
    // HitPay payment request (form-encoded). The amount is in pesos; the plan and account are in reference_number,
    // which the buyer can't change and which comes back in the signed webhook.
    const form = new URLSearchParams({
      amount: (amount / 100).toFixed(2), currency: 'PHP', purpose: plan.name,
      reference_number: `${user.uid}.${planId}.${Date.now().toString(36)}`,
      redirect_url: appUrl + '?paid=1', email: user.email || ''
    });
    const base = env.HITPAY_SANDBOX === '1' ? 'https://api.sandbox.hit-pay.com' : 'https://api.hit-pay.com';
    const hr = await fetch(base + '/v1/payment-requests', {
      method: 'POST',
      headers: { 'X-BUSINESS-API-KEY': env.HITPAY_API_KEY, 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body: form.toString()
    });
    const hj = await hr.json().catch(() => ({}));
    if (!hr.ok || !hj.id || !hj.url) { console.log('hitpay error', JSON.stringify(hj)); throw err(502, 'payment_error'); }
    await env.PREMIUM.put('session:' + hj.id, JSON.stringify({ uid: user.uid, plan: planId, created: Date.now() }), { expirationTtl: 60 * 60 * 24 * 30 });
    return json({ url: hj.url }, 200, cors);
  }
  const body = {
    data: {
      attributes: {
        line_items: [{ name: plan.name, amount, currency: 'PHP', quantity: 1 }],
        payment_method_types: ['gcash', 'paymaya', 'card'],
        description: plan.desc,
        reference_number: user.uid.slice(0, 20) + '-' + Date.now().toString(36),
        send_email_receipt: true,
        show_description: true,
        show_line_items: true,
        success_url: appUrl + '?paid=1',
        cancel_url: appUrl + '?paid=0',
        metadata: { uid: user.uid, email: user.email || '', plan: planId }
      }
    }
  };
  const r = await fetch('https://api.paymongo.com/v1/checkout_sessions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: 'Basic ' + btoa(env.PAYMONGO_SECRET_KEY + ':')
    },
    body: JSON.stringify(body)
  });
  const j = await r.json();
  if (!r.ok) { console.log('paymongo error', JSON.stringify(j)); throw err(502, 'paymongo_error'); }
  const s = j.data;
  await env.PREMIUM.put('session:' + s.id, JSON.stringify({ uid: user.uid, plan: planId, created: Date.now() }), { expirationTtl: 60 * 60 * 24 * 3 });
  return json({ url: s.attributes.checkout_url }, 200, cors);
}

async function handleWebhook(req, env) {
  const raw = await req.text();
  const sigHeader = req.headers.get('Paymongo-Signature') || '';
  const parts = Object.fromEntries(sigHeader.split(',').map(p => p.split('=').map(s => s.trim())));
  const live = String(env.PAYMONGO_SECRET_KEY || '').startsWith('sk_live');
  const given = live ? parts.li : parts.te;
  if (!parts.t || !given) return new Response('bad signature', { status: 401 });
  const expected = await hmacHex(env.PAYMONGO_WEBHOOK_SECRET, `${parts.t}.${raw}`);
  if (!timingSafeEqual(expected, given)) return new Response('bad signature', { status: 401 });
  // A correctly signed but OLD delivery is a replay: PayMongo signs a fresh timestamp on every attempt
  const age = Math.abs(Date.now() / 1000 - parseInt(parts.t, 10));
  if (!(age < 60 * 60 * 24 * 3)) return new Response('stale', { status: 400 });

  const evt = JSON.parse(raw);
  const type = evt?.data?.attributes?.type;
  if (type !== 'checkout_session.payment.paid') return new Response('ignored', { status: 200 });

  const session = evt.data.attributes.data;              // checkout_session resource
  const attrs = session?.attributes || {};
  if (!session?.id) return new Response('no session', { status: 200 });
  // PayMongo retries deliveries: each checkout session may add days only once
  if (await env.PREMIUM.get('paid:' + session.id)) return new Response('already processed', { status: 200 });

  const saved = await env.PREMIUM.get('session:' + session.id, 'json');
  const uid = attrs.metadata?.uid || saved?.uid;
  if (!uid) return new Response('no uid', { status: 200 });
  // The plan was written by this Worker when the session was made; the amount check below still applies
  const planId = saved?.plan || attrs.metadata?.plan || 'life';
  const plan = plans(env)[planId];
  if (!plan) return new Response('bad plan', { status: 200 });

  const paid = (attrs.payments || [])[0]?.attributes || {};
  const expectedAmount = plan.amount;
  const amount = paid.amount ?? attrs.line_items?.[0]?.amount ?? 0;
  const currency = String(paid.currency || attrs.line_items?.[0]?.currency || 'PHP').toUpperCase();
  if (amount < expectedAmount || currency !== 'PHP') return new Response('amount mismatch', { status: 200 });

  await grantPremium(env, { uid, planId, sessionId: session.id, amount, method: attrs.payment_method_used || paid.source?.type || '', email: attrs.metadata?.email || '' });
  return new Response('ok', { status: 200 });
}

// One confirmed payment → Premium (both providers). Each payment id counts once, for good.
async function grantPremium(env, { uid, planId, sessionId, amount, method, email }) {
  const prev = await env.PREMIUM.get('pro:' + uid, 'json');
  const prevUntil = prev?.until || 0;
  // life → for good. month → 30 days added on top of any time still left (a lifetime owner stays lifetime)
  const until = planId === 'life' || prevUntil >= LIFETIME_UNTIL ? LIFETIME_UNTIL : Math.max(Date.now(), prevUntil) + MONTH_DAYS * DAY;
  await env.PREMIUM.put('pro:' + uid, JSON.stringify({
    ...prev, until, lifetime: until >= LIFETIME_UNTIL, plan: planId, lastPaidAt: new Date().toISOString(), sessionId, amount,
    method: method || '', email: email || '', payments: (prev?.payments || 0) + 1
  }));
  await env.PREMIUM.put('paid:' + sessionId, '1');
}

/* HitPay "payment_request.completed" webhook.
   Signature = HMAC-SHA256(raw JSON body, webhook salt) in the Hitpay-Signature header.
   HitPay sends no timestamp, so replays are stopped by the paid:<id> record (each payment counts once). */
async function handleHitpayWebhook(req, env) {
  const raw = await req.text();
  const given = (req.headers.get('Hitpay-Signature') || '').trim().toLowerCase();
  if (!env.HITPAY_SALT || !given) return new Response('bad signature', { status: 401 });
  const expected = await hmacHex(env.HITPAY_SALT, raw);
  if (!timingSafeEqual(expected, given)) return new Response('bad signature', { status: 401 });
  let pr; try { pr = JSON.parse(raw); } catch (e) { return new Response('bad json', { status: 400 }); }
  if (!pr || !pr.id || String(pr.status || '').toLowerCase() !== 'completed') return new Response('ignored', { status: 200 });
  if (await env.PREMIUM.get('paid:' + pr.id)) return new Response('already processed', { status: 200 });

  // Who paid, and for which plan: what this Worker saved at checkout, or the reference it wrote (buyers can't edit it)
  const saved = await env.PREMIUM.get('session:' + pr.id, 'json');
  const ref = String(pr.reference_number || '').split('.');
  const uid = saved?.uid || (/^[A-Za-z0-9]{10,128}$/.test(ref[0] || '') ? ref[0] : '');
  const planId = saved?.plan || ref[1] || '';
  const plan = plans(env)[planId];
  if (!uid || !plan) return new Response('unknown payment', { status: 200 });
  if (saved && ref[0] && ref[0] !== saved.uid) return new Response('mismatch', { status: 200 });

  const pay = (pr.payments || []).find(p => String(p.status || '').toLowerCase() === 'succeeded') || {};
  const amount = Math.round(parseFloat(pay.amount ?? pr.amount ?? '0') * 100);
  const currency = String(pay.currency || pr.currency || '').toUpperCase();
  if (!(amount >= plan.amount) || currency !== 'PHP') return new Response('amount mismatch', { status: 200 });

  await grantPremium(env, { uid, planId, sessionId: pr.id, amount, method: pay.payment_type || '', email: pr.email || '' });
  return new Response('ok', { status: 200 });
}

/* ---------- Sound pads (stored in KV; admin uploads in the app) ---------- */
const PAD_MAX_BYTES = 512000;    // 500 KB per sound (the app also limits sounds to 3 seconds)
const PAD_FREE_MAX = 8;          // free pads everyone can play
const PAD_TOTAL_MAX = 40;
async function padIndex(env) { return (await env.PREMIUM.get('pad:index', 'json')) || []; }
async function savePadIndex(env, list) {
  list.sort((a, b) => a.order - b.order).forEach((p, i) => { p.order = i; });
  await env.PREMIUM.put('pad:index', JSON.stringify(list));
}
const cleanName = s => String(s || '').replace(/[\u0000-\u001f<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Sound';
// Trust the bytes, not the file name or the browser's content-type
function sniffAudio(b) {
  const s = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (s(0, 3) === 'ID3' || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) return 'audio/mpeg';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WAVE') return 'audio/wav';
  if (s(0, 4) === 'OggS') return 'audio/ogg';
  if (s(4, 4) === 'ftyp') return 'audio/mp4';
  if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return 'audio/webm';
  return '';
}
async function optionalUser(req, env) { try { return await requireUser(req, env); } catch (e) { return null; } }
async function hasPass(user, env) {
  if (!user) return false;
  if (await isAdmin(user, env)) return true;
  const rec = await env.PREMIUM.get('pro:' + user.uid, 'json');
  return (rec?.until || 0) > Date.now();
}
async function requireAdmin(req, env) {
  const user = await requireUser(req, env);
  if (!(await isAdmin(user, env))) throw err(403, 'admin_only');
  return user;
}
async function handlePads(req, env, cors, id, url) {
  const m = req.method;
  if (m === 'GET' && !id) {
    const list = (await padIndex(env)).map(({ id, name, tier, order, size, v }) => ({ id, name, tier, order, size, v }));
    return json({ pads: list }, 200, { ...cors, 'Cache-Control': 'no-cache' });
  }
  if (m === 'GET' && id) {
    const meta = (await padIndex(env)).find(p => p.id === id);
    if (!meta) return json({ error: 'not_found' }, 404, cors);
    if (meta.tier === 'premium' && !(await hasPass(await optionalUser(req, env), env))) return json({ error: 'premium_only' }, 403, cors);
    const data = await env.PREMIUM.get('pad:data:' + id, 'arrayBuffer');
    if (!data) return json({ error: 'not_found' }, 404, cors);
    return new Response(data, { status: 200, headers: {
      ...cors, 'Content-Type': meta.type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
      'Cache-Control': meta.tier === 'premium' ? 'private, max-age=86400' : 'public, max-age=3600'
    } });
  }
  // Everything below changes data: admin only, verified on every request
  await requireAdmin(req, env);
  const list = await padIndex(env);
  if (m === 'POST' && !id) {
    const buf = new Uint8Array(await req.arrayBuffer());
    if (!buf.length || buf.length > PAD_MAX_BYTES) throw err(413, 'too_big');
    const type = sniffAudio(buf);
    if (!type) throw err(415, 'not_audio');
    if (list.length >= PAD_TOTAL_MAX) throw err(409, 'too_many');
    let tier = url.searchParams.get('tier') === 'premium' ? 'premium' : 'free';
    if (tier === 'free' && list.filter(p => p.tier === 'free').length >= PAD_FREE_MAX) throw err(409, 'free_full');
    const nid = 'p' + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.PREMIUM.put('pad:data:' + nid, buf);
    list.push({ id: nid, name: cleanName(url.searchParams.get('name')), tier, type, size: buf.length, order: list.length, v: Date.now() });
    await savePadIndex(env, list);
    return json({ ok: true, id: nid }, 200, cors);
  }
  const i = list.findIndex(p => p.id === id);
  if (i < 0) return json({ error: 'not_found' }, 404, cors);
  if (m === 'PATCH') {
    const body = await req.json().catch(() => ({}));
    if (body.name != null) list[i].name = cleanName(body.name);
    if (body.tier === 'free' || body.tier === 'premium') {
      if (body.tier === 'free' && list[i].tier !== 'free' && list.filter(p => p.tier === 'free').length >= PAD_FREE_MAX) throw err(409, 'free_full');
      list[i].tier = body.tier;
    }
    if (body.move === 1 || body.move === -1) {
      const j = i + body.move;
      if (j >= 0 && j < list.length) { const o = list[i].order; list[i].order = list[j].order; list[j].order = o; }
    }
    list[i].v = Date.now();
    await savePadIndex(env, list);
    return json({ ok: true }, 200, cors);
  }
  if (m === 'DELETE') {
    list.splice(i, 1);
    await env.PREMIUM.delete('pad:data:' + id);
    await savePadIndex(env, list);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: 'method_not_allowed' }, 405, cors);
}

/* ---------- Firebase ID token verification ---------- */
const JWK_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwkCache = { keys: null, exp: 0 };
async function firebaseKeys() {
  if (jwkCache.keys && Date.now() < jwkCache.exp) return jwkCache.keys;
  const r = await fetch(JWK_URL);
  const j = await r.json();
  const maxAge = /max-age=(\d+)/.exec(r.headers.get('Cache-Control') || '');
  jwkCache = { keys: j.keys, exp: Date.now() + (maxAge ? +maxAge[1] * 1000 : 3600e3) };
  return j.keys;
}
async function requireUser(req, env) {
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) throw err(401, 'no_token');
  const [h, p, s] = m[1].split('.');
  if (!h || !p || !s) throw err(401, 'bad_token');
  const header = JSON.parse(b64urlText(h)), payload = JSON.parse(b64urlText(p));
  if (header.alg !== 'RS256') throw err(401, 'bad_alg');
  const jwk = (await firebaseKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw err(401, 'unknown_kid');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw err(401, 'bad_signature');
  const now = Math.floor(Date.now() / 1000), pid = env.FIREBASE_PROJECT_ID;
  if (payload.exp < now || payload.iat > now + 60) throw err(401, 'expired');
  if (payload.aud !== pid || payload.iss !== 'https://securetoken.google.com/' + pid) throw err(401, 'wrong_project');
  if (!payload.sub) throw err(401, 'no_sub');
  return { uid: payload.sub, email: payload.email, emailVerified: payload.email_verified === true, token: m[1], provider: payload.firebase?.sign_in_provider || '' };
}

/* ---------- utils ---------- */
function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = { 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
function json(obj, status, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...headers } });
}
function err(status, code) { const e = new Error(code); e.status = status; e.code = code; return e; }
function b64urlBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
function b64urlText(s) { return new TextDecoder().decode(b64urlBytes(s)); }
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
