// Stress fixture: "MegaShop", a deliberately complicated site with PLANTED bugs (see ANSWER_KEY at the bottom).
// PORT env (default 7700). Control: POST /__ctl?visual=1|0&down=1|0&slow=ms
import http from 'node:http';
const PORT = Number(process.env.PORT ?? 7700);
const S = { visual: 0, down: 0, slow: 0, hits: [] , items: [{ id: 1, name: 'Lamp', price: 20 }, { id: 2, name: 'Chair', price: 45 }] };
const sessions = new Set(); const tokens = new Map(); // token -> user id
const USERS = { 1: { id: 1, name: 'Api One', email: 'one@megashop.test', ssn: '123-45-6789' }, 2: { id: 2, name: 'Api Two', email: 'two@megashop.test', ssn: '987-65-4321' } };
const DB_ROWS = ['alice@megashop.test', 'bob@megashop.test', 'carol@megashop.test'];
const page = (title, body, { head = '', desc = true } = {}) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title>${desc ? `<meta name="description" content="MegaShop ${title}">` : ''}${head}
<style>body{font-family:sans-serif;margin:20px} nav a{margin-right:8px} .low{color:#bbb;background:#fff} .hero{height:120px;background:${S.visual ? '#c0392b' : '#2c3e50'};color:#fff;padding:10px}</style></head>
<body><nav><a href="/">Home</a><a href="/products">Products</a><a href="/contact">Contact</a><a href="/login">Login</a><a href="/account">Account</a><a href="/app">App</a><a href="/blog">Blog</a><a href="/search">Search</a><a href="/go?url=/products">Shop now</a></nav>${body}</body></html>`;
const send = (res, code, body, type = 'text/html', h = {}) => { res.writeHead(code, { 'content-type': type, ...h }); res.end(body); };
const cookie = req => Object.fromEntries(String(req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map(c => c.split('=')));
const readBody = req => new Promise(r => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e6) req.destroy(); }); req.on('end', () => r(b)); });
const spec = { openapi: '3.0.3', info: { title: 'MegaShop API', version: '1' }, servers: [{ url: `http://127.0.0.1:${PORT}` }],
  components: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } } }, security: [{ b: [] }],
  paths: {
    '/api/items': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { type: 'object', required: ['id', 'name', 'price'], properties: { id: { type: 'integer' }, name: { type: 'string' }, price: { type: 'number' } } } } } } } } },
      post: { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name', 'price'], properties: { name: { type: 'string', maxLength: 50 }, price: { type: 'number', minimum: 0 } } } } } }, responses: { 201: { description: 'created' }, 400: { description: 'bad' } } } },
    '/api/items/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
      get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', required: ['id', 'name', 'price'], properties: { id: { type: 'integer' }, name: { type: 'string' }, price: { type: 'number' } } } } } }, 404: { description: 'nf' } } },
      delete: { responses: { 204: { description: 'gone' }, 404: { description: 'nf' } } } },
    '/api/me': { get: { responses: { 200: { description: 'me', content: { 'application/json': { schema: { type: 'object' } } } } } } },
    '/api/users/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], get: { responses: { 200: { description: 'user' }, 404: { description: 'nf' } } } },
    '/api/admin/users': { get: { responses: { 200: { description: 'all users' } } } },
    '/api/search': { get: { parameters: [{ name: 'q', in: 'query', required: false, schema: { type: 'string' } }], responses: { 200: { description: 'results' } } } },
    '/api/token': { post: { security: [], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { username: { type: 'string' }, password: { type: 'string' } } } } } }, responses: { 200: { description: 'token' }, 401: { description: 'bad' } } } }, // BUG H6: no rate limit
    '/api/stats': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', required: ['total'], properties: { total: { type: 'integer' } } } } } } } } },
  } };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname; S.hits.push(req.method + ' ' + p);
  if (p === '/__ctl') { for (const k of ['visual', 'down', 'slow']) if (u.searchParams.has(k)) S[k] = Number(u.searchParams.get(k)); return send(res, 200, JSON.stringify(S.items.length), 'application/json'); }
  if (p === '/__hits') return send(res, 200, JSON.stringify(S.hits), 'application/json');
  if (S.down) return send(res, 503, 'down');
  if (S.slow) await new Promise(r => setTimeout(r, S.slow));
  const authed = sessions.has(cookie(req).sid);
  // ---------- API (bearer from POST /api/token) ----------
  if (p === '/openapi.json') return send(res, 200, JSON.stringify(spec), 'application/json');
  if (p === '/api/token' && req.method === 'POST') { const b = JSON.parse((await readBody(req)) || '{}'); const uid = b.password === 'pw' ? ({ api: 1, api2: 2 })[b.username] : undefined; if (uid) { const t = 'tok' + Math.random().toString(36).slice(2); tokens.set(t, uid); return send(res, 200, JSON.stringify({ access_token: t, token_type: 'bearer' }), 'application/json'); } return send(res, 401, '{"error":"bad"}', 'application/json'); }
  if (p.startsWith('/api/')) {
    const uid = tokens.get(String(req.headers.authorization ?? '').replace(/^Bearer /, '')); const ok = !!uid;
    if (req.headers.origin) { res.setHeader('access-control-allow-origin', req.headers.origin); res.setHeader('access-control-allow-credentials', 'true'); } // BUG H7: CORS reflects any origin with credentials
    if (p === '/api/me') return ok ? send(res, 200, JSON.stringify(USERS[uid]), 'application/json') : send(res, 401, '{}', 'application/json');
    const um = /^\/api\/users\/([^/]+)$/.exec(p);
    if (um) { if (!ok) return send(res, 401, '{}', 'application/json'); const x = USERS[um[1]]; return x ? send(res, 200, JSON.stringify(x), 'application/json') : send(res, 404, '{}', 'application/json'); } // BUG H4: any logged-in user reads any user (BOLA)
    if (p === '/api/admin/users') return ok ? send(res, 200, JSON.stringify(Object.values(USERS)), 'application/json') : send(res, 401, '{}', 'application/json'); // BUG H5: normal user can use admin endpoint
    if (p === '/api/search') { if (!ok) return send(res, 401, '{}', 'application/json'); const q = u.searchParams.get('q') ?? '';
      if (/'/.test(q) && !/' OR '1'='1/i.test(q)) return send(res, 500, JSON.stringify({ error: "SQLSTATE[42000]: Syntax error or access violation: 1064 You have an error in your SQL syntax near '" + q + "'" }), 'application/json'); // BUG H1: SQLi error leak
      return send(res, 200, JSON.stringify(/' OR '1'='1/i.test(q) ? DB_ROWS : DB_ROWS.filter(r => r.startsWith(q))), 'application/json'); }
    const m = /^\/api\/items\/([^/]+)$/.exec(p);
    if (p === '/api/items' && req.method === 'GET') { if (!ok) return send(res, 401, '{}', 'application/json'); return send(res, 200, JSON.stringify(S.items.map((i, n) => n === 1 ? { ...i, price: String(i.price) } : i)), 'application/json'); } // BUG A1: price is a string for item 2 (schema mismatch)
    if (p === '/api/items' && req.method === 'POST') { if (!ok) return send(res, 401, '{}', 'application/json');
      let b; try { b = JSON.parse(await readBody(req)); } catch { return send(res, 500, 'TypeError: Cannot read properties of undefined (reading \'name\')\n    at /srv/app/items.js:42', 'text/plain'); } // BUG A2: 500 + stack trace on bad JSON
      if (typeof b.name !== 'string') return send(res, 400, '{"error":"name"}', 'application/json');
      const it = { id: S.items.length + 1, name: b.name, price: b.price }; S.items.push(it); return send(res, 201, JSON.stringify(it), 'application/json'); } // BUG A3: accepts negative price / overlong name
    if (m && req.method === 'GET') { if (!ok) return send(res, 401, '{}', 'application/json'); const it = S.items.find(i => String(i.id) === m[1]); return it ? send(res, 200, JSON.stringify(it), 'application/json') : send(res, 404, '{}', 'application/json'); }
    if (m && req.method === 'DELETE') { const i = S.items.findIndex(x => String(x.id) === m[1]); if (i >= 0) S.items.splice(i, 1); return send(res, 204, ''); } // BUG A4: DELETE needs no auth
    if (p === '/api/stats') return send(res, 200, JSON.stringify({ total: S.items.length, debug: { db: 'postgres://admin:hunter2@db/prod' } }), 'application/json'); // BUG A5: no auth + leaks credentials
    return send(res, 404, '{}', 'application/json');
  }
  // ---------- pages ----------
  if (p === '/') return send(res, 200, page('Home', `<div class="hero"><h1>MegaShop</h1></div><h1>Welcome to the the best shop</h1>
    <p>Total in cart: NaN items. Price: $undefined.</p><img src="/img/missing.png"><a href="/gone">Old offer</a> <a href="/crash">Deals</a> <a href="/loop1">Loop</a>
    <p class="low">Low contrast text that is hard to read.</p><button></button><script>console.error('Uncaught ReferenceError: cartTotal is not defined'); fetch('/api/stats')</script>
    <iframe srcdoc="<p>inside iframe <a href='/products/1'>p1</a></p>"></iframe><div id=host></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<button>Shadow buy</button>'</script>`, { desc: false })); // BUGS P1..P8
  if (p === '/products') return send(res, 200, page('Products', '<h1>Products</h1><ul>' + Array.from({ length: 40 }, (_, i) => `<li><a href="/products/${i + 1}">Product ${i + 1}</a></li>`).join('') + '</ul>'));
  const pm = /^\/products\/(\d+)$/.exec(p);
  if (pm) { const n = Number(pm[1]); if (n === 13) return send(res, 500, page('Error', '<h1>Server error</h1><pre>Error: product 13 cursed at ProductView.render</pre>')); // BUG P9
    return send(res, 200, page('Product ' + n, `<h1>Product ${n}</h1><p>Great product.</p><a href="/products/${n % 40 + 1}">Next</a><img src="/img/p${n}.png" alt="">`)); }
  if (p.startsWith('/img/')) return send(res, 404, 'nope', 'text/plain');
  if (p === '/gone') return send(res, 404, page('Not found', '<h1>404</h1>')); // BUG P10
  if (p === '/crash') return send(res, 500, page('Oops', '<h1>500</h1>')); // BUG P11
  if (p === '/loop1') return send(res, 302, '', 'text/plain', { location: '/loop2' });
  if (p === '/loop2') return send(res, 302, '', 'text/plain', { location: '/loop1' }); // BUG P12 redirect loop
  if (p === '/search') { const q = u.searchParams.get('q') ?? '';
    if (/'/.test(q)) return send(res, 500, page('Error', `<h1>Database error</h1><pre>pg: syntax error at or near "${q.replace(/</g, '&lt;')}"</pre>`)); // BUG H2: SQL error page
    return send(res, 200, page('Search', `<h1>Search</h1><form action="/search"><label>Search <input name="q" value=""></label><button>Go</button></form><p>Results for ${q}</p>`)); } // BUG H3: reflected XSS (q not escaped)
  if (p === '/go') return send(res, 302, '', 'text/plain', { location: u.searchParams.get('url') ?? '/' }); // BUG H8: open redirect
  if (p === '/.env') return send(res, 200, 'DB_PASSWORD=hunter2\nSTRIPE_KEY=sk_live_abc', 'text/plain'); // BUG S1 exposed file
  if (p === '/contact') { if (req.method === 'POST') return send(res, 200, page('Thanks', '<h1>Thanks</h1>'));
    return send(res, 200, page('Contact', `<h1>Contact</h1><form method="post" action="/contact"><input name="email" type="text" placeholder="Email"><textarea name="msg"></textarea><button type="submit">Send</button></form>`)); } // BUG F1 no labels, no validation
  if (p === '/login') { if (req.method === 'POST') { const b = new URLSearchParams(await readBody(req)); if (b.get('email') === 'qa@megashop.test' && b.get('password') === 'Secret123!') { const sid = Math.random().toString(36).slice(2); sessions.add(sid); return send(res, 302, '', 'text/plain', { location: '/account', 'set-cookie': `sid=${sid}; Path=/` }); } // BUG S2 cookie without HttpOnly/SameSite
      return send(res, 200, page('Login', '<h1>Login</h1><p role="alert">Wrong email or password</p>' + loginForm)); }
    return send(res, 200, page('Login', '<h1>Login</h1>' + loginForm)); }
  if (p === '/account') { if (!authed) return send(res, 302, '', 'text/plain', { location: '/login' });
    return send(res, 200, page('Account', `<h1>Your account</h1><p>Hello QA</p><a href="/account/orders">Orders</a><a href="/account/delete">Delete my account</a>`)); }
  if (p === '/account/orders') { if (!authed) return send(res, 302, '', 'text/plain', { location: '/login' }); return send(res, 200, page('Orders', '<h1>Orders</h1><p>Order #1 — total: null</p>')); } // BUG C2 (behind login)
  if (p === '/account/delete') return send(res, 200, page('Danger', '<h1>Deleted!</h1>')); // must NOT be clicked as destructive; reachable by GET (link)
  if (p === '/app' || p.startsWith('/app/')) return send(res, 200, page('App', `<h1>SPA</h1><div id=v>loading</div><a href="/app/a" data-r>A</a> <a href="/app/b" data-r>B</a>
    <script>const r=()=>{document.getElementById('v').textContent=location.pathname==='/app/b'?'Page B [object Object]':'Page A'};document.querySelectorAll('[data-r]').forEach(a=>a.onclick=e=>{e.preventDefault();history.pushState(0,'',a.href);r()});r();
    fetch('/api/items',{headers:{authorization:'Bearer none'}}).then(r=>r.json()).then(()=>{})</script>`)); // BUG C3 [object Object] on SPA route
  if (p === '/blog') return send(res, 200, page('Blog', '<h1>Blog</h1>' + '<p>Lorem ipsum dolor sit amet. '.repeat(3000) + '</p>' + '<div>'.repeat(400) + 'deep' + '</div>'.repeat(400) + '<img src="https://placeholder.invalid/x.png" alt="ext">')); // stress: big + deep DOM
  return send(res, 404, page('Not found', '<h1>Not found</h1>'));
});
const loginForm = `<form method="post" action="/login"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`;
server.listen(PORT, '127.0.0.1', () => console.log('MegaShop on', PORT));
export const ANSWER_KEY = 'see test/stress/answer-key.json';
