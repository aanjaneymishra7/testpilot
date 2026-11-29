/**
 * Phase 10 step 4: automatic form testing in SAFE mode (no verified domain needed).
 * For each ordinary form: submit it empty, with an invalid email, and with a very long value, and check that the PAGE
 * shows its own error (browser validation, aria-invalid, or a visible error message). Requests the form tries to send
 * are still blocked by the run's safe-mode guard, so nothing reaches the server: we only note that it TRIED to send
 * invalid data. Login, payment, delete/send forms are always skipped. Values typed are fixed test strings, never secrets.
 */
import type { Page } from 'playwright-core';
import type { Finding } from './types.js';

export const FORM_CHECK_LIMITS = { formsPerPage: 3, formsPerRun: 10, longChars: 5000 };
const PAY = /card|cvv|cvc|expiry|credit|iban|upi|payment|billing|checkout|\bpay\b/i;
/** Safe mode blocks every write anyway; these forms are still never touched (destructive or account-changing). */
const DESTRUCTIVE = /\b(delete|remove|destroy|erase|wipe|purge|pay|purchase|buy|place order|transfer|withdraw|log ?out|sign ?out|unsubscribe|cancel|deactivate|close (my )?account|revoke|reset)\b/i;

const PREP = `(fi) => {
  const f = document.querySelectorAll('form')[fi]; if (!f) return null;
  const fields = [...f.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea, select')];
  const btns = [...f.querySelectorAll('button, input[type=submit]')].filter(b => !b.type || b.type === 'submit');
  return { n: fields.length, types: fields.map(e => (e.type || e.tagName).toLowerCase()), names: fields.map(e => [e.name, e.id, e.getAttribute('autocomplete'), e.getAttribute('placeholder'), e.labels?.[0]?.innerText].filter(Boolean).join(' ').slice(0, 120)),
    labels: fields.map(e => (e.labels?.[0]?.innerText || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.name || e.id || '').replace(/\s+/g, ' ').trim().slice(0, 60)),
    required: fields.filter(e => e.required || e.getAttribute('aria-required') === 'true').length, maxlen: fields.map(e => e.maxLength > 0 ? e.maxLength : 0),
    buttons: btns.map(b => [b.innerText, b.value, b.getAttribute('aria-label'), b.getAttribute('title')].filter(Boolean).join(' | ').trim().slice(0, 120)),
    action: f.getAttribute('action') || '', method: (f.getAttribute('method') || 'get').toLowerCase(), id: f.id || '', cls: (f.getAttribute('class') || '').slice(0, 120) };
}`;
// fills the form (index fi): field idx gets `value`, others get valid values (or stay empty when empty=true), then submits WITH browser validation
const FILL_SUBMIT = `([fi, idx, value, empty]) => {
  const f = document.querySelectorAll('form')[fi]; if (!f) return { ok: false };
  const before = document.body.innerText;
  const fields = [...f.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea, select')];
  const valid = e => { const t = (e.type || '').toLowerCase(); return t === 'email' || /mail/i.test(e.name + e.id) ? 'qa.bot@example.com' : t === 'tel' ? '9876543210' : t === 'number' ? '5' : t === 'url' ? 'https://example.com' : t === 'date' ? '2026-01-15' : 'QA test'; };
  fields.forEach((e, i) => { if (e.tagName === 'SELECT') return; const v = i === idx ? value : empty ? '' : valid(e);
    const proto = e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, v);
    e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  const browserInvalid = !f.checkValidity();
  let submitted = false; const mark = ev => { submitted = !ev.defaultPrevented; }; f.addEventListener('submit', ev => setTimeout(() => mark(ev)), { once: true });
  try { f.requestSubmit(); } catch (e) {}
  window.__tpForm = { before, browserInvalid, get submitted() { return submitted; } };
  return { ok: true, browserInvalid };
}`;
const AFTER = `() => { const s = window.__tpForm || {}; const now = document.body.innerText;
  const added = now.length > (s.before || '').length ? now.slice(0, 20000) : '';
  const msg = /\\b(required|invalid|please (enter|fill|provide)|must|can.?t be (empty|blank)|not valid|error|incorrect|too long|at most|maximum)\\b/i;
  const shown = [...document.querySelectorAll('[aria-invalid=true], [role=alert], .error, .invalid, .is-invalid, .field-error, .help-block, .invalid-feedback')].some(e => { const r = e.getBoundingClientRect(); return (r.width > 0 && r.height > 0 && (e.innerText || '').trim()) || e.getAttribute('aria-invalid') === 'true'; })
    || (msg.test(now) && !msg.test(s.before || ''));
  return { shown, submitted: s.submitted === true, browserInvalid: !!s.browserInvalid }; }`;

