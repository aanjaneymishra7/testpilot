// Deliberately buggy demo app: unauthenticated API, IDOR, 500 on bad input, broken link, JS error.
import http from 'node:http';
const users = { 1: { id: 1, name: 'Asha' }, 2: { id: 2, name: 'Ravi (private)' } };
const page = (body) => `<!doctype html><html><head><title>Demo</title></head><body><nav><a href="/">Home</a> <a href="/contact">Contact</a> <a href="/old-page">Old</a></nav>${body}</body></html>`;
http.createServer((req, res) => {
  const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/') { res.end(page(`<h1>Home</h1><div id=u></div><script>fetch('/api/users/1').then(r=>r.json()).then(u=>u.id&&(document.getElementById('u').textContent=u.name));</script>`)); return; }
  if (req.url === '/contact') { res.end(page(`<form id=f><label for=email>Email</label><input id=email name=email type=email><label for=msg>Message</label><textarea id=msg name=msg></textarea><button type=submit>Send</button></form><script>document.getElementById('f').onsubmit=e=>{e.preventDefault();fetch('/api/contact',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:email.value,msg:msg.value})}).then(()=>{undefinedFn()})}</script>`)); return; }
  const m = req.url.match(/^\/api\/users\/(\d+)$/);
  if (m) return users[m[1]] ? json(200, users[m[1]]) : json(404, { error: 'nf' });
  if (req.url === '/api/contact' && req.method === 'POST') {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      const d = JSON.parse(b);
      if (typeof d.msg !== 'string' || d.msg.length > 5000) return json(500, { error: 'crash' }); // missing validation
      json(200, { ok: true, received: d.email.toLowerCase() });
    }); return;
  }
  res.writeHead(404); res.end(page('Not found'));
}).listen(5055);
