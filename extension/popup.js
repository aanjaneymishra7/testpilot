// TestPilot extension: starts a run for the current tab with the org's API key (Phase 15; BUILT WITHOUT TESTS on request).
const $ = id => document.getElementById(id);
const out = (text, cls) => { const p = document.createElement('p'); p.textContent = text; if (cls) p.className = cls; $('out').replaceChildren(p); return p; };
let tabUrl = '';
chrome.tabs.query({ active: true, currentWindow: true }, async ([tab]) => {
  tabUrl = tab && /^https?:/.test(tab.url || '') ? tab.url : ''; $('page').textContent = tabUrl || '(this page can’t be tested)';
  const s = await chrome.storage.local.get(['base', 'key']); $('base').value = s.base || ''; $('key').value = s.key || '';
  if (!s.base || !s.key) { $('settings').style.display = 'block'; $('main').style.display = 'none'; }
});
$('gear').onclick = () => { $('settings').style.display = 'block'; $('main').style.display = 'none'; };
$('save').onclick = async () => {
  let base; try { const u = new URL($('base').value.trim()); if (u.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) throw 0; base = u.origin; } catch { out('Enter the https address of your TestPilot.', 'err'); return; }
  const key = $('key').value.trim(); if (!/^tp_[a-z]+_[A-Za-z0-9_-]{10,}$/.test(key)) { out('That does not look like a TestPilot API key.', 'err'); return; }
  // ask permission for THIS TestPilot address only
  if (!(await chrome.permissions.request({ origins: [base + '/*'] }))) { out('Permission to contact TestPilot was not given.', 'err'); return; }
  await chrome.storage.local.set({ base, key }); $('settings').style.display = 'none'; $('main').style.display = 'block'; out('Saved.');
};
$('go').onclick = async () => {
  if (!tabUrl) return; const { base, key } = await chrome.storage.local.get(['base', 'key']); if (!base || !key) return;
  $('go').disabled = true; out('Starting…');
  try {
    const r = await fetch(base + '/v1/runs', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ url: tabUrl, maxPages: $('whole').checked ? 10 : 1 }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { out(j.message || ('TestPilot said HTTP ' + r.status), 'err'); $('go').disabled = false; return; }
    const id = String(j.id || ''); if (!/^[0-9a-f-]{36}$/.test(id)) { out('Unexpected answer from TestPilot.', 'err'); return; }
    const p = out('Running… '); const t0 = Date.now();
    const poll = async () => {
      const s = await fetch(base + '/v1/runs/' + id, { headers: { authorization: 'Bearer ' + key } }).then(x => x.json()).catch(() => null);
      if (!s) { p.textContent = 'Lost contact with TestPilot.'; return; }
      if (s.status === 'queued' || s.status === 'running') { p.textContent = (s.status === 'queued' ? 'Waiting… ' : 'Running… ') + Math.round((Date.now() - t0) / 1000) + ' s'; if (Date.now() - t0 < 15 * 60_000) setTimeout(poll, 3000); return; }
      const f = Array.isArray(s.findings) ? s.findings : []; const serious = f.filter(x => x.severity === 'critical' || x.severity === 'major').length;
      p.textContent = (s.status === 'passed' ? '✔ Passed' : s.status === 'failed' ? '✘ Failed' : '! ' + s.status) + ` · ${f.length} finding(s), ${serious} serious`;
      if (s.org_id) { const a = document.createElement('a'); a.href = base + '/app/orgs/' + encodeURIComponent(s.org_id) + '/runs/' + encodeURIComponent(id); a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open in TestPilot'; $('out').append(a); }
      $('go').disabled = false;
    };
    setTimeout(poll, 2000);
  } catch (e) { out('Could not reach TestPilot: ' + (e && e.message || e), 'err'); $('go').disabled = false; }
};