export async function checkForms(page: Page, ctx: { pageUrl: string; budget: { forms: number }; writesBlocked: () => number }): Promise<Finding[]> {
  const out: Finding[] = []; const url = ctx.pageUrl;
  const count = await page.evaluate(() => document.querySelectorAll('form').length).catch(() => 0);
  for (let fi = 0, done = 0; fi < Math.min(count, 12); fi++) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
    const m: any = await page.evaluate(`(${PREP})(${fi})`).catch(() => null);
    if (!m || !m.n) continue;
    const name = m.buttons[0] || m.id || m.action || `form ${fi + 1}`;
    const all = [...m.names, ...m.buttons, m.action, m.id, m.cls].join(' ');
    if (m.types.includes('password')) continue;                                    // login/sign-up: tested by auth checks
    if (PAY.test(all)) { out.push({ type: 'form-validation', severity: 'info', url, message: `Form check skipped "${name}": it looks like a payment form.` }); continue; }
    if ([...m.buttons, m.action, m.id, m.cls].some((b: string) => DESTRUCTIVE.test(b)) || m.buttons.some((b: string) => /^\s*(ok|yes|confirm)\s*$/i.test(b))) {
      out.push({ type: 'form-validation', severity: 'info', url, message: `Form check skipped "${name}": it looks like it deletes, pays or sends something.` }); continue; }
    if (done >= FORM_CHECK_LIMITS.formsPerPage || ctx.budget.forms <= 0) continue;
    done++; ctx.budget.forms--;
    const cases: Array<{ label: string; idx: number; value: string; empty: boolean; when: boolean }> = [
      { label: 'all fields empty', idx: -1, value: '', empty: true, when: true },
      ...m.types.map((t: string, i: number) => ({ t, i })).filter((x: any) => x.t === 'email' || /mail/i.test(m.names[x.i])).slice(0, 1).map((x: any) => ({ label: `an invalid email in "${m.labels[x.i] || 'email'}"`, idx: x.i, value: 'not-an-email', empty: false, when: true })),
      ...m.types.map((t: string, i: number) => ({ t, i })).filter((x: any) => /^(text|textarea|search)$/.test(x.t) && !m.maxlen[x.i]).slice(0, 1).map((x: any) => ({ label: `a ${FORM_CHECK_LIMITS.longChars}-character value in "${m.labels[x.i] || 'text field'}"`, idx: x.i, value: 'A'.repeat(FORM_CHECK_LIMITS.longChars), empty: false, when: true })),
    ];
    for (const c of cases) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
      const errors: string[] = []; const onErr = (e: Error) => { if (!/Failed to fetch|NetworkError|ERR_BLOCKED_BY_CLIENT|Load failed/i.test(e.message)) errors.push(e.message); };
      page.on('pageerror', onErr);
      const wb = ctx.writesBlocked();
      try {
        const r: any = await page.evaluate(`(${FILL_SUBMIT})(${JSON.stringify([fi, c.idx, c.value, c.empty])})`).catch(() => ({ ok: false }));
        if (!r.ok) continue;
        await page.waitForTimeout(700);
        const a: any = await page.evaluate(`(${AFTER})()`).catch(() => ({ shown: false, submitted: false, browserInvalid: r.browserInvalid }));
        const tried = ctx.writesBlocked() > wb || a.submitted;
        const repro = [`Open ${url}`, `In the form "${name}", enter ${c.label}${c.empty ? '' : ' (other fields valid)'}`, 'Submit the form'];
        if (c.label.startsWith('a ') && c.label.includes('-character')) {
          if (errors.length) out.push({ type: 'form-validation', severity: 'minor', url, message: `Form "${name}": JavaScript error after ${c.label}: ${errors[0].slice(0, 160)}`, repro });
          continue;   // long values are allowed; only crashes matter
        }
        if (!a.browserInvalid && !a.shown && tried)
          out.push({ type: 'form-validation', severity: c.empty && !m.required ? 'minor' : 'major', url, message: `Form "${name}" tried to send ${c.label} without showing any error message.`, repro });
        if (errors.length) out.push({ type: 'form-validation', severity: 'minor', url, message: `Form "${name}": JavaScript error after ${c.label}: ${errors[0].slice(0, 160)}`, repro });
      } finally { page.off('pageerror', onErr); }
    }
  }
  if (count) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
  return out;
}
