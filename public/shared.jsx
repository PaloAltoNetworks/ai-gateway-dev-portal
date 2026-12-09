// Shared UI: theme, formatting, the API helper, building blocks and the page shell.
// The servers inline this file into each page. Keep it free of anything page-specific.
const { useState, useEffect, useCallback, useMemo } = React;
const {
  Alert, Avatar, Button, Card, Col, ConfigProvider, Drawer, Dropdown, Empty, Flex, Grid,
  Layout, Menu, Result, Row, Segmented, Space, Table, Tag, Tooltip, Typography, App: AntApp, message, theme,
} = antd;
const { Text } = Typography;
// Only the user portal loads Recharts; the console pages draw no chart.
const { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip: RTooltip, ResponsiveContainer } = window.Recharts || {};

const PRODUCT = 'AI User Portal';

/* ── Design system ──────────────────────────────────────────────────────── */
// One palette for both apps. antd gets the hex values (it derives hover and active shades from them);
// inline styles use the CSS variables in C, so they follow the light or dark scheme without a re-render.
const AIUP = {
  fontSans: '"Geist", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  fontMono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, monospace',
  light: {
    bg: '#FAFAFA', surface: '#FFFFFF', raised: '#F4F4F5', line: '#E7E7EA', line2: '#D4D4D8',
    ink: '#0B0B0D', ink2: '#52525B', muted: '#6B6B74',
    accent: '#3451E0', accentHover: '#2A44C4', accentInk: '#FFFFFF', accentSoft: '#EEF1FE',
    success: '#18794A', warning: '#A15C00', danger: '#C2362B',
    successSoft: '#EAF6EF', warningSoft: '#FFF5E0', dangerSoft: '#FDEEEC',
  },
  dark: {
    bg: '#0B0B0D', surface: '#141417', raised: '#1C1C20', line: '#26262B', line2: '#34343A',
    ink: '#EDEDF0', ink2: '#B4B4BC', muted: '#8B8B94',
    accent: '#7C94FF', accentHover: '#93A7FF', accentInk: '#0B0B0D', accentSoft: '#1A1F3A',
    success: '#4ADE80', warning: '#FBBF24', danger: '#F87171',
    successSoft: '#10241A', warningSoft: '#261D0A', dangerSoft: '#2A1414',
  },
};
const cssVar = k => `--${k.replace(/([A-Z])/g, '-$1').replace(/(\D)(\d)/, '$1-$2').toLowerCase()}`;
const C = Object.fromEntries(Object.keys(AIUP.light).map(k => [k, `var(${cssVar(k)})`]));
C.mono = AIUP.fontMono;

