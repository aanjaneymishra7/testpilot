// TestPilot ADMIN console (SCOPE-14). Same rules and design helpers as app.js (copied, not shared: the two never load together). Rules: build DOM with h() only; text always via textContent; never innerHTML/outerHTML/
// insertAdjacentHTML/document.write; links only to our own routes built from ids returned by our API.
// Icons: Lucide shapes (icons.js, generated) drawn with createElementNS and marked data-icon.
'use strict';
(() => {
  const $app = document.getElementById('app');
  const $nav = document.getElementById('nav');
  const $side = document.getElementById('side');
  const $toasts = document.getElementById('toasts');
  let me = null;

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
  const when = v => (v ? new Date(v).toLocaleString() : '—');
  const ago = v => { if (!v) return '—'; const s = (Date.now() - new Date(v).getTime()) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; return new Date(v).toLocaleDateString(); };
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
  async function busy(btn, fn) { btn.disabled = true; btn.classList.add('is-busy'); try { return await fn(); } finally { btn.disabled = false; btn.classList.remove('is-busy'); } }
  function copyBtn(text) {
    return h('button', { type: 'button', class: 'secondary sm', onclick: async () => { try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); } catch { toast('Copy failed: select and copy it manually', 'error'); } } }, icon('copy', 'sm'), 'Copy');
  }

  /** Renders a page with a staggered entrance (CSS handles reduced motion). */
  function render(...nodes) {
    $app.classList.remove('enter'); fill($app, ...nodes);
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
    if (me && me.csrfToken && method !== 'GET') headers['x-admin-csrf'] = me.csrfToken;
    const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
    let data = null; try { data = r.status === 204 ? null : await r.json(); } catch { data = null; }
    if (!r.ok) { const e = new Error((data && (data.message || data.error)) || ('Request failed (' + r.status + ')')); e.status = r.status; throw e; }
    return data;
  }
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
  function themeBtn() {
    const b = h('button', { type: 'button', class: 'icon-btn theme-btn secondary', 'aria-label': theme() === 'dark' ? 'Switch to light theme' : 'Switch to dark theme', title: 'Toggle theme' }, icon(theme() === 'dark' ? 'sun' : 'moon'));
    b.addEventListener('click', () => {
      const t = theme() === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', t);
      try { localStorage.setItem('tp-theme', t); } catch { /* storage blocked: theme lasts for this page only */ }
      document.querySelectorAll('.theme-btn').forEach(x => { x.replaceChildren(icon(t === 'dark' ? 'sun' : 'moon')); x.setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'); });
    });
    return b;
  }
  const $menu = document.getElementById('menu-btn'); const $scrim = document.getElementById('scrim');
  function closeNav() { document.body.classList.remove('nav-open'); $scrim.hidden = true; $menu.setAttribute('aria-expanded', 'false'); }
  $menu.append(icon('menu'));
  $menu.addEventListener('click', () => { const open = !document.body.classList.contains('nav-open'); document.body.classList.toggle('nav-open', open); $scrim.hidden = !open; $menu.setAttribute('aria-expanded', String(open)); if (open) setTimeout(() => { const f = $side.querySelector('select, .nav-list a, button'); if (f) f.focus(); }, 60); });   // after the drawer becomes visible (hidden elements can't take focus)
  $scrim.addEventListener('click', closeNav);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('nav-open')) { closeNav(); $menu.focus(); } });
  function form(fields, submitText, onSubmit, opts) {
    const out = h('div', { class: 'form-msg' });
    const field = ([name, label, type, extra]) => h('label', { class: extra && extra.wide ? 'wide' : null }, label, h('input', Object.assign({ name, type: type || 'text', autocomplete: 'off' }, extra || {}, { wide: null })));
    const f = h('form', { novalidate: true },
      opts && opts.grid ? h('div', { class: 'fields' }, fields.filter(x => !x[4]).map(field)) : fields.filter(x => !x[4]).map(field),
      opts && opts.more && fields.some(x => x[4]) ? h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), opts.more), h('div', { class: 'fields' }, fields.filter(x => x[4]).map(field))) : null,
      h('div', { class: 'row' }, h('button', { type: 'submit' }, opts && opts.icon ? icon(opts.icon) : null, submitText)), out);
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


  // ---------- SCOPE-14: the admin console (separate admin accounts, own session and CSRF token) ----------
  const stat = (k, v, idAttr) => h('div', { class: 'stat' }, h('span', { class: 'k' }, k), h('span', { class: 'v', id: idAttr || null }, String(v ?? 0)));
  const tag = (text, kind) => h('span', { class: 'tag ' + (kind || '') }, text);
  const userState = u => u.suspended_at ? tag('Suspended', 'bad') : u.verified || u.email_verified_at ? tag('Active', 'ok') : tag('Unconfirmed', 'warn');
  const none = text => h('p', { class: 'muted' }, text || 'None.');

  function sidebar() {
    if (!me) { fill($side); return; }
    const here = location.pathname;
    const item = (path, label, ic) => { const cur = path === '/admin' ? here === path : here === path || here.startsWith(path + '/'); return h('li', {}, h('a', { href: path, 'data-nav': true, 'aria-current': cur ? 'page' : null }, icon(ic), label)); };
    fill($side,
      h('a', { href: '/admin', 'data-nav': true, class: 'brand side-brand' }, h('span', { class: 'brand-mark' }, 'TP'), 'Admin'),
      h('nav', { 'aria-label': 'Sections' }, h('ul', { class: 'nav-list' },
        item('/admin', 'Overview', 'gauge'), item('/admin/users', 'Users', 'users'), item('/admin/orgs', 'Organisations', 'building-2'), item('/admin/runs', 'All runs', 'activity'),
        h('li', { class: 'nav-sep', role: 'presentation' }),
        item('/admin/admins', 'Admins', 'shield'), item('/admin/audit', 'Audit log', 'scroll-text'), item('/admin/password', 'My password', 'key-round'))),
      h('div', { class: 'side-foot' },
        h('div', { class: 'side-user' }, icon('shield', 'sm'), h('span', { title: me.email, id: 'admin-me' }, me.email)),
        h('div', { class: 'side-actions' }, themeBtn(),
          h('button', { type: 'button', class: 'secondary sm', id: 'admin-logout', onclick: async () => { await api('POST', '/admin/api/logout').catch(() => {}); me = null; go('/admin/login'); } }, icon('log-out', 'sm'), 'Log out'))));
  }
  function nav() { fill($nav, themeBtn()); }

  /** Every change needs a reason (goes in the audit log). `fields` are extra inputs before the reason. */
  function actionForm(label, url, done, o) {
    o = o || {};
    const f = form([...(o.fields || []), ['reason', 'Reason (goes in the audit log)', 'text', { minlength: 5, maxlength: 500, wide: true, required: true }]], label, async d => {
      if (o.danger && !(await confirmBox(label + '?', o.warning || d.reason, label, true))) return;
      const r = await api('POST', url, Object.assign({}, o.extra || {}, d));
      toast(label + ': done');
      if (o.after) return o.after(r);
      await done(r);
    }, { icon: o.icon || (o.danger ? 'shield-alert' : 'check') });
    if (o.danger) f.querySelector('button[type=submit]').classList.add('danger');
    if (o.id) f.id = o.id;
    return f;
  }
  /** One-time password + authenticator key, shown once after creating or resetting an admin. */
  function credentialsBox(c) {
    const key = c.totpSecret.replace(/(.{4})/g, '$1 ').trim();
    return h('div', { class: 'suggest', id: 'admin-credentials' },
      h('strong', { class: 'row' }, icon('circle-check'), 'Send these to ' + c.email + ' privately. They are shown only once.'),
      h('dl', { class: 'facts' }, h('dt', {}, 'Login page'), h('dd', {}, h('code', {}, location.origin + '/admin/login')),
        h('dt', {}, 'One-time password'), h('dd', {}, h('code', { id: 'cred-password' }, c.password), ' ', copyBtn(c.password)),
        h('dt', {}, 'Authenticator key'), h('dd', {}, h('code', { id: 'cred-key' }, key), ' ', copyBtn(c.totpSecret)),
        h('dt', {}, 'Setup link'), h('dd', {}, h('code', { class: 'wrap' }, c.otpauth), ' ', copyBtn(c.otpauth))),
      h('p', { class: 'muted' }, 'They add the key in an authenticator app ("Enter a setup key", time-based), log in with the one-time password and a code, then choose their own password.'));
  }

  // ---------- public: login ----------
  function loginPage() {
    render(h('div', { class: 'auth' },
      h('aside', { class: 'auth-brand' },
        h('span', { class: 'brand' }, h('span', { class: 'brand-mark' }, 'TP'), 'TestPilot Admin'),
        h('h2', {}, 'Staff only.'),
        h('ul', { class: 'auth-points' },
          h('li', {}, h('span', { class: 'ico' }, icon('shield')), h('span', {}, 'Admin accounts are separate from customer accounts.')),
          h('li', {}, h('span', { class: 'ico' }, icon('key-round')), h('span', {}, 'Every login needs your password and a code from your authenticator app.')),
          h('li', {}, h('span', { class: 'ico' }, icon('scroll-text')), h('span', {}, 'Every login, view and change is recorded in the audit log.')))),
      h('div', { class: 'auth-form' }, h('div', { class: 'auth-card' }, h('div', {}, h('h1', {}, 'Admin log in'), h('p', { class: 'sub muted' }, 'Email, password and the 6-digit code from your authenticator app.')),
        form([['email', 'Email', 'email', { autocomplete: 'username', required: true }], ['password', 'Password', 'password', { autocomplete: 'current-password', required: true }],
          ['code', 'Authenticator code', 'text', { inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: 6, required: true }]], 'Log in', async d => {
          me = await api('POST', '/admin/api/login', d);
          const next = qs('next');
          go(me.mustChangePassword ? '/admin/password' : /^\/admin(\/[a-z0-9/-]*)?$/.test(next) && next !== '/admin/login' ? next : '/admin');
        }, { icon: 'log-in' }))),
      h('div', { class: 'auth-top' }, themeBtn())));
  }

  async function passwordPage() {
    render(pageHead({ eyebrow: 'Admin', title: 'My password', sub: me.mustChangePassword ? 'You logged in with a one-time password. Choose your own password to continue.' : 'Changing it logs out your other sessions.' }),
      me.mustChangePassword ? msg('Choose a new password before using the console.', 'warn') : null,
      panel('Change password', 'key-round', null, form([['current', 'Current password', 'password', { autocomplete: 'current-password', required: true }],
        ['next', 'New password (10+ characters)', 'password', { autocomplete: 'new-password', required: true }],
        ['again', 'New password again', 'password', { autocomplete: 'new-password', required: true }]], 'Change password', async d => {
        if (d.next !== d.again) throw new Error('The two new passwords are different.');
        await api('POST', '/admin/api/me/password', { current: d.current, next: d.next });
        me.mustChangePassword = false; toast('Password changed'); go('/admin');
      }, { icon: 'save' })));
  }

  // ---------- overview ----------
  async function overviewPage() {
    const o = await api('GET', '/admin/api/overview');
    const wait = o.queue.oldest_queued_s == null ? '—' : o.queue.oldest_queued_s < 120 ? o.queue.oldest_queued_s + ' s' : Math.round(o.queue.oldest_queued_s / 60) + ' min';
    render(pageHead({ eyebrow: 'Admin', title: 'Overview', sub: 'Everything you open or change here is recorded in the audit log.' }),
      h('div', { class: 'stats', id: 'admin-stats' }, stat('Users', o.users.total), stat('New this week', o.users.new7d), stat('Organisations', o.orgs.total),
        stat('Runs today', o.runs.last_day), stat('Runs this week', o.runs.last_week), stat('Failed today', o.runs.failed_day)),
      h('div', { class: 'stats' }, stat('Queued now', o.queue.queued), stat('Running now', o.queue.running), stat('Longest wait', wait),
        stat('Suspended users', o.users.suspended), stat('Suspended orgs', o.orgs.suspended)),
      panel('Latest feedback', 'message-square', null, o.feedback.length ? h('ul', { class: 'plain-list' }, o.feedback.map(f => h('li', {}, h('strong', {}, f.email), ' · ', when(f.at), f.rating ? ' · ' + f.rating + '/5' : '', h('p', { class: 'pre' }, f.message)))) : none('No feedback yet.')),
      await inviteCodesPanel());
  }
  /** SCOPE-13: make, share and turn off invite codes. */
  async function inviteCodesPanel() {
    const box = h('div', { id: 'invite-codes', class: 'stack' });
    const out = h('div', {});
    const shareLink = code => location.origin + '/signup?invite=' + encodeURIComponent(code);
    async function load() {
      const d = await api('GET', '/admin/api/invite-codes');
      const mode = d.inviteOnly ? msg('Sign-up is invite-only: people need one of the codes below.', 'ok')
        : msg('Sign-up is open to everyone. Creating a code makes sign-up invite-only.', 'warn');
      const toggle = c => c.source !== 'admin' ? h('span', { class: 'muted' }, 'server settings') : h('button', { type: 'button', class: 'sm ' + (c.active ? 'danger' : 'secondary'), onclick: async e => {
        const btn = e.currentTarget;   // gone after the await below
        if (c.active && !(await confirmBox('Turn off ' + c.code + '?', 'Nobody can sign up with it any more. Accounts already made keep working.', 'Turn off', true))) return;
        try { await busy(btn, () => api('POST', '/admin/api/invite-codes/' + encodeURIComponent(c.code) + (c.active ? '/disable' : '/enable'), {})); toast(c.code + (c.active ? ' turned off' : ' turned on')); await load(); }
        catch (err) { toast(err.message, 'error'); } } }, c.active ? 'Turn off' : 'Turn on');
      const table = d.codes.length ? tw(h('table', {}, h('tr', {}, h('th', {}, 'Code'), h('th', {}, 'For'), h('th', {}, 'Accounts'), h('th', {}, 'Last used'), h('th', {}, 'State'), h('th', {}, '')),
        d.codes.map(c => h('tr', { 'data-code': c.code }, h('td', {}, h('code', {}, c.code)), h('td', {}, c.note || '—'), h('td', { class: 'num' }, c.accounts + (c.maxUses ? ' / ' + c.maxUses : '')),
          h('td', {}, when(c.last_used)), h('td', {}, c.active ? h('span', { class: 'tag ok' }, 'On') : h('span', { class: 'tag bad' }, 'Off')),
          h('td', { class: 'num' }, c.active ? copyBtn(shareLink(c.code)) : null, ' ', toggle(c)))))) : h('p', { class: 'muted' }, 'No codes yet.');
      fill(box, mode, table);
    }
    const create = form([['note', 'Who is it for', 'text', { maxlength: 200, required: true, placeholder: 'e.g. Rahul, QA group' }],
      ['maxUses', 'Account limit (empty = no limit)', 'number', { min: 1, max: 100000, step: 1 }],
      ['code', 'Custom code (empty = random)', 'text', { maxlength: 64, pattern: '[A-Za-z0-9-]{6,64}', placeholder: 'e.g. RAHUL-2026' }]], 'Create code', async d => {
      const r = await api('POST', '/admin/api/invite-codes', d);
      const url = shareLink(r.code);
      fill(out, h('div', { class: 'suggest', id: 'new-invite' }, h('strong', { class: 'row' }, icon('circle-check'), 'Code ', h('code', {}, r.code), ' is ready. Send this link:'),
        h('p', {}, h('code', {}, url)), h('div', { class: 'row' }, copyBtn(url))));
      await load();
    }, { icon: 'ticket', grid: true });
    await load();
    return panel('Invite codes', 'ticket', null, h('p', { class: 'muted' }, 'Give someone a code to join the beta. Every change goes in the audit log.'), create, out, box);
  }


  // ---------- users ----------
  async function usersPage() {
    const f = { q: qs('q'), status: qs('status') || 'all', sort: qs('sort') || 'joined', page: Number(qs('page')) || 1 };
    const d = await api('GET', '/admin/api/users?' + new URLSearchParams({ q: f.q, status: f.status, sort: f.sort, page: String(f.page) }));
    const to = patch => '/admin/users?' + new URLSearchParams(Object.assign({}, f, { page: 1 }, patch));
    const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
    const select = (name, label, opts) => h('label', {}, label, h('select', { name }, opts.map(([v, t]) => h('option', { value: v, selected: f[name] === v || null }, t))));
    const filters = h('form', { id: 'user-filters', class: 'fields', onsubmit: e => { e.preventDefault(); const fd = Object.fromEntries(new FormData(e.currentTarget)); go(to(fd)); } },
      h('label', { class: 'wide' }, 'Search email or id', h('input', { name: 'q', type: 'search', value: f.q, autocomplete: 'off' })),
      select('status', 'Show', [['all', 'Everyone'], ['confirmed', 'Email confirmed'], ['unconfirmed', 'Not confirmed'], ['suspended', 'Suspended']]),
      select('sort', 'Sort by', [['joined', 'Newest'], ['last_seen', 'Last seen'], ['email', 'Email']]),
      h('div', { class: 'row' }, h('button', { type: 'submit' }, icon('search'), 'Show')));
    render(pageHead({ eyebrow: 'Admin', title: 'Users', sub: d.total + ' account' + (d.total === 1 ? '' : 's') + ' match.',
        actions: h('a', { href: '/admin/api/users.csv', class: 'button secondary', id: 'users-csv', download: '' }, icon('download'), 'Download all as CSV') }),
      panel('Filter', 'filter', null, filters),
      panel('Accounts', 'users', h('span', { class: 'count muted' }, 'Page ' + d.page + ' of ' + pages),
        d.users.length ? tw(h('table', { id: 'admin-users' }, h('tr', {}, h('th', {}, 'Email'), h('th', {}, 'Joined'), h('th', {}, 'Last seen'), h('th', {}, 'Orgs'), h('th', {}, 'Plans'), h('th', {}, 'State')),
          d.users.map(u => h('tr', {}, h('td', {}, link('/admin/users/' + id(u.id), u.email)), h('td', {}, when(u.created_at)), h('td', {}, ago(u.last_seen)), h('td', { class: 'num' }, String(u.orgs)),
            h('td', {}, (u.plans || []).join(', ') || '—'), h('td', {}, userState(u)))))) : none('Nobody matches.'),
        h('div', { class: 'row' }, d.page > 1 ? link(to({ page: d.page - 1 }), 'Previous page', 'button secondary sm') : null, d.page < pages ? link(to({ page: d.page + 1 }), 'Next page', 'button secondary sm') : null)));
  }

  async function userPage(userId) {
    const d = await api('GET', '/admin/api/users/' + id(userId));
    const u = d.user, base = '/admin/api/users/' + id(userId), again = () => route('quiet');
    const state = u.suspended_at ? msg('Suspended ' + when(u.suspended_at) + ' by ' + (u.suspended_by || '—') + ': ' + (u.suspended_reason || ''), 'error') : null;
    const roleForm = o => actionForm('Change role', '/admin/api/orgs/' + id(o.id) + '/members/' + id(u.id) + '/role', again,
      { fields: [['role', 'Role', 'text', { list: 'roles', value: o.role === 'owner' ? 'member' : 'owner', pattern: 'owner|member', required: true }]], icon: 'user-cog' });
    render(pageHead({ eyebrow: 'Admin · user', title: u.email, back: link('/admin/users', [icon('arrow-left', 'sm'), 'Users'], 'back') }), state,
      h('datalist', { id: 'roles' }, h('option', { value: 'owner' }), h('option', { value: 'member' })),
      h('div', { class: 'grid-2' },
        panel('Details', 'user-round', null, h('dl', { class: 'facts', id: 'admin-user-facts' }, h('dt', {}, 'Email'), h('dd', {}, u.email), h('dt', {}, 'Joined'), h('dd', {}, when(u.created_at)),
          h('dt', {}, 'Email confirmed'), h('dd', { id: 'admin-user-confirmed' }, u.email_verified_at ? when(u.email_verified_at) : 'No'),
          h('dt', {}, 'Active sessions'), h('dd', { id: 'admin-user-sessions' }, String(d.sessions.active)), h('dt', {}, 'Last seen'), h('dd', {}, when(d.sessions.last_seen)),
          h('dt', {}, 'Invite code'), h('dd', {}, d.betaCode ? d.betaCode.code : '—'), h('dt', {}, 'User id'), h('dd', {}, h('code', {}, u.id)))),
        panel('Account controls', 'shield-alert', null, h('div', { class: 'stack' },
          h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Log out everywhere'), actionForm('Log out everywhere', base + '/logout', again, { icon: 'log-out' })),
          h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Email a password-reset link'), h('p', { class: 'muted' }, 'They get the normal 1-hour link. You never see or set their password.'),
            actionForm('Send reset link', base + '/password-reset', again, { icon: 'mail', after: r => 'Sent to ' + r.sentTo + '.' })),
          u.email_verified_at ? null : h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Mark email as confirmed'), actionForm('Confirm email', base + '/confirm-email', again)),
          h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), u.suspended_at ? 'Unsuspend' : 'Suspend'),
            h('p', { class: 'muted' }, 'Suspending logs them out everywhere and stops them logging in. Their organisations keep working for other members.'),
            u.suspended_at ? actionForm('Unsuspend user', base + '/unsuspend', again) : actionForm('Suspend user', base + '/suspend', again, { danger: true })),
          h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Delete account'),
            h('p', { class: 'muted' }, 'Deletes the account for good. Organisations where they are the only member are deleted with it.'),
            actionForm('Delete account', base + '/delete', null, { danger: true, warning: 'This can\'t be undone.', fields: [['confirm', 'Type their email to confirm', 'email', { required: true, autocomplete: 'off' }]],
              after: r => { toast('Deleted ' + r.deleted); go('/admin/users'); } }))))),
      panel('Organisations', 'building-2', null, d.orgs.length ? tw(h('table', { id: 'admin-user-orgs' }, h('tr', {}, h('th', {}, 'Organisation'), h('th', {}, 'Role'), h('th', {}, 'Plan'), h('th', {}, 'State'), h('th', {}, 'Change role')),
        d.orgs.map(o => h('tr', { 'data-org': o.name }, h('td', {}, link('/admin/orgs/' + id(o.id), o.name)), h('td', {}, o.role), h('td', {}, o.plan), h('td', {}, o.suspended_at ? tag('Suspended', 'bad') : 'Active'),
          h('td', {}, h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Change'), roleForm(o))))))) : none()),
      panel('Runs they started', 'activity', null, d.runs.length ? tw(h('table', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Organisation'), h('th', {}, 'Site'), h('th', {}, 'Status')),
        d.runs.map(r => h('tr', {}, h('td', {}, link('/admin/runs/' + id(r.id), when(r.created_at))), h('td', {}, r.org_name), h('td', { class: 'mono' }, r.target_url), h('td', {}, statusChip(r.status)))))) : none()),
      panel('Their feedback', 'message-square', null, d.feedback.length ? h('ul', { class: 'plain-list' }, d.feedback.map(f => h('li', {}, when(f.at), f.rating ? ' · ' + f.rating + '/5' : '', h('p', { class: 'pre' }, f.message)))) : none()));
  }

  // ---------- organisations ----------
  async function orgsPage() {
    const q = qs('q');
    const d = await api('GET', '/admin/api/orgs?q=' + encodeURIComponent(q));
    render(pageHead({ eyebrow: 'Admin', title: 'Organisations', sub: q ? 'Matching "' + q + '"' : 'The 50 newest. Search by name or id.' }),
      panel('Search', 'search', null, h('form', { id: 'org-search', class: 'row', onsubmit: e => { e.preventDefault(); go('/admin/orgs?q=' + encodeURIComponent(new FormData(e.currentTarget).get('q'))); } },
        h('label', { class: 'wide' }, 'Organisation name or id', h('input', { name: 'q', type: 'search', value: q, autocomplete: 'off' })), h('button', { type: 'submit' }, icon('search'), 'Search'))),
      panel('Organisations', 'building-2', h('span', { class: 'count muted' }, String(d.orgs.length)), d.orgs.length ? tw(h('table', { id: 'admin-orgs' },
        h('tr', {}, h('th', {}, 'Organisation'), h('th', {}, 'Plan'), h('th', {}, 'Members'), h('th', {}, 'Runs (30 days)'), h('th', {}, 'Created'), h('th', {}, 'State')),
        d.orgs.map(x => h('tr', {}, h('td', {}, link('/admin/orgs/' + id(x.id), x.name)), h('td', {}, x.plan), h('td', { class: 'num' }, String(x.members)), h('td', { class: 'num' }, String(x.runs30d)),
          h('td', {}, when(x.created_at)), h('td', {}, x.suspended_at ? tag('Suspended', 'bad') : 'Active'))))) : none('Nothing found.')));
  }

  async function orgPage(orgId) {
    const d = await api('GET', '/admin/api/orgs/' + id(orgId));
    const o = d.org, base = '/admin/api/orgs/' + id(orgId), again = () => route('quiet');
    const state = o.suspended_at ? msg('Suspended ' + when(o.suspended_at) + ' by ' + (o.suspended_by || '—') + ': ' + (o.suspended_reason || ''), 'error') : null;
    const planForm = actionForm('Change plan', base + '/plan', again, { icon: 'gauge' });
    planForm.insertBefore(h('label', {}, 'New plan', h('select', { name: 'plan' }, d.plan.plans.map(p => h('option', { value: p.name, selected: p.name === d.plan.plan || null }, p.name)))), planForm.firstChild);
    const roleCell = m => h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Change'),
      actionForm('Change role', base + '/members/' + id(m.id) + '/role', again, { fields: [['role', 'Role', 'text', { list: 'roles', value: m.role === 'owner' ? 'member' : 'owner', pattern: 'owner|member', required: true }]], icon: 'user-cog' }));
    render(pageHead({ eyebrow: 'Admin · organisation', title: o.name, back: link('/admin/orgs', [icon('arrow-left', 'sm'), 'Organisations'], 'back') }), state,
      h('datalist', { id: 'roles' }, h('option', { value: 'owner' }), h('option', { value: 'member' })),
      h('div', { class: 'stats' }, stat('Plan', d.plan.plan, 'admin-org-plan'), stat('Runs · ' + d.plan.usage.month, d.plan.usage.runs), stat('Projects', d.projects.length), stat('Members', d.members.length)),
      h('div', { class: 'grid-2' },
        panel('Plan', 'gauge', null, planForm),
        panel('Suspend or delete', 'shield-alert', null, h('div', { class: 'stack' },
          h('p', { class: 'muted' }, 'Suspending blocks its dashboard and API keys, cancels waiting runs and stops new ones (schedules, CI and GitHub included).'),
          o.suspended_at ? actionForm('Unsuspend organisation', base + '/unsuspend', again) : actionForm('Suspend organisation', base + '/suspend', again, { danger: true }),
          h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Delete organisation'),
            h('p', { class: 'muted' }, 'Deletes it with its projects, runs, keys and domains. Its members keep their accounts.'),
            actionForm('Delete organisation', base + '/delete', null, { danger: true, warning: 'This can\'t be undone.', fields: [['confirm', 'Type the organisation name to confirm', 'text', { required: true, autocomplete: 'off' }]],
              after: r => { toast('Deleted ' + r.deleted); go('/admin/orgs'); } }))))),
      panel('Members', 'users', null, tw(h('table', { id: 'admin-org-members' }, h('tr', {}, h('th', {}, 'Email'), h('th', {}, 'Role'), h('th', {}, 'Joined'), h('th', {}, 'Change role')),
        d.members.map(m => h('tr', { 'data-email': m.email }, h('td', {}, link('/admin/users/' + id(m.id), m.email), m.suspended_at ? ' (suspended)' : ''), h('td', {}, m.role), h('td', {}, when(m.joined)), h('td', {}, roleCell(m))))))),
      panel('Projects', 'folder-kanban', null, d.projects.length ? tw(h('table', { id: 'admin-org-projects' }, h('tr', {}, h('th', {}, 'Project'), h('th', {}, 'Site'), h('th', {}, 'Created'), h('th', {}, 'Last run')),
        d.projects.map(p => h('tr', {}, h('td', {}, p.name), h('td', { class: 'mono' }, p.url || '—'), h('td', {}, when(p.created_at)), h('td', {}, ago(p.last_run)))))) : none('No projects.')),
      panel('Recent runs', 'activity', link('/admin/runs?org=' + id(orgId), 'All runs'), d.runs.length ? tw(h('table', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Site'), h('th', {}, 'Status')),
        d.runs.map(r => h('tr', {}, h('td', {}, link('/admin/runs/' + id(r.id), when(r.created_at))), h('td', { class: 'mono' }, r.target_url), h('td', {}, statusChip(r.status)))))) : none()),
      d.plan.history && d.plan.history.length ? panel('Plan changes', 'clock', null, tw(h('table', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'From'), h('th', {}, 'To'), h('th', {}, 'Reason')),
        d.plan.history.map(x => h('tr', {}, h('td', {}, when(x.at)), h('td', {}, x.from_plan), h('td', {}, x.to_plan), h('td', {}, x.reason)))))) : null);
  }

  // ---------- all runs ----------
  async function runsPage() {
    const f = { q: qs('q'), status: qs('status'), kind: qs('kind'), org: qs('org') };
    const params = new URLSearchParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v)));
    let d = await api('GET', '/admin/api/runs?' + params);
    const body = h('tbody', {});
    const add = rows => body.append(...rows.map(r => h('tr', {}, h('td', {}, link('/admin/runs/' + id(r.id), when(r.created_at))), h('td', {}, link('/admin/orgs/' + id(r.org_id), r.org_name)),
      h('td', {}, r.started_by || (r.project_name ? 'schedule / CI' : '—')), h('td', {}, r.kind), h('td', { class: 'mono' }, r.target_url), h('td', {}, statusChip(r.status)), h('td', { class: 'num' }, String(r.issues)))));
    add(d.runs);
    const more = h('button', { type: 'button', class: 'secondary', id: 'runs-more', hidden: !d.next || null, onclick: async e => {
      await busy(e.currentTarget, async () => { d = await api('GET', '/admin/api/runs?' + params + '&before=' + id(d.next)); add(d.runs); if (!d.next) e.currentTarget.hidden = true; }); } }, 'Show older runs');
    const select = (name, label, opts) => h('label', {}, label, h('select', { name }, opts.map(([v, t]) => h('option', { value: v, selected: f[name] === v || null }, t))));
    render(pageHead({ eyebrow: 'Admin', title: 'All runs', sub: 'Every test run in every organisation, newest first.' }),
      panel('Filter', 'filter', null, h('form', { id: 'run-filters', class: 'fields', onsubmit: e => { e.preventDefault(); const fd = Object.fromEntries([...new FormData(e.currentTarget)].filter(([, v]) => v)); if (f.org) fd.org = f.org; go('/admin/runs?' + new URLSearchParams(fd)); } },
        h('label', { class: 'wide' }, 'Organisation or site address', h('input', { name: 'q', type: 'search', value: f.q, autocomplete: 'off' })),
        select('status', 'Status', [['', 'Any'], ['queued', 'Queued'], ['running', 'Running'], ['passed', 'Passed'], ['failed', 'Failed'], ['error', 'Error'], ['cancelled', 'Cancelled']]),
        select('kind', 'Type', [['', 'Any'], ['web', 'Website'], ['api', 'API']]),
        h('div', { class: 'row' }, h('button', { type: 'submit' }, icon('search'), 'Show')))),
      f.org ? msg('Showing one organisation only. ', 'info') : null,
      panel('Runs', 'activity', null, d.runs.length ? tw(h('table', { id: 'admin-runs' }, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Organisation'), h('th', {}, 'Started by'), h('th', {}, 'Type'), h('th', {}, 'Site'), h('th', {}, 'Status'), h('th', {}, 'Issues'))), body)) : none('No runs match.'), more));
  }

  async function runPage(runId) {
    const d = await api('GET', '/admin/api/runs/' + id(runId));
    const r = d.run;
    render(pageHead({ eyebrow: 'Admin · run', title: r.target_url, back: link('/admin/runs', [icon('arrow-left', 'sm'), 'All runs'], 'back') }),
      r.error ? msg(r.error, 'error') : null,
      h('div', { class: 'grid-2' },
        panel('Run', 'activity', null, h('dl', { class: 'facts', id: 'admin-run-facts' },
          h('dt', {}, 'Status'), h('dd', {}, statusChip(r.status), r.verdict ? ' ' + r.verdict : ''),
          h('dt', {}, 'Organisation'), h('dd', {}, link('/admin/orgs/' + id(r.org_id), r.org_name)),
          h('dt', {}, 'Started by'), h('dd', {}, r.started_by || (r.via_api_key ? 'API key' : '—')),
          h('dt', {}, 'Project'), h('dd', {}, r.project_name || '—'), h('dt', {}, 'Type'), h('dd', {}, r.kind),
          h('dt', {}, 'Created'), h('dd', {}, when(r.created_at)), h('dt', {}, 'Started'), h('dd', {}, when(r.started_at)), h('dt', {}, 'Finished'), h('dd', {}, when(r.finished_at)),
          h('dt', {}, 'Run id'), h('dd', {}, h('code', {}, r.id)))),
        panel('Summary', 'list-checks', null, r.summary ? h('pre', { class: 'pre code-block' }, JSON.stringify(r.summary, null, 2).slice(0, 20000)) : none('No summary yet.'))),
      panel('Issues', 'circle-alert', h('span', { class: 'count muted' }, String(d.findings.length)), d.findings.length ? tw(h('table', { id: 'admin-run-findings' }, h('tr', {}, h('th', {}, 'Severity'), h('th', {}, 'Type'), h('th', {}, 'Message'), h('th', {}, 'Page')),
        d.findings.map(x => h('tr', {}, h('td', {}, sevChip(x.severity)), h('td', {}, x.type), h('td', {}, x.message), h('td', { class: 'mono' }, x.url || '—'))))) : none('No issues.')));
  }

  // ---------- admins ----------
  async function adminsPage() {
    const d = await api('GET', '/admin/api/admins');
    const out = h('div', { id: 'admin-created' });
    const again = () => route('quiet');
    const rowActions = a => a.id === undefined ? null : h('details', { class: 'more' }, h('summary', {}, icon('chevron-right', 'sm'), 'Manage'), h('div', { class: 'stack' },
      a.email === me.email ? h('p', { class: 'muted' }, 'This is you. Use "My password" to change your password.') : [
        a.disabled_at ? actionForm('Turn on', '/admin/api/admins/' + id(a.id) + '/enable', again)
          : actionForm('Turn off', '/admin/api/admins/' + id(a.id) + '/disable', again, { danger: true, warning: a.email + ' will be logged out and can\'t log in.' }),
        actionForm('Reset password and authenticator', '/admin/api/admins/' + id(a.id) + '/reset', null, { danger: true, warning: a.email + ' will be logged out and get a new one-time password and authenticator key.',
          after: c => { fill(out, credentialsBox(c)); out.scrollIntoView({ block: 'center' }); } })]));
    render(pageHead({ eyebrow: 'Admin', title: 'Admins', sub: 'Admin accounts are separate from customer accounts. All admins can do everything.' }),
      panel('Add an admin', 'user-plus', null, actionForm('Add admin', '/admin/api/admins', null, { fields: [['email', 'Their email', 'email', { required: true, autocomplete: 'off' }]], icon: 'user-plus',
        after: async c => { fill(out, credentialsBox(c)); const l = await api('GET', '/admin/api/admins'); fill(list, table(l.admins)); } }), out),
      panel('Admins', 'shield', null, (list = h('div', {}, table(d.admins)))));
    function table(rows) {
      return tw(h('table', { id: 'admin-admins' }, h('tr', {}, h('th', {}, 'Email'), h('th', {}, 'Added'), h('th', {}, 'By'), h('th', {}, 'Last login'), h('th', {}, 'State'), h('th', {}, '')),
        rows.map(a => h('tr', { 'data-email': a.email }, h('td', {}, a.email), h('td', {}, when(a.created_at)), h('td', {}, a.created_by), h('td', {}, when(a.last_login_at)),
          h('td', {}, a.disabled_at ? tag('Off', 'bad') : a.must_change_password ? tag('Not set up yet', 'warn') : tag('Active', 'ok')), h('td', {}, rowActions(a))))));
    }
  }
  let list;

  // ---------- audit ----------
  async function auditPage() {
    const d = await api('GET', '/admin/api/audit');
    const target = e => e.target_kind === 'user' ? link('/admin/users/' + id(e.target_id), 'user') : e.target_kind === 'org' ? link('/admin/orgs/' + id(e.target_id), 'organisation')
      : e.target_kind === 'run' ? link('/admin/runs/' + id(e.target_id), 'run') : e.target_kind === 'admin' ? 'admin' : '—';
    const detail = e => [e.detail.email ? e.detail.email : '', e.detail.name ? e.detail.name : '', e.detail.q !== undefined && e.detail.q !== '' ? 'search: "' + e.detail.q + '"' : '', e.detail.reason ? 'reason: ' + e.detail.reason : '',
      e.detail.to ? 'plan → ' + e.detail.to : '', e.detail.role ? 'role → ' + e.detail.role : '', e.detail.code ? 'code: ' + e.detail.code : '', e.detail.ip ? 'from ' + e.detail.ip : ''].filter(Boolean).join(' · ');
    render(pageHead({ eyebrow: 'Admin', title: 'Audit log', sub: 'Every admin login, view, search and change, newest first (last 100).' }),
      panel('Entries', 'scroll-text', null, d.entries.length ? tw(h('table', { id: 'admin-audit' }, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Admin'), h('th', {}, 'Action'), h('th', {}, 'Target'), h('th', {}, 'Detail')),
        d.entries.map(e => h('tr', {}, h('td', {}, when(e.at)), h('td', {}, e.admin_email), h('td', {}, e.action.replace(/_/g, ' ')), h('td', {}, target(e)), h('td', {}, detail(e)))))) : none('Nothing yet.')));
  }

  // ---------- router ----------
  async function route(navigated) {
    const p = location.pathname;
    const isLogin = p === '/admin/login';
    document.body.classList.toggle('is-auth', isLogin);
    nav();
    if (!isLogin && navigated !== 'quiet') skeleton();
    try {
      if (isLogin) { fill($side); return loginPage(); }
      if (!me) { location.replace('/admin/login?next=' + encodeURIComponent(p)); return; }
      sidebar();
      if (me.mustChangePassword || p === '/admin/password') return await passwordPage();
      let m;
      if (p === '/admin') return await overviewPage();
      if (p === '/admin/users') return await usersPage();
      if ((m = p.match(/^\/admin\/users\/([0-9a-f-]{36})$/))) return await userPage(m[1]);
      if (p === '/admin/orgs') return await orgsPage();
      if ((m = p.match(/^\/admin\/orgs\/([0-9a-f-]{36})$/))) return await orgPage(m[1]);
      if (p === '/admin/runs') return await runsPage();
      if ((m = p.match(/^\/admin\/runs\/([0-9a-f-]{36})$/))) return await runPage(m[1]);
      if (p === '/admin/admins') return await adminsPage();
      if (p === '/admin/audit') return await auditPage();
      render(pageHead({ title: 'Page not found' }), msg('Page not found.', 'error'));
    } catch (e) {
      if (e.status === 401 || e.status === 404 && !(await api('GET', '/admin/api/me').then(() => true, () => false))) { me = null; location.replace('/admin/login?next=' + encodeURIComponent(p)); return; }
      if (e.status === 403 && /one-time password/.test(e.message)) { me.mustChangePassword = true; return route('quiet'); }
      render(pageHead({ title: e.status === 404 ? 'Not found' : 'Something went wrong' }), msg(e.status === 404 ? 'Not found.' : e.message, 'error'), h('p', {}, link('/admin', 'Back to the overview')));
    } finally {
      if (navigated === true) { $app.focus({ preventScroll: true }); scrollTo(0, 0); }
    }
  }
  (async () => { try { me = await api('GET', '/admin/api/me'); } catch { me = null; } route(); })();
})();
