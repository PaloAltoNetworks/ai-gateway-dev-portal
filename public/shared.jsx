// Shared UI for every app page: formatting, the API helper and a small component kit. The styles are in
// app.css, which the servers inline into each page head. The servers inline this file into each page's
// script. Keep it free of anything page-specific.
const PRODUCT = 'AI User Portal';
const { useState, useEffect, useCallback, useMemo, useRef, useId, useLayoutEffect } = React;

// The server's loading markup in #root, captured before React replaces it (see BootSkeleton).
const BOOT_HTML = document.getElementById('root')?.innerHTML || '';
const cx = (...names) => names.filter(Boolean).join(' ');
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

/* ── Formatting ─────────────────────────────────────────────────────────── */
const fmtUsd = n => `$${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const fmtNum = n => n.toLocaleString('en-US');
// Below 1, two decimals, so an axis step of 0.25 does not read as 0.3.
const fmtCompact = n => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: Math.abs(n) < 1 ? 2 : 1 }).format(n);
const fmtCount = n => (Math.abs(n) < 10000 ? fmtNum(n) : fmtCompact(n));
const fmtTrend = (cur, prev) => {
  if (!prev) return null;
  const pct = ((cur - prev) / prev) * 100;
  return `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(1)}%`;
};
const DATE_STYLES = {
  day: { month: 'short', day: 'numeric' },
  weekday: { weekday: 'short', month: 'short', day: 'numeric' },
  date: { month: 'short', day: 'numeric', year: 'numeric' },
};
// A date-only string (2026-12-03) is a calendar day, so it is read and printed in UTC and never shifts.
const fmtDate = (v, style = 'date') => {
  if (v == null || v === '') return '';
  const dateOnly = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const d = dateOnly ? new Date(`${v}T00:00:00Z`) : new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const f = opts => new Intl.DateTimeFormat('en-US', { ...opts, ...(dateOnly && { timeZone: 'UTC' }) }).format(d);
  if (style === 'datetime') return `${f(DATE_STYLES.day)} at ${f({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
  return f(DATE_STYLES[style] || DATE_STYLES.date);
};
const RATE_UNITS = { rps: 'per second', rpm: 'per minute', rph: 'per hour', rpd: 'per day' };
const fmtRate = rl => (rl ? `${fmtNum(rl.value)} ${RATE_UNITS[rl.unit] || rl.unit}` : '');
const plural = (n, word, words = `${word}s`) => `${fmtNum(n)} ${n === 1 ? word : words}`;
// A real name, or null when the identity provider sent none (or sent the email as the name).
const displayName = user => {
  const n = typeof user?.name === 'string' ? user.name.trim() : '';
  return n && n !== user.email && !n.includes('@') ? n : null;
};
const initials = user => {
  const n = displayName(user);
  if (n) {
    const w = n.split(/\s+/).filter(Boolean);
    return (w[0][0] + (w.length > 1 ? w[w.length - 1][0] : '')).toUpperCase();
  }
  return (user?.email || '?')[0].toUpperCase();
};
// The clipboard API, then the older copy command (it works where the API is missing or refused).
const copyText = async text => {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const back = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  document.body.appendChild(ta);
  let ok = false;
  try { ta.select(); ok = document.execCommand('copy'); } catch {}
  ta.remove();
  back?.focus?.({ preventScroll: true });
  return ok;
};
// The last n UTC days ending today, oldest first. Days missing from the series count 0.
const fillDays = (series, n = 30) => {
  const by = new Map((series || []).map(p => [String(p.date ?? p.timestamp ?? '').slice(0, 10), p]));
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: n }, (_, i) => {
    const date = new Date(today - (n - 1 - i) * 86400000).toISOString().slice(0, 10);
    const p = by.get(date);
    return { date, requests: p?.requests || 0, cost: Math.round((p?.cost || 0) * 100) / 100 };
  });
};