const makeTheme = mode => {
  const c = AIUP[mode];
  return {
    algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: c.accent, colorLink: c.accent, colorLinkHover: c.accentHover, colorInfo: c.accent,
      colorSuccess: c.success, colorWarning: c.warning, colorError: c.danger,
      colorSuccessBg: c.successSoft, colorWarningBg: c.warningSoft, colorErrorBg: c.dangerSoft,
      colorSuccessBorder: c.successSoft, colorWarningBorder: c.warningSoft, colorErrorBorder: c.dangerSoft,
      colorInfoBg: c.accentSoft, colorInfoBorder: c.accentSoft,
      colorBgLayout: c.bg, colorBgContainer: c.surface, colorBgElevated: c.surface,
      colorText: c.ink, colorTextHeading: c.ink, colorTextSecondary: c.ink2,
      colorTextTertiary: c.muted, colorTextDescription: c.muted, colorTextPlaceholder: c.muted,
      colorBorder: c.line2, colorBorderSecondary: c.line, colorSplit: c.line,
      colorFillTertiary: c.raised, colorFillQuaternary: c.raised, colorFillAlter: c.raised,
      controlItemBgHover: c.raised, controlItemBgActive: c.accentSoft, controlOutline: c.accentSoft,
      fontFamily: AIUP.fontSans, fontFamilyCode: AIUP.fontMono,
      fontSize: 14, fontSizeSM: 12, fontSizeLG: 16,
      fontSizeHeading1: 28, fontSizeHeading2: 20, fontSizeHeading3: 16, fontWeightStrong: 600,
      lineHeight: 20 / 14,
      borderRadius: 6, borderRadiusSM: 6, borderRadiusLG: 14, borderRadiusXS: 4,
      controlHeight: 36, controlHeightSM: 28, controlHeightLG: 40,
      boxShadow: mode === 'dark'
        ? '0 1px 2px rgba(0,0,0,.3), 0 8px 24px -12px rgba(0,0,0,.6)'
        : '0 1px 2px rgba(11,11,13,.04), 0 8px 24px -12px rgba(11,11,13,.10)',
      boxShadowSecondary: mode === 'dark'
        ? '0 2px 4px rgba(0,0,0,.3), 0 24px 48px -24px rgba(0,0,0,.7)'
        : '0 2px 4px rgba(11,11,13,.04), 0 24px 48px -24px rgba(11,11,13,.18)',
      motionDurationMid: '0.16s', motionEaseInOut: 'cubic-bezier(.2,.7,.2,1)',
      wireframe: false,
    },
    components: {
      Layout: {
        bodyBg: c.bg, headerBg: c.surface, siderBg: c.surface, lightSiderBg: c.surface,
        headerHeight: 56, headerPadding: '0 24px', headerColor: c.ink,
      },
      Menu: {
        itemBg: 'transparent', subMenuItemBg: 'transparent',
        itemColor: c.ink2, itemHoverColor: c.ink, itemHoverBg: c.raised,
        itemSelectedColor: c.accent, itemSelectedBg: c.raised, itemActiveBg: c.raised,
        itemHeight: 36, itemBorderRadius: 6, itemMarginInline: 0, itemMarginBlock: 2, itemPaddingInline: 10,
        iconSize: 16, iconMarginInlineEnd: 10, activeBarBorderWidth: 0,
        horizontalItemSelectedColor: c.ink, horizontalItemHoverColor: c.ink,
        horizontalLineHeight: '54px', activeBarHeight: 2,
      },
      Card: {
        headerBg: 'transparent', headerFontSize: 15, headerFontSizeSM: 14, headerHeight: 52,
        paddingLG: 20, extraColor: c.muted,
      },
      Button: {
        fontWeight: 500, paddingInline: 14, contentFontSize: 14, primaryColor: c.accentInk,
        primaryShadow: 'none', defaultShadow: 'none', dangerShadow: 'none',
        defaultBg: c.surface, defaultColor: c.ink, defaultBorderColor: c.line2,
        defaultHoverBg: c.surface, defaultHoverColor: c.ink, defaultHoverBorderColor: c.muted,
      },
      Input: {
        paddingInline: 12, hoverBorderColor: c.muted, activeBorderColor: c.accent,
        activeShadow: `0 0 0 3px ${c.accentSoft}`,
      },
      InputNumber: { hoverBorderColor: c.muted, activeBorderColor: c.accent, activeShadow: `0 0 0 3px ${c.accentSoft}` },
      Select: { optionSelectedBg: c.accentSoft },
      Table: {
        headerBg: 'transparent', headerColor: c.muted, headerSplitColor: 'transparent',
        headerSortActiveBg: c.raised, headerSortHoverBg: c.raised,
        rowHoverBg: c.raised, borderColor: c.line, footerBg: 'transparent',
        cellPaddingBlock: 12, cellPaddingInline: 16, cellFontSize: 14,
      },
      Segmented: {
        trackBg: c.raised, trackPadding: 3,
        itemColor: c.ink2, itemHoverColor: c.ink, itemHoverBg: 'transparent', itemActiveBg: 'transparent',
        itemSelectedBg: c.surface, itemSelectedColor: c.ink,
        borderRadius: 10, borderRadiusSM: 7, controlHeight: 38,
      },
      Tag: { defaultBg: c.raised, defaultColor: c.ink2 },
    },
  };
};
const THEMES = { light: makeTheme('light'), dark: makeTheme('dark') };

