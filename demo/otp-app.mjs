// Demo app with email-OTP login. Configurable bugs so we can test both "buggy" and "secure" behaviour.
//   SECURE=1 node demo/otp-app.mjs   -> no planted OTP bugs
// Planted bugs (when SECURE is unset): OTP leaked in API response, reusable OTP, no attempt limit,
// pre-verification session can call protected APIs (bypass), signup form 500s on long names.
import http from 'node:http';
import { randomInt, randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';

const SECURE = !!process.env.SECURE;
const PORT = Number(process.env.PORT ?? 5070);
const mail = nodemailer.createTransport({ host: '127.0.0.1', port: Number(process.env.SMTP_PORT ?? 2525), secure: false, ignoreTLS: true });
const otps = new Map();      // email -> { code, attempts, exp }
const sessions = new Map();  // sid -> { email, verified }

const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(c => c.trim().split('=')));
const json = (res, s, o, h = {}) => { res.writeHead(s, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
const body = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });

const loginPage = html('Login', `
<h1>Sign in</h1>
<form id="f1"><label for="email">Email</label><input id="email" type="email" name="email" required><button id="send">Send OTP</button></form>
<form id="f2" style="display:none"><p>Enter the 6-digit code sent to your email</p>
  <div id="boxes">${[0,1,2,3,4,5].map(i => `<input class="d" inputmode="numeric" maxlength="1" aria-label="Digit ${i+1}">`).join('')}</div>
  <button id="verify">Verify</button><p id="err" style="color:red"></p></form>
<script>
const $ = s => document.querySelector(s);
document.querySelectorAll('.d').forEach((el,i,all) => el.addEventListener('input', () => { if (el.value && all[i+1]) all[i+1].focus(); }));
$('#f1').onsubmit = async e => { e.preventDefault();
  const r = await fetch('/api/otp/send', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ email: $('#email').value }) });
  if (r.ok) { $('#f1').style.display='none'; $('#f2').style.display='block'; document.querySelector('.d').focus(); } };
$('#f2').onsubmit = async e => { e.preventDefault();
  const otp = [...document.querySelectorAll('.d')].map(x => x.value).join('');
  const r = await fetch('/api/otp/verify', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ email: $('#email').value, otp }) });
  const d = await r.json(); if (d.ok) location.href = '/dashboard'; else $('#err').textContent = d.error; };
</script>`);

http.createServer(async (req, res) => {
  const c = cookies(req); const s = sessions.get(c.sid);
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/' || url.pathname === '/login') return res.end(loginPage);

  if (url.pathname === '/api/otp/send' && req.method === 'POST') {
    const { email } = await body(req);
    if (!email) return json(res, 400, { ok: false, error: 'email required' });
    const code = String(randomInt(0, 1e6)).padStart(6, '0');
    otps.set(email, { code, attempts: 0, exp: Date.now() + 5 * 60e3 });
    await mail.sendMail({ from: 'no-reply@demo.app', to: email, subject: 'Your Demo login code', text: `Your OTP is ${code}. It expires in 5 minutes.` });
    const sid = randomBytes(8).toString('hex');
    sessions.set(sid, { email, verified: false });
    return json(res, 200, SECURE ? { ok: true } : { ok: true, debug: { otp: code } }, { 'set-cookie': `sid=${sid}; Path=/; HttpOnly` });
  }

  if (url.pathname === '/api/otp/verify' && req.method === 'POST') {
    const { email, otp } = await body(req);
    const rec = otps.get(email);
    if (!rec) return json(res, 400, { ok: false, error: 'No OTP requested' });
    if (SECURE && rec.attempts >= 5) return json(res, 429, { ok: false, error: 'Too many attempts' });
    if (Date.now() > rec.exp) return json(res, 400, { ok: false, error: 'OTP expired' });
    if (otp !== rec.code) { rec.attempts++; return json(res, 401, { ok: false, error: 'Invalid OTP' }); }
    if (SECURE) otps.delete(email);
    const sid = randomBytes(8).toString('hex');
    sessions.set(sid, { email, verified: true });
    return json(res, 200, { ok: true }, { 'set-cookie': `sid=${sid}; Path=/; HttpOnly` });
  }

  const authed = s && (s.verified || !SECURE); // bug: unverified session accepted when not SECURE
  if (url.pathname === '/api/me') return authed ? json(res, 200, { email: s.email, plan: 'pro' }) : json(res, 401, { error: 'login required' });

  if (!s?.verified && ['/dashboard', '/profile'].includes(url.pathname)) { res.writeHead(302, { location: '/login' }); return res.end(); }
  if (url.pathname === '/dashboard') return res.end(html('Dashboard', `<h1>Dashboard</h1><p id="who"></p><a href="/profile">Profile</a>
    <script>fetch('/api/me').then(r=>r.json()).then(d=>who.textContent='Signed in as '+d.email)</script>`));
  if (url.pathname === '/profile') return res.end(html('Profile', `<h1>Profile</h1>
    <form id="p"><label for="fullname">Full name</label><input id="fullname" name="name"><label for="phone">Phone</label><input id="phone" name="phone" type="tel"><button>Save</button></form><p id="msg"></p>
    <script>p.onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/profile',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:fullname.value,phone:phone.value})});msg.textContent=r.ok?'Saved':'Error '+r.status}</script>`));
  if (url.pathname === '/api/profile' && req.method === 'POST') {
    const d = await body(req);
    if (!SECURE && String(d.name).length > 255) return json(res, 500, { error: 'DB error: value too long for column name' });
    if (d.phone && !/^[0-9+ ]{7,15}$/.test(d.phone)) return json(res, 400, { error: 'invalid phone' });
    return json(res, 200, { ok: true });
  }
  res.writeHead(404); res.end(html('404', 'Not found'));
}).listen(PORT, () => console.log(`otp demo on :${PORT} ${SECURE ? '(secure)' : '(buggy)'}`));