/* ── API ────────────────────────────────────────────────────────────────── */
// GET only. Pages whose session is a token set window.apiHeaders to send it; otherwise the cookie goes.
const api = async path => {
  const r = await fetch(path, { headers: window.apiHeaders?.() || {} });
  if (r.status === 401) {
    // reason: absent, invalid or expired. The sign-in screen says "Your session ended" for expired.
    window.signedOutReason = (await r.json().catch(() => ({}))).reason || null;
    window.dispatchEvent(new Event('signed-out'));
    throw new Error('Signed out');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
};
const useApi = path => {
  const [state, setState] = useState({});
  const reload = useCallback(() => {
    if (!path) return;   // nothing to load yet
    setState(s => ({ data: s.data }));
    api(path).then(data => setState({ data }), error => setState({ error }));
  }, [path]);
  useEffect(() => { setState({}); reload(); }, [reload]);
  return { ...state, reload };
};

/* Loads the signed-in person from mePath. me: undefined while loading, null when signed out.
   Any other failure (an outage, a refusal) is an error to show with a retry, not a sign-in prompt. */
const useMe = mePath => {
  const [me, setMe] = useState(undefined);
  const [error, setError] = useState(null);
  const load = useCallback(() => {
    setMe(undefined); setError(null);
    api(mePath).then(setMe, e => { if (e.message === 'Signed out') setMe(null); else setError(e.message); });
  }, [mePath]);
  useEffect(() => {
    load();
    const out = () => setMe(null);
    window.addEventListener('signed-out', out);
    return () => window.removeEventListener('signed-out', out);
  }, [load]);
  return { me, error, reload: load };
};

/* Remembers the chosen workspace under storageKey. */
const useWorkspace = (storageKey, workspaces) => {
  const [id, setId] = useState(() => { try { return localStorage.getItem(storageKey); } catch { return null; } });
  const ws = workspaces && (workspaces.find(w => w.id === id) || workspaces[0]);
  const choose = next => { try { localStorage.setItem(storageKey, next); } catch {} setId(next); };
  return [ws, choose];
};

/* ── Routing and media ──────────────────────────────────────────────────── */
const readHash = () => {
  let h = window.location.hash.slice(1);
  try { h = decodeURIComponent(h); } catch {}
  const [page, ...rest] = h.split('/');
  return [page, rest.join('/') || null];
};
// #page or #page/sub. An unknown page becomes fallback. A new page scrolls to the top and focuses its h1; a new
// sub-route alone (a tab, a deploy target) leaves scroll and focus where they are.
const useHashRoute = (pages, fallback) => {
  const keys = Array.isArray(pages) ? pages : Object.keys(pages);
  const resolve = () => {
    const [page, sub] = readHash();
    if (keys.includes(page)) return [page, sub];
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${fallback}`);
    return [fallback, null];
  };
  const [route, setRoute] = useState(resolve);
  const current = useRef(route);
  current.current = route;
  const moved = useRef(false);
  useEffect(() => {
    const on = () => {
      const next = resolve(), prev = current.current;
      if (next[0] === prev[0] && next[1] === prev[1]) return;
      if (next[0] !== prev[0]) moved.current = true;
      setRoute(next);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    window.scrollTo(0, 0);
    document.querySelector('#main h1[tabindex="-1"], h1[tabindex="-1"]')?.focus({ preventScroll: true });
  }, [route[0]]);
  const go = useCallback((page, sub) => { window.location.hash = sub ? `${page}/${sub}` : page; }, []);
  return [route[0], route[1], go];
};
const useMedia = query => {
  const mql = useMemo(() => window.matchMedia(query), [query]);
  const [on, setOn] = useState(() => mql.matches);
  useEffect(() => {
    const f = () => setOn(mql.matches);
    f();
    mql.addEventListener('change', f);
    return () => mql.removeEventListener('change', f);
  }, [mql]);
  return on;
};
const usePhone = () => useMedia('(max-width: 759px)');
const useNarrow = () => useMedia('(max-width: 959px)');

/* ── Brand and icons ────────────────────────────────────────────────────── */
// The mark: a doorway with a person in it. One colour, from currentColor (the accent by default).
const Mark = ({ size = 24, className }) => (
  <svg className={cx('mark', className)} viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true" focusable="false">
    <path d="M7 27.25V13.75a9 9 0 0 1 18 0v13.5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    <path d="M16 13a3.25 3.25 0 1 1 0 6.5a3.25 3.25 0 1 1 0-6.5ZM10.5 27.25a5.5 5.5 0 0 1 11 0Z" fill="currentColor" />
  </svg>
);
const Brand = ({ name = PRODUCT, href, label, compactOnPhone, onClick }) => {
  const El = href ? 'a' : 'span';
  return (
    <El className={cx('brand', compactOnPhone && 'compact')} href={href} onClick={onClick}>
      <Mark />
      <span className="brand-name" title={name}>{name}</span>
      {label && <><span className="brand-div" aria-hidden="true" /><span className="brand-label">{label}</span></>}
    </El>
  );
};

// 16 grid: UI glyphs, stroke 1.5, round caps, drawn like the site's copy icon.
const ICONS16 = {
  copy: <><rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.75" /><path d="M10.75 5.25V3.5a1.25 1.25 0 0 0-1.25-1.25h-6A1.25 1.25 0 0 0 2.25 3.5v6a1.25 1.25 0 0 0 1.25 1.25h1.75" /></>,
  check: <path d="m3.5 8.5 3 3 6-7" />,
  x: <path d="m4 4 8 8m0-8-8 8" />,
  'chevron-down': <path d="m4 6 4 4 4-4" />,
  'chevrons-up-down': <path d="m5 6.5 3-3 3 3m-6 3 3 3 3-3" />,
  'arrow-right': <path d="M3 8h10M9 4l4 4-4 4" />,
  external: <path d="M9.5 2.5h4v4m0-4-6 6m4 1v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />,
  menu: <path d="M2.5 4.5h11M2.5 8h11m-11 3.5h11" />,
  'sign-out': <path d="M6.5 13.5h-3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3M10.5 11l3-3-3-3m3 3h-7" />,
  eye: <><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" /></>,
  'eye-off': <path d="M6.6 3.65A6.6 6.6 0 0 1 8 3.5c4 0 6.5 4.5 6.5 4.5a11.7 11.7 0 0 1-1.65 2.3M4.15 4.9C2.5 6.1 1.5 8 1.5 8S4 12.5 8 12.5a6.1 6.1 0 0 0 3.3-1M2 2l12 12M6.6 6.6a2 2 0 0 0 2.8 2.8" />,
  download: <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11" />,
  upload: <path d="M8 10.5v-8M4.5 6 8 2.5 11.5 6M2.5 13.5h11" />,
  plus: <path d="M8 3v10M3 8h10" />,
  minus: <path d="M3 8h10" />,
  trash: <path d="M2.5 4.5h11m-7 0V3a.5.5 0 0 1 .5-.5h2a.5.5 0 0 1 .5.5v1.5m-5.5 0 .6 8.1a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8.1" />,
  info: <><circle cx="8" cy="8" r="6.25" /><path d="M8 7.25v3.5m0-5.5v.01" /></>,
  alert: <path d="M7.13 2.6a1 1 0 0 1 1.74 0l5.4 9.9a1 1 0 0 1-.87 1.5H2.6a1 1 0 0 1-.87-1.5ZM8 6.5v3m0 2v.01" />,
  'check-circle': <><circle cx="8" cy="8" r="6.25" /><path d="m5.5 8.25 1.75 1.75 3.25-3.75" /></>,
  'x-circle': <><circle cx="8" cy="8" r="6.25" /><path d="m6 6 4 4m0-4-4 4" /></>,
  // Sidebar nav
  flag: <path d="M3.5 13.75V2.75m0 .5h8.25L10.25 6l1.5 2.75H3.5" />,
  chart: <path d="M2.5 13.25h11M4.75 10.75v-3M8 10.75V4.5m3.25 6.25V8.25" />,
  key: <><circle cx="5.25" cy="10.75" r="2.75" /><path d="m7.25 8.75 5.5-5.5m-1.75 1.75 1.5 1.5M9.25 6.75l1.25 1.25" /></>,
  grid: <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.25" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1.25" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1.25" /><rect x="9" y="9" width="4.5" height="4.5" rx="1.25" /></>,
  server: <><rect x="2.5" y="2.75" width="11" height="4.25" rx="1.25" /><rect x="2.5" y="9" width="11" height="4.25" rx="1.25" /><path d="M5 4.9h.01M5 11.1h.01" /></>,
  sliders: <path d="M2.5 4.75h5.25m3 0h2.75m-11 6.5h2.75m3 0h5.25M9.25 3.25v3m-3 3.5v3" />,
  book: <path d="M8 4.25C6.75 3.1 4.9 2.5 2.75 2.5v9.75c2.15 0 4 .6 5.25 1.75 1.25-1.15 3.1-1.75 5.25-1.75V2.5C11.1 2.5 9.25 3.1 8 4.25Zm0 0V14" />,
  flask: <path d="M6.25 2.25h3.5m-3 0v4.1L3.1 12.4a1 1 0 0 0 .86 1.35h8.08a1 1 0 0 0 .86-1.35L9.25 6.35v-4.1M4.5 10h7" />,
};
// 24 grid: feature glyphs, verbatim from the homepage.
const ICONS24 = {
  docker: [{ strokeWidth: 1.5 }, <><path d="M3 12h15.5c.7-1 1-2 1-3" /><path d="M3 12c0 4 3 7 8 7 5.5 0 8.5-3 9.5-7" /><rect x="5" y="8.5" width="3" height="3" /><rect x="8.5" y="8.5" width="3" height="3" /><rect x="12" y="8.5" width="3" height="3" /><rect x="8.5" y="5" width="3" height="3" /></>],
  kubernetes: [{ strokeWidth: 1.5 }, <><path d="M12 2.8 19.8 6.6 21.7 15 16.3 21.7H7.7L2.3 15 4.2 6.6Z" /><circle cx="12" cy="12.5" r="2.6" /><path d="M12 6v3.9M12 15.1v3.4M6.3 9.8l3.3 1.6M14.4 13.6l3.3 1.6M17.7 9.8l-3.3 1.6M9.6 13.6l-3.3 1.6" /></>],
  linux: [{ strokeWidth: 1.5, strokeLinecap: 'round' }, <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="m7.5 10 3 2.5-3 2.5M12.5 15h4" /></>],
  lock: [{ strokeWidth: 1.6, strokeLinecap: 'round' }, <><rect x="4" y="10.5" width="16" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></>],
  person: [{ strokeWidth: 1.6, strokeLinecap: 'round' }, <><circle cx="12" cy="8" r="3.5" /><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5" /></>],
};
const Icon = ({ name, size = 16, className }) => {
  const common = { width: size, height: size, fill: 'none', stroke: 'currentColor', strokeLinejoin: 'round',
    className, 'aria-hidden': 'true', focusable: 'false' };
  if (ICONS16[name]) return <svg viewBox="0 0 16 16" strokeWidth="1.5" strokeLinecap="round" {...common}>{ICONS16[name]}</svg>;
  if (ICONS24[name]) return <svg viewBox="0 0 24 24" {...ICONS24[name][0]} {...common}>{ICONS24[name][1]}</svg>;
  return null;
};
const iconOf = (icon, size) => (typeof icon === 'string' ? <Icon name={icon} size={size} /> : icon || null);

/* ── Controls ───────────────────────────────────────────────────────────── */
const Spinner = ({ size = 14 }) => (
  <svg className="spinner" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" opacity=".25" />
    <path className="arc" d="M8 1.75A6.25 6.25 0 0 1 14.25 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

const Button = React.forwardRef(({ variant = 'secondary', size = 'md', icon, iconRight, loading, disabled, block, href, target,
  type = 'button', onClick, children, className, ...rest }, ref) => {
  const cls = cx('btn', `btn-${variant}`, size !== 'md' && `btn-${size}`, block && 'btn-block', className);
  const inner = <>{loading ? <Spinner /> : iconOf(icon)}{children != null && children !== false && <span>{children}</span>}{iconOf(iconRight)}</>;
  if (href) {
    const off = disabled || loading;
    return (
      <a ref={ref} className={cls} href={off ? undefined : href} target={target} onClick={onClick}
        rel={target === '_blank' ? 'noopener noreferrer' : undefined} aria-disabled={off || undefined}
        aria-busy={loading || undefined} {...rest}>{inner}</a>
    );
  }
  return (
    <button ref={ref} type={type} className={cls} onClick={onClick} disabled={disabled || loading}
      aria-busy={loading || undefined} {...rest}>{inner}</button>
  );
});

// tip: where the tooltip sits, 'top' (default), 'top-end', 'bottom' or 'bottom-end'.
const IconButton = React.forwardRef(({ label, icon, onClick, size = 'md', active, href, tip, className, ...rest }, ref) => {
  const props = { ref, className: cx('icon-btn', size !== 'md' && `icon-btn-${size}`, active && 'active', className),
    'aria-label': label, 'data-tip': label, 'data-tip-pos': tip && tip !== 'top' ? tip : undefined, onClick, ...rest };
  return href ? <a href={href} {...props}>{iconOf(icon)}</a> : <button type="button" {...props}>{iconOf(icon)}</button>;
});

// variant 'icon': the docs' copy icon. variant 'term': the site's white Copy button, for the terminal.
const PRESS_COPY = IS_MAC ? 'Press ⌘C' : 'Press Ctrl+C';
const CopyButton = ({ text, variant = 'icon', label = 'Copy', tip }) => {
  const [state, setState] = useState(null);   // null, 'done', 'manual' (text selected) or 'failed'
  const timer = useRef();
  const ref = useRef();
  useEffect(() => () => clearTimeout(timer.current), []);
  const onClick = async () => {
    const value = typeof text === 'function' ? text() : String(text ?? '');
    const ok = await copyText(value);
    let next = ok ? 'done' : 'failed';
    if (!ok) {
      // No clipboard at all: select the text so the person can copy it, but only when what is on screen is
      // the value itself (not a masked preview), less the $ prompts, which are not selectable.
      const box = ref.current?.closest('.cmd, .code, .copy-field, .copy-cell');
      const el = box?.querySelector('pre, code');
      if (el) {
        const shown = el.cloneNode(true);
        shown.querySelectorAll('.ps').forEach(n => n.remove());
        if (shown.textContent.replace(/\s+$/, '') === value.replace(/\s+$/, '')) {
          window.getSelection().selectAllChildren(el);
          next = 'manual';
        }
      }
    }
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState(null), next === 'done' ? 1600 : 4000);
  };
  const said = state === 'done' ? 'Copied' : state === 'manual' ? PRESS_COPY : state === 'failed' ? 'Could not copy' : '';
  if (variant === 'term') {
    return (
      <button ref={ref} type="button" className="copy" onClick={onClick}>
        <Icon name="copy" size={15} /><span aria-live="polite">{said || label}</span>
      </button>
    );
  }
  const done = state === 'done';
  return (
    <button ref={ref} type="button" className={cx('copy-icon', done && 'done')} onClick={onClick}
      aria-label={label} data-tip={said || label} data-tip-pos={tip && tip !== 'top' ? tip : undefined}>
      <Icon name={done ? 'check' : 'copy'} size={15} />
      <span className="sr-only" aria-live="polite">{said}</span>
    </button>
  );
};

// onChange(value). invalid: true for an error, 'warning' for a value that looks wrong.
const Input = React.forwardRef(({ value, onChange, type = 'text', mono, invalid, width, onEnter, onKeyDown,
  autoComplete = 'off', spellCheck = false, className, style, ...rest }, ref) => (
  <input ref={ref} type={type} value={value ?? ''} autoComplete={autoComplete} spellCheck={spellCheck}
    className={cx('input', mono && 'mono', invalid === 'warning' && 'warn', className)}
    aria-invalid={invalid && invalid !== 'warning' ? true : undefined}
    style={width ? { maxWidth: width, ...style } : style}
    onChange={e => onChange?.(e.target.value)}
    onKeyDown={e => {
      if (e.key === 'Enter' && onEnter && !e.nativeEvent.isComposing) { e.preventDefault(); onEnter(e.currentTarget.value); }
      onKeyDown?.(e);
    }}
    {...rest} />
));
const PasswordInput = ({ width, ...props }) => {
  const [show, setShow] = useState(false);
  return (
    <div className="input-wrap" style={width ? { maxWidth: width } : undefined}>
      <Input {...props} type={show ? 'text' : 'password'} autoComplete="new-password" />
      <IconButton label={show ? 'Hide secret' : 'Show secret'} icon={show ? 'eye-off' : 'eye'} tip="top-end" onClick={() => setShow(s => !s)} />
    </div>
  );
};
// A label, the control, then help or an error. The control gets the id and aria-describedby.
const Field = ({ label, help, error, optional, children, className }) => {
  const auto = useId();
  const single = React.isValidElement(children) ? children : null;
  const id = single?.props.id || auto;
  const msg = error || help;
  const hid = `${id}-help`;
  const control = single ? React.cloneElement(single, {
    id,
    'aria-describedby': cx(single.props['aria-describedby'], msg && hid) || undefined,
    ...(error && (single.type === Input || single.type === PasswordInput) && single.props.invalid == null && { invalid: true }),
  }) : children;
  return (
    <div className={cx('field', className)}>
      {label && <label className="field-label" htmlFor={single ? id : undefined}>{label}{optional && <span className="field-opt"> (optional)</span>}</label>}
      {control}
      {msg && <div id={hid} className={cx('field-help', error && 'error')}>{msg}</div>}
    </div>
  );
};
const InputGroup = ({ children, className }) => <div className={cx('input-group', className)}>{children}</div>;

const NumberInput = ({ value, onChange, min = -Infinity, max = Infinity, step = 1, prefix, suffix, width, id, disabled, ...aria }) => {
  const [text, setText] = useState(value == null ? '' : String(value));
  useEffect(() => { setText(value == null ? '' : String(value)); }, [value]);
  const clamp = n => Math.min(max, Math.max(min, n));
  const commit = n => { const v = clamp(n); setText(String(v)); if (v !== value) onChange?.(v); };
  const base = Number.isFinite(Number(value)) && value !== null ? Number(value) : (Number.isFinite(min) ? min : 0);
  const bump = d => commit(+(base + d * step).toPrecision(12));
  const settle = () => {
    const n = Number(text);
    if (text.trim() === '' || !Number.isFinite(n)) setText(value == null ? '' : String(value));
    else commit(n);
  };
  return (
    <div className="num-input" style={{ width: width ?? (prefix || suffix ? 160 : 120) }}>
      <button type="button" tabIndex={-1} aria-label="Decrease" disabled={disabled || base <= min} onClick={() => bump(-1)}><Icon name="minus" size={14} /></button>
      {prefix && <span className="num-affix" aria-hidden="true">{prefix}</span>}
      <input id={id} type="text" inputMode="numeric" role="spinbutton" autoComplete="off" value={text} disabled={disabled}
        aria-valuemin={Number.isFinite(min) ? min : undefined} aria-valuemax={Number.isFinite(max) ? max : undefined} aria-valuenow={value ?? undefined}
        onChange={e => {
          const t = e.target.value;
          setText(t);
          const n = Number(t);
          if (t.trim() !== '' && Number.isFinite(n) && n >= min && n <= max && n !== value) onChange?.(n);
        }}
        onBlur={settle}
        onKeyDown={e => {
          if (e.key === 'ArrowUp') { e.preventDefault(); bump(1); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); bump(-1); }
          else if (e.key === 'Enter') settle();
        }}
        {...aria} />
      {suffix && <span className="num-affix" aria-hidden="true">{suffix}</span>}
      <button type="button" tabIndex={-1} aria-label="Increase" disabled={disabled || base >= max} onClick={() => bump(1)}><Icon name="plus" size={14} /></button>
    </div>
  );
};

const Switch = ({ checked, onChange, label, disabled, className, ...aria }) => (
  <button type="button" role="switch" aria-checked={!!checked} disabled={disabled} className={cx('switch', className)}
    onClick={() => onChange?.(!checked)} {...aria}>
    <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
    {label != null && <span>{label}</span>}
  </button>
);
const Checkbox = ({ checked, onChange, children, disabled, id, ...aria }) => (
  <label className={cx('check', disabled && 'disabled')}>
    <input type="checkbox" id={id} checked={!!checked} disabled={disabled} onChange={e => onChange?.(e.target.checked)} {...aria} />
    {children != null && <span>{children}</span>}
  </label>
);
const RadioCards = ({ name, value, onChange, options, id, ...aria }) => {
  const auto = useId();
  return (
    <div role="radiogroup" className="radio-cards" id={id} {...aria}>
      {options.map(o => (
        <label key={o.value} className="radio-card">
          <input type="radio" name={name || auto} value={o.value} checked={value === o.value} onChange={() => onChange?.(o.value)} />
          <span><span className="radio-title">{o.title}</span>{o.description && <span className="radio-desc">{o.description}</span>}</span>
        </label>
      ))}
    </div>
  );
};

// Chips you type. Enter or a separator adds; Backspace on an empty box removes the last; suggestions filter as you type.
const TagInput = ({ value = [], onChange, suggestions = [], placeholder, disabled, separators = [','], id, ...aria }) => {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef();
  const listId = useId();
  const matches = useMemo(() => {
    const q = text.trim().toLowerCase();
    if (!q) return [];
    return [...new Set(suggestions)].filter(s => !value.includes(s) && s.toLowerCase().includes(q)).slice(0, 8);
  }, [text, suggestions, value]);
  const showList = open && !disabled && matches.length > 0;
  const addAll = list => {
    const next = [...value];
    for (const raw of list) { const t = raw.trim(); if (t && !next.includes(t)) next.push(t); }
    if (next.length !== value.length) onChange?.(next);
  };
  const add = raw => { addAll([raw]); setText(''); setOpen(false); setActive(0); };
  const sep = separators.length ? new RegExp(separators.map(escapeRe).join('|')) : null;
  return (
    <div className={cx('tag-input', disabled && 'disabled')} onClick={() => input.current?.focus()}>
      {!disabled && value.map(t => (
        <Tag key={t}>{t}<button type="button" className="tag-x" aria-label={`Remove ${t}`}
          onClick={e => { e.stopPropagation(); onChange?.(value.filter(v => v !== t)); }}><Icon name="x" size={12} /></button></Tag>
      ))}
      <input ref={input} id={id} value={disabled ? '' : text} disabled={disabled} autoComplete="off" spellCheck={false}
        placeholder={disabled || !value.length ? placeholder : ''}
        role="combobox" aria-autocomplete="list" aria-expanded={showList} aria-controls={showList ? listId : undefined}
        aria-activedescendant={showList ? `${listId}-${active}` : undefined}
        onChange={e => {
          const v = e.target.value;
          if (sep && sep.test(v)) {
            const parts = v.split(sep);
            addAll(parts.slice(0, -1));
            setText(parts[parts.length - 1]);
          } else setText(v);
          setOpen(true); setActive(0);
        }}
        onBlur={() => { if (text.trim()) add(text); else setOpen(false); }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' && matches.length) { e.preventDefault(); setOpen(true); setActive(a => (showList ? (a + 1) % matches.length : 0)); }
          else if (e.key === 'ArrowUp' && matches.length) { e.preventDefault(); setOpen(true); setActive(a => (a - 1 + matches.length) % matches.length); }
          else if (e.key === 'Enter') { e.preventDefault(); if (showList) add(matches[active]); else if (text.trim()) add(text); }
          else if (e.key === 'Escape' && showList) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
          else if (e.key === 'Backspace' && !text && value.length) onChange?.(value.slice(0, -1));
        }}
        {...aria} />
      {showList && (
        <div className="menu" role="listbox" id={listId}>
          {matches.map((m, i) => (
            <div key={m} id={`${listId}-${i}`} role="option" aria-selected={i === active} className={cx('menu-item', i === active && 'active')}
              onPointerDown={e => { e.preventDefault(); add(m); }} onPointerEnter={() => setActive(i)}>
              <span className="menu-label">{m}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

// trigger(props) renders the button and spreads props on it. items: [{ key, label, description, icon, selected,
// href, onSelect, tone }] or 'divider'. header: shown above the items, not focusable.
const Dropdown = ({ trigger, items, align = 'start', header, label }) => {
  const [open, setOpen] = useState(false);
  const btn = useRef(); const box = useRef(); const menu = useRef(); const focusAt = useRef('selected');
  const menuId = useId();
  const list = items.filter(Boolean);
  const radio = list.some(it => it !== 'divider' && it.selected !== undefined);
  const entries = () => [...(menu.current?.querySelectorAll('[role^="menuitem"]') || [])];
  const show = where => { focusAt.current = where; setOpen(true); };
  const close = refocus => { setOpen(false); if (refocus) btn.current?.focus(); };
  useLayoutEffect(() => {
    if (!open) return;
    const els = entries();
    if (!els.length) return;
    const sel = els.findIndex(e => e.getAttribute('aria-checked') === 'true');
    els[focusAt.current === 'last' ? els.length - 1 : Math.max(0, sel)].focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = e => { if (!box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  const onMenuKey = e => {
    const els = entries();
    const i = els.indexOf(document.activeElement);
    const to = n => { e.preventDefault(); els[(n + els.length) % els.length]?.focus(); };
    if (e.key === 'ArrowDown') to(i + 1);
    else if (e.key === 'ArrowUp') to(i - 1);
    else if (e.key === 'Home') to(0);
    else if (e.key === 'End') to(els.length - 1);
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'Tab') setOpen(false);
    else if (e.key === ' ' && document.activeElement?.tagName === 'A') { e.preventDefault(); document.activeElement.click(); }
  };
  const triggerProps = {
    ref: btn, 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': open ? menuId : undefined,
    onClick: () => (open ? close(false) : show('selected')),
    onKeyDown: e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); show('selected'); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); show('last'); }
    },
  };
  return (
    <div className="dd" ref={box}>
      {trigger(triggerProps)}
      {open && (
        <div className={cx('menu', align === 'end' && 'end')} onKeyDown={onMenuKey}>
          {header && <div className="menu-header">{header}</div>}
          {header && list.length > 0 && <div className="menu-divider" />}
          <div role="menu" id={menuId} aria-label={label} ref={menu}>
            {list.map((it, i) => {
              if (it === 'divider') return <div key={`d${i}`} className="menu-divider" role="separator" />;
              const content = <>
                {iconOf(it.icon)}
                <span className={cx('menu-text', !it.description && 'plain')}>
                  <span className="menu-label">{it.label}</span>
                  {it.description && <span className="menu-desc">{it.description}</span>}
                </span>
                {it.selected && <Icon name="check" className="menu-check" />}
              </>;
              const props = { key: it.key ?? i, tabIndex: -1, className: cx('menu-item', it.tone === 'danger' && 'danger'),
                role: radio && it.selected !== undefined ? 'menuitemradio' : 'menuitem',
                'aria-checked': radio && it.selected !== undefined ? !!it.selected : undefined,
                onClick: () => { close(!it.href); it.onSelect?.(); } };
              return it.href ? <a href={it.href} {...props}>{content}</a> : <button type="button" {...props}>{content}</button>;
            })}
          </div>
        </div>
      )}
    </div>
  );
};

const Segmented = ({ value, onChange, options, size = 'md', block, className, ...aria }) => {
  const refs = useRef([]);
  const idx = options.findIndex(o => o.value === value);
  const move = d => {
    const i = ((idx < 0 ? 0 : idx) + d + options.length) % options.length;
    onChange?.(options[i].value);
    refs.current[i]?.focus();
  };
  return (
    <div role="radiogroup" className={cx('seg', size === 'sm' && 'seg-sm', block && 'seg-block', className)} {...aria}>
      {options.map((o, i) => (
        <button key={o.value} ref={el => { refs.current[i] = el; }} type="button" role="radio" aria-checked={o.value === value}
          tabIndex={o.value === value || (idx < 0 && i === 0) ? 0 : -1} className="seg-item"
          onClick={() => onChange?.(o.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); move(1); }
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
          }}>
          {iconOf(o.icon)}<span>{o.label}</span>{o.count != null && <span className="seg-count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
};

// A quiet button that opens a menu: its label, ellipsed, then a muted chevron. 32px high. Spread a Dropdown's
// trigger props on it. The workspace switcher and setup's step menu use it.
const MenuButton = React.forwardRef(({ children, icon = 'chevron-down', className, ...rest }, ref) => (
  <button ref={ref} type="button" className={cx('menu-btn', className)} {...rest}>
    <span>{children}</span><Icon name={icon} size={14} />
  </button>
));

// Real links (#key), so middle-click and copy-link work. onSelect(key) runs as well, to close a sheet say.
const NavLinks = ({ items, active, onSelect, vertical, label = 'Main', className }) => (
  <nav className={cx('nav', vertical && 'vertical', className)} aria-label={label}>
    {items.map(it => (
      <a key={it.key} href={it.href || `#${it.key}`} aria-current={it.key === active ? 'page' : undefined}
        onClick={e => { if (onSelect && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) onSelect(it.key, e); }}>
        {it.label}
      </a>
    ))}
  </nav>
);

