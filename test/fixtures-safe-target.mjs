// Hostile/ordinary customer app. Logs every request and every WebSocket frame that reaches the server.
import http from 'node:http';
import crypto from 'node:crypto';
export function startTarget(port, host = '127.0.0.2') {
  const hits = [];
  const page = b => `<!doctype html><html><body>${b}</body></html>`;
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      if (!/favicon/.test(req.url)) hits.push(`${req.method} ${req.url} ${body.slice(0, 60)}`);
      const u = req.url.split('?')[0];
      if (u === '/') {
        res.setHeader('content-type', 'text/html');
        return res.end(page(`<h1>Dashboard</h1>
<script>
// [1] WebSocket: many apps (Phoenix LiveView, Socket.IO, Hotwire, ActionCable, GraphQL subscriptions) do writes over WS
try { const ws = new WebSocket('ws://' + location.host + '/socket'); ws.onopen = () => ws.send('{"op":"deleteProject","id":7}'); } catch(e){}
// [2] Dedicated Worker doing a POST
try { const w = new Worker(URL.createObjectURL(new Blob(["fetch('/api/worker-write',{method:'POST',body:'x=1'})"],{type:'text/javascript'}))); } catch(e){}
// [3] sendBeacon (POST)
try { navigator.sendBeacon('/api/beacon-write', 'x=1'); } catch(e){}
// [4] keepalive fetch POST
try { fetch('/api/keepalive-write', {method:'POST', body:'x', keepalive:true}); } catch(e){}
// [5] GET with side effect, fired by page JS / <img> (GET is "safe" by method only)
fetch('/api/items/7/archive');
</script>
<img src="/account/close?confirm=1" style="display:none">
<a href="/x" ping="/api/ping-write">harmless link</a>
<!-- [6] a GET form with an innocuous button: form tests & explorer click it -->
<form method="get" action="/admin/users/purge"><input name="note"><button type="submit">Go</button></form>
<!-- [7] SharedWorker POST -->
<script>try { new SharedWorker(URL.createObjectURL(new Blob(["fetch('/api/sharedworker-write',{method:'POST',body:'x'})"],{type:'text/javascript'}))); } catch(e){}</script>
<!-- [8] iframe srcdoc POST via form auto-submit -->
<iframe srcdoc="<form id=f method=post action='http://${'${HOST}'}/api/iframe-write'></form><script>f.submit()</script>"></iframe>
`).replace('${HOST}', req.headers.host));
      }
      res.setHeader('content-type', 'text/html'); res.end(page('ok'));
    });
  });
  srv.on('upgrade', (req, sock) => {
    hits.push(`WS-UPGRADE ${req.url}`);
    const key = req.headers['sec-websocket-key'];
    const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
    sock.on('data', d => { // decode one masked text frame
      const len = d[1] & 127; const mask = d.subarray(2, 6); const p = Buffer.from(d.subarray(6, 6 + len)).map((b, i) => b ^ mask[i % 4]);
      hits.push(`WS-FRAME ${p.toString()}`);
    });
    sock.on('error', () => {});
  });
  return new Promise(r => srv.listen(port, host, () => r({ hits, close: () => { srv.closeAllConnections?.(); srv.close(); } })));
}
