// The admin console's pages only (setup.html and admin.html). admin.js inlines this after shared.jsx.

/* ── Session ────────────────────────────────────────────────────────────── */
// The link printed in the terminal carries a one-time code (?k=). The page drops it from the address bar,
// trades it for a session token at /api/session, and sends the token in an Authorization header. The token
// is kept in localStorage, which belongs to this origin (host and port) alone, so other tabs of the console
// share it. A cookie would be sent to every program on 127.0.0.1, whatever its port.
const SESSION_KEY = 'aidp-session';
let sessionToken = (() => { try { return localStorage.getItem(SESSION_KEY); } catch { return null; } })();
let sessionError = null;   // why the code in the link was refused, shown on the locked screen
window.apiHeaders = () => (sessionToken ? { authorization: `Bearer ${sessionToken}` } : {});

// Resolves once the page is ready to call the API. Render the app after it.
const sessionReady = (async () => {
  const q = new URLSearchParams(window.location.search);
  const code = q.get('k');
  if (code == null) return;
  q.delete('k');
  window.history.replaceState(null, '', window.location.pathname + (q.toString() ? `?${q}` : '') + window.location.hash);
  try {
    const r = await fetch('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.session) {
      sessionToken = data.session;
      try { localStorage.setItem(SESSION_KEY, sessionToken); } catch {}
    } else sessionError = data.error || null;
  } catch {
    sessionError = 'Could not reach the admin console. Check that the terminal that started it is still open.';
  }
})();

// The shared api() only reads (the developer portal never writes), so the console's writes go through here.
// Always resolves to the server's JSON with ok set; a failure carries a plain sentence in error.
const post = async (path, body) => {
  let r;
  try {
    r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...window.apiHeaders() }, body: JSON.stringify(body || {}) });
  } catch {
    return { ok: false, error: 'Could not reach the admin console. Check that the terminal that started it is still open.' };
  }
  if (r.status === 401) { window.dispatchEvent(new Event('signed-out')); return { ok: false, error: 'This browser is no longer signed in to the admin console.' }; }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return { ...data, ok: false, error: data.error || `The admin console could not do this (HTTP ${r.status}).` };
  return { ok: true, ...data };
};

/* Shown when this browser has no valid session. */
const NoAccess = () => (
  <Centered><Result status="403" title="Open the link from your terminal"
    subTitle={<span style={{ display: 'inline-block', maxWidth: 480, lineHeight: 1.6 }}>
      {sessionError && <span style={{ display: 'block', marginBottom: 10 }}>{sessionError}</span>}
      The admin console opens from the link it prints in the terminal where you started it. The link starts
      with http://127.0.0.1 and works once. To get a new link, press Enter in that terminal. If the console
      stopped, start it again and open the link it prints.</span>} /></Centered>
);