/* ── Display ────────────────────────────────────────────────────────────── */
// The h1 is the focus target after a route change (tabIndex -1, no ring on programmatic focus).
const PageHeader = ({ title, description, actions }) => (
  <header className="page-header">
    <div className="page-header-text">
      <h1 tabIndex={-1}>{title}</h1>
      {description && <div className="page-header-desc">{description}</div>}
    </div>
    {actions && <div className="page-header-actions">{actions}</div>}
  </header>
);
const Card = ({ title, actions, children, flush, className, ...rest }) => (
  <section className={cx('card', flush && 'card-flush', className)} {...rest}>
    {(title || actions) && (
      <div className="card-head">
        {title && <h2 className="card-title">{title}</h2>}
        {actions && <div className="card-actions">{actions}</div>}
      </div>
    )}
    <div className="card-body">{children}</div>
  </section>
);
const Section = ({ title, description, actions, children, className }) => (
  <section className={cx('section', className)}>
    {(title || description || actions) && (
      <div className="section-head">
        <div>{title && <h2>{title}</h2>}{description && <p className="section-desc">{description}</p>}</div>
        {actions && <div className="page-header-actions">{actions}</div>}
      </div>
    )}
    {children}
  </section>
);
const KeyValue = ({ rows }) => (
  <dl className="kv">
    {rows.filter(Boolean).map(([k, v], i) => (
      <React.Fragment key={i}><dt>{k}</dt><dd>{v == null ? <span className="unset">Not set</span> : v}</dd></React.Fragment>
    ))}
  </dl>
);
const Tag = ({ tone = 'neutral', children, className }) => (
  <span className={cx('tag', tone !== 'neutral' && `tag-${tone}`, className)}>{children}</span>
);
const STATUS = {
  active: ['success', 'Active'], available: ['success', 'Available'], exhausted: ['warning', 'Exhausted'],
  expired: ['danger', 'Expired'], revoked: [null, 'Revoked'], disabled: [null, 'Disabled'],
};
const Status = ({ status, label }) => {
  const raw = String(status || '');
  const [tone, text] = STATUS[raw] || [null, raw ? raw[0].toUpperCase() + raw.slice(1) : 'Unknown'];
  return <span className={cx('status', tone && `status-${tone}`)}><span className="status-dot" aria-hidden="true" />{label ?? text}</span>;
};
// The trend is neutral in colour: spend going up is neither good nor bad.
const StatTile = ({ label, value, trend, sub, loading }) => (
  <div className="card stat">
    <div className="stat-label">{label}</div>
    {loading ? (
      <div aria-busy="true" aria-label="Loading"><Skeleton w={64} h={28} /><Skeleton w={120} h={12} style={{ marginTop: 10 }} /></div>
    ) : <>
      <div className="stat-value">{value}</div>
      {(trend || sub) && <div className="stat-sub">{trend && <span className="stat-trend">{trend}</span>}{trend && sub ? ' ' : ''}{sub}</div>}
    </>}
  </div>
);

