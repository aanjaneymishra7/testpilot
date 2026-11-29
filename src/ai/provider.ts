/**
 * Phase 9 step 1: one small client for Anthropic (Messages API) and OpenAI (Chat Completions). Direct HTTPS calls.
 *  - Config: AI_PROVIDER = anthropic | openai, AI_API_KEY (or ANTHROPIC_API_KEY / OPENAI_API_KEY), AI_MODEL (optional).
 *  - The key is never logged, never put in an error message, never returned by any route.
 *  - 60 s timeout; one retry on 429 / 5xx; response size capped.
 *  - Not configured → aiAvailable() is false and callers hide/disable the AI features.
 */
export type AiProviderName = 'anthropic' | 'openai';
export interface AiConfig { provider: AiProviderName; apiKey: string; model: string; baseUrl: string; }
export interface AiRequest { system: string; user: string; maxTokens?: number; }
export class AiError extends Error { constructor(message: string, readonly status = 502) { super(message); } }

const DEFAULT_MODEL: Record<AiProviderName, string> = { anthropic: 'claude-sonnet-5-5', openai: 'gpt-4.1-mini' };
const DEFAULT_BASE: Record<AiProviderName, string> = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com' };
export const AI_LIMITS = { maxTokens: 4000, timeoutMs: 60_000, maxResponseBytes: 512 * 1024, maxInputChars: 60_000 };

/** Reads the AI settings. Throws (refuse to start) on a half-configured or invalid setup; returns null when off. */
export function readAiConfig(env: NodeJS.ProcessEnv): AiConfig | null {
  const provider = env.AI_PROVIDER?.trim().toLowerCase();
  if (!provider) return null;
  if (provider !== 'anthropic' && provider !== 'openai') throw new Error('Refusing to start: AI_PROVIDER must be anthropic or openai');
  const apiKey = (env.AI_API_KEY || (provider === 'anthropic' ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY) || '').trim();
  if (apiKey.length < 20 || /\s/.test(apiKey)) throw new Error(`Refusing to start: AI_PROVIDER=${provider} needs AI_API_KEY (or ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'})`);
  const model = (env.AI_MODEL || DEFAULT_MODEL[provider]).trim();
  if (!/^[A-Za-z0-9._:\/-]{2,100}$/.test(model)) throw new Error('Refusing to start: AI_MODEL looks invalid');
  const baseUrl = (env.AI_BASE_URL || DEFAULT_BASE[provider]).replace(/\/+$/, '');
  let u: URL; try { u = new URL(baseUrl); } catch { throw new Error('Refusing to start: AI_BASE_URL is not a URL'); }
  if (u.protocol !== 'https:' && !(env.TP_DEV === '1' && u.protocol === 'http:')) throw new Error('Refusing to start: AI_BASE_URL must be https');
  return { provider, apiKey, model, baseUrl };
}

export class AiClient {
  constructor(readonly cfg: AiConfig) {}
  get provider() { return this.cfg.provider; }
  get model() { return this.cfg.model; }

  /** Returns the model's text answer. Errors never contain the key or the provider's raw response. */
  async complete(req: AiRequest): Promise<string> {
    if (req.system.length + req.user.length > AI_LIMITS.maxInputChars) throw new AiError('The request to the AI is too large', 400);
    const maxTokens = Math.min(req.maxTokens ?? 2000, AI_LIMITS.maxTokens);
    const { url, headers, body } = this.cfg.provider === 'anthropic'
      ? { url: `${this.cfg.baseUrl}/v1/messages`, headers: { 'x-api-key': this.cfg.apiKey, 'anthropic-version': '2023-06-01' },
          body: { model: this.cfg.model, max_tokens: maxTokens, system: req.system, messages: [{ role: 'user', content: req.user }] } }
      : { url: `${this.cfg.baseUrl}/v1/chat/completions`, headers: { authorization: `Bearer ${this.cfg.apiKey}` },
          body: { model: this.cfg.model, max_completion_tokens: maxTokens, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }] } };
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(AI_LIMITS.timeoutMs),
          headers: { 'content-type': 'application/json', 'user-agent': 'TestPilot', ...headers }, body: JSON.stringify(body) });
      } catch (e: any) { throw new AiError(e?.name === 'TimeoutError' ? 'The AI did not answer in time' : 'Could not reach the AI provider'); }
      if ((res.status === 429 || res.status >= 500) && attempt === 0) { await res.body?.cancel().catch(() => {}); await new Promise(r => setTimeout(r, 1000)); continue; }
      const text = await readCapped(res);
      if (!res.ok) throw new AiError(res.status === 401 || res.status === 403 ? 'The AI provider rejected the API key' : res.status === 429 ? 'The AI provider is rate-limiting us; try again shortly' : `The AI provider answered ${res.status}`);
      let j: any; try { j = JSON.parse(text); } catch { throw new AiError('The AI provider sent an unreadable answer'); }
      const out = this.cfg.provider === 'anthropic'
        ? (Array.isArray(j?.content) ? j.content.filter((c: any) => c?.type === 'text').map((c: any) => String(c.text)).join('') : '')
        : String(j?.choices?.[0]?.message?.content ?? '');
      if (!out.trim()) throw new AiError('The AI returned an empty answer');
      return out;
    }
  }
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader(); if (!reader) return '';
  const chunks: Uint8Array[] = []; let n = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; if (n > AI_LIMITS.maxResponseBytes) { await reader.cancel().catch(() => {}); throw new AiError('The AI answer was too large'); } chunks.push(value); }
  return Buffer.concat(chunks).toString('utf8');
}
