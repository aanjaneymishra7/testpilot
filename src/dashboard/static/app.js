// TestPilot dashboard. Rules: build DOM with h() only; text always via textContent; never innerHTML/outerHTML/
// insertAdjacentHTML/document.write; links only to our own routes built from ids returned by our API.
// Icons: Lucide shapes (icons.js, generated) drawn with createElementNS and marked data-icon.
'use strict';
(() => {
  const $app = document.getElementById('app');
  const $nav = document.getElementById('nav');
  const $side = document.getElementById('side');
  const $toasts = document.getElementById('toasts');
  let me = null;
  let orgsCache = null;

  /** Element builder: strings become text nodes, never markup. */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'href' || k === 'src') el.setAttribute(k, safeHref(v));   // only our own paths
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  /** Only same-site paths: anything else (javascript:, data:, //evil...) becomes "#". */
  // same-site paths, plus exactly one external kind: axe-core's rule help pages (Phase 7 "How to fix")
  function safeHref(v) { const s = String(v); return /^\/(?!\/)[A-Za-z0-9/_\-.?=&%]*$/.test(s) || /^https:\/\/dequeuniversity\.com\/rules\/axe\/[0-9.]{1,10}\/[a-z0-9-]{1,60}$/.test(s) ? s : '#'; }
  const id = v => (UUID.test(String(v)) ? String(v) : '00000000-0000-0000-0000-000000000000');
  // SCOPE-15: every date and time follows the person's Date & time settings (time zone, clock, date style).
  const prefs = () => (me && me.settings) || {};
  const DATE_FORMS = { dmy: ['en-GB', { day: '2-digit', month: 'short', year: 'numeric' }], mdy: ['en-US', { month: 'short', day: '2-digit', year: 'numeric' }], ymd: ['en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }] };
  function fmt(v, withTime, p) {
    p = p || prefs();
    const d = new Date(v), tz = p.timeZone && p.timeZone !== 'auto' ? { timeZone: p.timeZone } : {};
    try {
      const [loc, dOpts] = DATE_FORMS[p.dateStyle] || [undefined, { dateStyle: 'medium' }];
      const date = new Intl.DateTimeFormat(loc, Object.assign({}, dOpts, tz)).format(d);
      if (!withTime) return date;
      const hc = p.clock === '12' ? { hour12: true } : p.clock === '24' ? { hourCycle: 'h23' } : {};
      const tLoc = p.clock === '12' ? 'en-US' : p.dateStyle && p.dateStyle !== 'auto' ? 'en-GB' : undefined;   // 12-hour: "10:12 PM"
      return date + ', ' + new Intl.DateTimeFormat(tLoc, Object.assign({ hour: 'numeric', minute: '2-digit' }, hc, tz)).format(d);
    } catch { return withTime ? d.toLocaleString() : d.toLocaleDateString(); }
  }
  const when = v => (v ? fmt(v, true) : '—');
  const day = v => (v ? fmt(v, false) : '—');
  const ago = v => { if (!v) return '—'; const s = (Date.now() - new Date(v).getTime()) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; return day(v); };
  /** Fills an element: lists flattened, empty parts skipped, strings as text. Use for EVERY replaceChildren with mixed parts. */
  function fill(el, ...nodes) { el.replaceChildren(...nodes.flat(Infinity).filter(n => n !== null && n !== undefined && n !== false).map(n => n instanceof Node ? n : document.createTextNode(String(n)))); }

  // ---------- design-system helpers ----------
  const SVG = 'http://www.w3.org/2000/svg';
  /** Lucide icon from the generated shape data (no markup parsing). Decorative unless a label is given. */
  function icon(name, cls, label) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'i' + (cls ? ' ' + cls : '')); svg.setAttribute('data-icon', name);
    if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label); } else svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of (window.TP_ICONS && window.TP_ICONS[name]) || []) {
      const el = document.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.append(el);
    }
    return svg;
  }
  const MSG_ICON = { error: 'circle-alert', ok: 'circle-check' };
  function msg(text, kind) { return h('p', { class: 'msg ' + (kind || ''), role: kind === 'error' ? 'alert' : null }, icon(MSG_ICON[kind] || 'info'), h('span', {}, text)); }
  /** Empty state: what is missing and, where useful, what to do next. */
  function empty(iconName, title, text, action) { return h('div', { class: 'empty' }, h('span', { class: 'empty-icon' }, icon(iconName, 'lg')), h('h3', {}, title), text ? h('p', {}, text) : null, action || null); }
  function panel(title, iconName, extra, ...kids) {
    return h('section', { class: 'panel' }, title ? h('div', { class: 'panel-head' }, h('h2', {}, iconName ? icon(iconName) : null, title), extra || null) : null, ...kids);
  }
  const tw = table => h('div', { class: 'table-wrap' }, table);
  function pageHead({ eyebrow, title, sub, actions, back }) {
    return h('header', { class: 'page-head' }, h('div', { class: 'titles' }, back || null, eyebrow ? h('p', { class: 'eyebrow' }, eyebrow) : null, h('h1', {}, title), sub ? h('p', { class: 'sub' }, sub) : null),
      actions ? h('div', { class: 'actions' }, actions) : null);
  }
  const STATUS_ICON = { passed: 'circle-check', failed: 'circle-x', error: 'circle-alert', running: 'loader-circle', queued: 'clock', cancelled: 'ban' };
  function statusChip(s) { const k = String(s).replace(/[^a-z]/g, ''); return h('span', { class: 'status s-' + k }, icon(STATUS_ICON[k] || 'circle-dashed', k === 'running' ? 'spin' : ''), s); }
  function sevChip(s) { return h('span', { class: 'sev sev-' + String(s).replace(/[^a-z]/g, '') }, s); }
  function toast(text, kind) {
    const t = h('div', { class: 'toast ' + (kind || '') }, h('span', { class: 'ti' }, icon(kind === 'error' ? 'x' : 'check', 'sm')), h('span', {}, text));
    $toasts.append(t);
    setTimeout(() => { t.classList.add('leaving'); setTimeout(() => t.remove(), 200); }, kind === 'error' ? 6000 : 3200);
  }
  /** Accessible confirm: a real <dialog> (focus trapped by the browser, Esc cancels). Resolves true/false. */
  function confirmBox(title, text, okLabel, danger) {
    return new Promise(resolve => {
      const ok = h('button', { type: 'button', id: 'modal-ok', class: danger ? 'danger' : '' }, danger ? icon('trash-2') : null, okLabel || 'Confirm');
      const cancel = h('button', { type: 'button', class: 'secondary', id: 'modal-cancel' }, 'Cancel');
      const d = h('dialog', { class: 'modal', 'aria-labelledby': 'modal-title' }, h('h2', { id: 'modal-title' }, title), text ? h('p', {}, text) : null, h('div', { class: 'row' }, cancel, ok));
      const done = v => { d.close(); d.remove(); resolve(v); };
      ok.addEventListener('click', () => done(true)); cancel.addEventListener('click', () => done(false));
      d.addEventListener('cancel', e => { e.preventDefault(); done(false); });
      document.body.append(d); d.showModal(); cancel.focus();
    });
  }
  /** Busy state for any async button action. */
  /** A button's click handler that can't run twice at once: the button is disabled (and shows busy) until it finishes. */
  const once = fn => async e => { const b = e.currentTarget; if (!b || b.disabled) return; b.disabled = true; b.classList.add('is-busy');
    try { await fn(e); } finally { b.disabled = false; b.classList.remove('is-busy'); } };
  async function busy(btn, fn) { btn.disabled = true; btn.classList.add('is-busy'); try { return await fn(); } finally { btn.disabled = false; btn.classList.remove('is-busy'); } }
  function copyBtn(text) {
    return h('button', { type: 'button', class: 'secondary sm', onclick: async () => { try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); } catch { toast('Copy failed: select and copy it manually', 'error'); } } }, icon('copy', 'sm'), 'Copy');
  }

  /** Renders a page with a staggered entrance (CSS handles reduced motion). */
  /** Re-show the current page after a change, in place: no entrance animation, same scroll position, and the
   *  control you were using keeps focus. keep: also put back open sections and anything typed but not saved,
   *  for refreshes the person didn't ask for (a running run refreshes itself every few seconds). After a save
   *  they are not put back, so a sent form comes back empty. */
  let quiet = 0;
  const fieldKey = el => {
    if (!el || el === document.body || !$app.contains(el)) return null;
    const tag = el.tagName.toLowerCase();
    if (el.id) return '#' + CSS.escape(el.id);
    for (const a of ['aria-label', 'name', 'data-tip']) { const v = el.getAttribute(a); if (v) return tag + '[' + a + '="' + CSS.escape(v) + '"]'; }
    // no name: its position in the page (the same place after a refresh that changed nothing around it)
    const path = []; for (let n = el; n && n !== $app; n = n.parentElement) path.unshift(':nth-child(' + ([...n.parentElement.children].indexOf(n) + 1) + ')');
    return path.length ? ':scope > ' + path.join(' > ') : null;
  };
  const detailsKeys = () => { const seen = new Map();
    return [...$app.querySelectorAll('details')].map(d => { const t = (d.querySelector('summary') || {}).textContent || ''; const n = (seen.get(t) || 0) + 1; seen.set(t, n); return { d, k: t + '#' + n }; }); };
  async function again(pageFn, keep) {
    const y = scrollY, focusKey = fieldKey(document.activeElement), wasInPage = $app.contains(document.activeElement) && document.activeElement !== $app;
    const open = new Map(keep ? detailsKeys().map(x => [x.k, x.d.open]) : []);
    const typed = !keep ? [] : [...$app.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]), textarea')]
      .filter(el => el.value !== el.defaultValue && el.type !== 'password').map(el => [fieldKey(el), el.value]).filter(([k]) => k);
    quiet++;
    try { await pageFn(); } finally { quiet--; }
    for (const { d, k } of detailsKeys()) if (open.has(k)) d.open = open.get(k);   // opened or closed, as the person left it
    for (const [k, v] of typed) { const el = $app.querySelector(k); if (el && el.value === el.defaultValue) el.value = v; }
    scrollTo(0, y);
    const back = focusKey && $app.querySelector(focusKey);
    if (back && !back.disabled) back.focus({ preventScroll: true });
    else if (wasInPage) $app.focus({ preventScroll: true });   // the control is gone (e.g. a removed row): stay in the page, not at the top
  }
  function render(...nodes) {
    // SCOPE-22: a quiet render must not replay the entrance: $app still has .enter from the first render, and new
    // children would rise again. .settled also stops meters and bars growing again from zero.
    if (quiet) { $app.classList.remove('enter'); $app.classList.add('settled'); fill($app, ...nodes); crumbs(null); return; }
    $app.classList.remove('enter', 'settled'); fill($app, ...nodes);
    crumbs(null);
    [...$app.children].forEach((c, i) => c.style.setProperty('--i', String(Math.min(i, 8))));
    void $app.offsetWidth; $app.classList.add('enter');
    document.body.classList.remove('booting');
  }
  function skeleton() {
    $app.classList.remove('enter');
    fill($app, h('div', { 'aria-busy': 'true', 'aria-label': 'Loading' }, h('div', { class: 'sk sk-title' }), h('div', { class: 'sk sk-panel' }), h('div', { class: 'sk sk-line w80' }), h('div', { class: 'sk sk-line w60' }), h('div', { class: 'sk sk-line w40' })));
    document.body.classList.remove('booting');
  }

  async function api(method, url, body) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (me && me.csrfToken && method !== 'GET') headers['x-csrf-token'] = me.csrfToken;
    const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
    let data = null; try { data = r.status === 204 ? null : await r.json(); } catch { data = null; }
    if (!r.ok) { const e = new Error((data && (data.message || data.error)) || ('Request failed (' + r.status + ')')); e.status = r.status; throw e; }
    return data;
  }
  async function loadMe() { try { me = await api('GET', '/auth/me'); applyPrefs(); } catch { me = null; } }
  function go(path) { history.pushState(null, '', safeHref(path)); route(true); }
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('a[data-nav]');
    if (a && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); closeNav(); go(a.getAttribute('href')); }
  });
  window.addEventListener('popstate', () => route(true));
  const link = (path, text, cls) => h('a', { href: path, 'data-nav': true, class: cls || null }, text);
  const qs = name => new URLSearchParams(location.search).get(name) || '';

  // ---------- theme + mobile navigation ----------
  const theme = () => document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const darkMq = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
  /** SCOPE-15: apply theme (light / dark / match my device) and motion (match / reduce / full) from the settings. */
  function applyPrefs(p) {
    p = p || prefs();
    const pref = p.theme === 'light' || p.theme === 'dark' ? p.theme : 'system';
    const t = pref === 'system' ? (darkMq && darkMq.matches ? 'dark' : 'light') : pref;
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('tp-theme', pref); } catch { /* storage blocked: applied for this page only */ }
    if (p.motion === 'reduce' || p.motion === 'full') document.documentElement.setAttribute('data-motion', p.motion);
    else document.documentElement.removeAttribute('data-motion');
    document.querySelectorAll('.theme-btn').forEach(x => { x.replaceChildren(icon(t === 'dark' ? 'sun' : 'moon')); x.setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'); });
  }
  if (darkMq && darkMq.addEventListener) darkMq.addEventListener('change', () => { if ((prefs().theme || 'system') === 'system') applyPrefs(); });
  async function saveSettings(patch) {
    const s2 = await api('PATCH', '/account/settings', patch);
    if (me) me.settings = s2;
    applyPrefs(s2);
    return s2;
  }
  function themeBtn() {
    const b = h('button', { type: 'button', class: 'icon-btn theme-btn secondary', 'aria-label': theme() === 'dark' ? 'Switch to light theme' : 'Switch to dark theme', 'data-tip': 'Theme', 'data-tip-side': 'left' }, icon(theme() === 'dark' ? 'sun' : 'moon'));
    b.addEventListener('click', () => {
      const t = theme() === 'dark' ? 'light' : 'dark';
      if (me) { me.settings = Object.assign({}, prefs(), { theme: t }); saveSettings({ theme: t }).catch(() => {}); }   // logged in: saved to the account
      applyPrefs(Object.assign({}, prefs(), { theme: t }));
      const sel = document.getElementById('set-theme'); if (sel) sel.value = t;
    });
    return b;
  }
  const $menu = document.getElementById('menu-btn'); const $scrim = document.getElementById('scrim');
  function closeNav() { document.body.classList.remove('nav-open'); $scrim.hidden = true; $menu.setAttribute('aria-expanded', 'false'); }
  $menu.append(icon('menu'));
  $menu.addEventListener('click', () => { const open = !document.body.classList.contains('nav-open'); document.body.classList.toggle('nav-open', open); $scrim.hidden = !open; $menu.setAttribute('aria-expanded', String(open)); if (open) setTimeout(() => { const f = $side.querySelector('select, .nav-list a, button'); if (f) f.focus(); }, 60); });   // after the drawer becomes visible (hidden elements can't take focus)
  $scrim.addEventListener('click', closeNav);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('nav-open')) { closeNav(); $menu.focus(); } });

  /** Sidebar: brand, org switcher, the org's sections (current one marked), account. */
  async function sidebar(orgId, org) {
    if (!me) { fill($side); return; }
    if (!orgsCache) orgsCache = await api('GET', '/orgs').catch(() => []);
    const base = orgId ? '/app/orgs/' + id(orgId) : null;
    const here = location.pathname;
    const item = (path, label, ic, exact) => { const cur = exact ? here === path : here === path || here.startsWith(path + '/'); return h('li', {}, h('a', { href: path, 'data-nav': true, 'aria-current': cur ? 'page' : null }, icon(ic), label)); };
    const sw = orgId && orgsCache.length ? h('div', { class: 'org-switch' }, h('label', { for: 'org-switch' }, 'Organisation'),
      h('select', { id: 'org-switch', onchange: e => go(e.target.value === 'all' ? '/app' : '/app/orgs/' + id(e.target.value)) },
        orgsCache.map(o => h('option', { value: id(o.id), selected: o.id === orgId || null }, o.name)), h('option', { value: 'all' }, 'All organisations…'))) : null;
    const runsActive = base && (here === base || here.startsWith(base + '/runs/'));
    fill($side,
      h('a', { href: '/app', 'data-nav': true, class: 'brand side-brand' }, h('span', { class: 'brand-mark' }, icon('send', 'sm')), 'TestPilot'),
      sw,
      h('nav', { 'aria-label': 'Sections' }, h('ul', { class: 'nav-list' },
        base ? [
          h('li', {}, h('a', { href: base, 'data-nav': true, 'aria-current': runsActive ? 'page' : null }, icon('activity'), 'Runs')),
          item(base + '/projects', 'Projects', 'folder-kanban'), item(base + '/api', 'API testing', 'braces'),
          h('li', { class: 'nav-sep', role: 'presentation' }),
          item(base + '/domains', 'Domains', 'globe'), item(base + '/keys', 'API keys', 'key-round'), item(base + '/members', 'Members', 'users'), item(base + '/plan', 'Plan', 'gauge'),
        ] : item('/app', 'Organisations', 'building-2', true),
        h('li', { class: 'nav-sep', role: 'presentation' }),
        item('/app/settings', 'Settings', 'user-round')
      )),
    );
    const cur = $side.querySelector('a[aria-current="page"]');
    crumbs([orgId && org && org.name ? { label: org.name, href: base } : null, cur ? { label: cur.textContent, href: cur.getAttribute('href') } : null]);
  }
  /** Top bar breadcrumbs: [{label, href}]; the last one is the current page. Pages deeper than a section add their own title. */
  let crumbTrail = [];
  function crumbs(items, extra) {
    if (items) crumbTrail = items.filter(Boolean);
    if (extra === undefined) {   // a page deeper than its section (a run, a project) adds its own title
      const t = $app.querySelector('.page-head h1'), cur = crumbTrail[crumbTrail.length - 1];
      extra = t && cur && cur.href && location.pathname !== cur.href && location.pathname.startsWith(cur.href + '/') ? t.textContent : null;
    }
    const all = crumbTrail.concat(extra ? [{ label: extra }] : []);
    const last = all.length - 1;
    fill(document.getElementById('crumbs'), all.length ? h('ol', {}, all.map((c, i) => h('li', {}, i === last || !c.href
      ? h('span', { 'aria-current': i === last ? 'page' : null }, c.label) : h('a', { href: c.href, 'data-nav': true }, c.label)))) : null);
  }
  function nav() {
    if (!me) { fill($nav, themeBtn()); return; }
    fill($nav, h('button', { type: 'button', class: 'secondary sm', id: 'feedback-top', onclick: feedbackDialog }, icon('message-square', 'sm'), h('span', { class: 'lbl' }, 'Feedback')),
      themeBtn(), h('span', { class: 'top-sep', role: 'presentation' }), accountMenu());
  }
  /** Account dropdown: a menu button (WAI-ARIA menu pattern). Arrow keys move, Esc closes and returns focus. */
  function accountMenu() {
    const email = me.user.email || '', who = me.user.name || '';
    const initials = ((who ? who.split(/\s+/) : email.split('@')[0].split(/[._-]/)).filter(Boolean).slice(0, 2).map(x => x[0]).join('') || '?').toUpperCase();
    const list = h('div', { class: 'menu-list', role: 'menu', id: 'account-menu', hidden: true, 'aria-label': 'Account' },
      h('div', { class: 'menu-head', role: 'presentation' }, h('span', { class: 'who' }, who || email), h('span', { class: 'what' }, who ? email : 'Signed in')),
      h('a', { href: '/app/settings', 'data-nav': true, class: 'menu-item', role: 'menuitem', tabindex: '-1' }, icon('user-round', 'sm'), 'Settings'),
      h('a', { href: '/app', 'data-nav': true, class: 'menu-item', role: 'menuitem', tabindex: '-1' }, icon('building-2', 'sm'), 'All organisations'),
      h('div', { class: 'menu-sep', role: 'separator' }),
      h('button', { type: 'button', class: 'menu-item danger', role: 'menuitem', tabindex: '-1', onclick: async () => { await api('POST', '/auth/logout'); me = null; orgsCache = null; go('/login'); } }, icon('log-out', 'sm'), 'Log out'));
    const btn = h('button', { type: 'button', class: 'menu-trigger', id: 'account-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'account-menu', 'aria-label': 'Account: ' + (who ? who + ', ' : '') + email },
      h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials), icon('chevron-down', 'sm'));
    const items = () => [...list.querySelectorAll('[role="menuitem"]')];
    const close = focusBtn => { list.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside, true); if (focusBtn) btn.focus(); };
    const outside = e => { if (!wrap.contains(e.target)) close(false); };
    const open = first => { list.hidden = false; btn.setAttribute('aria-expanded', 'true'); document.addEventListener('pointerdown', outside, true); const it = items(); (first === 'last' ? it[it.length - 1] : it[0]).focus(); };
    btn.addEventListener('click', () => (list.hidden ? open('first') : close(false)));
    btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown') { e.preventDefault(); open('first'); } else if (e.key === 'ArrowUp') { e.preventDefault(); open('last'); } });
    list.addEventListener('keydown', e => {
      const it = items(), i = it.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); it[(i + 1) % it.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); it[(i - 1 + it.length) % it.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); it[0].focus(); } else if (e.key === 'End') { e.preventDefault(); it[it.length - 1].focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(true); } else if (e.key === 'Tab') close(false);
    });
    list.addEventListener('click', e => { if (e.target.closest('[role="menuitem"]')) close(false); });
    const wrap = h('div', { class: 'menu' }, btn, list);
    return wrap;
  }
  /** SCOPE-11: beta feedback from any page. Only the page path is sent (never the query string). */
  function feedbackDialog() {
    const text = h('textarea', { name: 'message', rows: '6', maxlength: '4000', required: true, placeholder: 'What worked, what was confusing, what broke, what you wish it did…' });
    let rating = 0;
    const stars = h('div', { class: 'row', role: 'radiogroup', 'aria-label': 'Rating (optional)' }, [1, 2, 3, 4, 5].map(n => h('button', { type: 'button', class: 'secondary sm star', 'aria-pressed': 'false', 'aria-label': n + ' of 5',
      onclick: e => { rating = rating === n ? 0 : n; for (const b of stars.children) b.setAttribute('aria-pressed', String(Number(b.dataset.n) <= rating)); }, 'data-n': String(n) }, '★')));
    const out = h('div', {});
    const send = h('button', { type: 'submit' }, icon('send', 'sm'), 'Send');
    const cancel = h('button', { type: 'button', class: 'secondary' }, 'Close');
    const org = (location.pathname.match(/^\/app\/orgs\/([0-9a-f-]{36})/) || [])[1];
    const d = h('dialog', { class: 'modal', 'aria-labelledby': 'fb-title' }, h('form', { onsubmit: async e => {
      e.preventDefault(); if (!text.value.trim()) { fill(out, msg('Write something first.', 'error')); return; }
      try { const r = await busy(send, () => api('POST', '/feedback', { message: text.value, page: location.pathname, ...(rating ? { rating } : {}), ...(org ? { orgId: org } : {}) }));
        d.close(); d.remove(); toast(r.message); }
      catch (err) { fill(out, msg(err.message, 'error')); } } },
      h('h2', { id: 'fb-title' }, 'Send feedback'), h('p', { class: 'muted' }, 'This goes straight to the TestPilot team. Thank you for testing the beta!'),
      h('label', {}, 'Your feedback ', text), h('p', { class: 'muted' }, 'How is it so far? (optional)'), stars, out, h('div', { class: 'row' }, cancel, send)));
    cancel.addEventListener('click', () => { d.close(); d.remove(); });
    d.addEventListener('cancel', () => d.remove());
    document.body.append(d); d.showModal(); text.focus();
  }

  function form(fields, submitText, onSubmit, opts) {
    const out = h('div', { class: 'form-msg' });
    const field = ([name, label, type, extra]) => {
      if (type === 'instructions') return h('div', { class: 'wide' }, instructionsBox(Object.assign({ name }, extra || {})));
      const hintId = extra && extra.hint ? 'hint-' + name : null;
      return h('label', { class: extra && extra.wide ? 'wide' : null }, label,
        h('input', Object.assign({ name, type: type || 'text', autocomplete: 'off' }, extra || {}, { wide: null, hint: null, 'aria-describedby': hintId })),
        hintId ? h('span', { class: 'hint', id: hintId }, extra.hint) : null);
    };
    const f = h('form', { novalidate: true },
      opts && opts.grid ? h('div', { class: 'fields' }, fields.filter(x => !x[4]).map(field)) : fields.filter(x => !x[4]).map(field),
      opts && opts.more && fields.some(x => x[4]) ? h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), opts.more), h('div', { class: 'fields' }, fields.filter(x => x[4]).map(field))) : null,
      h('div', { class: 'row' }, h('button', { type: 'submit' }, opts && opts.icon ? icon(opts.icon) : null, submitText)), out);
    f.addEventListener('input', e => { if (e.target && e.target.removeAttribute) e.target.removeAttribute('aria-invalid'); });   // a corrected field stops showing as wrong
    f.addEventListener('submit', async e => {
      e.preventDefault();
      const data = Object.fromEntries([...new FormData(f).entries()].map(([k, v]) => [k, String(v)]));
      const btn = f.querySelector('button[type=submit]'); btn.disabled = true; btn.classList.add('is-busy'); out.replaceChildren();
      try { const r = await onSubmit(data); if (r) out.replaceChildren(msg(r, 'ok')); }
      catch (err) { out.replaceChildren(msg(err.message, 'error')); }
      finally { btn.disabled = false; btn.classList.remove('is-busy'); }
    });
    return f;
  }

  // ---------- public pages ----------
  /** Sign-in pages: brand panel (what TestPilot does, in one breath) + the form. */
  function authLayout(title, sub, ...kids) {
    render(h('div', { class: 'auth' },
      h('aside', { class: 'auth-brand' },
        h('span', { class: 'brand' }, h('span', { class: 'brand-mark' }, icon('send', 'sm')), 'TestPilot'),
        h('div', { class: 'auth-pitch' },
          h('h2', {}, 'Ship the change. Not the regression.'),
          h('p', {}, 'TestPilot clicks through your site like a careful person on every pull request, and tells you what broke in plain words.'),
          authPreview()),
        h('ul', { class: 'auth-points' },
          h('li', {}, h('span', { class: 'ico' }, icon('scan-eye')), h('span', {}, 'Visual checks on every page, device and browser engine')),
          h('li', {}, h('span', { class: 'ico' }, icon('accessibility')), h('span', {}, 'WCAG 2.2 audits that only fail on new issues')),
          h('li', {}, h('span', { class: 'ico' }, icon('git-pull-request')), h('span', {}, 'One status and one comment on every pull request')))),
      h('div', { class: 'auth-form' }, h('div', { class: 'auth-card' },
        h('span', { class: 'brand auth-mobile-brand' }, h('span', { class: 'brand-mark' }, icon('send', 'sm')), 'TestPilot'),
        h('div', { class: 'auth-head' }, h('h1', {}, title), sub ? h('p', { class: 'sub muted' }, sub) : null), ...kids),
        h('p', { class: 'auth-help' }, 'Need help? Email ', h('span', { class: 'mono' }, 'betasupport@testpilot.ai.id'))),
      h('div', { class: 'auth-top' }, themeBtn())));
  }
  /** Login / sign-up: an example of the pull-request check TestPilot posts (static example content). */
  function authPreview() {
    const row = (sev, cls, text, where) => h('div', { class: 'pv-row' }, h('span', { class: 'chip ' + cls }, sev), h('span', { class: 'pv-text' }, text, h('span', { class: 'pv-where' }, where)));
    return h('div', { class: 'auth-preview', role: 'img', 'aria-label': 'Example: TestPilot found 2 new problems on pull request 214' },
      h('div', { class: 'pv-head' }, icon('git-pull-request', 'sm'), h('span', { class: 'pv-title' }, 'Pull request #214'), h('span', { class: 'pv-meta' }, 'kettleandleaf.in · 2 min')),
      h('div', { class: 'pv-stats' }, h('div', {}, h('span', {}, 'New problems'), h('b', { class: 'bad' }, '2')), h('div', {}, h('span', {}, 'Pages'), h('b', {}, '38')),
        h('div', {}, h('span', {}, 'Screen sizes'), h('b', {}, '4')), h('div', {}, h('span', {}, 'API calls'), h('b', {}, '112'))),
      row('Major', 'bad', 'Pay button does nothing on iPhone', '/checkout · iPhone 15'),
      row('Minor', 'warn', 'Header overlaps the menu', '/ · Pixel 7, landscape'),
      row('Passed', 'ok', 'Email-code login works', 'Code accepted once, refused on reuse'));
  }
  const pages = {
    '/login': () => authLayout('Log in', 'Welcome back.', form([['email', 'Email', 'email', { autocomplete: 'username' }], ['password', 'Password', 'password', { autocomplete: 'current-password' }]], 'Log in', async d => {
      me = await api('POST', '/auth/login', d); const next = qs('next');
      if (/^\/github\/setup\?[A-Za-z0-9_\-=&%]*$/.test(next)) { location.assign(next); return; }   // a server page, not a dashboard one
      applyPrefs();
      const st = me.settings || {};
      go(next.startsWith('/') ? next : st.startOrg ? '/app/orgs/' + id(st.startOrg) + (st.startView === 'projects' ? '/projects' : '') : '/app');   // SCOPE-15 start page
    }), h('p', { class: 'alt' }, link('/forgot-password', 'Forgot password?'), link('/signup', 'Create an account'))),
    '/signup': () => {
      const fields = [['name', 'Full name', 'text', { autocomplete: 'name', maxlength: '100', required: true }],
        ['email', 'Work email', 'email', { autocomplete: 'email', required: true }],
        ['orgName', 'Organisation name', 'text', { autocomplete: 'organization', maxlength: '100', required: true, hint: 'Your company or team. If a team invited you, you\'ll join theirs instead.' }],
        ['password', 'Password (10+ characters)', 'password', { autocomplete: 'new-password', required: true }],
        ['passwordConfirm', 'Confirm password', 'password', { autocomplete: 'new-password', required: true }]];
      authLayout('Create an account', 'Free to start. No card needed.',
        form(fields, 'Create account', async d => {
          if (!d.name.trim()) throw new Error('Enter your name.');
          if (!d.orgName.trim()) throw new Error('Enter your organisation name.');
          if (d.password !== d.passwordConfirm) { const c = document.querySelector('input[name=passwordConfirm]'); if (c) { c.setAttribute('aria-invalid', 'true'); c.focus(); } throw new Error('Passwords don\'t match.'); }
          return (await api('POST', '/auth/signup', d)).message;
        }), h('p', { class: 'alt' }, 'Already have an account?', link('/login', 'Log in')));
    },
    '/forgot-password': () => authLayout('Reset your password', 'We\'ll email you a link.', form([['email', 'Email', 'email']], 'Send reset link', async d => (await api('POST', '/auth/forgot-password', d)).message), h('p', { class: 'alt' }, link('/login', 'Back to log in'))),
    '/reset-password': () => authLayout('Choose a new password', null, form([['password', 'New password', 'password', { autocomplete: 'new-password' }]], 'Change password',
      async d => (await api('POST', '/auth/reset-password', { token: qs('token'), password: d.password })).message), h('p', { class: 'alt' }, link('/login', 'Log in'))),
    '/verify-email': async () => {
      authLayout('Confirming your email', null, msg('Confirming…'));
      try { const r = await api('POST', '/auth/verify-email', { token: qs('token') }); authLayout('You\'re all set', null, msg(r.message, 'ok'), link('/login', 'Log in')); }
      catch (e) { authLayout('Link not valid', null, msg(e.message, 'error'), link('/login', 'Log in')); }
    },
    '/accept-invite': async () => {
      if (!me) return authLayout('Join an organisation', null, msg('Log in (or sign up) with the invited email address, then open the invite link again.'), link('/login?next=' + encodeURIComponent('/accept-invite?token=' + qs('token')), 'Log in'));
      // Nothing happens until the person clicks Accept (opening a link must never join an org by itself).
      try {
        const p = await api('POST', '/invites/preview', { token: qs('token') });
        if (!p.forYou) return authLayout('Join an organisation', null, msg('This invite was sent to a different email address. Log in with that address to accept it.', 'error'));
        authLayout('Join an organisation', null, h('p', {}, 'You were invited to join ', h('strong', {}, p.orgName), ' as ' + p.role + '.'),
          h('div', { class: 'row' }, h('button', { id: 'accept-invite', type: 'button', onclick: async e => {
            e.currentTarget.disabled = true;
            try { const r = await api('POST', '/invites/accept', { token: qs('token') }); orgsCache = null; go('/app/orgs/' + id(r.orgId)); }
            catch (err) { authLayout('Join an organisation', null, msg(err.message, 'error')); }
          } }, icon('check'), 'Accept invite'), link('/app', 'Not now')));
      } catch (e) { authLayout('Join an organisation', null, msg(e.message, 'error')); }
    },
  };

  // ---------- app pages ----------
  async function orgsPage() {
    const orgs = await api('GET', '/orgs'); orgsCache = orgs;
    await sidebar(null, null);
    render(pageHead({ eyebrow: 'Workspace', title: 'Your organisations', sub: 'Each organisation has its own runs, projects, domains, keys and members.' }),
      h('div', { class: 'grid-2' },
        panel('Organisations', 'building-2', h('span', { class: 'count muted' }, String(orgs.length)),
          orgs.length ? h('ul', { class: 'org-list' }, orgs.map(o => h('li', {}, h('a', { href: '/app/orgs/' + id(o.id), 'data-nav': true },
            h('span', { class: 'ini', 'aria-hidden': 'true' }, String(o.name).trim().slice(0, 1).toUpperCase() || '·'), h('span', { class: 'grow' }, o.name), h('span', { class: 'tag' }, o.role), icon('chevron-right')))))
            : empty('building-2', 'No organisations yet', 'Create one to start testing. You can invite teammates afterwards.')),
        panel('New organisation', 'plus', null, form([['name', 'Name', 'text', { placeholder: 'e.g. Acme Web Team' }]], 'Create', async d => { const o = await api('POST', '/orgs', d); orgsCache = null; go('/app/orgs/' + id(o.id)); }, { icon: 'plus' }))));
  }
  // ---------- SCOPE-12: Account ----------
  const dangerForm = f => { f.querySelector('button[type=submit]').classList.add('danger'); return f; };
  // ---------- SCOPE-15: Settings (appearance, date & time, start page) + the account sections ----------
  async function settingsPage() {
    const [a, st] = await Promise.all([api('GET', '/account'), api('GET', '/account/settings')]);
    me.settings = st;
    await sidebar(null, null);
    const select = (idAttr, label, key, options, hint) => {
      const sel = h('select', { id: idAttr, name: key }, options.map(([v, t]) => h('option', { value: v, selected: String(st[key] ?? '') === v || null }, t)));
      const note = h('span', { class: 'field-note muted', role: 'status', 'aria-live': 'polite' });
      sel.addEventListener('change', async () => {
        sel.disabled = true;
        try {
          const v = sel.value === '' && key === 'startOrg' ? null : sel.value;
          Object.assign(st, await saveSettings({ [key]: v }));
          note.textContent = 'Saved'; setTimeout(() => { note.textContent = ''; }, 2000);
          if (key === 'startOrg') startView.hidden = !st.startOrg;
          showPreview();
        } catch (e) { note.textContent = e.message; sel.value = String(st[key] ?? ''); }
        finally { sel.disabled = false; }
      });
      return h('label', {}, label, sel, hint ? h('span', { class: 'field-note muted' }, hint) : null, note);
    };
    // Browsers still list some zones under old names (Asia/Calcutta); show the current ones people look for.
    const RENAMED = { 'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Rangoon': 'Asia/Yangon',
      'Europe/Kiev': 'Europe/Kyiv', 'Asia/Dacca': 'Asia/Dhaka', 'Asia/Thimbu': 'Asia/Thimphu', 'Atlantic/Faeroe': 'Atlantic/Faroe', 'America/Godthab': 'America/Nuuk' };
    let zones = []; try { zones = [...new Set(Intl.supportedValuesOf('timeZone').map(z => RENAMED[z] || z))].sort(); } catch { /* old browser: Automatic only, plus the saved zone */ }
    if (st.timeZone !== 'auto' && !zones.includes(st.timeZone)) zones.unshift(st.timeZone);
    const deviceZone = (() => { try { const z = Intl.DateTimeFormat().resolvedOptions().timeZone; return RENAMED[z] || z; } catch { return ''; } })();
    const preview = h('strong', { class: 'preview', id: 'time-preview' });
    const showPreview = () => { preview.textContent = when(new Date()); };
    showPreview();
    const startView = select('set-start-view', 'Open', 'startView', [['runs', 'Its runs'], ['projects', 'Its projects']]);
    startView.hidden = !st.startOrg;
    const devices = tw(h('table', { id: 'devices' }, h('tr', {}, h('th', {}, 'Device'), h('th', {}, 'Logged in'), h('th', {}, 'Last active'), h('th', {}, h('span', { class: 'sr-only' }, 'Action'))),
      a.sessions.map((x, i) => h('tr', {}, h('td', {}, x.current ? h('strong', {}, 'This device') : 'Device ' + (i + 1)), h('td', {}, when(x.createdAt)), h('td', {}, when(x.lastSeenAt)),
        h('td', {}, x.current ? '' : h('button', { type: 'button', class: 'secondary sm', onclick: async e => { await busy(e.currentTarget, () => api('POST', '/account/sessions/' + encodeURIComponent(x.id) + '/logout', {})); toast('Logged out that device'); again(() => settingsPage()); } }, icon('log-out', 'sm'), 'Log out'))))));
    const others = a.sessions.length > 1 ? h('button', { type: 'button', class: 'secondary', onclick: async e => { const r = await busy(e.currentTarget, () => api('POST', '/account/logout-others', {})); toast(r.message); again(() => settingsPage()); } }, 'Log out all other devices') : null;
    const pw = form([['currentPassword', 'Current password', 'password', { autocomplete: 'current-password' }], ['newPassword', 'New password (10+ characters)', 'password', { autocomplete: 'new-password' }]], 'Change password',
      async d => (await api('POST', '/account/password', d)).message, { icon: 'key-round' });
    const del = a.deletion.blockedBy.length
      ? msg('You are the only owner of ' + a.deletion.blockedBy.map(n => '"' + n + '"').join(', ') + ', which has other members. Make someone else owner (on its Members page) before you can delete your account.', 'warn')
      : h('div', { class: 'stack' },
          h('p', {}, a.deletion.deletesOrgs.length ? 'This also deletes ' + a.deletion.deletesOrgs.map(n => '"' + n + '"').join(', ') + ' (you are its only member), with all its runs and settings. It can\'t be undone.' : 'This deletes your account and logs you out. It can\'t be undone.'),
          dangerForm(form([['confirmEmail', 'Type your email to confirm', 'email', { autocomplete: 'off' }], ['password', 'Password', 'password', { autocomplete: 'current-password' }]], 'Delete my account', async d => {
            if (!(await confirmBox('Delete your account?', 'This can\'t be undone.', 'Delete account', true))) return;
            await api('POST', '/account/delete', d); me = null; orgsCache = null; go('/login');
          }, { icon: 'trash-2' })));
    const resetLink = h('button', { type: 'button', class: 'secondary', id: 'reset-link', onclick: async e => {
      try { const r = await busy(e.currentTarget, () => api('POST', '/account/password-reset-link', {})); toast(r.message); } catch (err) { toast(err.message, 'error'); } } }, icon('mail', 'sm'), 'Email me a reset link');
    const everywhere = h('button', { type: 'button', class: 'secondary danger', id: 'logout-everywhere', onclick: async e => {
      const btn = e.currentTarget;   // read before awaiting: the event's currentTarget is cleared afterwards
      if (!(await confirmBox('Log out everywhere?', 'Every device is logged out, including this one.', 'Log out everywhere', true))) return;
      await busy(btn, () => api('POST', '/auth/logout-all', {})); me = null; orgsCache = null; go('/login'); } }, icon('log-out', 'sm'), 'Log out everywhere');
    render(pageHead({ eyebrow: 'Settings', title: 'Settings', sub: 'Saved to your account, so they follow you to every device.' }),
      h('div', { class: 'stack' }, panel('Appearance', 'palette', null, h('div', { class: 'choice-row' },
        select('set-theme', 'Theme', 'theme', [['system', 'Match my device'], ['light', 'Light'], ['dark', 'Dark']]),
        select('set-motion', 'Motion', 'motion', [['system', 'Match my device'], ['reduce', 'Reduce motion'], ['full', 'Full motion']]))),
      panel('Date & time', 'clock', null, h('div', { class: 'choice-row' },
          select('set-zone', 'Time zone', 'timeZone', [['auto', 'Automatic' + (deviceZone ? ' (' + deviceZone + ')' : '')], ...zones.map(z => [z, z.replace(/_/g, ' ')])]),
          select('set-clock', 'Clock', 'clock', [['auto', 'Automatic'], ['12', '12-hour (2:30 PM)'], ['24', '24-hour (14:30)']]),
          select('set-date', 'Date style', 'dateStyle', [['auto', 'Automatic'], ['dmy', '04 Dec 2026'], ['mdy', 'Dec 04, 2026'], ['ymd', '2026-12-04']])),
        h('p', { class: 'muted' }, 'Run times will look like this: ', preview)),
      panel('Start page', 'layers', null, h('p', { class: 'muted' }, 'Where TestPilot opens after you log in. A link you followed to log in still takes you to that page.'),
        h('div', { class: 'choice-row' },
          select('set-start-org', 'After logging in, open', 'startOrg', [['', 'My organisations list'], ...a.orgs.map(o => [o.id, o.name])]), startView))),
      h('h2', { class: 'section-title', id: 'account' }, 'Account'),
      h('div', { class: 'stack' }, h('div', { class: 'grid-2' },
        panel('Details', 'user-round', null, h('dl', { class: 'facts' }, h('dt', {}, 'Email'), h('dd', { id: 'acc-email' }, a.email), h('dt', {}, 'Email confirmed'), h('dd', {}, a.emailVerified ? 'Yes' : 'No'), h('dt', {}, 'Member since'), h('dd', {}, when(a.createdAt))),
          a.orgs.length ? tw(h('table', { id: 'acc-orgs' }, h('tr', {}, h('th', {}, 'Organisation'), h('th', {}, 'Your role'), h('th', {}, 'Members')),
            a.orgs.map(o => h('tr', {}, h('td', {}, link('/app/orgs/' + id(o.id), o.name)), h('td', {}, o.role), h('td', {}, String(o.members)))))) : h('p', { class: 'muted' }, 'You are not in any organisation yet.')),
        panel('Change password', 'key-round', null, h('p', { class: 'muted' }, 'Your other devices are logged out when you change it.'), pw,
          h('p', { class: 'muted reset-hint' }, 'Forgot your current password? We can email you a link to set a new one.'), resetLink)),
      panel('Logged-in devices', 'monitor-smartphone', h('div', { class: 'row' }, others, everywhere), devices),
      panel('Delete account', 'trash-2', null, del)));
    if (location.hash === '#account') { const t = document.getElementById('account'); if (t) t.scrollIntoView(); }
  }

  /** Org pages: fills the sidebar for this org and returns the page header (org name as eyebrow). */
  function orgTabs(orgId, org, title, sub, actions, eyebrow) {
    sidebar(orgId, org).catch(() => {});
    return pageHead({ eyebrow: eyebrow || org.name + (org.role ? ' · ' + org.role : ''), title: title || org.name, sub, actions });
  }
  /** Phase 9: "What should TestPilot test?" + the magic pencil. The AI's suggestion is shown as TEXT next to yours:
   *  Use it / Edit / Dismiss; after Use it, Undo restores what you wrote. Nothing changes until you choose. */
  /** Phase 9 step 3: editable plan. Each row: action + the fields it uses. Blocked steps show why (server re-checks anyway). */
  const ACTIONS = { goto: ['url'], click: ['target'], type: ['target', 'value'], select: ['target', 'value'], wait: ['expect'], check: ['expect'] };
  const HINT = { url: 'address, e.g. /cart', target: 'what, in words, e.g. the "Add to cart" button', value: 'text / option', expect: 'what must be true' };
  function planEditor(steps, onChange) {
    const box = h('div', { class: 'plan' });
    const draw = () => {
      fill(box, h('ol', {}, steps.map((st, i) => h('li', { class: st.blocked ? 'blocked' : '' },
        h('select', { 'aria-label': 'Step ' + (i + 1) + ' action', onchange: e => { st.action = e.target.value; delete st.blocked; onChange(); draw(); } }, Object.keys(ACTIONS).map(a => h('option', { value: a, selected: a === st.action || null }, a))),
        h('div', { class: 'inputs' }, ACTIONS[st.action].map(k => h('input', { class: 'f-' + k, placeholder: HINT[k], 'aria-label': 'Step ' + (i + 1) + ' ' + k, value: st[k] || '', oninput: e => { st[k] = e.target.value; delete st.blocked; onChange(); } }))),
        h('button', { type: 'button', class: 'remove', 'aria-label': 'Remove step ' + (i + 1), title: 'Remove step', onclick: () => { steps.splice(i, 1); onChange(); draw(); } }, icon('x')),
        st.blocked ? h('div', { class: 'why' }, icon('ban', 'sm'), 'Won\'t run: ' + st.blocked) : null))),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'add-step sm', onclick: () => { steps.push({ action: 'check', expect: '' }); onChange(); draw(); } }, icon('list-plus', 'sm'), '+ Add step')));
    };
    draw(); return box;
  }
  function instructionsBox({ name, orgId, projectId, url, value, ai, withPlan }) {
    const ta = h('textarea', { name, id: 'instr-' + name + (projectId ? '-p' : ''), rows: '6', maxlength: '4000', placeholder: 'Describe in plain words what to test, e.g. "log in, search for shoes, add the first result to the cart and check the total".' });
    ta.value = value || '';
    const panelEl = h('div', { class: 'pencil-panel' }); let undo = null;
    const undoBtn = () => h('button', { type: 'button', class: 'undo sm', onclick: () => { ta.value = undo; fill(panelEl); } }, icon('undo-2', 'sm'), 'Undo');
    const pencil = h('button', { type: 'button', class: 'pencil', title: ai ? 'Improve with AI' : 'AI is not set up on this server', 'aria-label': 'Improve with AI (magic pencil)', disabled: ai ? null : true, onclick: async () => {
      const text = ta.value.trim(); if (text.length < 3) { fill(panelEl, msg('Write a few words first.', 'error')); return; }
      pencil.disabled = true; fill(panelEl, msg('Improving…'));
      try {
        const r = await api('POST', '/orgs/' + id(orgId) + '/instructions/improve', Object.assign({ text }, projectId ? { projectId } : url && /^https?:\/\//.test(url()) ? { url: url() } : {}));
        const sugg = h('pre', { class: 'suggestion' }); sugg.textContent = r.improved;
        fill(panelEl, h('div', { class: 'suggest' }, h('strong', { class: 'row' }, icon('wand-sparkles', 'sm'), 'Suggested instruction'), r.redacted ? h('p', { class: 'muted' }, 'Secrets you typed were replaced with placeholders like {{password}}; they were not sent to the AI.') : null, sugg,
          h('div', { class: 'row' },
            h('button', { type: 'button', class: 'use sm', onclick: () => { undo = ta.value; ta.value = r.improved; fill(panelEl, undoBtn()); } }, icon('check', 'sm'), 'Use it'),
            h('button', { type: 'button', class: 'edit sm', onclick: () => { undo = ta.value; ta.value = r.improved; ta.focus(); fill(panelEl, undoBtn()); } }, 'Edit'),
            h('button', { type: 'button', class: 'dismiss sm', onclick: () => fill(panelEl) }, 'Dismiss'))));
      } catch (e) { fill(panelEl, msg(e.message, 'error')); }
      finally { pencil.disabled = !ai; }
    } }, icon('wand-sparkles'), 'Improve');
    // plan preview (runs page): the reviewed plan travels with the run in a hidden field; the server re-validates it
    let planBits = null;
    if (withPlan) {
      const hidden = h('input', { type: 'hidden', name: 'plan' }); const area = h('div', { class: 'plan-area' }); let steps = [];
      const sync = () => { hidden.value = steps.length ? JSON.stringify(steps.map(({ blocked, ...st }) => st)) : ''; };
      const preview = h('button', { type: 'button', class: 'preview-plan sm', disabled: ai ? null : true, onclick: async () => {
        const text = ta.value.trim(); const site = url && url();
        if (text.length < 3 || !site) { fill(area, msg('Write the instructions and the site URL first.', 'error')); return; }
        preview.disabled = true; fill(area, msg('Making a plan…'));
        try { const r = await api('POST', '/orgs/' + id(orgId) + '/instructions/plan', { instructions: text, url: site }); steps = r.steps; sync();
          fill(area, h('p', { class: 'muted' }, 'Review the plan: edit, remove or add steps. It runs exactly as shown (steps marked "Won\'t run" are skipped).'), planEditor(steps, sync),
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'discard-plan sm', onclick: () => { steps = []; sync(); fill(area); } }, icon('trash-2', 'sm'), 'Discard plan')));
        } catch (e) { fill(area, msg(e.message, 'error')); }
        finally { preview.disabled = !ai; }
      } }, icon('route', 'sm'), 'Preview plan');
      planBits = [h('div', { class: 'row' }, preview), hidden, area];
    }
    return h('div', { class: 'instructions' }, h('label', { for: ta.id }, 'What should TestPilot test? (optional)'), h('div', { class: 'with-pencil' }, ta, pencil),
      ai ? null : h('p', { class: 'muted' }, 'The magic pencil needs AI on the server (AI_PROVIDER and AI_API_KEY).'), panelEl, planBits);
  }
  const runLink = (orgId, r, text) => link('/app/orgs/' + id(orgId) + '/runs/' + id(r.id), text);
  async function runsPage(orgId) {
    const [org, all, ai] = await Promise.all([api('GET', '/orgs/' + id(orgId)), api('GET', '/orgs/' + id(orgId) + '/runs?limit=100'), api('GET', '/orgs/' + id(orgId) + '/ai').catch(() => ({ available: false }))]);
    const runs = all.slice(0, 50);
    render(orgTabs(orgId, org, org.name, 'Start a one-off test of any site, or open a recent run.', null, 'Runs' + (org.role ? ' · ' + org.role : '')),
      h('div', { class: 'stack' },
        runsOverview(all),
        panel('Start a run', 'play', null,
          form([['url', 'Site URL', 'url', { placeholder: 'https://staging.example.com', wide: true }], ['maxPages', 'Max pages', 'number', { value: '10', min: '1', max: '100' }],
            ['loginUrl', 'Login page', 'url', { placeholder: 'https://staging.example.com/login' }, true], ['identifier', 'Login email/username', 'text', {}, true], ['password', 'Login password', 'password', {}, true],
            ['instructions', '', 'instructions', { orgId, ai: ai.available, withPlan: true, url: () => (document.querySelector('input[name=url]') || {}).value || '' }]], 'Start run', async d => {
            const body = { url: d.url, maxPages: Number(d.maxPages) || 10, ...(d.instructions && d.instructions.trim().length >= 3 ? { instructions: d.instructions.trim() } : {}), ...(d.plan ? { plan: JSON.parse(d.plan) } : {}) };
            if (d.loginUrl) body.auth = { loginUrl: d.loginUrl, otp: 'none', ...(d.identifier ? { identifier: d.identifier } : {}), ...(d.password ? { password: d.password } : {}) };
            const r = await api('POST', '/orgs/' + id(orgId) + '/runs', body); go('/app/orgs/' + id(orgId) + '/runs/' + id(r.id));
          }, { grid: true, more: 'Log in first (optional)', icon: 'play' })),
        panel('Recent runs', 'activity', h('span', { class: 'count muted' }, String(runs.length)),
          runs.length ? tw(h('table', {}, h('thead', {}, h('tr', {}, ['Started', 'Site', 'Status', 'Findings', ''].map((x, i) => h('th', { class: i === 3 ? 'num' : null }, x)))),
            h('tbody', {}, runs.map(r => h('tr', {}, h('td', { title: when(r.created_at) }, ago(r.created_at)), h('td', { class: 'url' }, r.target_url), h('td', {}, statusChip(r.status)),
              h('td', { class: 'num' }, String(r.findings)), h('td', {}, runLink(orgId, r, 'Open'))))))) : empty('activity', 'No runs yet', 'Start your first run above. Read-only tests work on any site; active tests need a verified domain.'))));
  }
  /** SCOPE-17: the last 14 days at a glance, from the latest 100 runs (no extra request). Null when there is nothing yet. */
  function runsOverview(all) {
    const DAYS = 14, day = 864e5, today = new Date(); today.setHours(0, 0, 0, 0);
    const start = today.getTime() - (DAYS - 1) * day;
    const recent = all.filter(r => new Date(r.created_at).getTime() >= start);
    if (!recent.length) return null;
    const done = recent.filter(r => r.status === 'passed' || r.status === 'failed' || r.status === 'error');
    const passed = recent.filter(r => r.status === 'passed').length;
    const active = all.filter(r => r.status === 'queued' || r.status === 'running').length;
    const findings = recent.reduce((n, r) => n + (Number(r.findings) || 0), 0);
    const capped = all.length >= 100 && new Date(all[all.length - 1].created_at).getTime() >= start;
    const kpi = (ic, k, v, d, cls) => h('div', { class: 'kpi' }, h('span', { class: 'k' }, icon(ic), k), h('span', { class: 'v' + (cls ? ' ' + cls : '') }, v), h('span', { class: 'd' }, d));
    const rate = done.length ? Math.round(100 * passed / done.length) : null;
    const cards = h('div', { class: 'kpis' },
      kpi('activity', 'Runs', String(recent.length) + (capped ? '+' : ''), 'Last 14 days'),
      kpi('circle-check', 'Pass rate', rate === null ? '—' : rate + '%', done.length ? passed + ' of ' + done.length + ' finished runs' : 'No finished runs yet', rate === null ? '' : rate >= 80 ? 'ok' : rate < 50 ? 'bad' : ''),
      kpi('triangle-alert', 'Findings', String(findings), 'Across runs in the last 14 days'),
      kpi('clock', 'In progress', String(active), active ? 'Queued or running now' : 'Nothing waiting'));
    // daily stacked bars: passed / failed or error / other
    const buckets = Array.from({ length: DAYS }, (_, i) => ({ t: start + i * day, ok: 0, bad: 0, other: 0 }));
    for (const r of recent) { const b = buckets[Math.min(DAYS - 1, Math.floor((new Date(r.created_at).getTime() - start) / day))]; if (!b) continue;
      if (r.status === 'passed') b.ok++; else if (r.status === 'failed' || r.status === 'error') b.bad++; else b.other++; }
    const max = Math.max(1, ...buckets.map(b => b.ok + b.bad + b.other));
    const fmt = t => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    const seg = (n, c) => { if (!n) return null; const el = h('i'); el.style.setProperty('--h', (100 * n / max) + '%'); el.style.setProperty('--c', c); return el; };
    const plot = h('div', { class: 'chart-plot', 'aria-hidden': 'true' }, buckets.map(b => h('div', { class: 'chart-col', title: fmt(b.t) + ': ' + b.ok + ' passed, ' + b.bad + ' failed' + (b.other ? ', ' + b.other + ' other' : '') },
      seg(b.ok, 'var(--chart-ok)'), seg(b.bad, 'var(--chart-bad)'), seg(b.other, 'var(--chart-2)'))));
    const xs = h('div', { class: 'chart-x', 'aria-hidden': 'true' }, buckets.map(b => h('span', {}, fmt(b.t))));
    plot.style.setProperty('--n', String(DAYS)); xs.style.setProperty('--n', String(DAYS));
    const legend = h('div', { class: 'chart-legend', 'aria-hidden': 'true' }, [['Passed', '--chart-ok'], ['Failed or error', '--chart-bad'], ['Other', '--chart-2']].map(([t, c]) => { const i = h('i'); i.style.setProperty('--c', 'var(' + c + ')'); return h('span', {}, i, t); }));
    const table = h('table', { class: 'sr-only' }, h('caption', {}, 'Runs per day, last 14 days'), h('thead', {}, h('tr', {}, h('th', {}, 'Day'), h('th', {}, 'Passed'), h('th', {}, 'Failed or error'), h('th', {}, 'Other'))),
      h('tbody', {}, buckets.map(b => h('tr', {}, h('td', {}, fmt(b.t)), h('td', {}, String(b.ok)), h('td', {}, String(b.bad)), h('td', {}, String(b.other))))));
    return h('div', { class: 'overview', id: 'overview' }, cards, panel('Runs per day', 'activity', h('span', { class: 'count muted' }, 'Last 14 days'), h('div', { class: 'chart' }, legend, plot, xs, table)));
  }
  let poll = null, shownRun = null;   // shownRun: what the page shows now, so an update that changes nothing redraws nothing
  async function runPage(orgId, runId, polled) {
    const base = '/orgs/' + id(orgId) + '/runs/' + id(runId);
    const later = () => { if (location.pathname === '/app/orgs/' + id(orgId) + '/runs/' + id(runId)) again(() => runPage(orgId, runId, true), true).catch(() => {}); };
    let fresh = null;
    if (polled && shownRun && shownRun.id === runId) {
      // SCOPE-22: a running run checks every 3 s, but redraws only when something changed. Only for these
      // automatic checks: after an action (Accept, Cancel run) the page always redraws, since what changed may live
      // outside the run itself (a visual decision is stored with the baseline)
      fresh = await api('GET', base);
      if (JSON.stringify(fresh) === shownRun.json) { clearTimeout(poll); poll = setTimeout(later, 3000); return; }
    }
    const [r, org] = await Promise.all([fresh || api('GET', base), api('GET', '/orgs/' + id(orgId)).catch(() => ({ name: '' }))]);
    shownRun = { id: runId, json: JSON.stringify(r) };
    if (!quiet) sidebar(orgId, org).catch(() => {});   // the menu doesn't change while a run updates
    const muted = r.findings.filter(f => f.muted_by), live = r.findings.filter(f => !f.muted_by);
    const a11y = live.filter(f => f.type === 'a11y'), other = live.filter(f => f.type !== 'a11y');
    // a project run is still "in progress" until its baseline verdict is stored
    const active = r.status === 'queued' || r.status === 'running' || (!!r.project_id && !r.verdict && (r.status === 'passed' || r.status === 'failed'));
    const sev = s => live.filter(f => f.severity === s).length;
    const journey = (r.summary && r.summary.journey) || [];
    const actions = active ? h('button', { type: 'button', class: 'secondary', onclick: async e => { await busy(e.currentTarget, () => api('POST', base + '/cancel')); toast('Cancelling the run'); again(() => runPage(orgId, runId)); } }, icon('square'), 'Cancel run')
      : h('button', { type: 'button', class: 'danger', onclick: async () => { if (await confirmBox('Delete this run?', 'Its findings, screenshots and files are removed. This cannot be undone.', 'Delete run', true)) { await api('DELETE', base); toast('Run deleted'); go('/app/orgs/' + id(orgId)); } } }, icon('trash-2'), 'Delete run');
    const rep = r.files.find(f => f.name === 'TestPilot-report.pdf') || r.files.find(f => f.name === 'TestPilot-report.html');
    const actionsAll = rep && !active ? h('div', { class: 'head-actions' }, h('a', { class: 'btn btn-primary', id: 'download-report', href: base + '/files/' + encodeURIComponent(rep.name), download: rep.name }, icon('download'), 'Download report'), actions) : actions;
    render(pageHead({ back: link('/app/orgs/' + id(orgId), [icon('arrow-left', 'sm'), 'Runs'], 'back'), eyebrow: r.kind === 'api' ? 'API run' : r.project_id ? 'Project run' : 'Run', title: 'Run', actions: actionsAll }),
      h('div', { class: 'stack' },
        h('div', { class: 'spread' }, h('p', { class: 'url' }, r.target_url), h('p', { class: 'row' }, 'Status: ', statusChip(r.status), r.error ? h('span', { class: 'err' }, ' — ' + r.error) : null)),
        h('div', { class: 'stats', role: 'list' },
          h('div', { class: 'stat', role: 'listitem' }, h('span', { class: 'k' }, 'Major / critical'), h('span', { class: 'v' + (sev('major') + sev('critical') ? ' bad' : '') }, String(sev('major') + sev('critical')))),
          h('div', { class: 'stat', role: 'listitem' }, h('span', { class: 'k' }, 'Minor'), h('span', { class: 'v' }, String(sev('minor')))),
          h('div', { class: 'stat', role: 'listitem' }, h('span', { class: 'k' }, 'Pages'), h('span', { class: 'v' }, String(((r.summary && r.summary.pagesVisited) || []).length || '—'))),
          r.project_id ? h('div', { class: 'stat', role: 'listitem' }, h('span', { class: 'k' }, 'Verdict'), h('span', { class: 'v' + (r.verdict === 'regressions' ? ' bad' : r.verdict === 'pass' ? ' ok' : '') }, r.verdict || '…')) : null,
          journey.length ? h('div', { class: 'stat', role: 'listitem' }, h('span', { class: 'k' }, 'Instruction steps'), h('span', { class: 'v' }, journey.filter(x => x.status === 'passed').length + '/' + journey.length)) : null),
        r.skipped ? msg('Skipped: ' + r.skipped.join(', ') + ' (domain not verified)') : null,
        r.summary && r.summary.auth ? msg('Login: ' + (r.summary.auth.loggedIn ? 'succeeded' : 'FAILED') + ' as ' + r.summary.auth.identifier, r.summary.auth.loggedIn ? 'ok' : 'error') : null,
        panel('Findings (' + other.length + ')', 'list-checks', null,
          other.length ? tw(h('table', { class: 'stack-sm' }, h('tbody', {}, other.map(f => h('tr', {}, h('td', {}, sevChip(f.severity)),
            h('td', {}, f.message, f.details && f.details.requests && f.details.requests.length ? h('details', {}, h('summary', {}, 'Evidence'), h('pre', { class: 'mono' }, JSON.stringify(f.details.requests, null, 2))) : null, !active ? explainBox(orgId, runId, r.findings.indexOf(f)) : null, r.project_id && !active ? muteForm(orgId, r.project_id, f, () => again(() => runPage(orgId, runId))) : null), h('td', { class: 'url' }, f.url || '')))))) : active ? msg('Running…') : empty('circle-check', 'No findings', 'Nothing broke on the pages TestPilot reached.')),
        muted.length ? panel('Muted (' + muted.length + ')', 'bell-off', null, h('details', { class: 'more', id: 'muted' }, h('summary', {}, icon('chevron-right', 'sm'), 'Findings hidden by mute rules: they don\'t count for status or verdict'),
          tw(h('table', { class: 'stack-sm' }, h('tbody', {}, muted.map(f => h('tr', {}, h('td', {}, sevChip(f.severity)), h('td', {}, f.message), h('td', { class: 'url' }, f.url || '')))))))) : null,
        journeySection(r, base, active),
        a11y.length || (r.config && r.config.a11y) ? a11ySection(a11y, active) : null,
        r.project_id ? h('section', { class: 'panel', id: 'visual' }) : null,
        panel('Files', 'file-text', null,
          r.files.length ? h('details', { class: 'files', open: r.files.length <= 6 || null }, h('summary', {}, r.files.length + ' file(s): logs, report, screenshots'), h('ul', { class: 'org-list' }, r.files.map(f => h('li', {}, h('a', { href: base + '/files/' + f.name.split('/').map(encodeURIComponent).join('/'), download: '' }, icon('file-text'), h('span', { class: 'grow mono' }, f.name), h('span', { class: 'muted' }, Math.ceil(f.size / 1024) + ' KB')))))) : empty('file-text', 'No files yet', active ? 'Screenshots and logs appear here as the run progresses.' : null))));
    if (r.project_id && !active) await visualReview(orgId, runId, r);
    clearTimeout(poll);
    if (active) poll = setTimeout(later, 3000);
  }
  async function membersPage(orgId) {
    const base = '/orgs/' + id(orgId);
    const [org, members] = await Promise.all([api('GET', base), api('GET', base + '/members')]);
    const owner = org.role === 'owner';
    const invites = owner ? await api('GET', base + '/invites') : [];
    const runnersBox = await runnersPanel(orgId);
    render(orgTabs(orgId, org, 'Members', 'Owners manage keys, domains, projects and billing; members run tests and review results.'),
      runnersBox,
      h('div', { class: owner ? 'grid-2' : 'stack' },
        panel('Members', 'users', h('span', { class: 'count muted' }, String(members.length)),
          tw(h('table', {}, h('tbody', {}, members.map(m => h('tr', {}, h('td', {}, m.email, m.id === me.user.id ? h('span', { class: 'muted' }, ' (you)') : null), h('td', {}, h('span', { class: 'tag' + (m.role === 'owner' ? ' ok' : '') }, m.role)),
            h('td', { class: 'num' }, owner && m.id !== me.user.id ? h('button', { type: 'button', class: 'link', onclick: once(async () => { await api('PATCH', base + '/members/' + id(m.id), { role: m.role === 'owner' ? 'member' : 'owner' }); toast('Role changed'); again(() => membersPage(orgId)); }) }, m.role === 'owner' ? 'Make member' : 'Make owner') : null,
              (owner || m.id === me.user.id) ? h('button', { type: 'button', class: 'link danger', onclick: async () => {
                if (!(await confirmBox(m.id === me.user.id ? 'Leave this organisation?' : 'Remove ' + m.email + '?', m.id === me.user.id ? 'You will lose access to its runs and projects.' : 'They lose access immediately.', m.id === me.user.id ? 'Leave' : 'Remove', true))) return;
                try { await api('DELETE', base + '/members/' + id(m.id)); if (m.id === me.user.id) { orgsCache = null; go('/app'); } else { toast('Member removed'); again(() => membersPage(orgId)); } } catch (e) { toast(e.message, 'error'); } } }, m.id === me.user.id ? 'Leave' : 'Remove') : null))))))),
        owner ? h('div', { class: 'stack' },
          panel('Invite', 'mail', null, form([['email', 'Email', 'email', { placeholder: 'teammate@company.com' }]], 'Send invite', async d => { await api('POST', base + '/invites', { email: d.email, role: 'member' }); again(() => membersPage(orgId)); toast('Invite sent'); }, { icon: 'mail' })),
          invites.length ? panel('Pending invites', 'clock', null, h('ul', { class: 'org-list' }, invites.map(i => h('li', {}, h('div', { class: 'spread' }, h('span', {}, i.email + ' (pending)'),
            h('button', { type: 'button', class: 'link danger', onclick: once(async () => { await api('DELETE', base + '/invites/' + id(i.id)); toast('Invite revoked'); again(() => membersPage(orgId)); }) }, 'Revoke')))))) : null) : null));
  }
  async function keysPage(orgId) {
    const base = '/orgs/' + id(orgId);
    const [org, keys0] = await Promise.all([api('GET', base), api('GET', base + '/keys')]);
    const owner = org.role === 'owner';
    const shown = h('div');
    // SCOPE-21: the list is drawn by a function, so a new key shows up in it at once (no reload, no stale "No keys yet").
    const listPanel = keys => panel('API keys', 'key-round', h('span', { class: 'count muted' }, String(keys.length)),
          keys.length ? tw(h('table', {}, h('thead', {}, h('tr', {}, ['Name', 'Key', 'Used', ''].map(x => h('th', {}, x)))), h('tbody', {}, keys.map(k => h('tr', {}, h('td', {}, k.name), h('td', { class: 'mono' }, k.prefix + '…'), h('td', {}, k.revoked_at ? h('span', { class: 'tag' }, 'revoked') : 'last used ' + when(k.last_used_at)),
            h('td', { class: 'num' }, owner && !k.revoked_at ? h('button', { type: 'button', class: 'link danger', onclick: async () => { if (!(await confirmBox('Revoke ' + k.name + '?', 'Anything using this key (CI, scripts) stops working immediately.', 'Revoke', true))) return; await api('DELETE', base + '/keys/' + id(k.id)); toast('Key revoked'); again(() => keysPage(orgId)); } }, 'Revoke') : null))))))
            : empty('key-round', 'No keys yet', 'Create a key to run TestPilot from GitHub Actions, GitLab CI or Bitbucket Pipelines.'));
    let list = listPanel(keys0);
    render(orgTabs(orgId, org, 'API keys', 'For CI and the /v1 API. Keys are shown once; store them as a secret in your CI.'),
      h('div', { class: owner ? 'grid-2' : 'stack' },
        list,
        owner ? panel('New key', 'plus', null, form([['name', 'Name (e.g. GitHub Actions)']], 'Create key', async d => {
          const k = await api('POST', base + '/keys', d);
          shown.replaceChildren(msg('Copy this key now: it will not be shown again.', 'ok'), h('pre', { class: 'mono secret' }, k.key), h('div', { class: 'row' }, copyBtn(k.key)));
          const fresh = listPanel(await api('GET', base + '/keys')); list.replaceWith(fresh); list = fresh;
          const input = document.querySelector('#app input[name=name]'); if (input) input.value = '';
        }, { icon: 'plus' }), shown) : null));
  }
  async function domainsPage(orgId) {
    const base = '/orgs/' + id(orgId);
    const [org, domains] = await Promise.all([api('GET', base), api('GET', base + '/domains')]);
    const owner = org.role === 'owner';
    render(orgTabs(orgId, org, 'Domains', 'Verify a domain to allow active tests (writes, fuzzing, form probes) on it. Read-only tests work without verification.'),
      h('div', { class: 'stack' },
        domains.length ? domains.map(d => h('section', { class: 'card' }, h('div', { class: 'spread' }, h('h3', { class: 'row' }, icon('globe'), d.host + (d.includeSubdomains ? ' (and subdomains)' : '')),
            h('span', { class: 'tag ' + (d.verified ? 'ok' : 'warn') }, d.verified ? 'verified' : 'not verified')),
          d.lastError ? msg(d.lastError, 'error') : null,
          h('p', {}, 'DNS: add a TXT record ', h('code', {}, d.instructions.dns.name), ' with value ', h('code', {}, d.instructions.dns.value)),
          d.includeSubdomains ? null : h('p', {}, 'Or a file at ', h('code', {}, d.instructions.file.url), ' containing ', h('code', {}, d.instructions.file.content)),
          owner ? h('div', { class: 'decision' }, h('button', { type: 'button', onclick: async e => { const btn = e.currentTarget; await busy(btn, async () => { try { const r = await api('POST', base + '/domains/' + id(d.id) + '/verify'); if (!r.verified) toast(r.error || 'Not verified yet', 'error'); else toast(d.host + ' verified'); } catch (err) { toast(err.message, 'error'); } }); again(() => domainsPage(orgId)); } }, icon('shield-check'), 'Check now'),
            h('button', { type: 'button', class: 'link danger', onclick: async () => { if (!(await confirmBox('Remove ' + d.host + '?', 'Active tests on it stop until it is verified again.', 'Remove', true))) return; await api('DELETE', base + '/domains/' + id(d.id)); toast('Domain removed'); again(() => domainsPage(orgId)); } }, 'Remove')) : null))
          : empty('globe', 'No domains yet', 'Add the domains you own. Verification proves it is yours, so TestPilot may run tests that change data there.'),
        owner ? panel('Add a domain', 'plus', null, form([['host', 'Domain (e.g. staging.example.com)']], 'Add', async d => { await api('POST', base + '/domains', { host: d.host }); toast('Domain added'); again(() => domainsPage(orgId)); }, { icon: 'plus' })) : null));
  }

  async function apiPage(orgId) {
    const base = '/orgs/' + id(orgId);
    const [org, specs] = await Promise.all([api('GET', base), api('GET', base + '/api-specs')]);
    const upload = h('form', {}, h('label', {}, 'Name', h('input', { name: 'name', placeholder: 'e.g. Orders API' })), h('label', {}, 'OpenAPI / Swagger / Postman file', h('input', { name: 'file', type: 'file', accept: '.json,.yaml,.yml' })),
      h('div', { class: 'row' }, h('button', { type: 'submit' }, icon('upload'), 'Upload')), h('div', { class: 'form-msg' }));
    upload.addEventListener('submit', async e => {
      e.preventDefault(); const out = upload.querySelector('.form-msg'); const f = upload.querySelector('input[type=file]').files[0];
      try { if (!f) throw new Error('Choose a file'); await api('POST', base + '/api-specs', { name: upload.name.value || f.name, spec: await f.text() }); toast('Spec uploaded'); again(() => apiPage(orgId)); }
      catch (err) { out.replaceChildren(msg(err.message, 'error')); }
    });
    const start = h('form', {}, h('div', { class: 'fields' }, h('label', { class: 'wide' }, 'Spec', h('select', { name: 'specId' }, specs.map(s => h('option', { value: id(s.id) }, s.name + ' (' + s.endpoint_count + ' endpoints)')))),
      h('label', { class: 'wide' }, 'API base URL', h('input', { name: 'url', type: 'url', placeholder: 'https://api.example.com' })),
      h('label', {}, 'User A token (Bearer, optional)', h('input', { name: 'a', type: 'password' })), h('label', {}, 'User B token (Bearer, optional)', h('input', { name: 'b', type: 'password' }))),
      h('label', { class: 'check' }, h('input', { name: 'aggressive', type: 'checkbox' }), ' Active tests (authorisation, fuzzing) — needs a verified domain'),
      h('label', { class: 'check' }, h('input', { name: 'rate', type: 'checkbox' }), ' Rate-limit probe on login endpoints'),
      h('div', { class: 'row' }, h('button', { type: 'submit' }, icon('play'), 'Start API run')), h('div', { class: 'form-msg' }));
    start.addEventListener('submit', async e => {
      e.preventDefault(); const out = start.querySelector('.form-msg');
      const identities = [['userA', start.a.value], ['userB', start.b.value]].filter(x => x[1]).map(([name, value]) => ({ name, kind: 'bearer', value }));
      try { const r = await api('POST', base + '/runs', { kind: 'api', specId: start.specId.value, url: start.url.value, identities, aggressive: start.aggressive.checked, rateLimitProbe: start.rate.checked }); go('/app/orgs/' + id(orgId) + '/runs/' + id(r.id)); }
      catch (err) { out.replaceChildren(msg(err.message, 'error')); }
    });
    render(orgTabs(orgId, org, 'API testing', 'Upload an OpenAPI spec, then run contract and security checks against your API.'),
      h('div', { class: 'grid-2' },
        h('div', { class: 'stack' },
          panel('API specs', 'braces', h('span', { class: 'count muted' }, String(specs.length)),
            specs.length ? h('ul', { class: 'org-list' }, specs.map(s => h('li', {}, h('div', { class: 'spread' }, h('span', {}, h('strong', {}, s.name), h('span', { class: 'muted' }, ' — ' + s.title + ' (' + s.format + ', ' + s.endpoint_count + ' endpoints)')),
              h('button', { type: 'button', class: 'link danger', onclick: async () => { if (!(await confirmBox('Delete ' + s.name + '?', 'Past runs keep their results.', 'Delete', true))) return; await api('DELETE', base + '/api-specs/' + id(s.id)); toast('Spec deleted'); again(() => apiPage(orgId)); } }, 'Delete')))))
              : empty('braces', 'No specs yet', 'Upload an OpenAPI 3, Swagger 2 or Postman collection to get started.')),
          specs.length ? panel('Start an API run', 'play', null, start) : null),
        panel('Upload a spec', 'upload', null, upload)));
  }

  const devOf = key => String(key).split(' ')[0];
  const pathOf = key => String(key).slice(String(key).indexOf(' ') + 1);
  const ENG = /^(firefox|webkit):/;   // only real engine prefixes (Chromium keys have none)
  const engOf = key => { const m = ENG.exec(devOf(key)); return m ? m[1] : 'chromium'; };
  const shotOf = key => devOf(key).replace(ENG, '');
  async function visualReview(orgId, runId, r, only, eng) {
    const box = document.getElementById('visual'); if (!box) return;
    const diffs = await api('GET', '/orgs/' + id(orgId) + '/runs/' + id(runId) + '/diffs');
    const files = '/orgs/' + id(orgId) + '/runs/' + id(runId) + '/files/';
    const img = (src, alt) => h('figure', {}, h('a', { href: src, target: '_blank', title: 'Open full size: ' + alt }, h('img', { src, alt, loading: 'lazy', class: 'shot' })), h('figcaption', {}, alt));
    const act = (key, what) => h('button', { type: 'button', class: what === 'accept' ? 'sm' : 'danger sm', onclick: async e => { await busy(e.currentTarget, () => api('POST', '/orgs/' + id(orgId) + '/runs/' + id(runId) + '/diffs/' + what, { key })); toast(what === 'accept' ? 'Accepted into the baseline' : 'Rejected'); again(() => runPage(orgId, runId)); } }, icon(what === 'accept' ? 'check' : 'x', 'sm'), what === 'accept' ? 'Accept' : 'Reject');
    const all = diffs.filter(d => d.status !== 'unchanged');
    const shots = all.filter(d => d.kind === 'screenshot');
    const engs = [...new Set(shots.map(d => engOf(d.key)))];
    const inEng = eng ? shots.filter(d => engOf(d.key) === eng) : shots;
    const devs = [...new Set(inEng.map(d => shotOf(d.key)))];
    const open = only || eng ? inEng.filter(d => !only || shotOf(d.key) === only) : all;
    const tab = (name, label) => h('button', { type: 'button', class: (only || null) === name ? 'tab active' : 'tab', 'aria-pressed': String((only || null) === name), onclick: () => visualReview(orgId, runId, r, name || undefined, eng) }, label);
    const etab = (name, label) => h('button', { type: 'button', class: (eng || null) === name ? 'tab active' : 'tab', 'aria-pressed': String((eng || null) === name), onclick: () => visualReview(orgId, runId, r, undefined, name || undefined) }, label);
    fill(box, h('div', { class: 'panel-head' }, h('h2', {}, icon('scan-eye'), 'Visual & behaviour review — verdict: ' + (r.verdict || 'pending'))),
      engs.length > 1 ? h('p', { class: 'tabs engines' }, etab(null, 'All engines'), engs.map(e => [' ', etab(e, e + ' (' + shots.filter(x => engOf(x.key) === e).length + ')')])) : null,
      devs.length > 1 ? h('p', { class: 'tabs devices' }, tab(null, 'All (' + (eng ? inEng.length : all.length) + ')'), devs.map(d => [' ', tab(d, d + ' (' + inEng.filter(x => shotOf(x.key) === d).length + ')')])) : null,
      open.length ? open.map(d => h('section', { class: 'card' }, h('div', { class: 'spread' }, h('h3', {}, d.key + ' — ' + d.status + (d.ratio ? ' (' + (d.ratio * 100).toFixed(2) + '% of pixels)' : '')), d.decision ? h('span', { class: 'tag' }, d.decision) : null),
        d.kind === 'screenshot' ? h('div', { class: 'shots' },
          d.details && /^[0-9a-f]{64}\.png$/.test(d.details.baseline || '') ? img('/orgs/' + id(orgId) + '/projects/' + id(r.project_id) + '/baseline/' + d.details.baseline, 'baseline') : null,
          d.details && /^visual\/[0-9a-f]{24}\.png$/.test(d.details.file || '') ? img(files + d.details.file, 'this run') : null,
          d.diff_file && /^visual\/[0-9a-f]{24}-diff\.png$/.test(d.diff_file) ? img(files + d.diff_file, 'difference') : null) : null,
        d.kind === 'a11y' && d.details ? h('ul', {}, [...(d.details.newIssues || []).map(x => h('li', {}, 'new: ' + x)), ...(d.details.fixedIssues || []).map(x => h('li', {}, 'fixed: ' + x)), d.details.seeded ? h('li', {}, 'Accessibility checks turned on: today\'s ' + d.details.count + ' issue(s) are the starting point.') : null]) : null,
        d.kind === 'behaviour' && d.details ? h('ul', {}, [...(d.details.newFindings || []).map(f => h('li', {}, 'new: ' + f)), ...(d.details.missingPages || []).map(p => h('li', {}, 'missing page: ' + p))]) : null,
        d.decision ? h('p', { class: 'muted' }, d.decision + ' by ' + (d.decided_by || '?')) : h('div', { class: 'decision' }, act(d.key, 'accept'), ' ', act(d.key, 'reject'))))
        : nothingToReview(r));
  }
  /** SCOPE-20: what the comparison panel says when it has no differences to list. A run with failed tests is marked
   *  "regressions" even when every screen matches (or on the first run, which becomes the baseline), so never say
   *  "no changes" in green then. */
  function nothingToReview(r) {
    const failed = (r.findings || []).filter(f => f.type === 'journey' && (f.severity === 'major' || f.severity === 'critical') && !f.muted_by).length;
    const tests = failed + ' test' + (failed === 1 ? '' : 's') + ' failed';
    const first = r.verdict === 'no-baseline' || r.baseline_seeded;
    if (first) return failed ? msg('First run: this is now the baseline. ' + tests + ': see Findings above.', 'warn') : msg('First run: this is now the baseline.');
    if (r.verdict === 'regressions') return msg('No visual changes, but ' + (failed ? tests : 'some tests failed') + ', so this run counts as having regressions. See Findings above.', 'warn');
    return msg('No changes against the baseline.', 'ok');
  }
  /** Phase 9: the run's plain-language instructions, step by step (status, reason, screenshot). Page content shown as text. */
  function journeySection(r, base, active) {
    const steps = (r.summary && r.summary.journey) || []; const instr = r.config && r.config.instructions;
    if (!steps.length && !instr && !(r.config && (r.config.plan || (r.config.tests && r.config.tests.length)))) return null;
    const count = s => steps.filter(x => x.status === s).length;
    const label = { passed: '✔ passed', failed: '✘ failed', skipped: '— skipped', error: '! couldn\'t run' };
    const cls = { passed: 's-passed', failed: 's-failed', error: 's-error', skipped: 's-cancelled' };
    const frames = steps.filter(x => typeof x.screenshot === 'string' && /^journey\/(t\d{1,2}-)?step-\d{2}\.png$/.test(x.screenshot));
    const replay = frames.length ? h('button', { type: 'button', class: 'secondary', id: 'replay', onclick: () => replayBox(frames, base) }, icon('play', 'sm'), 'Replay steps') : null;
    return h('section', { class: 'panel', id: 'journey' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('route'), 'Test instructions'), replay),
      h('div', { class: 'stack' },
        instr ? h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Instructions'), h('pre', { class: 'suggestion' }, instr)) : null,
        !steps.length ? msg(active ? 'Running…' : 'The instructions did not run: see the findings below.') : [
          h('p', { id: 'journey-summary' }, `${count('passed')} passed, ${count('failed')} failed, ${count('error')} couldn't run, ${count('skipped')} skipped`),
          h('ol', {}, steps.map(st => h('li', { class: 'j-' + String(st.status).replace(/[^a-z]/g, '') },
            h('strong', { class: 'status ' + (cls[st.status] || '') }, label[st.status] || st.status),
            h('div', { class: 'what' }, h('div', {}, st.test ? h('span', { class: 'tag' }, st.test) : null, st.test ? ' ' : null, st.text), st.reason ? h('div', { class: 'muted' }, st.reason) : null),
            typeof st.screenshot === 'string' && /^journey\/(t\d{1,2}-)?step-\d{2}\.png$/.test(st.screenshot) ? h('a', { href: base + '/files/' + st.screenshot, target: '_blank', title: 'Open screenshot of step ' + st.n }, h('img', { src: base + '/files/' + st.screenshot, class: 'thumb', alt: 'step ' + st.n, loading: 'lazy' })) : null)))]));
  }
  /** Phase 7: accessibility findings, grouped by where they were found (desktop / device / engine). Page content is text only. */
  function a11ySection(list, active) {
    const where = f => { const m = /^\[([^\]]+)\] (?=\[)/.exec(f.message); return m ? m[1] : 'desktop'; };
    const groups = [...new Set(list.map(where))];
    return h('section', { class: 'panel', id: 'a11y' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('accessibility'), 'Accessibility (' + list.length + ')')),
      !list.length ? (active ? msg('Running…') : empty('accessibility', 'No accessibility issues found', 'Every audited page met WCAG 2.2 at the configured level.')) : groups.map(g => [h('h3', {}, icon(/landscape|portrait/.test(g) ? 'smartphone' : 'monitor', 'sm'), g),
        tw(h('table', { class: 'stack-sm' }, h('tbody', {}, list.filter(f => where(f) === g).map(f => { const d = f.details || {};
          return h('tr', {}, h('td', {}, sevChip(f.severity)),
            h('td', {}, f.message.replace(/^\[[^\]]+\] (?=\[)/, ''), ' ',
              Array.isArray(d.wcag) && d.wcag.length ? h('span', { class: 'muted' }, ' WCAG ' + d.wcag.join(', ')) : null, ' ',
              typeof d.helpUrl === 'string' && /^https:\/\/dequeuniversity\.com\//.test(d.helpUrl) ? h('a', { href: d.helpUrl, target: '_blank', rel: 'noopener noreferrer', class: 'fix' }, 'How to fix', icon('external-link', 'sm')) : null,
              Array.isArray(d.examples) && d.examples.length ? h('details', {}, h('summary', {}, 'Examples'), h('ul', {}, d.examples.slice(0, 5).map(x => h('li', { class: 'mono' }, typeof x === 'string' ? x : (x.target || '') + (x.html ? '  ' + x.html : ''))))) : null),
            h('td', { class: 'url' }, f.url || '')); }))))]));
  }
  async function a11yTrend(orgId, pid, base) {
    const t = await api('GET', base + '/a11y').catch(() => ({ runs: [] }));
    if (!t.runs.length) return null;
    const max = Math.max(1, ...t.runs.map(x => x.count || 0));
    const bar = n => { const b = h('span'); b.style.setProperty('--w', Math.round(100 * (n || 0) / max) + '%'); return h('div', { class: 'bar', role: 'img', 'aria-label': (n || 0) + ' issues' }, b); };
    return h('section', { class: 'panel', id: 'a11y-trend' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('accessibility'), 'Accessibility trend')),
      tw(h('table', {}, h('tr', {}, h('th', {}, 'Run'), h('th', { class: 'num' }, 'Issues'), h('th', { class: 'num' }, 'New'), h('th', { class: 'num' }, 'Fixed'), h('th', {}, '')),
        t.runs.map(x => h('tr', {}, h('td', {}, link('/app/orgs/' + id(orgId) + '/runs/' + id(x.id), when(x.created_at))), h('td', { class: 'num' }, String(x.count ?? '?')),
          h('td', { class: 'num' }, String(x.new)), h('td', { class: 'num' }, String(x.fixed)), h('td', {}, bar(x.count)))))));
  }
  /** Phase 8 (part): plan, limits, this month's usage; history for owners. No payments yet: changes go through support. */
  async function planPage(orgId) {
    const base = '/orgs/' + id(orgId);
    const [org, p] = await Promise.all([api('GET', base), api('GET', base + '/plan')]);
    const yes = v => (v ? 'yes' : '—');
    render(orgTabs(orgId, org, 'Plan', 'To change your plan, contact support. Online payment is coming later.'),
      h('div', { class: 'stack' },
        h('div', { class: 'stats' },
          h('div', { class: 'stat' }, h('span', { class: 'k' }, 'Current plan'), h('p', { id: 'current-plan', class: 'v' }, h('span', { class: 'sr-only' }, 'Current plan: '), h('strong', {}, p.plan))),
          h('div', { class: 'stat' }, h('span', { class: 'k' }, 'Runs · ' + p.usage.month), h('span', { class: 'v' }, String(p.usage.runs))),
          h('div', { class: 'stat' }, h('span', { class: 'k' }, 'Screenshots · ' + p.usage.month), h('span', { class: 'v' }, String(p.usage.screenshots)))),
        h('p', { class: 'muted' }, 'Usage is shown for information; there are no monthly limits yet.'),
        await brandingPanel(orgId),
        h('div', { class: 'stack' },
          panel('What each plan includes', 'layers', null,
            tw(h('table', { id: 'plans' }, h('tr', {}, h('th', {}, 'Plan'), h('th', {}, 'Device combinations / run'), h('th', {}, 'Firefox & WebKit'), h('th', {}, 'Screenshots / run')),
              p.plans.map(x => h('tr', { class: x.name === p.plan ? 'current' : '' }, h('td', {}, x.name + (x.name === p.plan ? ' (current)' : '')), h('td', {}, String(x.deviceTargets)), h('td', {}, yes(x.engines)), h('td', {}, String(x.maxShotsPerRun))))))),
          null),
        p.history ? panel('Plan changes', 'clock', null, p.history.length ? tw(h('table', { id: 'plan-history' }, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'From'), h('th', {}, 'To'), h('th', {}, 'Reason')),
          p.history.map(x => h('tr', {}, h('td', {}, when(x.at)), h('td', {}, x.from_plan), h('td', {}, x.to_plan), h('td', {}, x.reason))))) : h('p', { class: 'muted' }, 'No changes yet.')) : null));
  }
  async function projectsPage(orgId) {
    const base = '/orgs/' + id(orgId);
    const [org, list] = await Promise.all([api('GET', base), api('GET', base + '/projects')]);
    const f = form([['name', 'Name', 'text', { placeholder: 'e.g. Marketing site' }], ['url', 'Site URL', 'url', { placeholder: 'https://www.example.com' }], ['masks', 'Mask selectors (comma separated, e.g. #clock, .ads)']], 'Create project', async d => {
      const p = await api('POST', base + '/projects', { name: d.name, config: { url: d.url, maxPages: 10, visual: { masks: d.masks.split(',').map(s => s.trim()).filter(Boolean) } } });
      go('/app/orgs/' + id(orgId) + '/projects/' + id(p.id));
    }, { icon: 'plus' });
    render(orgTabs(orgId, org, 'Projects', 'Sites you test repeatedly: visual baselines, devices, accessibility and pull-request checks.'),
      h('div', { class: org.role === 'owner' ? 'grid-2' : 'stack' },
        panel('Projects', 'folder-kanban', h('span', { class: 'count muted' }, String(list.length)),
          list.length ? h('ul', { class: 'org-list' }, list.map(p => h('li', {}, h('a', { href: '/app/orgs/' + id(orgId) + '/projects/' + id(p.id), 'data-nav': true },
            h('span', { class: 'ini', 'aria-hidden': 'true' }, icon('folder-kanban', 'sm')), h('span', { class: 'grow' }, p.name, h('div', { class: 'url muted' }, p.config.url)), icon('chevron-right')))))
            : empty('folder-kanban', 'No projects yet', org.role === 'owner' ? 'Create a project for each site you want to protect from regressions.' : 'An owner of this organisation can create one.')),
        org.role === 'owner' ? panel('New project', 'plus', null, f) : null));
  }
  async function devicePicker(orgId, p, base) {
    const [org, d] = await Promise.all([api('GET', '/orgs/' + id(orgId)), api('GET', '/orgs/' + id(orgId) + '/devices')]);
    const cur = new Map(((p.config.visual && p.config.visual.devices) || []).map(x => [x.id, x.orientations || ['portrait']]));
    const summary = cur.size ? [...cur].map(([k, o]) => k + ' (' + o.join(', ') + ')').join(' · ') : 'none (desktop only)';
    if (org.role !== 'owner') return panel('Devices', 'smartphone', null, h('p', {}, summary));
    const box = (devId, o) => h('input', { type: 'checkbox', name: devId + ':' + o, 'aria-label': devId + ' ' + o, checked: (cur.get(devId) || []).includes(o) || null });
    const curEng = new Set((p.config.visual && p.config.visual.engines) || ['chromium']);
    const ebox = e => h('label', { class: 'check eng' }, h('input', { type: 'checkbox', name: 'engine:' + e, checked: curEng.has(e) || e === 'chromium' || null, disabled: e === 'chromium' || null }), ' ' + e);
    const note = h('p', { class: 'muted' }, 'Plan: ' + d.plan + '. Each device × orientation is one combination.');
    const save = h('button', { type: 'button', onclick: async () => {
      const chosen = new Map();
      const engines = ['chromium'];
      for (const c of save.closest('section').querySelectorAll('input[type=checkbox]:checked')) { const [k, o] = c.name.split(':'); if (k === 'engine') { if (o !== 'chromium') engines.push(o); continue; } chosen.set(k, [...(chosen.get(k) || []), o]); }
      const devices = [...chosen].map(([k, o]) => ({ id: k, orientations: o }));
      try { await api('PATCH', base, { name: p.name, config: { ...p.config, visual: { ...(p.config.visual || {}), devices, engines } } }); toast('Devices saved'); again(() => projectPage(orgId, p.id)); }
      catch (e) { fill(note, msg(e.message, 'error')); }
    } }, icon('save'), 'Save devices');
    const engNote = d.engines.length > 1 ? 'Engines (Firefox has no phone/tablet emulation; Firefox/WebKit need pro or team):' : 'Engines: only Chromium is enabled on this server.';
    return h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('smartphone'), 'Devices & engines')), h('p', {}, summary + ' · engines: ' + [...curEng].join(', ')), note,
      h('div', { class: 'row engines' }, h('span', { class: 'muted' }, engNote), d.engines.map(e => ebox(e))),
      tw(h('table', {}, h('tr', {}, h('th', {}, 'Device'), h('th', {}, 'Portrait'), h('th', {}, 'Landscape')),
        d.devices.map(x => h('tr', {}, h('td', {}, x.label + ' (' + x.width + '×' + x.height + ')'), h('td', {}, box(x.id, 'portrait')), h('td', {}, box(x.id, 'landscape')))))), h('div', { class: 'row' }, save));
  }
  async function codeHosts(orgId, p, base) {
    const [org, l] = await Promise.all([api('GET', '/orgs/' + id(orgId)), api('GET', base + '/links')]);
    const owner = org.role === 'owner';
    const list = l.links.length ? tw(h('table', {}, h('tr', {}, h('th', {}, 'Host'), h('th', {}, 'Repository'), owner ? h('th', {}, '') : null),
      l.links.map(x => h('tr', {}, h('td', {}, h('span', { class: 'tag' }, x.host)), h('td', {}, x.repo + (x.baseUrl && x.baseUrl !== 'https://gitlab.com' ? ' (' + x.baseUrl + ')' : '')),
        owner ? h('td', { class: 'num' }, h('button', { type: 'button', class: 'danger sm', onclick: async () => { if (!(await confirmBox('Unlink ' + x.repo + '?', 'Its merge/pull requests will no longer be tested.', 'Unlink', true))) return; await api('DELETE', base + '/links/' + x.host + '/' + encodeURIComponent(x.id)); toast('Repository unlinked'); again(() => projectPage(orgId, p.id)); } }, 'Unlink')) : null))))
      : h('p', { class: 'muted' }, 'No repositories linked yet.');
    if (!owner) return panel('Code hosts', 'git-pull-request', null, list);
    const out = h('div', {});
    const ghConnect = githubConnect(orgId, p, base, out);
    const proofNote = h('p', { class: 'muted' }, 'GitLab and Bitbucket: first commit .testpilot.json containing {"project": "' + p.id + '"} to the default branch.');
    const form = (host, fields) => {
      const inputs = fields.map(([name, label, type, ph]) => h('label', {}, label + ' ', h('input', { name, type: type || 'text', placeholder: ph || '', autocomplete: 'off' })));
      const f = h('form', { class: 'link-' + host + ' card', onsubmit: async e => {
        e.preventDefault(); const body = {};
        for (const i of f.querySelectorAll('input')) if (i.value) body[i.name] = i.value;
        try {
          const r = await busy(f.querySelector('button[type=submit]'), () => api('POST', base + '/' + host, body));
          for (const i of f.querySelectorAll('input[type=password]')) i.value = '';
          fill(out, h('div', { class: 'suggest' }, h('strong', { class: 'row' }, icon('circle-check'), 'Linked ' + r.repo + '. Add a webhook in ' + host + ' with:'),
            h('p', {}, 'URL: ', h('code', {}, r.webhookUrl)), h('p', {}, 'Secret: ', h('code', { class: 'secret' }, r.webhookSecret)), h('div', { class: 'row' }, copyBtn(r.webhookSecret)),
            h('p', { class: 'muted' }, 'This secret is shown only now. ' + (r.note || '')), h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => again(() => projectPage(orgId, p.id)) }, 'Done'))));
        } catch (err) { fill(out, msg(err.message, 'error')); }
      } }, h('h3', { class: 'row' }, icon('git-pull-request', 'sm'), 'Link ' + (host === 'gitlab' ? 'GitLab' : 'Bitbucket')), inputs, h('div', { class: 'row' }, h('button', { type: 'submit' }, 'Link')));
      return f;
    };
    return h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('git-pull-request'), 'Code hosts')), h('div', { class: 'stack' }, list, proofNote, out,
      h('div', { class: 'grid-2 even' },
        form('gitlab', [['baseUrl', 'GitLab URL', 'url', 'https://gitlab.com'], ['project', 'Project', 'text', 'group/name'], ['token', 'Project access token', 'password']]),
        form('bitbucket', [['repo', 'Repository', 'text', 'workspace/name'], ['token', 'Repository access token', 'password']])),
      ghConnect));
  }
  /** One-click GitHub: the server gives us GitHub's install page; GitHub sends the person back here with ?github=linked or ?github=<pick id>. */
  function githubConnect(orgId, p, base, out) {
    const btn = h('button', { type: 'button', onclick: async () => {
      try { const r = await busy(btn, () => api('POST', base + '/github/connect', {}));
        if (!/^https?:\/\/[^\s"'<>]+\/apps\/[A-Za-z0-9-]+\/installations\/new\?state=[A-Za-z0-9_-]{43}$/.test(r.installUrl)) throw new Error('Unexpected GitHub address from the server.');
        location.assign(r.installUrl);
      } catch (err) { fill(out, msg(err.status === 404 ? 'GitHub is not set up on this server.' : err.message, 'error')); }
    } }, icon('git-pull-request'), 'Connect GitHub');
    const clear = () => history.replaceState(null, '', location.pathname);
    const back = qs('github');
    if (back === 'linked') { clear(); fill(out, msg('GitHub connected. Pull requests in that repository will now be tested.', 'ok')); }
    else if (/^[0-9a-f-]{36}$/.test(back)) {
      const url = base + '/github/connect/' + back;
      api('GET', url).then(({ repos }) => {
        const sel = h('select', { name: 'repo' }, repos.map(r => h('option', { value: String(r.id) }, r.fullName)));
        const go2 = h('button', { type: 'submit' }, 'Link');
        const f = h('form', { class: 'card', onsubmit: async e => { e.preventDefault();
          try { const r = await busy(go2, () => api('POST', url, { repoId: Number(sel.value) })); clear(); toast('Linked ' + r.repo); again(() => projectPage(orgId, p.id)); }
          catch (err) { fill(out, msg(err.message, 'error')); } } },
          h('h3', { class: 'row' }, icon('git-pull-request', 'sm'), 'Pick the GitHub repository for this project'), h('label', {}, 'Repository ', sel), h('div', { class: 'row' }, go2));
        fill(out, f);
      }).catch(err => { clear(); fill(out, msg(err.message, 'error')); });
    }
    return h('div', { class: 'row' }, btn, h('span', { class: 'muted' }, 'Installs the TestPilot GitHub App and links a repository you can push to. No file to commit.'));
  }
  /** Phase 10: named tests: list, step editor (rows or text), import and record. Step text is page/user DATA: shown as text only. */
  const STEP_ACTIONS = ['goto', 'click', 'type', 'select', 'check', 'wait'];
  const q = s => '"' + String(s || '').replace(/"/g, "'") + '"';
  function stepToText(s) {
    return s.action === 'goto' ? 'goto ' + (s.url || '/') : s.action === 'type' || s.action === 'select' ? `${s.action} ${q(s.target)} = ${s.value || ''}`
      : s.action === 'check' || s.action === 'wait' ? `${s.action} ${s.expect || ''}` : `click ${q(s.target)}`;
  }
  function textToSteps(text) {
    const out = [], errs = [];
    String(text).split('\n').forEach((raw, i) => {
      const line = raw.trim(); if (!line || line.startsWith('#')) return;
      const m = /^(goto|click|type|select|check|wait)\s+(.*)$/i.exec(line); if (!m) { errs.push(`line ${i + 1}: start with goto, click, type, select, check or wait`); return; }
      const a = m[1].toLowerCase(), rest = m[2].trim();
      if (a === 'goto') out.push({ action: a, url: rest });
      else if (a === 'check' || a === 'wait') out.push({ action: a, expect: rest });
      else if (a === 'click') out.push({ action: a, target: rest.startsWith('"') ? 'the ' + rest : rest });
      else { const mm = /^(".*?"|[^=]+?)\s*=\s*(.*)$/.exec(rest); if (!mm) { errs.push(`line ${i + 1}: ${a} needs  "field" = value`); return; } out.push({ action: a, target: mm[1].startsWith('"') ? 'the ' + mm[1] : mm[1].trim(), value: mm[2] }); }
    });
    return { steps: out, errs };
  }
  function stepEditor(test, onSave, onCancel) {
    let steps = (test.plan || []).map(s => Object.assign({}, s)); let textMode = false;
    const name = h('input', { name: 'test-name', value: test.name || '', maxlength: '80', placeholder: 'e.g. Add to cart', 'aria-label': 'Test name' });
    const box = h('div', { class: 'stack' }); const out = h('div', {});
    const fieldFor = (s, k, ph) => h('input', { value: s[k] || '', placeholder: ph, 'aria-label': k, oninput: e => { s[k] = e.target.value; } });
    const draw = () => {
      if (textMode) { const ta = h('textarea', { rows: String(Math.max(6, steps.length + 2)), class: 'mono', 'aria-label': 'Steps as text' }); ta.value = steps.map(stepToText).join('\n');
        ta.addEventListener('input', () => { const r = textToSteps(ta.value); steps = r.steps; fill(out, r.errs.length ? msg(r.errs.slice(0, 3).join('; '), 'error') : ''); });
        fill(box, h('p', { class: 'muted' }, 'One step per line: goto /path · click "Button" · type "Field" = value · select "Field" = option · check "text on the page" · wait "text". Use {{password}} for the login password.'), ta); return; }
      fill(box, steps.length ? h('ol', { class: 'steps-edit' }, steps.map((s, i) => h('li', { class: 'row step-row' },
        h('select', { 'aria-label': 'Action of step ' + (i + 1), onchange: e => { s.action = e.target.value; draw(); } }, STEP_ACTIONS.map(a => h('option', { value: a, selected: s.action === a ? '' : null }, a))),
        s.action === 'goto' ? fieldFor(s, 'url', '/path') : s.action === 'check' || s.action === 'wait' ? fieldFor(s, 'expect', 'the page shows "Thanks"')
          : [fieldFor(s, 'target', 'the "Add to cart" button'), s.action === 'type' || s.action === 'select' ? fieldFor(s, 'value', 'value or {{password}}') : null],
        h('button', { type: 'button', class: 'icon-btn', 'data-tip': 'Move up', 'aria-label': 'Move step ' + (i + 1) + ' up', disabled: i === 0 ? '' : null, onclick: () => { [steps[i - 1], steps[i]] = [steps[i], steps[i - 1]]; draw(); } }, icon('arrow-up', 'sm')),
        h('button', { type: 'button', class: 'icon-btn', title: 'Move down', 'aria-label': 'Move step ' + (i + 1) + ' down', disabled: i === steps.length - 1 ? '' : null, onclick: () => { [steps[i + 1], steps[i]] = [steps[i], steps[i + 1]]; draw(); } }, icon('arrow-down', 'sm')),
        h('button', { type: 'button', class: 'icon-btn', title: 'Delete step', 'aria-label': 'Delete step ' + (i + 1), onclick: () => { steps.splice(i, 1); draw(); } }, icon('x', 'sm'))))) : h('p', { class: 'muted' }, 'No steps yet.'),
        h('button', { type: 'button', class: 'secondary', id: 'add-step', onclick: () => { steps.push({ action: 'click', target: '' }); draw(); } }, icon('plus', 'sm'), 'Add step'));
    };
    draw();
    return h('div', { class: 'test-editor stack', id: 'test-editor' },
      h('label', {}, 'Test name', name), box, out,
      h('div', { class: 'row' },
        h('button', { type: 'button', id: 'save-test', onclick: async e => { const nm = name.value.trim(); if (!nm) { fill(out, msg('Give the test a name.', 'error')); return; }
          const clean = steps.filter(s => s.action).map(s => { const o = { action: s.action }; for (const k of ['url', 'target', 'value', 'expect']) if (s[k] !== undefined && String(s[k]).trim() !== '') o[k] = String(s[k]).trim(); return o; });
          if (!clean.length) { fill(out, msg('Add at least one step.', 'error')); return; }
          await busy(e.currentTarget, () => onSave({ name: nm, plan: clean }).catch(err => fill(out, msg(err.message, 'error')))); } }, icon('save', 'sm'), 'Save test'),
        h('button', { type: 'button', class: 'secondary', id: 'toggle-text', onclick: e => { textMode = !textMode; e.currentTarget.lastChild.textContent = textMode ? 'Edit as steps' : 'Edit as text'; draw(); } }, icon('file-text', 'sm'), h('span', {}, 'Edit as text')),
        h('button', { type: 'button', class: 'link', onclick: onCancel }, 'Cancel')));
  }
  /** Phase 10 step 2: record by clicking. The site is shown as a screenshot; the server does the clicking (safe mode). */
  function recordButton(orgId, p, base, tests, save, holder) {
    return h('button', { type: 'button', class: 'secondary', id: 'record-test', disabled: tests.length >= 20 ? '' : null, onclick: async e => {
      let st; try { st = await busy(e.currentTarget, () => api('POST', base + '/recorder')); } catch (err) { fill(holder, msg(err.message, 'error')); return; }
      const rbase = '/orgs/' + id(orgId) + '/recorder/' + id(st.id); let alive = true, n = 0;
      const img = h('img', { class: 'rec-frame', id: 'rec-frame', alt: 'Your site as the recorder sees it. Click to record a step.', width: '1280', height: '800' });
      const out = h('div', { 'aria-live': 'polite' }); const stepsBox = h('ol', { class: 'rec-steps', id: 'rec-steps' }); const fieldBox = h('div', { class: 'row', id: 'rec-field' });
      const pathEl = h('code', { id: 'rec-path' });
      const refresh = () => { if (alive) img.src = rbase + '/frame?n=' + (++n); };
      const show = s => { st = s; pathEl.textContent = s.path; fill(out, s.message ? msg(s.message, 'warn') : '');
        fill(stepsBox, s.steps.map(x => h('li', {}, stepToText(x)))); 
        if (s.field) { const inp = s.field.kind === 'select' ? h('select', { 'aria-label': s.field.label }, (s.field.options || []).map(o => h('option', { value: o }, o)))
            : h('input', { type: s.field.kind === 'password' ? 'password' : 'text', 'aria-label': 'Value for ' + s.field.label, autocomplete: 'off' });
          fill(fieldBox, h('span', {}, 'Field: ', h('strong', {}, s.field.label)), inp,
            h('button', { type: 'button', id: 'rec-type', onclick: () => act(s.field.kind === 'select' ? { kind: 'select', option: inp.value } : { kind: 'type', text: inp.value }) }, s.field.kind === 'select' ? 'Choose' : 'Type'),
            s.field.kind === 'password' ? h('span', { class: 'muted' }, 'Saved as {{password}}, never stored.') : null); setTimeout(() => inp.focus(), 30); }
        else fill(fieldBox, '');
        refresh(); };
      const act = async a => { try { show(await api('POST', rbase, a)); } catch (err) { fill(out, msg(err.message, 'error')); } };
      img.addEventListener('click', ev => { const r = img.getBoundingClientRect(); act({ kind: 'click', x: Math.round((ev.clientX - r.left) * 1280 / r.width), y: Math.round((ev.clientY - r.top) * 800 / r.height) }); });
      const stop = async () => { alive = false; clearInterval(poll); await api('DELETE', rbase).catch(() => {}); fill(holder, ''); };
      const poll = setInterval(() => { if (!document.body.contains(img)) { stop(); return; } refresh(); }, 3000);
      const checkIn = h('input', { id: 'rec-check', placeholder: 'Text that must be on the page', 'aria-label': 'Text to check for' });
      const goIn = h('input', { id: 'rec-goto', placeholder: '/path', 'aria-label': 'Go to path' });
      const nameIn = h('input', { id: 'rec-name', placeholder: 'Test name', 'aria-label': 'Test name', maxlength: '80' });
      fill(holder, h('div', { class: 'recorder stack', id: 'recorder' },
        h('p', { class: 'muted' }, 'Click on the page to record clicks and to pick fields. Recording runs in safe mode: nothing that changes data is sent, and pay, delete and log-out controls are never clicked.'),
        h('div', { class: 'row' }, 'Page: ', pathEl, goIn, h('button', { type: 'button', class: 'secondary', onclick: () => act({ kind: 'goto', path: goIn.value }) }, 'Go'),
          h('button', { type: 'button', class: 'secondary', onclick: () => act({ kind: 'back' }) }, icon('arrow-left', 'sm'), 'Back'),
          h('button', { type: 'button', class: 'secondary', onclick: () => act({ kind: 'scroll', dy: -500 }) }, icon('arrow-up', 'sm')),
          h('button', { type: 'button', class: 'secondary', onclick: () => act({ kind: 'scroll', dy: 500 }) }, icon('arrow-down', 'sm'))),
        fieldBox, h('div', { class: 'rec-view' }, img), out,
        h('div', { class: 'row' }, checkIn, h('button', { type: 'button', class: 'secondary', id: 'rec-add-check', onclick: () => { act({ kind: 'check', text: checkIn.value }); checkIn.value = ''; } }, icon('check', 'sm'), 'Add check'),
          h('button', { type: 'button', class: 'secondary', onclick: () => act({ kind: 'undo' }) }, 'Undo last step')),
        h('h3', {}, 'Recorded steps'), stepsBox,
        h('div', { class: 'row' }, nameIn,
          h('button', { type: 'button', id: 'rec-save', onclick: async ev => { const nm = nameIn.value.trim(); if (!nm) { fill(out, msg('Give the test a name.', 'error')); return; }
            await busy(ev.currentTarget, async () => { try { await save(tests.concat([{ name: nm, plan: st.steps }])); await stop(); } catch (err) { fill(out, msg(err.message, 'error')); } }); } }, icon('save', 'sm'), 'Save as test'),
          h('button', { type: 'button', class: 'link', onclick: stop }, 'Stop without saving'))));
      show(st);
    } }, icon('circle-dot', 'sm'), 'Record');
  }
  /** Phase 10 step 3: import tests from a file (preview first; nothing in the file is run). */
  function importButton(orgId, p, base, tests, save, holder) {
    const file = h('input', { type: 'file', id: 'import-file', accept: '.ts,.js,.mjs,.cjs,.tsx,.jsx,.feature,.csv,.tsv,.txt,.xlsx', class: 'sr-only', 'aria-label': 'Choose a test file to import' });
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0]; file.value = ''; if (!f) return;
      if (f.size > 2 * 1024 * 1024) { fill(holder, msg('The file is too large (2 MB at most).', 'error')); return; }
      const xlsx = /\.xlsx$/i.test(f.name);
      const content = xlsx ? await new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.readAsDataURL(f); }) : await f.text();
      let r; try { r = await api('POST', base + '/tests/import', { filename: f.name, content, encoding: xlsx ? 'base64' : 'utf8' }); } catch (err) { fill(holder, msg(err.message, 'error')); return; }
      const room = 20 - tests.length; const take = r.tests.slice(0, Math.max(0, room));
      fill(holder, h('div', { class: 'test-editor stack', id: 'import-preview' },
        h('h3', {}, 'Import from ', h('code', {}, f.name), ' (' + r.format + ')'),
        r.tests.length ? h('ul', {}, r.tests.map((t, i) => h('li', {}, h('strong', {}, t.name), ' — ' + t.plan.length + ' steps', i >= room ? h('span', { class: 'muted' }, ' (not added: 20 tests at most)') : null,
          h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Steps'), h('ol', { class: 'rec-steps' }, t.plan.map(s => h('li', {}, stepToText(s)))))))) : msg('No tests could be made from this file.', 'warn'),
        r.skipped.length ? h('details', { class: 'more', id: 'import-skipped', open: '' }, h('summary', {}, icon('chevron-right', 'sm'), r.skipped.length + ' line(s) skipped'),
          tw(h('table', {}, h('tbody', {}, r.skipped.map(s => h('tr', {}, h('td', { class: 'num' }, 'line ' + s.line), h('td', {}, h('code', {}, s.text)), h('td', { class: 'muted' }, s.reason))))))) : null,
        h('div', { class: 'row' },
          take.length ? h('button', { type: 'button', id: 'import-add', onclick: async e => { await busy(e.currentTarget, () => save(tests.concat(take)).catch(err => fill(holder, msg(err.message, 'error')))); } }, icon('plus', 'sm'), 'Add ' + take.length + ' test' + (take.length === 1 ? '' : 's')) : null,
          h('button', { type: 'button', class: 'link', onclick: () => fill(holder, '') }, 'Cancel'))));
    });
    return h('span', {}, file, h('button', { type: 'button', class: 'secondary', id: 'import-tests', disabled: tests.length >= 20 ? '' : null, onclick: () => file.click() }, icon('file-up', 'sm'), 'Import'));
  }
  /** Phase 10 step 4: automatic checks that need no verified domain (safe mode). */
  function checksPanel(p, base) {
    // Each tick saves just that setting and leaves the page where it is (no reload, no jump to the top).
    // Saves go one after another, each with the latest settings, so two quick ticks can't undo each other.
    let queue = Promise.resolve();
    const toggle = (key, idv, label) => { const box = h('input', { type: 'checkbox', id: idv, checked: p.config[key] ? '' : null });
      box.addEventListener('change', () => {
        const want = box.checked;
        p.config = Object.assign({}, p.config, { [key]: want });
        queue = queue.then(async () => {
          try { await api('PATCH', base, { name: p.name, config: p.config }); toast('Saved'); }
          catch (err) { p.config = Object.assign({}, p.config, { [key]: !want }); box.checked = !want; toast(err.message, 'error'); }
        });
      });
      return h('label', { class: 'check' }, box, ' ', label); };
    return panel('Automatic checks', 'shield-check', null, h('div', { class: 'stack' },
      toggle('formChecks', 'form-checks', 'Check forms: submit them empty, with an invalid email and with a very long value, and make sure the page shows its own error. Safe mode: nothing is sent to your server; payment, delete and login forms are skipped.'),
      toggle('performance', 'perf-checks', 'Performance: page speed (Largest Contentful Paint, layout shift, time to first byte), and pages that got slower than the last run.'),
      toggle('seo', 'seo-checks', 'SEO: titles, meta descriptions, headings, canonical links, noindex, robots.txt and sitemap.'),
      toggle('contentChecks', 'content-checks', 'Content: broken characters, placeholders like {{name}} or "undefined", lorem ipsum, TODO notes, doubled words.'),
      toggle('securityChecks', 'security-checks', 'Security basics: security headers, mixed content, exposed .env / .git files, outdated JavaScript libraries.'),
      toggle('learnApi', 'learn-api', 'Learn the API: save the API calls your site makes as an API spec (structure only, no values), ready for API testing.'),
      toggle('prScreenshots', 'pr-screenshots', 'Pull-request comments: include up to 3 highlighted visual changes as images (signed links, 7 days; never for forks). Only turn on if the repo\'s readers may see your site.'),
      toggle('selfHosted', 'self-hosted', 'Run on our own runner: for sites inside your network (needs a runner, see Members → Runners).')));
  }
  /** Phase 10 step 5: mute a finding (this one / this type on this page / this type everywhere), with a reason. */
  function muteForm(orgId, pid, f, done) {
    const d = h('details', { class: 'more mute' }); const out = h('div', {});
    const scope = h('select', { 'aria-label': 'What to mute' }, h('option', { value: 'finding' }, 'Just this finding'), h('option', { value: 'page' }, 'This type of finding on this page'), h('option', { value: 'everywhere' }, 'This type of finding everywhere'));
    const reason = h('input', { 'aria-label': 'Reason', placeholder: 'Why? (required)', maxlength: '300' });
    const until = h('input', { type: 'date', 'aria-label': 'Mute until (optional)' });
    d.append(h('summary', {}, icon('bell-off', 'sm'), 'Mute'), h('div', { class: 'row' }, scope, reason, h('label', {}, 'until ', until),
      h('button', { type: 'button', class: 'secondary', onclick: async e => { await busy(e.currentTarget, async () => { try {
        await api('POST', '/orgs/' + id(orgId) + '/projects/' + id(pid) + '/mutes', { scope: scope.value, reason: reason.value, expiresAt: until.value ? new Date(until.value + 'T23:59:59').toISOString() : undefined, finding: { type: f.type, url: f.url, message: f.message } });
        toast('Muted'); done(); } catch (err) { fill(out, msg(err.message, 'error')); } }); } }, 'Mute')), out);
    return d;
  }
  async function mutesPanel(orgId, p, base, refresh) {
    const { rules } = await api('GET', base + '/mutes').catch(() => ({ rules: [] }));
    const scopeText = { finding: 'this finding', page: 'on this page', everywhere: 'everywhere' };
    return panel('Mute rules (' + rules.length + ')', 'bell-off', null, rules.length ? tw(h('table', { id: 'mutes-table' }, h('tbody', {}, rules.map(m => h('tr', {},
      h('td', {}, h('code', {}, m.type), ' ', scopeText[m.scope], m.path ? h('span', { class: 'url' }, ' ' + m.path) : null),
      h('td', {}, m.reason), h('td', { class: 'muted' }, m.expires_at ? 'until ' + day(m.expires_at) + (new Date(m.expires_at) < new Date() ? ' (expired)' : '') : 'no expiry'),
      h('td', { class: 'num' }, h('button', { type: 'button', class: 'link danger', onclick: async () => { if (await confirmBox('Remove mute rule?', 'Matching findings will count again in future runs.', 'Remove', true)) { await api('DELETE', base + '/mutes/' + id(m.id)); toast('Mute rule removed'); refresh(); } } }, 'Remove'))))))) 
      : h('p', { class: 'muted' }, 'No mute rules. Use "Mute" on a finding in a run of this project.'));
  }
  /** Phase 12: schedule, alerts, uptime checks, status badge. */
  async function alwaysOnPanel(orgId, p, base, refresh) {
    const [sch, al, up] = await Promise.all([api('GET', base + '/schedule').catch(() => ({})), api('GET', base + '/alerts').catch(() => ({ channels: [] })), api('GET', base + '/uptime').catch(() => ({ checks: [] }))]);
    const out = h('div', {}); const err = e => fill(out, msg(e.message, 'error'));
    const every = h('select', { id: 'schedule-every', 'aria-label': 'Run automatically' }, [['', 'Off'], ['60', 'Every hour'], ['360', 'Every 6 hours'], ['720', 'Every 12 hours'], ['1440', 'Every day'], ['10080', 'Every week']]
      .map(([v, t]) => h('option', { value: v, selected: String(sch.schedule ? sch.schedule.every_minutes : '') === v ? '' : null }, t)));
    every.addEventListener('change', async () => { try { await api('PUT', base + '/schedule', { everyMinutes: every.value ? Number(every.value) : null }); toast('Schedule saved'); refresh(); } catch (e) { err(e); } });
    const kind = h('select', { 'aria-label': 'Alert channel' }, [['email', 'Email'], ['slack', 'Slack webhook'], ['webhook', 'Webhook (https)'], ['whatsapp', 'WhatsApp']].map(([v, t]) => h('option', { value: v }, t)));
    const target = h('input', { id: 'alert-target', placeholder: 'you@company.com · https://hooks.slack.com/… · +91…', 'aria-label': 'Where to send alerts' });
    const path = h('input', { id: 'uptime-path', placeholder: '/ or /checkout', value: '/', 'aria-label': 'Page to check' });
    const freq = h('select', { 'aria-label': 'Check every' }, [['60', '1 min'], ['300', '5 min'], ['900', '15 min'], ['3600', '1 hour']].map(([v, t]) => h('option', { value: v, selected: v === '300' ? '' : null }, t)));
    const badgeBox = h('div', {});
    return panel('Always on', 'activity', null, h('div', { class: 'stack' },
      h('label', {}, 'Run this project automatically ', every), sch.schedule ? h('p', { class: 'muted' }, 'Next run: ' + when(sch.schedule.next_at) + (sch.schedule.last_error ? ' · last attempt failed: ' + sch.schedule.last_error : '')) : null,
      h('h3', {}, 'Alerts'), h('p', { class: 'muted' }, 'You get one message when tests or a page check start failing, and one when they pass again.'),
      al.channels.length ? tw(h('table', { id: 'alerts-table' }, h('tbody', {}, al.channels.map(c => h('tr', {}, h('td', {}, c.kind), h('td', {}, c.label),
        h('td', { class: 'num' }, h('button', { type: 'button', class: 'link', onclick: once(async () => { try { await api('POST', base + '/alerts/' + id(c.id) + '/test'); toast('Test alert queued'); } catch (e) { err(e); } }) }, 'Send test'), ' ',
          h('button', { type: 'button', class: 'link danger', onclick: async () => { if (await confirmBox('Remove alert channel?', c.label, 'Remove', true)) { await api('DELETE', base + '/alerts/' + id(c.id)).catch(err); refresh(); } } }, 'Remove'))))))) : null,
      h('div', { class: 'row' }, kind, target, h('button', { type: 'button', class: 'secondary', id: 'add-alert', onclick: async e => { await busy(e.currentTarget, async () => { try {
        const r = await api('POST', base + '/alerts', { kind: kind.value, target: target.value });
        if (r.signingSecret) { await confirmBox('Webhook signing secret', 'Copy it now, it is shown once: ' + r.signingSecret + '. Each request has x-testpilot-signature = sha256 HMAC of "timestamp.body".', 'Done'); }
        toast('Alert channel added'); refresh(); } catch (er) { err(er); } }); } }, icon('plus', 'sm'), 'Add')),
      h('h3', {}, 'Uptime'), up.checks.length ? tw(h('table', { id: 'uptime-table' }, h('tbody', {}, up.checks.map(c => h('tr', {},
        h('td', {}, c.last_ok == null ? statusChip('queued') : c.last_ok ? statusChip('passed') : statusChip('failed')), h('td', { class: 'url' }, c.url),
        h('td', { class: 'muted' }, c.last_at ? (c.last_status || 'no response') + ' · ' + c.last_ms + ' ms' : 'not checked yet'), h('td', { class: 'muted' }, 'every ' + (c.every_sec >= 60 ? c.every_sec / 60 + ' min' : c.every_sec + ' s')),
        h('td', { class: 'num' }, h('button', { type: 'button', class: 'link danger', onclick: once(async () => { await api('DELETE', base + '/uptime/' + id(c.id)).catch(err); refresh(); }) }, 'Remove'))))))) : h('p', { class: 'muted' }, 'No uptime checks yet.'),
      h('div', { class: 'row' }, path, freq, h('button', { type: 'button', class: 'secondary', id: 'add-uptime', onclick: once(async () => { try { await api('POST', base + '/uptime', { path: path.value, everySec: Number(freq.value) }); toast('Uptime check added'); refresh(); } catch (e) { err(e); } }) }, icon('plus', 'sm'), 'Add check')),
      h('h3', {}, 'Status badge'), badgeBox,
      h('button', { type: 'button', class: 'secondary', id: 'make-badge', onclick: once(async () => { try { const { token } = await api('POST', base + '/badge', {}); const url = location.origin + '/badge/' + token + '.svg';
        fill(badgeBox, h('img', { src: url, alt: 'TestPilot status badge' }), h('pre', { class: 'mono' }, '![TestPilot](' + url + ')'), copyBtn('![TestPilot](' + url + ')')); } catch (e) { err(e); } }) }, 'Get badge'),
      out));
  }
  /** Phase 13: step replay (the run's own step screenshots, shown in order). */
  function replayBox(frames, base) {
    let i = 0, timer = null;
    const img = h('img', { class: 'rec-frame', alt: '' }); const cap = h('p', {}); const pos = h('span', { class: 'muted' });
    const show = () => { const f = frames[i]; img.src = base + '/files/' + f.screenshot; img.alt = 'Step ' + f.n; fill(cap, h('strong', {}, (f.test ? f.test + ' · ' : '') + 'Step ' + f.n + ': '), f.text, ' ', statusChip(f.status === 'error' ? 'error' : f.status)); pos.textContent = (i + 1) + ' / ' + frames.length; };
    const go = d => { i = Math.max(0, Math.min(frames.length - 1, i + d)); show(); };
    const play = h('button', { type: 'button', class: 'secondary', onclick: () => { if (timer) { clearInterval(timer); timer = null; play.lastChild.textContent = 'Play'; return; }
      play.lastChild.textContent = 'Pause'; timer = setInterval(() => { if (i >= frames.length - 1) { clearInterval(timer); timer = null; play.lastChild.textContent = 'Play'; return; } go(1); }, 1500); } }, icon('play', 'sm'), h('span', {}, 'Play'));
    const dlg = h('dialog', { class: 'modal replay', 'aria-label': 'Replay of the test steps' },
      h('div', { class: 'stack' }, h('div', { class: 'rec-view' }, img), cap,
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'secondary', onclick: () => go(-1) }, icon('arrow-left', 'sm'), 'Back'), play,
          h('button', { type: 'button', class: 'secondary', onclick: () => go(1) }, 'Next', icon('arrow-right', 'sm')), pos,
          h('button', { type: 'button', class: 'link', onclick: () => { if (timer) clearInterval(timer); dlg.close(); dlg.remove(); } }, 'Close'))));
    dlg.addEventListener('keydown', e => { if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1); });
    dlg.addEventListener('close', () => { if (timer) clearInterval(timer); dlg.remove(); });
    document.body.append(dlg); dlg.showModal(); show();
  }
  /** Phase 13: AI explanation of one finding (plain text). */
  function explainBox(orgId, runId, n) {
    const out = h('div', { class: 'explain' });
    return h('div', {}, h('button', { type: 'button', class: 'link', onclick: async e => { await busy(e.currentTarget, async () => { try {
      const r = await api('POST', '/orgs/' + id(orgId) + '/runs/' + id(runId) + '/findings/' + n + '/explain'); fill(out, h('p', { class: 'suggestion' }, r.text)); } catch (err) { fill(out, msg(err.message, 'error')); } }); } }, icon('sparkles', 'sm'), 'Explain'), out);
  }
  async function brandingPanel(orgId) {
    const { brand } = await api('GET', '/orgs/' + id(orgId) + '/branding').catch(() => ({ brand: null }));
    const b = brand || {}; const out = h('div', {});
    const name = h('input', { id: 'brand-name', value: b.name || '', maxlength: '60', placeholder: 'Your company' });
    const wm = h('input', { id: 'brand-watermark', value: b.watermark || '', maxlength: '40', placeholder: 'TestPilot' });
    const color = h('input', { id: 'brand-color', type: 'color', value: b.color || '#1d2433' });
    return panel('Report branding', 'palette', null, h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Shown on the PDF and HTML reports of every run.'),
      h('label', {}, 'Company name ', name), h('label', {}, 'Watermark text ', wm), h('label', {}, 'Table colour ', color),
      h('div', { class: 'row' }, h('button', { type: 'button', id: 'save-brand', onclick: async e => { await busy(e.currentTarget, async () => { try {
        await api('PUT', '/orgs/' + id(orgId) + '/branding', { name: name.value, watermark: wm.value, color: color.value }); toast('Branding saved'); } catch (err) { fill(out, msg(err.message, 'error')); } }); } }, icon('save', 'sm'), 'Save')), out));
  }
  async function runnersPanel(orgId) {
    const base = '/orgs/' + id(orgId) + '/runners'; const { runners } = await api('GET', base).catch(() => ({ runners: [] })); const out = h('div', {});
    const name = h('input', { id: 'runner-name', placeholder: 'office-network', maxlength: '60' });
    return panel('Self-hosted runners', 'server', null, h('div', { class: 'stack' },
      h('p', { class: 'muted' }, 'A runner tests sites inside your own network. Run it there with: TESTPILOT_URL=' + location.origin + ' TESTPILOT_RUNNER_TOKEN=… npm run runner'),
      runners.length ? tw(h('table', {}, h('tbody', {}, runners.map(r => h('tr', {}, h('td', {}, h('strong', {}, r.name)), h('td', { class: 'muted' }, r.last_seen ? 'last seen ' + when(r.last_seen) : 'never connected'),
        h('td', { class: 'num' }, h('button', { type: 'button', class: 'link danger', onclick: async () => { if (await confirmBox('Remove runner?', 'Its token stops working at once.', 'Remove', true)) { await api('DELETE', base + '/' + id(r.id)); again(() => membersPage(orgId)); } } }, 'Remove'))))))) : null,
      h('div', { class: 'row' }, name, h('button', { type: 'button', class: 'secondary', id: 'add-runner', onclick: once(async () => { try { const r = await api('POST', base, { name: name.value });
        fill(out, msg('Copy this token now, it is shown once:', 'warn'), h('pre', { class: 'mono' }, r.token), copyBtn(r.token)); } catch (e) { fill(out, msg(e.message, 'error')); } }) }, icon('plus', 'sm'), 'Add runner')), out));
  }
  async function testsPanel(orgId, p, base, refresh) {
    const tests = (p.config.tests || []).slice();
    const holder = h('div', {});
    const recorderOn = (await api('GET', '/orgs/' + id(orgId) + '/recorder').catch(() => ({}))).enabled;
    const save = async list => { await api('PATCH', base, { name: p.name, config: Object.assign({}, p.config, { tests: list.length ? list : undefined }) }); toast('Tests saved'); refresh(); };
    const edit = i => fill(holder, stepEditor(i === -1 ? { name: '', plan: [] } : tests[i], t => { const l = tests.slice(); if (i === -1) l.push(t); else l[i] = t; return save(l); }, () => fill(holder, '')));
    const extra = h('div', { class: 'head-actions' },
      h('button', { type: 'button', class: 'secondary', id: 'new-test', disabled: tests.length >= 20 ? '' : null, onclick: () => edit(-1) }, icon('plus', 'sm'), 'New test'),
      importButton(orgId, p, base, tests, save, holder),
      recorderOn ? recordButton(orgId, p, base, tests, save, holder) : null);
    return panel('Tests (' + tests.length + ')', 'list-checks', extra,
      tests.length ? tw(h('table', { id: 'tests-table' }, h('tbody', {}, tests.map((t, i) => h('tr', {},
        h('td', {}, h('strong', {}, t.name)), h('td', { class: 'muted' }, t.plan.length + ' step' + (t.plan.length === 1 ? '' : 's')),
        h('td', { class: 'num' },
          h('button', { type: 'button', class: 'icon-btn', 'data-tip': 'Move up', 'aria-label': 'Move ' + t.name + ' up', disabled: i === 0 ? '' : null, onclick: () => { const l = tests.slice(); [l[i - 1], l[i]] = [l[i], l[i - 1]]; save(l); } }, icon('arrow-up', 'sm')),
          h('button', { type: 'button', class: 'link', onclick: () => edit(i) }, 'Edit'), ' ',
          h('button', { type: 'button', class: 'link danger', onclick: async () => { if (await confirmBox('Delete test?', `"${t.name}" will be removed from this project.`, 'Delete', true)) { const l = tests.slice(); l.splice(i, 1); save(l); } } }, 'Delete'))))))) 
        : empty('list-checks', 'No tests yet', 'Write steps, record them by clicking through your site, or import Playwright, Cypress, Gherkin or CSV tests. No AI needed.'),
      holder);
  }
  async function projectPage(orgId, pid) {
    const base = '/orgs/' + id(orgId) + '/projects/' + id(pid);
    const [p, org] = await Promise.all([api('GET', base), api('GET', '/orgs/' + id(orgId)).catch(() => ({ name: '' }))]);
    sidebar(orgId, org).catch(() => {});
    const ai = await api('GET', '/orgs/' + id(orgId) + '/ai').catch(() => ({ available: false }));
    const instructions = (() => {   // Phase 9: saved instructions for this project (run on every project run / PR)
      const out = h('div', {});
      const f = h('form', { id: 'project-instructions', onsubmit: async e => { e.preventDefault();
        const v = f.querySelector('textarea').value.trim(); const config = Object.assign({}, p.config); if (v.length >= 3) config.instructions = v; else delete config.instructions;
        try { await api('PATCH', base, { name: p.name, config }); fill(out, msg('Saved.', 'ok')); toast('Instructions saved'); } catch (err) { fill(out, msg(err.message, 'error')); } } },
        instructionsBox({ name: 'instructions', orgId, projectId: p.id, value: p.config.instructions, ai: ai.available }), h('div', { class: 'row' }, h('button', { type: 'submit' }, icon('save'), 'Save instructions')), out);
      return h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('route'), 'Test instructions')), f);
    })();
    const shots = p.baseline.filter(b => b.kind === 'screenshot'); const pagesList = [...new Set(shots.map(b => pathOf(b.key)))];
    render(pageHead({ back: link('/app/orgs/' + id(orgId) + '/projects', [icon('arrow-left', 'sm'), 'Projects'], 'back'), eyebrow: 'Project', title: p.name, sub: null,
        actions: h('button', { type: 'button', onclick: async e => { const r = await busy(e.currentTarget, () => api('POST', base + '/runs')); go('/app/orgs/' + id(orgId) + '/runs/' + id(r.id)); } }, icon('play'), 'Run now') }),
      h('p', { class: 'url' }, p.config.url),
      h('div', { class: 'stack' },
        h('div', { class: 'grid-2' },
          panel('Recent runs', 'activity', null, p.runs.length ? tw(h('table', {}, h('tbody', {}, p.runs.map(r => h('tr', {}, h('td', {}, runLink(orgId, r, when(r.created_at))), h('td', {}, statusChip(r.status)),
            h('td', {}, r.verdict ? h('span', { class: 'tag ' + (r.verdict === 'pass' ? 'ok' : r.verdict === 'regressions' ? 'warn' : '') }, r.verdict) : '—')))))) : empty('activity', 'No runs yet', 'Press Run now to take the first baseline.')),
          await a11yTrend(orgId, p.id, base) || panel('Accessibility trend', 'accessibility', null, h('p', { class: 'muted' }, p.config.a11y ? 'The trend appears after the first run.' : 'Accessibility checks are off for this project.'))),
        await testsPanel(orgId, p, base, () => again(() => projectPage(orgId, p.id))),
        checksPanel(p, base),
        await mutesPanel(orgId, p, base, () => again(() => projectPage(orgId, p.id))),
        await alwaysOnPanel(orgId, p, base, () => again(() => projectPage(orgId, p.id))),
        instructions,
        await devicePicker(orgId, p, base),
        await codeHosts(orgId, p, base),
        h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, icon('image'), 'Baseline (' + p.baseline.length + ')')),
          pagesList.length ? pagesList.map(pg => h('section', {}, h('h3', { class: 'url' }, pg), h('div', { class: 'grid' }, shots.filter(b => pathOf(b.key) === pg).map(b =>
            h('figure', {}, h('img', { src: base + '/baseline/' + b.file, alt: b.key, loading: 'lazy', class: 'thumb' }), h('figcaption', {}, devOf(b.key)))))))
            : empty('image', 'No baseline yet', 'The first run of this project becomes the baseline that later runs are compared against.'))));
  }
  async function route(navigated) {
    clearTimeout(poll);
    const p = location.pathname;
    const isPublic = !!pages[p];
    document.body.classList.toggle('is-auth', isPublic);
    nav(); crumbs([], null);
    if (!isPublic && navigated !== 'quiet') skeleton();
    try {
      if (pages[p]) return await pages[p]();
      if (!me) { location.replace('/login?next=' + encodeURIComponent(p)); return; }
      let m;
      if (p === '/app') return await orgsPage();
      if (p === '/app/account') { history.replaceState(null, '', '/app/settings#account'); return await settingsPage(); }
      if (p === '/app/settings') return await settingsPage();
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})$/))) return await runsPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/runs\/([0-9a-f-]{36})$/))) return await runPage(m[1], m[2]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/members$/))) return await membersPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/keys$/))) return await keysPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/domains$/))) return await domainsPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/api$/))) return await apiPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/plan$/))) return await planPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/projects$/))) return await projectsPage(m[1]);
      if ((m = p.match(/^\/app\/orgs\/([0-9a-f-]{36})\/projects\/([0-9a-f-]{36})$/))) return await projectPage(m[1], m[2]);
      render(pageHead({ title: 'Page not found' }), msg('Page not found.', 'error'));
    } catch (e) {
      if (e.status === 401) { me = null; location.replace('/login?next=' + encodeURIComponent(p)); return; }
      render(pageHead({ title: e.status === 404 ? 'Not found' : 'Something went wrong' }), msg(e.status === 404 ? 'Not found.' : e.message, 'error'), h('p', {}, link('/app', 'Back to your organisations')));
    } finally {
      if (navigated === true) { $app.focus({ preventScroll: true }); scrollTo(0, 0); }
    }
  }
  loadMe().then(() => route());
})();