// The CSS variables behind C, plus base styles. Injected once, so both apps share one source.
(() => {
  const vars = c => Object.entries(c).map(([k, v]) => `${cssVar(k)}:${v};`).join('');
  const css = `
:root{${vars(AIUP.light)}color-scheme:light}
@media (prefers-color-scheme: dark){:root{${vars(AIUP.dark)}color-scheme:dark}}
html,body{margin:0;background:var(--bg);color:var(--ink);font-family:${AIUP.fontSans};-webkit-font-smoothing:antialiased}
::selection{background:var(--accent-soft)}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:8px;border:2px solid transparent;background-clip:padding-box}
::-webkit-scrollbar-track{background:transparent}
.aiup-sk{display:block;border-radius:6px;background:var(--raised);animation:aiup-sk 1.6s ease-in-out infinite alternate}
@keyframes aiup-sk{to{opacity:.55}}
@media (prefers-reduced-motion: reduce){.aiup-sk{animation:none}}
.aiup-card>.ant-card-head .ant-card-head-wrapper{flex-wrap:wrap;row-gap:8px;padding:10px 0}
.aiup-card>.ant-card-head .ant-card-head-title{white-space:normal;flex:1 1 auto}
.aiup-card>.ant-card-head .ant-card-extra{margin-inline-start:auto}
.aiup-card{overflow:hidden}
.aiup-card>.ant-card-head{border-bottom:none}
@media (max-width:767px){.aiup-card>.ant-card-head{padding:0 16px}}
.aiup-link{color:var(--accent);font-weight:500;text-decoration:none;display:inline-flex;align-items:center;gap:6px}
.aiup-link:hover{color:var(--accent-hover)}
.aiup-link:focus-visible,.aiup-plain:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.aiup-plain{all:unset;cursor:pointer;box-sizing:border-box}
.aiup-nav.ant-menu-horizontal>.ant-menu-item-selected::after,.aiup-nav.ant-menu-horizontal>.ant-menu-item:hover::after{border-bottom-color:var(--accent)!important}
.aiup-nav.ant-menu-horizontal>.ant-menu-item:not(.ant-menu-item-selected):hover::after{border-bottom-color:var(--line-2)!important}
`;
  const s = document.createElement('style');
  s.textContent = css;
  document.head.appendChild(s);
})();

const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const useMode = () => {
  const [dark, setDark] = useState(() => !!darkQuery?.matches);
  useEffect(() => {
    if (!darkQuery) return;
    const on = e => setDark(e.matches);
    darkQuery.addEventListener('change', on);
    return () => darkQuery.removeEventListener('change', on);
  }, []);
  return dark ? 'dark' : 'light';
};

// Toasts from plain functions (copy) use the themed instance once the app has mounted.
let toast = null;
const ToastBridge = () => { toast = AntApp.useApp().message; return null; };
const AppRoot = ({ children }) => {
  const mode = useMode();
  return <ConfigProvider theme={THEMES[mode]}><AntApp><ToastBridge />{children}</AntApp></ConfigProvider>;
};

