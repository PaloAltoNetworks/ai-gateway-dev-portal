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
    sessionError = 'Could not reach the admin console. Check that its terminal is still open.';
  }
})();

// The shared api() only reads (the user portal never writes), so the console's writes go through here.
// Always resolves to the server's JSON with ok set; a failure carries a plain sentence in error.
const post = async (path, body) => {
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
  <Centered>
    <Flex vertical align="center" gap={20} style={{ maxWidth: 420, textAlign: 'center' }}>
      <Mark size={40} />
      <div>
        <h1 style={{ margin: 0, fontSize: 24, lineHeight: '30px', fontWeight: 600, color: C.ink, letterSpacing: '-0.02em' }}>Open the link from your terminal</h1>
        <div style={{ fontSize: 15, lineHeight: '24px', color: C.ink2, marginTop: 8 }}>
          {!sessionError ? 'The admin console opens only from the link it prints.'
            : /^Could not reach/.test(sessionError) ? sessionError : 'That link was already used.'} Press Enter in the terminal for a new one.
        </div>
      </div>
    </Flex>
  </Centered>
);

/* ── Building blocks ────────────────────────────────────────────────────── */
const DOCS_FALLBACK = 'https://paloaltonetworks.github.io/ai-gateway-dev-portal/';
const docUrl = (base, path) => (base || DOCS_FALLBACK).replace(/\/?$/, '/') + path;
const hostOf = u => { try { return new URL(u).host; } catch { return u; } };

const Code = ({ children }) => (
  <code style={{ fontFamily: C.mono, fontSize: 12.5, background: C.raised, borderRadius: 4, padding: '1px 5px',
    color: C.ink, overflowWrap: 'anywhere' }}>{children}</code>
);

const TONES = {
  success: [C.successSoft, C.success, icons.CheckCircleOutlined],
  error: [C.dangerSoft, C.danger, icons.CloseCircleOutlined],
  info: [C.accentSoft, C.accent, icons.InfoCircleOutlined],
  warning: [C.warningSoft, C.warning, icons.ExclamationCircleOutlined],
};
/* An inline result or note: green for a passed check, red with the server's sentence for a failed one. */
const Notice = ({ tone = 'info', title, children, action }) => {
  const [bg, fg, Icon] = TONES[tone];
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} style={{ background: bg, borderRadius: 10, padding: '12px 14px' }}>
      <Flex gap={10} align="flex-start">
        <Icon style={{ color: fg, fontSize: 16, marginTop: 2, flex: 'none' }} />
        <div style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: '20px', color: C.ink, overflowWrap: 'anywhere' }}>
          {title && <div style={{ fontWeight: 500 }}>{title}</div>}
          {children && <div style={{ color: title ? C.ink2 : C.ink, marginTop: title ? 2 : 0 }}>{children}</div>}
          {action && <div style={{ marginTop: 10 }}>{action}</div>}
        </div>
      </Flex>
    </div>
  );
};

const GuideLink = ({ href, children = 'Read the guide' }) => (
  <a className="aiup-link" href={href} target="_blank" rel="noopener noreferrer" style={{ whiteSpace: 'nowrap' }}>
    {children} <span aria-hidden="true">&rarr;</span>
  </a>
);

/* The console's top bar: the mark and name, then whatever the page puts beside it. */
const ConsoleHeader = ({ children, right }) => {
  const mobile = useIsMobile();
  return (
    <header style={{ height: 56, display: 'flex', alignItems: 'center', gap: mobile ? 16 : 32, padding: mobile ? '0 16px' : '0 24px',
      background: C.surface, borderBottom: `1px solid ${C.line}`, position: 'sticky', top: 0, zIndex: 10 }}>
      <Brand name={mobile ? '' : PRODUCT} />
      {children}
      {right && <div style={{ marginInlineStart: 'auto', flex: 'none' }}>{right}</div>}
    </header>
  );
};

