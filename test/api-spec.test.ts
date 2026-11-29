/** Phase 2B step 1: spec import. Pure parsing: no database, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSpec, fromTraffic, parseDocument, templatePath, SpecError, LIMITS } from '../src/api-testing/spec.js';

const OA3 = {
  openapi: '3.0.3', info: { title: 'Shop API' }, servers: [{ url: 'https://api.shop.io/v1' }], security: [{ bearer: [] }],
  paths: {
    '/users/{id}': {
      parameters: [{ name: 'id', in: 'path', schema: { type: 'integer' } }],
      get: { summary: 'Get user', parameters: [{ name: 'fields', in: 'query', schema: { type: 'string' } }], responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } }, 404: { description: 'nope' } } },
      patch: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' }, example: { name: 'x' } } } }, responses: { 200: {} } },
    },
    '/health': { get: { security: [], responses: { 200: {} } } },
  },
  components: { schemas: { User: { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, name: { type: 'string', pattern: '^(a+)+$' }, manager: { $ref: '#/components/schemas/User' } } } } },
};

// ---------- works ----------
test('OpenAPI 3 (JSON and YAML): endpoints, merged params, $refs inlined, cycles cut, security, server hints', () => {
  const yaml = `openapi: 3.0.3\ninfo: { title: Shop API }\npaths:\n  /items:\n    get:\n      responses:\n        '200':\n          content:\n            application/json:\n              schema: { type: array, items: { type: string } }\n`;
  for (const m of [importSpec(JSON.stringify(OA3)), importSpec(yaml)]) assert.equal(m.format, 'openapi3');
  const m = importSpec(JSON.stringify(OA3));
  assert.deepEqual(m.endpoints.map(e => e.id).sort(), ['GET /health', 'GET /users/{id}', 'PATCH /users/{id}']);
  const get = m.endpoints.find(e => e.id === 'GET /users/{id}')!;
  assert.deepEqual(get.params.map(p => `${p.in}:${p.name}:${p.required}`), ['path:id:true', 'query:fields:false']);
  const user = get.responses['200'].schema!;
  assert.equal(user.properties.id.type, 'integer');
  assert.deepEqual(user.properties.manager, { 'x-tp-cycle': '#/components/schemas/User' }, 'self-reference cut');
  assert.equal(user.properties.name.pattern, '^(a+)+$', 'patterns kept as data, never executed');
  assert.equal(get.requiresAuth, true); assert.equal(m.endpoints.find(e => e.id === 'GET /health')!.requiresAuth, false);
  assert.deepEqual(m.endpoints.find(e => e.method === 'PATCH')!.body?.example, { name: 'x' });
  assert.deepEqual(m.serverHints, ['https://api.shop.io/v1']);
});

test('Swagger 2: basePath, body and formData parameters, host -> server hints', () => {
  const m = importSpec(JSON.stringify({ swagger: '2.0', info: { title: 'Old' }, host: 'old.shop.io', basePath: '/api/', schemes: ['https'],
    paths: { '/orders/{id}': { put: { parameters: [{ name: 'id', in: 'path', type: 'integer' }, { name: 'body', in: 'body', schema: { type: 'object', properties: { qty: { type: 'integer' } } } }], responses: { 200: { schema: { type: 'object' } } } } },
      '/upload': { post: { parameters: [{ name: 'file', in: 'formData', type: 'string' }], responses: { 201: {} } } } } }));
  assert.equal(m.format, 'swagger2'); assert.deepEqual(m.serverHints, ['https://old.shop.io/api']);
  const put = m.endpoints.find(e => e.id === 'PUT /api/orders/{id}')!;
  assert.equal(put.body?.schema?.properties.qty.type, 'integer'); assert.equal(put.params[0].schema?.type, 'integer');
  assert.equal(m.endpoints.find(e => e.id === 'POST /api/upload')!.body?.contentType, 'application/x-www-form-urlencoded');
});

test('Postman v2.1: folders, {{variables}}, :params and concrete ids become templates, JSON bodies, auth', () => {
  const m = importSpec(JSON.stringify({ info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, auth: { type: 'bearer' },
    variable: [{ key: 'base', value: 'https://api.shop.io' }],
    item: [{ name: 'Users', item: [
      { name: 'Get user', request: { method: 'GET', url: { raw: '{{base}}/users/42?expand=1' } } },
      { name: 'Update', request: { method: 'PATCH', url: '{{base}}/users/:userId', body: { mode: 'raw', raw: '{"name":"x"}' } } },
      { name: 'Public', auth: { type: 'noauth' }, request: { method: 'GET', url: '{{base}}/status' } },
      { name: 'Missing var', request: { method: 'GET', url: '{{nope}}/x' } }] }] }));
  assert.equal(m.format, 'postman'); assert.deepEqual(m.serverHints, ['https://api.shop.io']);
  const g = m.endpoints.find(e => e.id === 'GET /users/{id}')!;
  assert.equal(g.examplePath, '/users/42'); assert.deepEqual(g.params.map(p => p.in + ':' + p.name), ['path:id', 'query:expand']);
  assert.deepEqual(m.endpoints.find(e => e.id === 'PATCH /users/{userId}')!.body?.example, { name: 'x' });
  assert.equal(m.endpoints.find(e => e.id === 'GET /status')!.requiresAuth, null, 'noauth');
  assert.ok(m.warnings.some(w => /\{\{nope\}\}/.test(w)));
});

test('crawler traffic: only the app\'s own API calls, grouped into templates', () => {
  const m = fromTraffic([
    { method: 'GET', url: 'https://app.io/api/users/12', status: 200, responseHeaders: { 'content-type': 'application/json' } },
    { method: 'GET', url: 'https://app.io/api/users/99', status: 200, responseHeaders: { 'content-type': 'application/json' } },
    { method: 'POST', url: 'https://app.io/api/orders?ref=x', status: 201, responseHeaders: { 'content-type': 'application/json' } },
    { method: 'GET', url: 'https://app.io/about', status: 200, responseHeaders: { 'content-type': 'text/html' } },
    { method: 'GET', url: 'https://cdn.other.io/api/x', status: 200, responseHeaders: { 'content-type': 'application/json' } },
  ], 'https://app.io/');
  assert.deepEqual(m.endpoints.map(e => e.id), ['GET /api/users/{id}', 'POST /api/orders']);
  assert.equal(templatePath('/a/550e8400-e29b-41d4-a716-446655440000/b/507f1f77bcf86cd799439011'), '/a/{id}/b/{id}');
});

// ---------- fails honestly ----------
test('bad input gets a clear SpecError, never a crash', () => {
  for (const [input, re] of [['', /empty/], ['{"openapi":', /not valid JSON or YAML/], [': : :\n  - [', /not valid/], ['{"hello":"world"}', /Unrecognised format/], ['[1,2]', /must be an object/], ['openapi: 4.0.0\npaths: {}', /Unrecognised/]] as const)
    assert.throws(() => importSpec(input), (e: any) => e instanceof SpecError && re.test(e.message), String(input));
  const empty = importSpec(JSON.stringify({ openapi: '3.1.0', info: {}, paths: {} }));
  assert.deepEqual(empty.endpoints, []); assert.ok(empty.warnings.some(w => /No endpoints/.test(w)));
});

// ---------- can't be abused (hostile specs) ----------
test('hostile specs: oversized, YAML alias bomb, deep nesting, huge node counts are refused fast', () => {
  const t0 = Date.now();
  assert.throws(() => importSpec('x'.repeat(LIMITS.bytes + 1)), /larger than/);
  const bomb = 'a: &a ["x","x","x","x","x","x","x","x","x","x"]\n' + Array.from({ length: 9 }, (_, i) => `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(10).fill('*' + String.fromCharCode(97 + i)).join(',')}]`).join('\n');
  assert.throws(() => importSpec(bomb), SpecError);
  // the alias limit itself (not just the node limit behind it): 60 alias uses in a tiny document are refused
  assert.throws(() => parseDocument('a: &x 1\n' + Array.from({ length: 60 }, (_, i) => `k${i}: *x`).join('\n')), SpecError);
  assert.equal(parseDocument('a: &x 1\nb: *x\nc: *x').c, 1, 'normal alias use still works');
  assert.throws(() => importSpec('['.repeat(100_000) + ']'.repeat(100_000)), /nested too deeply|not valid/);
  assert.throws(() => importSpec('a:\n' + '  '.repeat(1) + 'b: '.repeat(1) + '\n' + Array.from({ length: 300 }, (_, i) => ' '.repeat(i * 2) + `k${i}:`).join('\n')), SpecError);
  assert.throws(() => importSpec(JSON.stringify({ openapi: '3.0.0', paths: {}, x: Array.from({ length: 250_000 }, () => 1) })), /more than/);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});

test('hostile specs: remote $refs are never fetched; $ref fan-out (a "billion laughs" made of refs) is cut short', () => {
  const m = importSpec(JSON.stringify({ openapi: '3.0.0', info: {}, paths: { '/x': { get: { responses: { 200: { content: { 'application/json': { schema: { properties: {
    a: { $ref: 'http://169.254.169.254/latest/meta-data/' }, b: { $ref: 'file:///etc/passwd' }, c: { $ref: 'other.yaml#/X' }, d: { $ref: '#/__proto__/polluted' } } } } } } } } } } }));
  const props = m.endpoints[0].responses['200'].schema!.properties;
  assert.equal(props.a['x-tp-unresolved'], 'http://169.254.169.254/latest/meta-data/');
  assert.ok(props.b['x-tp-unresolved'] && props.c['x-tp-unresolved'] && props.d['x-tp-unresolved']);
  assert.ok(m.warnings.some(w => /never fetched/.test(w)));
  const schemas: Record<string, any> = { L0: { type: 'string' } };
  // 20 refs per level: within the depth limit this alone would be 20^8 = 25 billion copies without the global budget
  for (let i = 1; i <= 30; i++) schemas['L' + i] = { type: 'object', properties: Object.fromEntries(Array.from({ length: 20 }, (_, k) => ['p' + k, { $ref: `#/components/schemas/L${i - 1}` }])) };
  const t0 = Date.now();
  const fan = importSpec(JSON.stringify({ openapi: '3.0.0', info: {}, components: { schemas }, paths: { '/y': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/L30' } } } } } } } } }));
  assert.ok(Date.now() - t0 < 3000, `fan-out took ${Date.now() - t0} ms`);
  assert.ok(JSON.stringify(fan).length < 50_000_000);
});

test('hostile specs: __proto__ / constructor keys never pollute objects', () => {
  importSpec('{"openapi":"3.0.0","info":{},"paths":{"/p":{"get":{"responses":{}}}},"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}');
  importSpec('openapi: 3.0.0\ninfo: {}\npaths: {}\n__proto__:\n  polluted: 3\n');
  assert.equal(({} as any).polluted, undefined);
  const d = parseDocument('{"a":{"__proto__":{"x":1}}}'); assert.equal(Object.getPrototypeOf(d.a), Object.prototype); assert.equal(d.a.x, undefined);
});

test('hostile specs: endpoint and parameter counts are capped', () => {
  const paths: Record<string, any> = {};
  for (let i = 0; i < 3000; i++) paths['/p' + i] = { get: { responses: {} } };
  const m = importSpec(JSON.stringify({ openapi: '3.0.0', info: {}, paths }));
  assert.equal(m.endpoints.length, LIMITS.endpoints); assert.ok(m.warnings.some(w => /first 2000/.test(w)));
  const many = importSpec(JSON.stringify({ openapi: '3.0.0', info: {}, paths: { '/q': { get: { parameters: Array.from({ length: 500 }, (_, i) => ({ name: 'p' + i, in: 'query' })), responses: {} } } } }));
  assert.equal(many.endpoints[0].params.length, LIMITS.params);
});
