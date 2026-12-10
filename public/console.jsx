// The admin console's pages only (setup.html and admin.html). admin.js inlines this after shared.jsx.

/* ── Session ────────────────────────────────────────────────────────────── */
// The link printed in the terminal carries a one-time code (?k=). The page drops it from the address bar,
// trades it for a session token at /api/session, and sends the token in an Authorization header. The token
// is kept in localStorage, which belongs to this origin (host and port) alone, so other tabs of the console
// share it. A cookie would be sent to every program on 127.0.0.1, whatever its port.
const SESSION_KEY = 'aiup-session';
let sessionToken = (() => { try { return localStorage.getItem(SESSION_KEY); } catch { return null; } })();
let sessionError = null;   // why the code in the link was refused, shown on the locked screen
window.apiHeaders = () => (sessionToken ? { authorization: `Bearer ${sessionToken}` } : {});

// Behind a site that hosts the console, the site signs people in and the console needs no link: whoami says so,
// and whether this person is an editor or a viewer, who changes nothing.
window.consoleWho = { mode: 'local', role: 'editor' };
const VIEW_ONLY = 'You can look around this admin console, but only its editors can change anything.';

// Resolves once the page is ready to call the API. Render the app after it.
const sessionReady = (async () => {
  try {
    const w = await (await fetch('api/whoami')).json();
    if (w?.mode === 'proxy') { window.consoleWho = { mode: 'proxy', role: w.role === 'editor' ? 'editor' : 'viewer', user: w.user || null }; return; }
  } catch { /* an older console, or not reachable: the link decides, as before */ }
  const q = new URLSearchParams(window.location.search);
  const code = q.get('k');
  if (code == null) return;
  q.delete('k');
  window.history.replaceState(null, '', window.location.pathname + (q.toString() ? `?${q}` : '') + window.location.hash);
  try {
    const r = await fetch('api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.session) {
      sessionToken = data.session;
      try { localStorage.setItem(SESSION_KEY, sessionToken); } catch {}
    } else sessionError = data.error || null;
  } catch {
    sessionError = 'Could not reach the admin console. Check that its terminal is still open.';
  }
})();

// The shared api() only reads (the user portal never writes), so the console's writes go through here.
// Always resolves to the server's JSON with ok set; a failure carries a plain sentence in error.
const post = async (path, body) => {
  if (window.consoleWho.role === 'viewer') return { ok: false, error: VIEW_ONLY, code: 'READ_ONLY' };
  let r;
  try {
    r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...window.apiHeaders() }, body: JSON.stringify(body || {}) });
  } catch {
    return { ok: false, error: 'Could not reach the admin console. Check that its terminal is still open.' };
  }
  if (r.status === 401) { window.dispatchEvent(new Event('signed-out')); return { ok: false, error: 'This browser is no longer signed in to the admin console.' }; }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return { ...data, ok: false, error: data.error || `The admin console could not do this (HTTP ${r.status}).` };
  return { ok: true, ...data };
};

/* Shown when this browser has no valid session. */
const NoAccess = () => (
  <Doorway title="Open the link from your terminal">
    {!sessionError ? 'The admin console opens only from the link it prints.'
      : /^Could not reach/.test(sessionError) ? sessionError : 'That link was already used, or a newer one was printed. Only the newest link works.'} Press Enter in the terminal for a new one.
  </Doorway>
);

/* ── Building blocks ────────────────────────────────────────────────────── */
const DOCS_FALLBACK = 'https://paloaltonetworks.github.io/ai-user-portal/';
const docUrl = (base, path) => (base || DOCS_FALLBACK).replace(/\/?$/, '/') + path;
const hostOf = u => { try { return new URL(u).host; } catch { return u; } };

/* The console's top bar: the mark, the name and what this part of the console is ("Setup" or "Admin console"),
   then nav: [{ key, label, href }] as quiet links on the right (active marks one), and right after them.
   column: line up with the 880px task column. */
const ConsoleBar = ({ label, nav, active, right, home, column }) => {
  const viewer = window.consoleWho.role === 'viewer';
  return (
    <TopBar column={column} brand={<Brand name={PRODUCT} label={label} href={home} />}
      right={(nav || right || viewer) && <>{nav && <NavLinks items={nav} active={active} label="Console" />}{right}
        {viewer && <span title={VIEW_ONLY}><Tag tone="warning">View only</Tag></span>}</>} />
  );
};

/* Above every page for a viewer: they can look, and only editors change things. */
const ViewOnlyNotice = () => (window.consoleWho.role === 'viewer'
  ? <Alert tone="warning" className="gap-below" title="View only">{VIEW_ONLY}</Alert> : null);

