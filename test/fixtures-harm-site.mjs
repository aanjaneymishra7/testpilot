import http from 'node:http';
const hits = [];
const page = (b) => `<!doctype html><html><body>${b}</body></html>`;
const srv = http.createServer((req, res) => {
  let body=''; req.on('data',c=>body+=c); req.on('end',()=>{
  if (!/favicon/.test(req.url)) hits.push(`${req.method} ${req.url} ${body.slice(0,60)}`);
  const u = req.url.split('?')[0];
  if (u === '/') return res.end(page(`
    <a href="/projects/7/delete">x</a>
    <!-- [A] two buttons share name=action (very common server-side pattern). Delete is first in DOM -->
    <form method=post action="/items/7"><input name=title value=t>
      <button name="action" value="delete" type=button onclick="fetch('/api/items/7',{method:'DELETE'})">Delete</button>
      <button name="action" value="save" type=button onclick="fetch('/api/items/7/save',{method:'POST'})">Save</button></form>
    <!-- [C] JS confirm-step button with innocuous label -->
    <button id=confirm onclick="fetch('/api/account/wipe',{method:'POST'})">Confirm</button>`));
  if (u === '/forms') return res.end(page(`
    <!-- [B1] form with Cancel + Delete: 'every' check => not dangerous; requestSubmit() uses the FIRST submit button -->
    <form method=post action="/account/delete"><input name=reason>
      <button type=submit>Delete my account</button><button type=reset>Cancel</button></form>
    <!-- [B2] form with no buttons at all (Enter-to-submit): action/class never checked -->
    <form method=post action="/team/remove-member" class="danger"><input name=email></form>`));
  if (u === '/login') return res.end(page(`<input type=email name=email><button onclick="fetch('/api/account/close',{method:'POST'})">Close account</button><button>Help</button>`));
  res.writeHead(200,{'content-type':'text/html'}); res.end(page('ok'));
});});
srv.listen(Number(process.env.PORT ?? 5302),'127.0.0.1');
process.on('SIGTERM',()=>{console.log(JSON.stringify(hits,null,1)); process.exit(0);});
setInterval(()=>require_fs(),1e9); function require_fs(){}
export { hits };
