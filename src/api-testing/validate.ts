/**
 * Validates a JSON value against the JSON-Schema subset used in API specs. Written here (not a code-generating library)
 * because schemas come from UNTRUSTED specs: nothing is compiled or executed, "pattern" is never run (ReDoS), and work is
 * bounded (depth, number of problems, array items checked).
 */
import type { Schema } from './spec.js';

export interface Problem { path: string; message: string; }
const typeOf = (v: unknown) => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;

const enumCache = new WeakMap<object, Set<string>>();
/** budget: total schema/value nodes visited (shared with nested oneOf/anyOf checks), so hostile spec+response pairs stay cheap. */
export function validate(value: unknown, schema: Schema | undefined, max = 20, budget = { left: 50_000 }): Problem[] {
  const out: Problem[] = [];
  const walk = (v: unknown, s: Schema | undefined, path: string, depth: number) => {
    if (!s || typeof s !== 'object' || out.length >= max || depth > 32 || --budget.left < 0) return;
    if (s['x-tp-cycle'] || s['x-tp-unresolved'] || s['x-tp-truncated']) return;       // unknown shape: don't guess
    if (v === null && (s.nullable === true || (Array.isArray(s.type) && s.type.includes('null')))) return;
    if (Array.isArray(s.allOf)) { for (const x of s.allOf.slice(0, 10)) walk(v, x, path, depth + 1); }
    for (const key of ['oneOf', 'anyOf'] as const) {
      if (Array.isArray(s[key]) && s[key].length) {
        const ok = s[key].slice(0, 10).some((x: Schema) => validate(v, x, 1, budget).length === 0);
        if (!ok) out.push({ path, message: `matches none of the allowed shapes (${key})` });
        return;
      }
    }
    const types: string[] = s.type ? (Array.isArray(s.type) ? s.type : [s.type]) : [];
    const t = typeOf(v);
    if (types.length && !types.some(x => x === t || (x === 'number' && t === 'integer'))) { out.push({ path, message: `is ${t}, expected ${types.join(' or ')}` }); return; }
    if (Array.isArray(s.enum) && s.enum.length && (v === null || typeof v !== 'object')) {   // enums of scalars: one lookup in a cached set
      let set = enumCache.get(s.enum); if (!set) { set = new Set(s.enum.slice(0, 1000).map((e: unknown) => JSON.stringify(e))); enumCache.set(s.enum, set); }
      if (!set.has(JSON.stringify(v))) out.push({ path, message: `value not in the allowed list` });
    }
    if (typeof v === 'string') {
      if (typeof s.minLength === 'number' && v.length < s.minLength) out.push({ path, message: `is shorter than ${s.minLength}` });
      if (typeof s.maxLength === 'number' && v.length > s.maxLength) out.push({ path, message: `is longer than ${s.maxLength}` });
      if (s.format === 'email' && !/^[^@\s]+@[^@\s]+$/.test(v)) out.push({ path, message: 'is not an email address' });
      if (s.format === 'date-time' && isNaN(Date.parse(v))) out.push({ path, message: 'is not a date-time' });
    }
    if (typeof v === 'number') {
      if (typeof s.minimum === 'number' && v < s.minimum) out.push({ path, message: `is below the minimum ${s.minimum}` });
      if (typeof s.maximum === 'number' && v > s.maximum) out.push({ path, message: `is above the maximum ${s.maximum}` });
    }
    if (Array.isArray(v)) v.slice(0, 50).forEach((x, i) => walk(x, s.items, `${path}[${i}]`, depth + 1));
    if (t === 'object') {
      const o = v as Record<string, unknown>; const props = s.properties && typeof s.properties === 'object' ? s.properties : {};
      for (const r of Array.isArray(s.required) ? s.required.slice(0, 100) : []) if (!(r in o)) out.push({ path: `${path}.${r}`, message: 'is missing (required)' });
      for (const [k, x] of Object.entries(o).slice(0, 200)) {
        if (Object.hasOwn(props, k)) walk(x, props[k], `${path}.${k}`, depth + 1);
        else if (s.additionalProperties === false) out.push({ path: `${path}.${k}`, message: 'is not in the spec (undocumented field)' });
        else if (s.additionalProperties && typeof s.additionalProperties === 'object') walk(x, s.additionalProperties, `${path}.${k}`, depth + 1);
      }
    }
  };
  walk(value, schema, '$', 0);
  return out.slice(0, max);
}