/* What setup saved, one row per step with Edit. Setup's Review and the console's Settings both show it.
   edit(step) returns the props for the Edit button ({ onClick } or { href }).
   Built from the kit's card parts only, so it needs no page styles. */
const SetupSummary = ({ setup, edit }) => {
  const { values: v, steps } = setup;
  const dir = Object.entries(v.directory || {});
  const saved = on => (on ? 'Saved' : <span className="muted">Not saved</span>);
  const mono = s => s && <span className="mono">{s}</span>;
  const rows = [
    { key: 'scm', title: 'Service account', done: steps.scm,
      body: <KeyValue rows={[['Client ID', mono(v.scm?.clientId)], ['TSG ID', mono(v.scm?.tsgId)], ['Client secret', saved(v.scm?.hasSecret)]]} /> },
    { key: 'gateway', title: 'Gateway', done: steps.gateway,
      body: <KeyValue rows={[['Gateway URL', v.gateway?.url], ['Portal name', v.gateway?.portalName]]} /> },
    { key: 'sso', title: 'Sign-in', done: steps.sso,
      body: <KeyValue rows={[['User portal address', v.portal?.publicUrl],
        ['Redirect URI', setup.redirectUri ? <CopyField value={setup.redirectUri} aria-label="Redirect URI" /> : null],
        ['Issuer', v.sso?.demo ? <>{v.sso.issuer} <Tag>Demo provider</Tag></> : v.sso?.issuer], ['Client ID', mono(v.sso?.clientId)], ['Client secret', saved(v.sso?.hasSecret)],
        ['Email claim', v.sso?.emailClaim || 'email'],
        ...(v.sso?.backchannelUrl ? [['Server reaches it at', mono(v.sso.backchannelUrl)]] : [])]} /> },
    { key: 'people', title: 'People', optional: true, done: steps.people,
      body: dir.length ? <KeyValue rows={dir.map(([email, uid]) => [email, mono(uid)])} />
        : <p className="muted">No one added by hand. Developers synced from your directory are found by email.</p> },
    { key: 'keyadmin', title: 'Key admin', optional: true, done: steps.keyadmin,
      body: steps.keyadmin ? <KeyValue rows={[['Client ID', mono(v.keyAdmin?.clientId)], ['Client secret', saved(v.keyAdmin?.hasSecret)]]} />
        : <p className="muted">Not added. Keys are made in Strata Cloud Manager.</p> },
    { key: 'servicekeys', title: 'Service keys', optional: true, done: steps.servicekeys,
      body: steps.servicekeys ? <KeyValue rows={[['Metadata keys', mono(v.serviceKeys?.metadataKeys.join(', '))],
        ['Identifiers', Object.keys(v.serviceKeys?.owners || {}).length ? plural(Object.keys(v.serviceKeys.owners).length, 'identifier') : 'None. Labels name owners by email.']]} />
        : <p className="muted">Not set up. People see only their personal keys.</p> },
  ];
  return (
    <section className="card summary">
      {rows.map(r => {
        const body = r.done || r.optional ? r.body : null;
        return (
          <div key={r.key} className="card-row">
            <div className="card-head">
              <h2 className="card-title">
                {r.title}
                {!r.done && <>{' '}<Tag tone={r.optional ? 'neutral' : 'warning'}>{r.optional ? 'Optional' : 'Not done'}</Tag></>}
              </h2>
              <div className="card-actions"><Button size="sm" aria-label={`Edit ${r.title}`} {...edit(r.key)}>Edit</Button></div>
            </div>
            {body && <div className="card-body">{body}</div>}
          </div>
        );
      })}
    </section>
  );
};

/* ── What the user portal puts first while people get tokens ──────────── */
// Setup's sign-in step and Keys both show it once AI Gateway takes the sign-in provider's tokens.
const LEADS = [{ value: 'tokens', label: 'Token first' }, { value: 'both', label: 'Token and keys' }];
const JwtLead = ({ lead, onChange }) => {
  const [value, setValue] = useState(lead);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const choose = async v => {
    if (v === value || busy) return;
    const was = value;
    setValue(v); setBusy(true); setError(null);
    const r = await post('api/setup/jwt-lead', { lead: v });
    setBusy(false);
    if (r.ok) onChange?.(r.lead); else { setValue(was); setError(r.error); }
  };
  return (
    <div className="stack tight">
      <Segmented size="sm" value={value} onChange={choose} options={LEADS} aria-label="What the user portal puts first" />
      <div className="hint">{value === 'tokens' ? 'People see a token first, with API keys behind a link.' : 'People see a token next to their API keys.'}</div>
      {error && <Alert tone="danger">{error}</Alert>}
    </div>
  );
};