/* Label and value pairs. */
const KV = ({ rows }) => (
  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(96px, 140px) minmax(0, 1fr)', columnGap: 16, rowGap: 8 }}>
    {rows.filter(Boolean).map(([k, v]) => (
      <React.Fragment key={k}>
        <Text style={{ color: C.muted }}>{k}</Text>
        <div style={{ minWidth: 0, overflowWrap: 'anywhere', color: C.ink }}>{v ?? <Text style={{ color: C.muted }}>Not set</Text>}</div>
      </React.Fragment>
    ))}
  </div>
);

/* What setup saved, one row per step with Edit. Setup's Review and the console's Settings both show it.
   edit(step) returns the props for the Edit button (onClick or href). workspaces names the groups' workspaces. */
const SetupSummary = ({ setup, edit, workspaces = [] }) => {
  const { values: v, steps } = setup;
  const mobile = useIsMobile();
  const wsName = id => workspaces.find(w => w.id === id)?.name || id;
  const groups = Object.entries(v.access?.workspaceGroups || {}).filter(([, l]) => l.length);
  const dir = Object.entries(v.directory || {});
  const saved = on => on ? 'Saved' : <Text style={{ color: C.muted }}>Not saved</Text>;
  const id = s => s && <span style={{ fontFamily: C.mono, fontSize: 12.5 }}>{s}</span>;
  const tags = list => <Flex gap={4} wrap="wrap">{list.map(g => <Tag key={g} bordered={false} style={{ marginInlineEnd: 0 }}>{g}</Tag>)}</Flex>;
  const rows = [
    { key: 'scm', title: 'Service account', done: steps.scm,
      body: <KV rows={[['Client ID', id(v.scm?.clientId)], ['TSG ID', id(v.scm?.tsgId)], ['Client secret', saved(v.scm?.hasSecret)]]} /> },
    { key: 'gateway', title: 'Gateway', done: steps.gateway,
      body: <KV rows={[['Gateway URL', v.gateway?.url], ['Portal name', v.gateway?.portalName]]} /> },
    { key: 'sso', title: 'Sign-in', done: steps.sso,
      body: <KV rows={[['User portal address', v.portal?.publicUrl], ['Redirect URI', setup.redirectUri],
        ['Issuer', v.sso?.issuer], ['Client ID', id(v.sso?.clientId)], ['Client secret', saved(v.sso?.hasSecret)], ['Groups claim', v.sso?.groupsClaim]]} /> },
    { key: 'access', title: 'Workspace access', done: steps.access,
      body: !steps.access ? null : v.access.mode === 'groups'
        ? <KV rows={groups.map(([id, l]) => [wsName(id), l.includes('*') ? 'Everyone' : tags(l)])} />
        : <Text style={{ color: C.ink }}>Everyone sees every workspace.</Text> },
    { key: 'people', title: 'People', optional: true, done: steps.people,
      body: dir.length ? <KV rows={dir.map(([email, uid]) => [email, id(uid)])} />
        : <Text style={{ color: C.muted }}>No one yet. Developers see their keys once you add them.</Text> },
  ];
  return (
    <Card bordered styles={{ body: { padding: 0 } }}>
      {rows.map((r, i) => (
        <div key={r.key} style={{ padding: mobile ? 16 : '18px 20px', borderTop: i ? `1px solid ${C.line}` : 'none' }}>
          <Flex justify="space-between" align="center" gap={12} style={{ marginBottom: r.body || !r.done ? 10 : 0 }}>
            <Flex align="center" gap={8}>
              <span style={{ fontSize: 15, fontWeight: 600, color: C.ink }}>{r.title}</span>
              {!r.done && <Tag bordered={false} style={{ marginInlineEnd: 0, color: r.optional ? C.muted : C.warning,
                background: r.optional ? C.raised : C.warningSoft }}>{r.optional ? 'Optional' : 'Not done'}</Tag>}
            </Flex>
            <Button size="small" {...edit(r.key)}>Edit</Button>
          </Flex>
          {r.done || r.optional ? r.body : null}
        </div>
      ))}
    </Card>
  );
};