/* ── Formatting ─────────────────────────────────────────────────────────── */
const fmtUsd = n => `$${n.toLocaleString(undefined, { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const fmtNum = n => n.toLocaleString();
const fmtCompact = n => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const fmtTrend = (cur, prev) => {
  if (!prev) return null;
  const pct = ((cur - prev) / prev) * 100;
  return `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(1)}%`;
};
const initials = n => n.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(p => p[0].toUpperCase()).join('');
const copy = text => navigator.clipboard.writeText(text).then(
  () => (toast || message).success('Copied'), () => (toast || message).error('Could not copy'));

/* ── API ────────────────────────────────────────────────────────────────── */
// The user portal only reads, so the helper only GETs. The user portal's session is a cookie; the admin
// console's pages set window.apiHeaders to send their session token instead (see console.jsx).
const api = async path => {
  const r = await fetch(path, { headers: window.apiHeaders?.() || {} });
  if (r.status === 401) { window.dispatchEvent(new Event('signed-out')); throw new Error('Signed out'); }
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

/* ── Primitives ─────────────────────────────────────────────────────────── */
// The mark: a doorway with a person in it. One colour, from currentColor.
const Mark = ({ size = 22, style }) => (
  <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true" focusable="false"
    style={{ color: C.accent, flex: 'none', display: 'block', ...style }}>
    <path d="M7 27.25V13.75a9 9 0 0 1 18 0v13.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    <path d="M16 13a3.25 3.25 0 1 1 0 6.5a3.25 3.25 0 1 1 0-6.5ZM10.5 27.25a5.5 5.5 0 0 1 11 0Z" fill="currentColor" />
  </svg>
);
const Brand = ({ name = PRODUCT, size = 22 }) => (
  <Flex align="center" gap={10} style={{ minWidth: 0 }}>
    <Mark size={size} />
    {name && <span style={{ fontSize: 15, fontWeight: 600, color: C.ink, letterSpacing: '-0.01em',
      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>}
  </Flex>
);

// A calm placeholder block. No spinner, no shimmer: a slow fade.
const Sk = ({ h = 12, w = '100%', style }) => <span className="aiup-sk" style={{ height: h, width: w, ...style }} />;
const SkLines = ({ rows = 3 }) => (
  <Flex vertical gap={12} style={{ padding: 20 }} aria-busy="true" aria-label="Loading">
    {Array.from({ length: rows }, (_, i) => <Sk key={i} h={i ? 12 : 16} w={i ? `${90 - i * 12}%` : '40%'} />)}
  </Flex>
);

const Loaded = ({ state, children, rows }) => state.error
  ? <SectionCard bodyPad={0}><Result status="warning" title="Could not load this"
      subTitle={state.error.message} extra={<Button onClick={state.reload}>Try again</Button>} /></SectionCard>
  : state.data === undefined ? <SectionCard bodyPad={0}><SkLines rows={rows} /></SectionCard>
  : children(state.data);

/* Below md (768px) is "mobile": stacked layouts, smaller paddings. Below lg (992px) the sidebar becomes a drawer. */
// useBreakpoint is empty on the first render; fall back to the window width so layouts do not flash.
const useIsMobile = () => !(Grid.useBreakpoint().md ?? window.innerWidth >= 768);
/* Tablet and up: a table that scrolls sideways inside its card instead of stretching the page.
   Phones: one stacked card per row, built from the same column definitions. The first column is the
   card title, a column with key 'actions' sits beside it, and the rest become label/value pairs. */
const ResponsiveTable = ({ columns, dataSource, rowKey, emptyText }) => {
  const mobile = useIsMobile();
  if (!mobile) return <Table dataSource={dataSource} columns={columns} rowKey={rowKey} pagination={false}
    scroll={{ x: 'max-content' }} locale={emptyText && { emptyText }} />;
  const cell = (c, r, i) => (c.render ? c.render(r[c.dataIndex], r, i) : r[c.dataIndex]);
  // No column headers to click on a phone, so apply the default sort up front.
  const sortCol = columns.find(c => c.sorter && c.defaultSortOrder);
  const rows = sortCol ? [...dataSource].sort((a, b) =>
    sortCol.defaultSortOrder === 'descend' ? sortCol.sorter(b, a) : sortCol.sorter(a, b)) : dataSource;
  if (!rows.length) return <div style={{ padding: 24 }}>{emptyText || <Empty />}</div>;
  const [head, ...rest] = columns;
  const actions = rest.find(c => c.key === 'actions');
  const fields = rest.filter(c => c !== actions);
  return rows.map((r, i) => (
    <div key={r[rowKey]} style={{ padding: 16, borderTop: `1px solid ${C.line}` }}>
      <Flex justify="space-between" align="flex-start" gap={8}>
        <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{cell(head, r, i)}</div>
        {actions && <div style={{ flex: 'none' }}>{cell(actions, r, i)}</div>}
      </Flex>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 16, rowGap: 8, marginTop: 12, alignItems: 'center' }}>
        {fields.map(c => [c, cell(c, r, i)]).filter(([, v]) => v != null && v !== '').map(([c, v]) => (
          <React.Fragment key={c.key || c.dataIndex}>
            <Text style={{ fontSize: 12, color: C.muted }}>{c.title}</Text>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{v}</div>
          </React.Fragment>
        ))}
      </div>
    </div>
  ));
};

const PageHeader = ({ title, description, extra }) => {
  const mobile = useIsMobile();
  return (
    <Flex justify="space-between" align="flex-end" gap={16} wrap="wrap">
      <div style={{ minWidth: 0, flex: '1 1 260px' }}>
        <h1 style={{ margin: 0, fontSize: mobile ? 24 : 28, lineHeight: mobile ? '30px' : '34px', fontWeight: 600,
          color: C.ink, letterSpacing: '-0.02em' }}>{title}</h1>
        {description && <div style={{ fontSize: 15, lineHeight: '24px', color: C.ink2, marginTop: 6 }}>{description}</div>}
      </div>
      {extra}
    </Flex>
  );
};

const SectionCard = ({ title, extra, children, style, bodyPad = 0 }) => (
  <Card className="aiup-card" title={title} extra={extra} bordered style={style}
    styles={{ body: { padding: bodyPad } }}>{children}</Card>
);

const StatTile = ({ label, value, trend, sub }) => (
  <Card bordered styles={{ body: { padding: '16px 18px' } }} style={{ height: '100%' }}>
    <div style={{ fontSize: 13, color: C.muted }}>{label}</div>
    <div style={{ marginTop: 6, fontSize: 24, lineHeight: '30px', fontWeight: 600, color: C.ink,
      letterSpacing: '-0.01em', fontVariantNumeric: 'tabular-nums' }}>{value}</div>
    {(trend || sub) && <div style={{ fontSize: 12, lineHeight: '16px', color: C.muted, marginTop: 2 }}>
      {trend && <span style={{ color: C.ink2, fontWeight: 500 }}>{trend}</span>}{trend && sub ? ' ' : ''}{sub}
    </div>}
  </Card>
);

/* A block of code with its name (a file name, or "Terminal") and an icon-only Copy.
   copyText: what Copy puts on the clipboard when the block shows something else (a masked preview).
   wrap={false} keeps lines whole and scrolls sideways, for files where indentation matters. */
const CodeBlock = ({ children, label = 'Terminal', mono = true, wrap = true, actions, copyText, maxHeight }) => (
  <div style={{ background: C.raised, border: `1px solid ${C.line}`, borderRadius: 10, overflow: 'hidden', minWidth: 0 }}>
    <Flex justify="space-between" align="center" gap={8}
      style={{ minHeight: 36, padding: '0 6px 0 14px', borderBottom: `1px solid ${C.line}` }}>
      <span style={{ fontFamily: mono ? C.mono : undefined, fontSize: mono ? 12.5 : 13, color: C.ink2, minWidth: 0, overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      <Flex align="center" gap={2} style={{ flex: 'none' }}>
        {actions}
        <Tooltip title="Copy"><Button size="small" type="text" aria-label="Copy" icon={<icons.CopyOutlined />}
          style={{ color: C.muted }} onClick={() => copy(copyText ?? children)} /></Tooltip>
      </Flex>
    </Flex>
    <pre style={{ margin: 0, padding: 14, whiteSpace: wrap ? 'pre-wrap' : 'pre', overflowWrap: wrap ? 'anywhere' : 'normal',
      overflow: wrap ? (maxHeight ? 'auto' : 'visible') : 'auto', maxHeight,
      fontFamily: C.mono, fontSize: 12.5, lineHeight: '21px', color: C.ink }}>{children}</pre>
  </div>
);

const KeyPill = ({ value }) => (
  <Flex align="center" gap={4} style={{ background: C.raised, border: `1px solid ${C.line}`,
    borderRadius: 6, padding: '2px 4px 2px 10px', width: 'fit-content', maxWidth: '100%' }}>
    <Text style={{ fontFamily: C.mono, fontSize: 12.5, color: C.ink, wordBreak: 'break-all' }}>{value}</Text>
    <Button size="small" type="text" aria-label="Copy" icon={<icons.CopyOutlined />} style={{ color: C.muted, flex: 'none' }} onClick={() => copy(value)} />
  </Flex>
);

const STATUS_META = {
  active:    { color: C.success, label: 'Active' },
  exhausted: { color: C.warning, label: 'Exhausted' },
  available: { color: C.success, label: 'Available' },
};
const StatusTag = ({ status }) => {
  const s = STATUS_META[status] || { color: C.muted, label: status || 'Unknown' };
  return (
    <Flex align="center" gap={6} style={{ whiteSpace: 'nowrap' }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: s.color, flexShrink: 0 }} />
      <Text style={{ color: C.ink, textTransform: STATUS_META[status] ? 'none' : 'capitalize' }}>{s.label}</Text>
    </Flex>
  );
};

/* Numbered steps: a circle, a title and the step's content. done shows a check. */
const StepList = ({ items }) => {
  const mobile = useIsMobile();
  return (
    <Flex vertical gap={mobile ? 24 : 28}>
      {items.filter(Boolean).map((it, i) => (
        <div key={i} style={{ display: 'grid', gridTemplateColumns: '28px minmax(0, 1fr)', columnGap: mobile ? 12 : 16 }}>
          <span style={{ width: 28, height: 28, borderRadius: '50%', display: 'grid', placeItems: 'center', fontSize: 13, fontWeight: 500,
            border: `1px solid ${it.done ? 'transparent' : C.line2}`, background: it.done ? C.successSoft : C.surface,
            color: it.done ? C.success : C.ink2 }}>{it.done ? <icons.CheckOutlined /> : i + 1}</span>
          <div style={{ minWidth: 0, opacity: it.locked ? 0.5 : 1 }}>
            <h2 style={{ margin: 0, fontSize: 16, lineHeight: '28px', fontWeight: 600, color: C.ink, letterSpacing: '-0.01em' }}>{it.title}</h2>
            {it.text && <div style={{ fontSize: 14, lineHeight: '22px', color: C.ink2, marginTop: 2 }}>{it.text}</div>}
            {it.body && <Flex vertical gap={10} style={{ marginTop: 10 }}>{it.body}</Flex>}
          </div>
        </div>
      ))}
    </Flex>
  );
};

/* ── Usage chart: one series, one axis ──────────────────────────────────── */
const UsageChart = ({ data, metric }) => {
  const mobile = useIsMobile();
  const c = AIUP[useMode()];
  const cost = metric === 'cost';
  const tick = { fontSize: 12, fill: c.muted };
  return (
    <ResponsiveContainer width="100%" height={mobile ? 200 : 240}>
      <BarChart data={data} margin={{ top: 8, right: 0, left: 0, bottom: 0 }} barCategoryGap="20%">
        <CartesianGrid stroke={c.line} vertical={false} />
        <XAxis dataKey="date" tick={tick} axisLine={false} tickLine={false} minTickGap={24} />
        <YAxis orientation="right" tick={tick} axisLine={false} tickLine={false} width={mobile ? 40 : 52}
          tickFormatter={v => (cost ? `$${fmtCompact(v)}` : fmtCompact(v))} />
        <RTooltip cursor={{ fill: c.raised }} separator=" "
          contentStyle={{ fontSize: 12, border: `1px solid ${c.line}`, borderRadius: 10, background: c.surface, color: c.ink, boxShadow: 'none' }}
          labelStyle={{ color: c.muted, marginBottom: 2 }} itemStyle={{ color: c.ink, padding: 0 }}
          formatter={v => [cost ? fmtUsd(v) : fmtNum(v), cost ? 'Spend' : 'Requests']} />
        <Bar dataKey={metric} fill={c.accent} radius={[3, 3, 0, 0]} maxBarSize={28} isAnimationActive={false} />
      </BarChart>
    </ResponsiveContainer>
  );
};

/* ── Shell (user portal) ────────────────────────────────────────────────── */
const WorkspaceSwitcher = ({ ws, workspaces, onChange }) => (
  <Dropdown trigger={['click']} disabled={workspaces.length < 2} menu={{
    items: workspaces.map(w => ({ key: w.id, label: w.name })), selectedKeys: [ws.id],
    onClick: ({ key }) => onChange(key) }}>
    <Button block aria-label={`Workspace: ${ws.name}`} style={{ padding: '0 10px' }}>
      <Flex justify="space-between" align="center" gap={8} style={{ width: '100%', minWidth: 0 }}>
        <Text style={{ fontWeight: 500 }} ellipsis>{ws.name}</Text>
        {workspaces.length > 1 && <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"
          strokeLinecap="round" strokeLinejoin="round" style={{ color: C.muted, flex: 'none' }} aria-hidden="true">
          <path d="m5 6.5 3-3 3 3M5 9.5l3 3 3-3" /></svg>}
      </Flex>
    </Button>
  </Dropdown>
);

/* The account row at the foot of the sidebar, with sign-out. */
const AccountMenu = ({ user }) => (
  <Dropdown trigger={['click']} menu={{ items: [{ key: 'out', icon: <icons.LogoutOutlined />, label: 'Sign out' }],
    onClick: () => { window.location.href = '/auth/logout'; } }}>
    <button type="button" className="aiup-plain" style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '4px 8px', borderRadius: 6 }}>
      <Avatar size={30} style={{ background: C.raised, color: C.ink2, fontWeight: 600, fontSize: 11, flex: 'none' }}>{initials(user.name)}</Avatar>
      <span style={{ minWidth: 0, display: 'block' }}>
        <span style={{ display: 'block', fontSize: 13, fontWeight: 500, color: C.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.name}</span>
        <span style={{ display: 'block', fontSize: 12, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.email}</span>
      </span>
    </button>
  </Dropdown>
);

/* The sidebar body, shared by the desktop Sider and the mobile Drawer. onClose shows a close button (drawer only). */
const SidebarContent = ({ me, ws, nav, onWorkspaceChange, active, onNavSelect, onClose }) => (
  <Flex vertical gap={18} style={{ height: '100%', padding: '18px 12px 14px', boxSizing: 'border-box' }}>
    <Flex align="center" justify="space-between" gap={8} style={{ padding: '4px 8px' }}>
      <Brand name={me.config.portalName} />
      {onClose && <Button type="text" size="small" aria-label="Close navigation" onClick={onClose}
        icon={<icons.CloseOutlined />} style={{ color: C.muted, flex: 'none' }} />}
    </Flex>
    {ws && <WorkspaceSwitcher ws={ws} workspaces={me.workspaces} onChange={onWorkspaceChange} />}
    <Menu mode="inline" inlineIndent={10} selectedKeys={[active]} style={{ borderInlineEnd: 'none', flex: 1, background: 'transparent' }}
      items={nav.map(n => ({ key: n.key, icon: n.icon, label: n.label }))} onClick={({ key }) => onNavSelect(key)} />
    {me.user && <div style={{ borderTop: `1px solid ${C.line}`, paddingTop: 12 }}><AccountMenu user={me.user} /></div>}
  </Flex>
);

/* lg and up: a fixed sidebar. Below lg: a top bar with a menu button that opens the same sidebar in a drawer. */
const DRAWER_BELOW = 992;
const Shell = ({ me, ws, nav, onWorkspaceChange, active, onNavSelect, children }) => {
  const desktop = Grid.useBreakpoint().lg ?? window.innerWidth >= DRAWER_BELOW;
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (desktop) setOpen(false); }, [desktop]);
  const side = { me, ws, nav, active,
    onNavSelect: key => { setOpen(false); onNavSelect(key); },
    onWorkspaceChange: id => { setOpen(false); onWorkspaceChange(id); } };
  return (
    <Layout style={{ minHeight: '100vh' }}>
      {desktop ? (
        <Layout.Sider width={232} style={{ borderRight: `1px solid ${C.line}`, position: 'sticky', top: 0, height: '100vh' }}>
          <SidebarContent {...side} />
        </Layout.Sider>
      ) : (
        <Drawer open={open} onClose={() => setOpen(false)} placement="left" width={272} closable={false}
          styles={{ body: { padding: 0 } }}>
          <SidebarContent {...side} onClose={() => setOpen(false)} />
        </Drawer>
      )}
      <Layout style={{ minWidth: 0 }}>
        {!desktop && (
          <Flex align="center" gap={8} style={{ position: 'sticky', top: 0, zIndex: 10, height: 56, padding: '0 12px',
            background: C.surface, borderBottom: `1px solid ${C.line}` }}>
            <Button type="text" aria-label="Open navigation" onClick={() => setOpen(true)}
              icon={<icons.MenuOutlined style={{ fontSize: 16 }} />} style={{ color: C.ink, flex: 'none' }} />
            <Brand name={me.config.portalName} />
          </Flex>
        )}
        <Layout.Content style={{ padding: mobile ? '24px 16px 40px' : '32px 28px 48px', minWidth: 0 }}>
          <div style={{ maxWidth: 1080, margin: '0 auto' }}>{children}</div>
        </Layout.Content>
      </Layout>
    </Layout>
  );
};

/* ── Sign-in ────────────────────────────────────────────────────────────── */
const LoginScreen = ({ portalName, error, loginHref }) => {
  const [loading, setLoading] = useState(false);
  return (
    <Centered>
      <Flex vertical align="center" gap={28} style={{ width: '100%', maxWidth: 360, textAlign: 'center' }}>
        <Mark size={44} />
        <div>
          <h1 style={{ margin: 0, fontSize: 24, lineHeight: '30px', fontWeight: 600, color: C.ink, letterSpacing: '-0.02em' }}>{portalName}</h1>
          <div style={{ fontSize: 15, lineHeight: '24px', color: C.ink2, marginTop: 6 }}>Sign in with your company account.</div>
        </div>
        {error && <Alert type="error" showIcon message={error} style={{ width: '100%', textAlign: 'left' }} />}
        <Button type="primary" block size="large" loading={loading}
          onClick={() => { setLoading(true); window.location.href = loginHref; }}>
          Sign in with SSO
        </Button>
      </Flex>
    </Centered>
  );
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

const LoadError = ({ message, onRetry }) => (
  <Centered><Result status="warning" title="Could not load" subTitle={message}
    extra={<Button onClick={onRetry}>Try again</Button>} /></Centered>
);

/* Remembers the chosen workspace under storageKey. */
const useWorkspace = (storageKey, workspaces) => {
  const [id, setId] = useState(() => { try { return localStorage.getItem(storageKey); } catch { return null; } });
  const ws = workspaces && (workspaces.find(w => w.id === id) || workspaces[0]);
  const choose = next => { try { localStorage.setItem(storageKey, next); } catch {} setId(next); };
  return [ws, choose];
};

const Centered = ({ children }) => (
  <Flex align="center" justify="center" style={{ minHeight: '100vh', padding: 16, boxSizing: 'border-box' }}>{children}</Flex>
);