// What you run: the site's dark terminal. children is the exact text Copy puts on the clipboard.
// A $ goes before each line that does not continue the one before (after a \) and does not start with a space.
const Terminal = ({ children, prompt = true, label, highlight = [], nowrap }) => {
  const text = String(children ?? '');
  const lines = text.replace(/\n+$/, '').split('\n');
  const re = highlight.length ? new RegExp(`(${highlight.map(escapeRe).join('|')})`) : null;
  const mark = s => (re ? s.split(re).map((part, i) => (i % 2 ? <span key={i} className="ph">{part}</span> : part)) : s);
  return (
    <div className="term-group" role="group" aria-label={label || 'Command'}>
      {label && <div className="term-label" aria-hidden="true">{label}</div>}
      <div className={cx('cmd term', prompt && 'prompted', nowrap && 'nowrap')}>
        <pre>{lines.map((ln, i) => {
          const ps = prompt && ln !== '' && !/^\s/.test(ln) && !(i > 0 && /\\\s*$/.test(lines[i - 1]));
          return <span key={i} className={cx('ln', ps && 'has-ps')}>{ps && <span className="ps" aria-hidden="true">$</span>}{mark(ln)}</span>;
        })}</pre>
        <CopyButton variant="term" text={text} />
      </div>
    </div>
  );
};
// What you save: the docs' light code block. copyText: what Copy takes when the block shows something else.
const CodeBlock = ({ code, name, actions, copyText: copyValue, maxHeight, wrap = false }) => (
  <div className={cx('code', name && 'named', wrap && 'soft')}>
    {name && (
      <div className="code-head">
        <span className="code-name" title={name}>{name}</span>
        <div className="code-actions">{actions}<CopyButton text={copyValue ?? code} tip="top-end" /></div>
      </div>
    )}
    <pre style={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}>{code}</pre>
    {!name && <CopyButton text={copyValue ?? code} tip="top-end" />}
  </div>
);
// A long value (a URL) may wrap after a slash, so it breaks between parts rather than inside a word.
const breakable = v => String(v ?? '').split(/(?<=\/)/).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));
const CopyField = ({ value, className, ...aria }) => (
  <span className={cx('copy-field', className)} {...aria}><code>{breakable(value)}</code><CopyButton text={value} tip="top-end" /></span>
);
// A mono value in a table cell with its copy button, keeping the row height. reveal: the button shows only on
// row hover or focus, and always on phone and on touch screens, which have no hover.
const CopyCell = ({ value, label = 'Copy', reveal, small }) => (
  <span className={cx('copy-cell', small && 'small')}>
    <code>{breakable(value)}</code>
    <span className={reveal ? 'hover-only' : undefined}><CopyButton text={value} label={label} /></span>
  </span>
);
const Code = ({ children }) => <code>{children}</code>;
const ArrowLink = ({ href, children, external, onClick }) => (
  <a className="arrow-link" href={href} onClick={onClick} {...(external && { target: '_blank', rel: 'noopener noreferrer' })}>
    {children}<span aria-hidden="true">→</span>
  </a>
);

