import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { Duplex } from 'node:stream';
import { assertUrlAllowed, type GuardOptions } from './guard.js';
import { createRunInterceptor } from './mitm.js';

/**
 * Egress proxy for the browser: the ONE place every byte the browser sends must cross.
 *  - Every connection is checked with the URL guard and goes to the exact IP we validated (defeats DNS rebinding),
 *    only on allowed ports, and only for callers that know this run's proxy password.
 *  - HTTPS is decrypted with a per-run key that only this run's Chrome trusts (see mitm.ts), so the safe-mode
 *    policy sees the method and URL of EVERY request: workers, redirects, scripts, fonts, WebSockets (ws:// and wss://).
 *  - Upstream TLS to the real site is verified normally (unless the run explicitly allows insecure staging certs).
 */
export type ProxyPolicy = (method: string, url: string, headers: Record<string, string>) => string | null;

export interface ProxyOptions {
  /** Decrypt HTTPS so the policy sees every request (default true). */
  intercept?: boolean;
  /** Accept invalid upstream certificates (self-signed staging). Default false. ONLY for the site under test (the hosts of
   *  appUrls) and insecureTlsHosts: every other site the page contacts (SSO, payments, CDNs) keeps full certificate checks. */
  insecureTls?: boolean;
  /** Extra hosts the tester owns (apiOrigins) that may also use invalid certificates when insecureTls is on. */
  insecureTlsHosts?: string[];
  /** Called when the real site's certificate is invalid. */
  onTlsError?: (url: string, code: string) => void;
  /** Upstream idle timeout per request (default 30 s): a site that stops answering can't hold connections open. */
  requestIdleMs?: number;
  /** Max simultaneous tunnels (default 256): a page can't exhaust the worker with connections. */
  maxTunnels?: number;
  /** Phase 14: send all allowed traffic through this HTTP proxy (e.g. one in another country). The guard and safe mode
   *  still decide first; the upstream only carries traffic we already allowed. Format: http://[user:pass@]host:port */
  upstream?: string;
}

interface Target { protocol: 'http:' | 'https:'; host: string; port: number; ip: string; }

const flat = (h: http.IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')]));
const hostPort = (host: string, port: number) => (host.includes(':') ? `[${host}]` : host) + `:${port}`;
/** Opens a raw TCP stream to the target: directly to the validated IP, or through the upstream proxy (HTTP CONNECT). */
export function dialTarget(t: { host: string; port: number; ip: string }, upstream?: string, timeoutMs = 15_000): Promise<net.Socket> {
  if (!upstream) return new Promise((res, rej) => { const s = net.connect(t.port, t.ip); s.once('connect', () => res(s)); s.once('error', rej); s.setTimeout(timeoutMs, () => { s.destroy(); rej(new Error('timeout')); }); });
  const u = new URL(upstream);
  return new Promise((res, rej) => {
    const s = net.connect(Number(u.port || 80), u.hostname); let buf = Buffer.alloc(0);
    const fail = (e: Error) => { s.destroy(); rej(e); };
    s.setTimeout(timeoutMs, () => fail(new Error('upstream proxy timeout')));
    s.once('error', fail);
    s.once('connect', () => {
      const auth = u.username ? `Proxy-Authorization: Basic ${Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64')}\r\n` : '';
      // the HOST NAME is sent (the upstream resolves it in its own network: that's the point of a regional proxy)
      s.write(`CONNECT ${hostPort(t.host, t.port)} HTTP/1.1\r\nHost: ${hostPort(t.host, t.port)}\r\n${auth}\r\n`);
    });
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]); const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 8192) fail(new Error('bad upstream proxy answer')); return; }
      s.off('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(buf.subarray(0, end).toString('latin1'))) return fail(new Error('upstream proxy refused: ' + buf.subarray(0, Math.min(end, 60)).toString('latin1')));
      const rest = buf.subarray(end + 4); if (rest.length) s.unshift(rest);
      s.setTimeout(0); s.off('error', fail); res(s);
    };
    s.on('data', onData);
  });
}

