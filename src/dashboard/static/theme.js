// Runs before first paint (not deferred) so the saved/system theme applies without a flash. No inline script needed.
'use strict';
(function () {
  var t = null;
  try { t = localStorage.getItem('tp-theme'); } catch (e) { /* storage blocked: follow the system */ }
  if (t !== 'light' && t !== 'dark') t = (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
})();