// items: [{ title, text, body, state: 'todo' | 'current' | 'done' | 'locked' }]. titleAs: the heading level.
const Steps = ({ items, size = 'md', titleAs: H = 'h2' }) => (
  <ol className={cx('steps', size === 'sm' && 'steps-sm')}>
    {items.filter(Boolean).map((it, i) => {
      const state = it.state || 'todo';
      return (
        <li key={it.key ?? i} className={cx('step', state)} aria-current={state === 'current' ? 'step' : undefined}>
          <span className="step-num">
            {state === 'done' ? <><Icon name="check" size={14} /><span className="sr-only">Done</span></> : <span aria-hidden="true">{i + 1}</span>}
          </span>
          <div className="step-main">
            <H className="step-title">{it.title}</H>
            {it.text && <div className="step-text">{it.text}</div>}
            {it.body && <div className="step-body">{it.body}</div>}
          </div>
        </li>
      );
    })}
  </ol>
);

const ALERT_ICONS = { info: 'info', success: 'check-circle', warning: 'alert', danger: 'x-circle' };
const Alert = ({ tone = 'info', title, children, action, className }) => (
  <div className={cx('alert', tone !== 'info' && `alert-${tone}`, className)} role={tone === 'danger' ? 'alert' : 'status'}>
    <Icon name={ALERT_ICONS[tone] || 'info'} className="alert-icon" />
    <div className="alert-content">
      {title && <div className="alert-title">{title}</div>}
      {children != null && children !== false && <div className="alert-body">{children}</div>}
      {action && <div className="alert-action">{action}</div>}
    </div>
  </div>
);
const Empty = ({ title, children, action }) => (
  <div className="empty">
    {title && <div className="empty-title">{title}</div>}
    {children && <div className="empty-text">{children}</div>}
    {action && <div className="empty-action">{action}</div>}
  </div>
);

