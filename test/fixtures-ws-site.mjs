import http from 'node:http';
import { createHash } from 'node:crypto';
const writes = [];
const page = `<!doctype html><title>App</title>
<button id="save">Save</button><button id="refresh">Refresh list</button><button id="star">Add to favourites</button>
<form id="f" method="get" action="/items/7"><input name="title" value="x"><button>Apply</button></form>
<script>
const ws = new WebSocket('ws://' + location.host + '/live');
save.onclick = () => ws.send(JSON.stringify({ op: 'deleteItem', id: 7 }));            // WS frame: invisible to request interception
refresh.onclick = () => fetch('/api/items/7?_method=DELETE');                          // GET with method override in query
star.onclick = () => { fetch('/api/items/7/archive', { method: 'GET', headers: { 'X-HTTP-Method-Override': 'DELETE' } }); navigator.sendBeacon('/api/track', 'x'); new Image().src = '/api/items/8/destroy?via=img'; };
</script>`;
const srv = http.createServer((q, s) => {
  if (q.url.startsWith('/api/') || q.url.startsWith('/items/')) {
    const m = q.headers['x-http-method-override'] || (q.url.match(/_method=(\w+)/) || [])[1];
    if (q.method !== 'GET' || m || /destroy|archive/.test(q.url) || /title=/.test(q.url)) writes.push(`${q.method} ${q.url}${m ? ' (override ' + m + ')' : ''}`);
    return s.end('{}');
  }
  s.setHeader('content-type', 'text/html'); s.end(page);
});
srv.on('upgrade', (q, sock) => {
  const key = createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  sock.on('data', buf => { // decode one masked text frame
    const len = buf[1] & 127, off = len === 126 ? 4 : 2; const mask = buf.slice(off, off + 4); const data = buf.slice(off + 4).map((b, i) => b ^ mask[i % 4]);
    writes.push('WS ' + data.toString());
  });
});
srv.listen(Number(process.env.PORT ?? 5701), '127.0.0.1');
process.on('SIGTERM', () => { console.log('WRITES ' + JSON.stringify(writes)); process.exit(0); });