export async function startEgressProxy(opts: GuardOptions, onBlock: (url: string, why: string) => void, appUrls: string[] = [], policy?: ProxyPolicy, popts: ProxyOptions = {}) {
  const intercept = popts.intercept !== false;
  const mitm = intercept ? await createRunInterceptor() : null;
  // Any host: 80/443. Non-standard ports: only for the app's own host:port (local CLI runs with private targets: any port).
  const appHostPorts = new Set(appUrls.flatMap(x => { try { const u = new URL(x); return u.port ? [`${u.hostname.toLowerCase()}:${u.port}`] : []; } catch { return []; } }));
  const bare = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const insecureHosts = new Set([...appUrls.flatMap(x => { try { return [bare(new URL(x).hostname)]; } catch { return []; } }), ...(popts.insecureTlsHosts ?? []).map(bare)]);
  const skipTlsCheck = (host: string) => !!popts.insecureTls && insecureHosts.has(bare(host));
  const username = 'tp';
  const password = randomBytes(24).toString('hex');
  const expected = createHash('sha256').update('Basic ' + Buffer.from(`${username}:${password}`).toString('base64')).digest();
  const authed = (h: string | undefined) => !!h && timingSafeEqual(createHash('sha256').update(h).digest(), expected);
  const NEED_AUTH = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="testpilot"\r\nContent-Length: 0\r\n\r\n';

  const pick = async (url: string) => {
    const u = new URL(url);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!opts.allowPrivate && port !== 80 && port !== 443 && !appHostPorts.has(`${u.hostname.toLowerCase()}:${port}`)) throw new Error(`port ${port} not allowed for ${u.hostname} (80/443, or the app's own host:port)`);
    const ips = await assertUrlAllowed(url, opts);
    if (!ips.length) throw new Error(`cannot resolve ${u.hostname}`);
    return ips[0];
  };

  /** A policy that throws must never take the process down: an error BLOCKS the request (fail closed). */
  const safePolicy = (m: string, u: string, h: Record<string, string>): string | null => {
    if (!policy) return null;
    try { return policy(m, u, h); } catch (e: any) { onBlock(u, `safety check error (${e?.message ?? e}); request blocked`); return 'policy error'; }
  };
  const idleMs = popts.requestIdleMs ?? 30_000;
  const maxTunnels = popts.maxTunnels ?? 256;
  let tunnels = 0;
  const sockets = new Set<net.Socket | Duplex>();
  const track = <S extends net.Socket | Duplex>(s: S): S => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); return s; };

  /** Forwards one (decrypted or plain) HTTP request to the validated target, after the policy check. */
  async function forward(req: http.IncomingMessage, res: http.ServerResponse, t: Target) {
    const url = `${t.protocol}//${hostPort(t.host, t.port)}${req.url?.startsWith('/') ? req.url : '/'}`;
    // Inside a tunnel the Host header must name the host we validated (no "domain fronting" to an unchecked host).
    const hostHdr = String(req.headers.host ?? '').toLowerCase();
    if (hostHdr && hostHdr !== t.host.toLowerCase() && hostHdr !== hostPort(t.host, t.port).toLowerCase() && hostHdr !== `[${t.host}]`.toLowerCase()) {
      onBlock(url, `Host header ${hostHdr} does not match the tunnel ${t.host}`); res.writeHead(421); return res.end();
    }
    const why = safePolicy(req.method ?? 'GET', url, flat(req.headers));
    if (why) { res.writeHead(403, { 'content-type': 'text/plain', 'x-testpilot': 'blocked' }); return res.end('Blocked by TestPilot safe mode'); }
    const headers = { ...req.headers }; delete headers['proxy-connection']; delete headers['proxy-authorization'];
    const o: https.RequestOptions = { host: t.ip, port: t.port, method: req.method, path: req.url, headers, agent: false };
    let sock: net.Socket | undefined;
    if (popts.upstream) { try { sock = await dialTarget(t, popts.upstream); track(sock); } catch { res.socket?.destroy(); return; } }
    const viaUp = sock ? (t.protocol === 'https:' ? { createConnection: () => tls.connect({ socket: sock!, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: !skipTlsCheck(t.host) }) } : { createConnection: () => sock! }) : {};
    const up = t.protocol === 'https:'
      ? https.request({ ...o, ...viaUp, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: !skipTlsCheck(t.host) } as any)
      : http.request({ ...o, ...viaUp } as any);
    up.on('socket', s => track(s as net.Socket));
    up.setTimeout(idleMs, () => { up.destroy(); res.socket?.destroy(); }); // idle upstream: give up like a network timeout
    up.on('response', upRes => { res.writeHead(upRes.statusCode ?? 502, upRes.headers); upRes.pipe(res); }); // redirects come back through us
    up.on('error', (e: any) => {
      if (e?.code && /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME/i.test(e.code)) {
        popts.onTlsError?.(url, e.code); // we know why: say so with a clear 502
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain', 'x-testpilot': 'upstream-error' });
        return res.end();
      }
      // Any other network failure: fail the connection like the network would (so browser fallbacks still work)
      res.socket?.destroy();
    });
    req.pipe(up);
  }

  /** WebSocket upgrade (ws:// or wss://, decrypted): policy first; if allowed, relay raw bytes to the validated IP. */
  function upgrade(req: http.IncomingMessage, client: net.Socket, head: Buffer, t: Target) {
    const url = `${t.protocol === 'https:' ? 'wss' : 'ws'}://${hostPort(t.host, t.port)}${req.url ?? '/'}`;
    const why = safePolicy('GET', url.replace(/^ws/, 'http'), { ...flat(req.headers), upgrade: 'websocket' });
    if (why) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    if (popts.upstream) { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }   // WebSockets aren't relayed through a regional proxy (yet)
    const up = track(t.protocol === 'https:'
      ? tls.connect({ host: t.ip, port: t.port, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: !skipTlsCheck(t.host) })
      : net.connect(t.port, t.ip));
    up.once(t.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^proxy-/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(lines.join('\r\n') + '\r\n\r\n'); if (head?.length) up.write(head);
      up.pipe(client); client.pipe(up);
    });
    up.on('error', () => client.destroy()); client.on('error', () => up.destroy());
    // WebSockets may be quiet for a while, but not forever: 2 minutes of silence ends the relay
    up.setTimeout(120_000, () => { up.destroy(); client.destroy(); });
  }

  // Plain-HTTP proxy requests (absolute URL in the request line)
  const server = http.createServer((req, res) => { handlePlain(req, res).catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); }); });
  async function handlePlain(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!authed(req.headers['proxy-authorization'])) { res.writeHead(407, { 'proxy-authenticate': 'Basic realm="testpilot"' }); return res.end(); }
    let target: URL;
    try { target = new URL(req.url!); } catch { res.writeHead(400); return res.end(); }
    if (target.protocol !== 'http:') { res.writeHead(400); return res.end(); }
    let ip: string;
    try { ip = await pick(target.href); }
    catch (e: any) { onBlock(target.href, e.message); res.writeHead(403, { 'content-type': 'text/plain', 'x-testpilot': 'blocked' }); return res.end('Blocked by TestPilot URL guard'); }
    req.url = target.pathname + target.search;
    await forward(req, res, { protocol: 'http:', host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port || 80), ip });
  }
  server.on('connection', s => track(s));
  server.on('upgrade', (req, sock: net.Socket, head) => { handlePlainUpgrade(req, sock, head).catch(() => sock.destroy()); });
  async function handlePlainUpgrade(req: http.IncomingMessage, sock: net.Socket, head: Buffer) {
    if (!authed(req.headers['proxy-authorization'])) { sock.end(NEED_AUTH); return; }
    let target: URL; try { target = new URL(req.url!); } catch { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    let ip: string;
    try { ip = await pick(target.href.replace(/^ws/, 'http')); } catch (e: any) { onBlock(target.href, e.message); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    req.url = target.pathname + target.search;
    upgrade(req, sock, head, { protocol: 'http:', host: target.hostname, port: Number(target.port || 80), ip });
  }

  // Requests that arrive INSIDE a CONNECT tunnel (decrypted TLS, or plaintext such as ws:// on port 80)
  const inner = http.createServer((req, res) => { forward(req, res, (req.socket as any).tpTarget).catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); }); });
  inner.on('upgrade', (req, sock, head) => { try { upgrade(req, sock as net.Socket, head, (sock as any).tpTarget); } catch { (sock as net.Socket).destroy(); } });
  inner.on('clientError', (_e, s) => s.destroy());

  server.on('connect', (req, client: net.Socket, head) => { handleConnect(req, client, head).catch(() => client.destroy()); });
  async function handleConnect(req: http.IncomingMessage, client: net.Socket, head: Buffer) {
    track(client);
    if (tunnels >= maxTunnels) { client.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
    tunnels++; client.once('close', () => { tunnels--; });
    if (!authed(req.headers['proxy-authorization'])) { client.end(NEED_AUTH); return; }
    const [host, portStr] = (req.url ?? '').split(/:(?=\d+$)/);
    const port = Number(portStr || 443);
    const bare = (host ?? '').replace(/^\[|\]$/g, '');
    const shown = `https://${hostPort(bare, port)}/`;
    let ip: string;
    try { ip = await pick(shown); }
    catch (e: any) { onBlock(shown, e.message); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }

    if (!mitm) { // old behaviour: blind tunnel
      if (popts.upstream) { try { const up = track(await dialTarget({ host: bare, port, ip }, popts.upstream)); client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) up.write(head); up.pipe(client); client.pipe(up); up.on('error', () => client.destroy()); } catch { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } return; }
      const up = track(net.connect(port, ip, () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) up.write(head); up.pipe(client); client.pipe(up); }));
      up.on('error', () => client.destroy());
      return;
    }
    // Behave like the network: only accept the tunnel if the real server accepts a connection on that port.
    // (Chrome tries https:// first for http:// URLs and falls back only if the tunnel FAILS, not if it gets an HTTP 502.)
    const reachable = await new Promise<boolean>(res => {
      if (popts.upstream) { dialTarget({ host: bare, port, ip }, popts.upstream, 10_000).then(s => { s.destroy(); res(true); }, () => res(false)); return; }
      const probe = net.connect({ host: ip, port, timeout: 10_000 }, () => { probe.destroy(); res(true); });
      probe.on('error', () => res(false)); probe.on('timeout', () => { probe.destroy(); res(false); });
    });
    if (!reachable) { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    // Peek at the first byte: 0x16 = TLS handshake (decrypt), anything else = plaintext HTTP (e.g. ws:// on port 80).
    // The bytes are fed through an in-memory Duplex, so nothing that was peeked is lost (Node's HTTP server accepts any Duplex).
    // The tunnel host's certificate is ready BEFORE the handshake: clients send no SNI for IP-address hosts.
    const defaultCtx = await mitm.contextFor(bare).catch(() => null);
    if (!defaultCtx) { client.destroy(); return; }
    const start = (first: Buffer) => {
      const pipeSock = new Duplex({
        read() { client.resume(); },
        write(chunk, _enc, cb) { if (client.destroyed) return cb(); client.write(chunk, cb); },
        final(cb) { client.end(); cb(); },
        destroy(err, cb) { client.destroy(); cb(err); },
      });
      track(pipeSock as any);
      client.on('data', d => { if (!pipeSock.push(d)) client.pause(); });
      client.on('end', () => pipeSock.push(null));
      client.on('close', () => pipeSock.destroy());
      pipeSock.push(first);
      if (first[0] === 0x16) {
        const tlsSock = track(new tls.TLSSocket(pipeSock as any, {
          isServer: true, ALPNProtocols: ['http/1.1'], secureContext: defaultCtx,
          SNICallback: (sni, cb) => { mitm.contextFor(sni || bare).then(ctx => cb(null, ctx), e => cb(e)); },
        }));
        (tlsSock as any).tpTarget = { protocol: 'https:', host: bare, port, ip } satisfies Target;
        // SNI must name the host the tunnel was opened (and checked) for
        tlsSock.once('secure', () => { const sni = (tlsSock as any).servername; if (sni && sni.toLowerCase() !== bare.toLowerCase()) { onBlock(shown, `TLS SNI ${sni} does not match the tunnel ${bare}`); tlsSock.destroy(); } });
        inner.emit('connection', tlsSock);
      } else {
        (pipeSock as any).tpTarget = { protocol: 'http:', host: bare, port, ip } satisfies Target;
        inner.emit('connection', pipeSock);
      }
    };
    if (head?.length) start(head); else client.once('data', start);
  }

  // Slow clients can't park requests either
  for (const s of [server, inner]) { s.headersTimeout = 15_000; s.requestTimeout = 120_000; s.keepAliveTimeout = 5_000; }
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    /** Pass to launchBrowser({ proxy }): Playwright answers the 407 challenge. '<-loopback>' forces even localhost through us. */
    proxy: { server: `http://127.0.0.1:${port}`, username, password, bypass: '<-loopback>' },
    /** Chrome flags: no WebRTC around the proxy, and trust ONLY this run's interception key. */
    chromeArgs: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', ...(mitm ? [mitm.chromeArg] : [])],
    authHeader: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64'),
    /** Destroys every connection (tunnels included) and never waits more than 2 s. */
    close: () => new Promise<void>(r => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.(); inner.closeAllConnections?.();
      const t = setTimeout(r, 2000); t.unref?.();
      server.close(() => { clearTimeout(t); r(); });
    }),
  };
}