// A calm placeholder block. No spinner, no shimmer: a slow fade.
const Skeleton = ({ w = '100%', h = 12, r = 6, className, style }) => (
  <span className={cx('sk', className)} style={{ width: w, height: h, borderRadius: r, ...style }} aria-hidden="true" />
);
const SkeletonLines = ({ rows = 3 }) => (
  <div className="sk-lines" aria-busy="true" aria-label="Loading">
    {Array.from({ length: rows }, (_, i) => <Skeleton key={i} h={i ? 12 : 16} w={i ? `${Math.max(40, 92 - i * 11)}%` : '40%'} />)}
  </div>
);
const SkeletonTable = ({ rows = 4, cols = 4 }) => (
  <div className="table sk-table" aria-busy="true" aria-label="Loading">
    {Array.from({ length: rows + 1 }, (_, r) => (
      <div key={r} className="sk-row">
        {Array.from({ length: cols }, (_, c) => <div key={c}><Skeleton h={r ? 12 : 10} w={r ? `${[72, 56, 64, 48][(r + c) % 4]}%` : '40%'} /></div>)}
      </div>
    ))}
  </div>
);
const Loaded = ({ state, what = 'this', skeleton, children }) => state.error
  ? <Alert tone="danger" title={`Could not load ${what}.`}
      action={state.reload && <Button size="sm" onClick={state.reload}>Try again</Button>}>{state.error.message}</Alert>
  : state.data === undefined ? (skeleton ?? <SkeletonLines />)
  : children(state.data);

/* Tablet and up: the site's table box, scrolling sideways inside itself. Phone: one block per row from the
   same columns. The first column is the title, a column with key 'actions' sits beside it, and the rest
   become label/value pairs; cells that render nothing are left out.
   columns: [{ key, title, render(row, i), align, mono, nowrap, width, className }]. */
