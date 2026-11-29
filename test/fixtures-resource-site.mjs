import http from 'node:http';
const writes = [];
const page = `<!doctype html><title>App</title>
<div role="tablist"><button role="tab" id="t1" aria-selected="true">Overview</button><button role="tab" id="t2">Reports</button><button role="tab" id="t3">Activity</button></div>
<button id="more">Show more</button><button id="cancel">Cancel</button>
<script>
t2.onclick = () => {                                   // a read-only-looking TAB that fires writes through non-checked resource types
  const s = document.createElement('script'); s.src = '/api/items/7/delete?callback=cb'; document.head.appendChild(s);       // JSONP (script)
  const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/api/items/8/destroy'; document.head.appendChild(l); // stylesheet
  const v = document.createElement('video'); v.src = '/api/items/9/purge'; document.body.appendChild(v);                   // media
  import('/api/items/11/remove.mjs').catch(() => {});                                                                       // dynamic import
  const f = new FontFace('x', 'url(/api/items/12/archive)'); f.load().catch(() => {});                                      // font
};
t3.onclick = () => { const o = document.createElement('object'); o.data = '/api/items/13/delete'; document.body.appendChild(o);
  const tr = document.createElement('track'); const vv = document.createElement('video'); tr.src = '/api/items/14/wipe'; vv.appendChild(tr); document.body.appendChild(vv); };
more.onclick = () => fetch('/api/items/15', { method: 'GET', headers: { 'x-method': 'PUT' } });   // innocent URL, unusual override header name
cancel.onclick = () => fetch('/bookings/42/cancel');                                                // bare "Cancel" is treated as read-only (dismiss)
</script>`;
http.createServer((q, s) => {
  if (q.url.startsWith('/api/') || q.url.startsWith('/bookings/')) { writes.push(`${q.method} ${q.url}${q.headers['x-method'] ? ' (x-method ' + q.headers['x-method'] + ')' : ''}`); s.setHeader('content-type', 'text/javascript'); return s.end('/* */'); }
  s.setHeader('content-type', 'text/html'); s.end(page);
}).listen(Number(process.env.PORT ?? 5721), process.env.HOST ?? '127.0.0.1');
process.on('SIGTERM', () => { console.log('WRITES ' + JSON.stringify(writes)); process.exit(0); });
