/** Phase 9 step 1: Anthropic + OpenAI clients against local stand-ins (request shape, parsing, retry, errors, key hygiene). */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http';
import { AiClient, readAiConfig, AiError } from '../src/ai/provider.js';

const KEY = 'sk-test-SECRET-0123456789abcdef';
function stub(handler: (req: { url: string; headers: http.IncomingHttpHeaders; body: any }, res: http.ServerResponse) => void) {
  const seen: any[] = [];
  const s = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => { const req = { url: q.url!, headers: q.headers, body: b ? JSON.parse(b) : undefined }; seen.push(req); handler(req, r); }); });
  return new Promise<{ base: string; seen: any[]; close: () => void }>(res => s.listen(0, '127.0.0.1', () => res({ base: `http://127.0.0.1:${(s.address() as any).port}`, seen, close: () => s.close() })));
}
const env = (o: Record<string, string>) => ({ TP_DEV: '1', AI_API_KEY: KEY, ...o });

test('config: off when unset; refuses half/invalid setups; defaults per provider', () => {
  assert.equal(readAiConfig({}), null);
  assert.throws(() => readAiConfig({ AI_PROVIDER: 'gemini' }), /anthropic or openai/);
  assert.throws(() => readAiConfig({ AI_PROVIDER: 'openai' }), /needs AI_API_KEY/);
  assert.throws(() => readAiConfig({ AI_PROVIDER: 'openai', AI_API_KEY: KEY, AI_BASE_URL: 'http://evil.test' }), /https/);
  assert.equal(readAiConfig({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: KEY })!.model, 'claude-sonnet-5-5');
  assert.equal(readAiConfig({ AI_PROVIDER: 'openai', OPENAI_API_KEY: KEY, AI_MODEL: 'gpt-x' })!.model, 'gpt-x');
});

test('anthropic: Messages API shape, text blocks joined', async () => {
  const s = await stub((_q, r) => r.end(JSON.stringify({ content: [{ type: 'text', text: 'Hello ' }, { type: 'tool_use' }, { type: 'text', text: 'world' }] })));
  try {
    const out = await new AiClient(readAiConfig(env({ AI_PROVIDER: 'anthropic', AI_BASE_URL: s.base }))!).complete({ system: 'sys', user: 'hi', maxTokens: 99999 });
    assert.equal(out, 'Hello world');
    const q = s.seen[0];
    assert.deepEqual([q.url, q.headers['x-api-key'], q.headers['anthropic-version'], q.headers.authorization], ['/v1/messages', KEY, '2023-06-01', undefined]);
    assert.deepEqual([q.body.system, q.body.messages, q.body.max_tokens], ['sys', [{ role: 'user', content: 'hi' }], 4000], 'max tokens capped');
  } finally { s.close(); }
});

test('openai: Chat Completions shape, retry once on 429, error messages never contain the key or raw body', async () => {
  let n = 0;
  const s = await stub((q, r) => {
    if (q.body.messages[1].content === 'retry' && n++ === 0) { r.statusCode = 429; return r.end('{}'); }
    if (q.body.messages[1].content === 'bad') { r.statusCode = 401; return r.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } })); }
    if (q.body.messages[1].content === 'empty') return r.end(JSON.stringify({ choices: [{ message: { content: '' } }] }));
    if (q.body.messages[1].content === 'huge') return r.end('x'.repeat(600 * 1024));
    r.end(JSON.stringify({ choices: [{ message: { content: 'ok:' + q.body.messages[1].content } }] }));
  });
  try {
    const c = new AiClient(readAiConfig(env({ AI_PROVIDER: 'openai', AI_BASE_URL: s.base }))!);
    assert.equal(await c.complete({ system: 's', user: 'retry' }), 'ok:retry');
    const q = s.seen[0]; assert.deepEqual([q.url, q.headers.authorization, q.body.messages[0]], ['/v1/chat/completions', `Bearer ${KEY}`, { role: 'system', content: 's' }]);
    for (const [u, re] of [['bad', /rejected the API key/], ['empty', /empty answer/], ['huge', /too large/]] as const) {
      const e = await c.complete({ system: 's', user: u }).then(() => null, (x: Error) => x);
      assert.ok(e instanceof AiError && re.test(e.message), u + ': ' + e?.message);
      assert.ok(!e!.message.includes(KEY) && !e!.message.includes('Incorrect'), 'no key / raw provider text in errors');
    }
    await assert.rejects(c.complete({ system: 'x'.repeat(70_000), user: '' }), /too large/);
    s.close();
    const down = await c.complete({ system: 's', user: 'x' }).then(() => null, (x: Error) => x);
    assert.match(down!.message, /Could not reach/); assert.ok(!down!.message.includes(KEY));
  } finally { s.close(); }
});