const Table = ({ columns, rows, rowKey = 'id', empty, label }) => {
  const phone = usePhone();
  const keyOf = (r, i) => (typeof rowKey === 'function' ? rowKey(r, i) : r[rowKey] ?? i);
  const cell = (c, r, i) => (c.render ? c.render(r, i) : r[c.key]);
  const cls = c => cx(c.align === 'right' && 'right', c.mono && 'mono', c.nowrap && 'nowrap', c.key === 'actions' && 'actions', c.className);
  if (!rows.length) return <div className="table">{typeof empty === 'string' || empty == null ? <Empty title={empty || 'None yet'} /> : empty}</div>;
  if (phone) {
    const [head, ...rest] = columns;
    const actions = rest.find(c => c.key === 'actions');
    const fields = rest.filter(c => c !== actions);
    return (
      <div className="table" role="list" aria-label={label}>
        {rows.map((r, i) => {
          const pairs = fields.map(c => [c, cell(c, r, i)]).filter(([, v]) => v != null && v !== '' && v !== false);
          return (
            <div key={keyOf(r, i)} className="tcard" role="listitem">
              <div className="tcard-head">
                <div className="tcard-title">{cell(head, r, i)}</div>
                {actions && <div>{cell(actions, r, i)}</div>}
              </div>
              {pairs.length > 0 && (
                <dl className="tcard-grid">
                  {pairs.map(([c, v]) => <React.Fragment key={c.key}><dt>{c.title}</dt><dd className={cx(c.mono && 'mono')}>{v}</dd></React.Fragment>)}
                </dl>
              )}
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div className="table">
      <table aria-label={label}>
        <thead>
          <tr>{columns.map(c => (
            <th key={c.key} scope="col" className={cls(c)} style={c.width ? { width: c.width } : undefined}>
              {c.key === 'actions' ? <span className="sr-only">{c.title || 'Actions'}</span> : c.title}
            </th>
          ))}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => <tr key={keyOf(r, i)}>{columns.map(c => <td key={c.key} className={cls(c)}>{cell(c, r, i)}</td>)}</tr>)}
        </tbody>
      </table>
    </div>
  );
};

/* ── Usage chart ────────────────────────────────────────────────────────── */
// The smallest of {1, 2, 2.5, 5} x 10^k that is at least max / 4. integer: whole steps only.
const chartStep = (max, integer) => {
  if (!(max > 0)) return 1;
  const raw = max / 4;
  const k = Math.floor(Math.log10(raw));
  for (let e = k - 1; e <= k + 1; e++) {
    for (const m of [1, 2, 2.5, 5]) {
      if (integer && m === 2.5 && e < 1) continue;
      const s = +(m * 10 ** e).toPrecision(12);
      if (s >= raw && (!integer || s >= 1)) return s;
    }
  }
  return 10 ** (k + 1);
};
/* One SVG, no viewBox, every coordinate a percentage, its height fixed in CSS (240px, 200px on phone).
   Nothing is measured and nothing animates, so the layout cannot loop. A bar is one rounded rect that runs
   2% (at least 4px) past the baseline, clipped there, so its top is rounded and its base square. The
   radius is 4px, 2px on phone, where bars are about 6px wide.
   data: [{ date: 'YYYY-MM-DD', value }], 30 entries from fillDays. */
const BarChart = ({ data, format = fmtNum, formatAxis = fmtCompact, label = 'Usage', integer }) => {
  const [active, setActive] = useState(null);
  const clip = `chart-clip${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const radius = usePhone() ? 2 : 4;
  const n = data.length || 1;
  const s = 100 / n;
  const max = Math.max(0, ...data.map(d => d.value || 0));
  const step = chartStep(max, integer);
  const top = step * 4;
  const p = x => `${+x.toFixed(4)}%`;
  const height = v => (v > 0 ? Math.max(1, (v / top) * 100) : 0);
  const lastWithValue = (() => { for (let i = n - 1; i >= 0; i--) if (data[i]?.value) return i; return n - 1; })();
  const ticks = n === 30 ? [0, 7, 14, 21, 29] : [...new Set([0, Math.round((n - 1) / 2), n - 1])];
  const cur = active != null ? data[active] : null;
  const onKey = e => {
    const keys = { ArrowLeft: -1, ArrowRight: 1 };
    if (e.key in keys) { e.preventDefault(); setActive(a => (a == null ? lastWithValue : Math.min(n - 1, Math.max(0, a + keys[e.key])))); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(n - 1); }
    else if (e.key === 'Escape') setActive(null);
  };
  let tip = null;
  if (cur) {
    const h = height(cur.value);
    const edge = active < 3 ? 'start' : active > n - 4 ? 'end' : 'mid';
    tip = {
      left: p(edge === 'start' ? active * s : edge === 'end' ? (active + 1) * s : (active + 0.5) * s),
      top: `max(calc(${p(100 - h)} - 8px), 64px)`,
      transform: `translate(${edge === 'start' ? '0' : edge === 'end' ? '-100%' : '-50%'}, -100%)`,
    };
  }
  return (
    <div className="chart" tabIndex={0} role="group" aria-label={`${label}, last ${n} days. Use the arrow keys to read each day.`}
      onKeyDown={onKey} onBlur={() => setActive(null)}
      onFocus={e => { if (e.target === e.currentTarget && e.currentTarget.matches(':focus-visible')) setActive(a => a ?? lastWithValue); }}>
      <div className="chart-plot">
        <div className="chart-area">
          <svg width="100%" aria-hidden="true" focusable="false" onPointerLeave={() => setActive(null)}>
            {active != null && <rect className="col" x={p(active * s)} width={p(s)} y="0" height="100%" />}
            {[1, 2, 3, 4].map(k => <line key={k} className="grid" x1="0" x2="100%" y1={p(100 - k * 25)} y2={p(100 - k * 25)} />)}
            <defs><clipPath id={clip}><rect x="0" y="0" width="100%" height="100%" /></clipPath></defs>
            <g clipPath={`url(#${clip})`}>
              {data.map((d, i) => {
                const h = height(d.value);
                if (!h) return null;
                return <rect key={d.date || i} className={cx('bar', i === active && 'on')} x={p(i * s + 0.17 * s)} width={p(0.66 * s)}
                  y={p(100 - h)} height={p(h + 2)} rx={radius} ry={radius} />;
              })}
            </g>
            <line className="grid base" x1="0" x2="100%" y1="100%" y2="100%" />
            {data.map((d, i) => <rect key={`h${i}`} className="hit" x={p(i * s)} width={p(s)} y="0" height="100%" onPointerEnter={() => setActive(i)} />)}
          </svg>
          {cur && (
            <div className="chart-tip" style={tip} aria-hidden="true">
              <div className="chart-tip-value">{format(cur.value)}</div>
              <div className="chart-tip-date">{fmtDate(cur.date, 'weekday')}</div>
            </div>
          )}
        </div>
        <div className="chart-y" aria-hidden="true">
          {[0, 1, 2, 3, 4].map(k => <span key={k} style={{ top: p(100 - k * 25) }}>{formatAxis(+(step * k).toPrecision(12))}</span>)}
        </div>
      </div>
      <div className="chart-x" aria-hidden="true">
        {ticks.filter(i => data[i]).map(i => (
          <span key={i} className={cx(i === 0 && 'first', i === n - 1 && 'last', n === 30 && (i === 7 || i === 21) && 'tick-minor')}
            style={{ left: i === 0 ? 0 : i === n - 1 ? '100%' : p((i + 0.5) * s) }}>{fmtDate(data[i].date, 'day')}</span>
        ))}
      </div>
      <span className="sr-only" aria-live="polite">{cur ? `${format(cur.value)}, ${fmtDate(cur.date, 'weekday')}` : ''}</span>
      {/* In a div: a table ignores height: 1px, so .sr-only on the table itself would keep its full height. */}
      <div className="sr-only">
        <table>
          <caption>{label}</caption>
          <thead><tr><th scope="col">Date</th><th scope="col">{label}</th></tr></thead>
          <tbody>{data.map((d, i) => <tr key={d.date || i}><td>{fmtDate(d.date, 'date')}</td><td>{format(d.value)}</td></tr>)}</tbody>
        </table>
      </div>
    </div>
  );
};

/* ── Layout ─────────────────────────────────────────────────────────────── */
const skipToMain = e => {
  e.preventDefault();   // a hash link would change the route
  const main = document.getElementById('main');
  if (!main) return;
  if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
  main.focus();
};
// column: the bar's content lines up with the 880px task column (Deploy, Settings) instead of the 1120px page.
const TopBar = ({ brand, children, right, column }) => (
  <header className={cx('topbar', column && 'column')}>
    <a className="skip" href="#main" onClick={skipToMain}>Skip to content</a>
    <div className="wrap">
      {brand}
      <div className="topbar-main">{children}</div>
      {right && <div className="topbar-right">{right}</div>}
    </div>
  </header>
);
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
// The phone menu: a panel from the top, or with drawer, from the left. Focus stays inside while it is open and
// returns to the opener.
const Sheet = ({ open, onClose, label, brand, drawer, children }) => {
  const ref = useRef();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    const root = document.documentElement;
    root.classList.add('sheet-open');
    const all = () => [...(ref.current?.querySelectorAll(FOCUSABLE) || [])];
    const body = ref.current?.querySelector('.sheet-body');
    (body?.querySelector('[aria-current="page"], [aria-pressed="true"]') || body?.querySelector(FOCUSABLE) || all()[0])?.focus();
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); closeRef.current?.(); return; }
      if (e.key !== 'Tab') return;
      const els = all();
      if (!els.length) return;
      const first = els[0], last = els[els.length - 1];
      if (e.shiftKey && (document.activeElement === first || !ref.current.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !ref.current.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      root.classList.remove('sheet-open');
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return (
    <>
      <div className="sheet-backdrop" onClick={() => closeRef.current?.()} />
      <div ref={ref} className={cx('sheet', drawer && 'drawer')} role="dialog" aria-modal="true" aria-label={label}>
        <div className="sheet-head">{brand}<IconButton label="Close menu" icon="x" size="lg" tip="bottom-end" onClick={() => closeRef.current?.()} /></div>
        <div className="sheet-body">{children}</div>
      </div>
    </>
  );
};

/* The app frame: a sidebar with the brand, a switch (the workspace, say), the nav, and a foot (who is signed in).
   Below 960px, a bar whose menu button opens the same sidebar as a drawer. Both are in the page and CSS shows
   one, so the first paint matches the loading screen. nav: [{ key, label, icon, href }]. drawerSwitch: the
   switch as it shows in the drawer, when a menu there would be awkward. */
const SideNav = ({ items, active, label, onSelect }) => (
  <nav className="side-nav" aria-label={label}>
    {items.map(it => (
      <a key={it.key} href={it.href || `#${it.key}`} aria-current={it.key === active ? 'page' : undefined}
        onClick={e => { if (onSelect && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) onSelect(it.key, e); }}>
        {it.icon && <Icon name={it.icon} />}<span>{it.label}</span>
      </a>
    ))}
  </nav>
);
const AppShell = ({ brand, sideSwitch, drawerSwitch, nav, active, navLabel = 'Main', foot, children }) => {
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!narrow) setOpen(false); }, [narrow]);
  const close = () => setOpen(false);
  return (
    <div className="shell">
      <a className="skip" href="#main" onClick={skipToMain}>Skip to content</a>
      <aside className="side">
        <div className="side-brand">{brand}</div>
        {sideSwitch && <div className="side-switch">{sideSwitch}</div>}
        <SideNav items={nav} active={active} label={navLabel} />
        {foot && <div className="side-foot">{foot}</div>}
      </aside>
      <header className="shell-bar">
        <IconButton label="Open menu" icon="menu" size="lg" tip="bottom-start" aria-expanded={open} onClick={() => setOpen(true)} />
        {brand}
      </header>
      <Sheet open={open} onClose={close} label="Menu" brand={brand} drawer>
        {(drawerSwitch || sideSwitch) && <div className="side-switch">{drawerSwitch || sideSwitch}</div>}
        <SideNav items={nav} active={active} label={navLabel} onSelect={close} />
        {foot && <div className="side-foot">{foot}</div>}
      </Sheet>
      <div className="shell-main">{children}</div>
    </div>
  );
};
// The signed-in person at the foot of the sidebar, with Sign out.
const SideAccount = ({ user, onSignOut }) => (
  <div className="side-acct">
    <span className="avatar" aria-hidden="true">{initials(user)}</span>
    <Account user={user} />
    <IconButton label="Sign out" icon="sign-out" tip="top-end" onClick={onSignOut} />
  </div>
);
const SheetDivider = () => <div className="sheet-divider" role="separator" />;
// One choice from a list, as rows in the phone sheet: items [{ key, label, selected, onSelect }]. Plain buttons
// in a labelled group (aria-pressed marks the chosen one), so Tab moves through them as through the nav links.
const SheetChoices = ({ label, items }) => (
  <div className="sheet-group" role="group" aria-label={label}>
    {items.map(it => (
      <button key={it.key} type="button" className="menu-item" aria-pressed={!!it.selected} onClick={it.onSelect}>
        <span className="menu-text plain"><span className="menu-label">{it.label}</span></span>
        {it.selected && <Icon name="check" className="menu-check" />}
      </button>
    ))}
  </div>
);
// The signed-in person: the name and email, each once. With no real name, the email alone, in the name's colour.
const Account = ({ user }) => {
  const name = displayName(user);
  return (
    <div className="acct">
      {name && <div className="acct-name" title={name}>{name}</div>}
      <div className={cx('acct-mail', !name && 'only')} title={user.email}>{user.email}</div>
    </div>
  );
};
// The round initials button and its menu: who is signed in, then items (Sign out, say).
const AccountMenu = ({ user, items }) => (
  <Dropdown align="end" label="Account" header={<Account user={user} />} items={items}
    trigger={p => <button type="button" className="avatar" aria-label="Account" {...p}>{initials(user)}</button>} />
);
// Full-screen message: sign-in, no workspace, no access, a load failure. The homepage arches stand on the
// content, so the mark stays in the inner doorway at any screen height.
const Doorway = ({ title, children, actions }) => (
  <main className="doorway" id="main">
    <div className="doorway-inner">
      <svg className="arches" viewBox="0 0 1400 900" preserveAspectRatio="xMidYMin slice" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true" focusable="false">
        <path d="M460 900V420a240 240 0 0 1 480 0V900" />
        <path d="M340 900V420a360 360 0 0 1 720 0V900" />
        <path d="M220 900V420a480 480 0 0 1 960 0V900" />
      </svg>
      <Mark size={48} className="doorway-mark" />
      <h1 tabIndex={-1}>{title}</h1>
      {children && <div className="doorway-text">{children}</div>}
      {actions && <div className="doorway-actions">{actions}</div>}
    </div>
  </main>
);
// The server's loading markup, rendered again so loading and the first render look the same.
const BootSkeleton = () => <div className="boot" dangerouslySetInnerHTML={{ __html: BOOT_HTML }} />;
const mount = element => ReactDOM.createRoot(document.getElementById('root')).render(<div className="app">{element}</div>);
