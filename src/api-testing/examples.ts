/**
 * Builds valid example values and requests from the endpoint model.
 * Generated strings are marked "tp-test" so customers can recognise and clean up test data.
 * Never executes anything from the spec: "pattern" is ignored (no regex from untrusted input is ever run).
 */
import type { Endpoint, Schema } from './spec.js';

export const TEST_MARK = 'tp-test';

export function exampleFromSchema(s: Schema | undefined, depth = 0): unknown {
  if (!s || typeof s !== 'object' || depth > 6) return null;
  if ('example' in s && s.example !== undefined) return s.example;
  if ('default' in s && s.default !== undefined) return s.default;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  if ('const' in s) return s.const;
  const pick = Array.isArray(s.oneOf) ? s.oneOf[0] : Array.isArray(s.anyOf) ? s.anyOf[0] : undefined;
  if (pick) return exampleFromSchema(pick, depth + 1);
  if (Array.isArray(s.allOf)) return Object.assign({}, ...s.allOf.map((x: Schema) => { const v = exampleFromSchema(x, depth + 1); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }));
  const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== 'null') : s.type ?? (s.properties ? 'object' : s.items ? 'array' : undefined);
  switch (type) {
    case 'string': {
      const f = String(s.format ?? '');
      if (f === 'email') return `${TEST_MARK}@example.com`;
      if (f === 'uuid') return '00000000-0000-4000-8000-000000000000';
      if (f === 'date-time') return '2026-01-01T00:00:00Z';
      if (f === 'date') return '2026-01-01';
      if (f === 'uri' || f === 'url') return 'https://example.com/';
      if (f === 'ipv4') return '192.0.2.1';
      const min = Math.max(0, Math.min(Number(s.minLength) || 0, 64));
      const v = TEST_MARK; return v.length >= min ? (s.maxLength && v.length > s.maxLength ? v.slice(0, Math.max(1, s.maxLength)) : v) : v.padEnd(min, 'x');
    }
    case 'integer': return clampNum(1, s, true);
    case 'number': return clampNum(1.5, s, false);
    case 'boolean': return true;
    case 'array': { const v = exampleFromSchema(s.items, depth + 1); const n = Math.max(1, Math.min(Number(s.minItems) || 1, 3)); return Array.from({ length: n }, () => v); }
    case 'object': {
      const out: Record<string, unknown> = {};
      const props = s.properties && typeof s.properties === 'object' ? s.properties : {};
      for (const k of Object.keys(props).slice(0, 50)) if (!props[k]?.readOnly) out[k] = exampleFromSchema(props[k], depth + 1);
      return out;
    }
    default: return null;
  }
}
function clampNum(v: number, s: Schema, int: boolean) {
  let x = v;
  if (typeof s.minimum === 'number') x = Math.max(x, s.minimum);
  if (typeof s.exclusiveMinimum === 'number') x = Math.max(x, s.exclusiveMinimum + (int ? 1 : 0.5));
  if (typeof s.maximum === 'number') x = Math.min(x, s.maximum);
  return int ? Math.trunc(x) : x;
}

export interface ApiRequest { method: string; url: string; headers: Record<string, string>; body?: string; endpointId: string; }

/** A valid request for the endpoint. pathValues override path parameters (e.g. ids learned from responses). */
export function buildRequest(e: Endpoint, baseUrl: string, opts: { pathValues?: Record<string, string>; body?: unknown; query?: Record<string, string> } = {}): ApiRequest {
  const base = baseUrl.replace(/\/+$/, '');
  const fromExample = e.examplePath ? matchTemplate(e.path, e.examplePath) : {};
  const path = e.path.replace(/\{([^}]+)\}/g, (_all, name) => {
    const p = e.params.find(x => x.in === 'path' && x.name === name);
    const v = opts.pathValues?.[name] ?? fromExample[name] ?? (p?.example !== undefined ? p.example : exampleFromSchema(p?.schema)) ?? '1';
    return encodeURIComponent(String(v));
  });
  const url = new URL(base + path);
  for (const p of e.params) if (p.in === 'query' && (p.required || opts.query?.[p.name] !== undefined)) url.searchParams.set(p.name, String(opts.query?.[p.name] ?? p.example ?? exampleFromSchema(p.schema) ?? TEST_MARK));
  const headers: Record<string, string> = { accept: 'application/json' };
  for (const p of e.params) if (p.in === 'header' && p.required && /^[A-Za-z0-9-]{1,100}$/.test(p.name) && !/^(authorization|cookie|host|content-length)$/i.test(p.name)) headers[p.name.toLowerCase()] = String(p.example ?? exampleFromSchema(p.schema) ?? TEST_MARK).slice(0, 500);
  let body: string | undefined;
  if (e.body && !['GET', 'HEAD'].includes(e.method)) {
    const value = opts.body !== undefined ? opts.body : e.body.example !== undefined ? e.body.example : exampleFromSchema(e.body.schema);
    if (/json/i.test(e.body.contentType)) { headers['content-type'] = 'application/json'; body = JSON.stringify(value ?? {}); }
    else if (/x-www-form-urlencoded/i.test(e.body.contentType)) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(Object.entries(value && typeof value === 'object' ? value : {}).map(([k, v]) => [k, String(v)])).toString(); }
    else { headers['content-type'] = 'text/plain'; body = typeof value === 'string' ? value : JSON.stringify(value ?? ''); }
  }
  return { method: e.method, url: url.href, headers, body, endpointId: e.id };
}

/** "/users/{id}" + "/users/42" -> { id: "42" } */
export function matchTemplate(template: string, concrete: string): Record<string, string> {
  const t = template.split('/'), c = concrete.split('/'); const out: Record<string, string> = {};
  if (t.length !== c.length) return out;
  t.forEach((seg, i) => { const m = seg.match(/^\{([^}]+)\}$/); if (m) out[m[1]] = decodeSafe(c[i]); });
  return out;
}
const decodeSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
