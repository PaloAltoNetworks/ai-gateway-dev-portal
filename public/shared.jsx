// Shared UI: theme, formatting, the API helper, building blocks and the page shell.
// The servers inline this file into each page. Keep it free of anything page-specific.
const { useState, useEffect, useCallback } = React;
const {
  Alert, Avatar, Button, Card, Col, ConfigProvider, Drawer, Dropdown, Empty, Flex, Grid,
  Layout, Menu, Progress, Result, Row, Segmented, Skeleton, Space, Spin,
  Table, Tag, Tooltip, Typography, App: AntApp, message, theme,
} = antd;
const { Text } = Typography;
const { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip: RTooltip, ResponsiveContainer, Legend } = Recharts;

const DP = {
  bg:'#FAFAFA', surface:'#FFFFFF', surfaceAlt:'#FAFAFA', headerBg:'#F5F5F5',
  border:'#DEDEDE', borderInput:'#D9D9D9',
  text:'#072535', textMuted:'#6A6A6A', textDim:'#9F9F9F',
  primary:'#49004B', primaryBright:'#6D2170', primarySoft:'#F3E8F4',
  gold:'#FFD828',
  success:'#1E7C3B', successSoft:'#D8EFDA',
  warning:'#AE5800', warningSoft:'#FFF2E0',
  error:'#DB0000', errorSoft:'#FFEAEA',
  info:'#0229B1', infoSoft:'#E6EAFB',
  chartGreen:'#1E7C3B', chartBlue:'#0229B1', chartGrid:'#EDEDED',
  fontSans:"'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif",
  fontMono:"'DM Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
};
DP.font = DP.fontSans;

const LIGHT_THEME = {
  algorithm: theme.defaultAlgorithm,
  token: {
    colorPrimary: DP.primary, colorLink: DP.primary, colorInfo: DP.primary,
    colorSuccess: DP.success, colorWarning: DP.warning, colorError: DP.error,
    colorBgBase: DP.bg, colorBgContainer: DP.surface, colorTextBase: DP.text,
    colorText: DP.text, colorTextSecondary: DP.textMuted, colorTextTertiary: DP.textDim,
    colorBorder: DP.border, colorBorderSecondary: DP.border,
    borderRadius: 8, fontSize: 13, controlHeight: 34, fontFamily: DP.font,
  },
  components: {
    Table: { headerBg: DP.headerBg, headerColor: DP.textMuted, cellPaddingBlock: 14, cellPaddingInline: 16 },
    Card:  { headerFontSize: 15, paddingLG: 20 },
    Menu:  { itemSelectedBg: DP.surfaceAlt, itemSelectedColor: DP.text, itemHeight: 34, itemHoverBg: DP.surfaceAlt },
    Layout:{ headerBg: DP.surface, siderBg: DP.surface, bodyBg: DP.bg },
    Tag:   { defaultBg: DP.surfaceAlt, defaultColor: DP.textMuted, borderRadiusSM: 4 },
  },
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
const copy = text => navigator.clipboard.writeText(text).then(() => message.success('Copied'));

/* ── API ────────────────────────────────────────────────────────────────── */
// The portal only reads, so the helper only GETs. The developer portal's session is a cookie; the admin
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
    setState(s => ({ data: s.data }));
    api(path).then(data => setState({ data }), error => setState({ error }));
  }, [path]);
  useEffect(() => { setState({}); reload(); }, [reload]);
  return { ...state, reload };
};
const Loaded = ({ state, children }) => state.error
  ? <Card bordered style={{ borderColor: DP.border }}><Result status="warning" title="Could not load this data"
      subTitle={state.error.message} extra={<Button onClick={state.reload}>Try again</Button>} /></Card>
  : state.data === undefined ? <Card bordered style={{ borderColor: DP.border }}><Skeleton active /></Card>
  : children(state.data);

/* ── Primitives ─────────────────────────────────────────────────────────── */
const IconChip = ({ icon, bg, color, size = 40, radius = 10, fontSize = 19 }) => (
  <span style={{ width: size, height: size, borderRadius: radius, flex: 'none',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    background: bg, color, fontSize }}>{icon}</span>
);

const BrandMark = ({ name, size = 28 }) => (
  <div style={{ width: size, height: size, borderRadius: size / 4, background: DP.primary, color: DP.gold, flex: 'none',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: size * 0.47 }}>
    {name.trim()[0]?.toUpperCase()}</div>
);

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
    <div key={r[rowKey]} style={{ padding: 16, borderTop: i ? `1px solid ${DP.border}` : 'none' }}>
      <Flex justify="space-between" align="flex-start" gap={8}>
        <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{cell(head, r, i)}</div>
        {actions && <div style={{ flex: 'none' }}>{cell(actions, r, i)}</div>}
      </Flex>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 16, rowGap: 8, marginTop: 12, alignItems: 'center' }}>
        {fields.map(c => [c, cell(c, r, i)]).filter(([, v]) => v != null && v !== '').map(([c, v]) => (
          <React.Fragment key={c.key || c.dataIndex}>
            <Text style={{ fontSize: 12, color: DP.textMuted }}>{c.title}</Text>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{v}</div>
          </React.Fragment>
        ))}
      </div>
    </div>
  ));
};

const PageHeader = ({ icon, title, description, extra }) => (
  <Flex justify="space-between" align="center" gap={16} wrap="wrap">
    <Flex gap={12} align="center" style={{ minWidth: 0, flex: '1 1 260px' }}>
      {icon && <IconChip icon={icon} bg={DP.primarySoft} color={DP.primary} />}
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: DP.text, letterSpacing: '-0.01em' }}>{title}</div>
        {description && <div style={{ fontSize: 12.5, color: DP.textMuted, marginTop: 2 }}>{description}</div>}
      </div>
    </Flex>
    {extra}
  </Flex>
);

const SectionCard = ({ title, extra, children, style, bodyPad = 0 }) => (
  <Card className="dp-card" title={title} extra={extra} bordered style={{ borderColor: DP.border, ...style }}
    bodyStyle={{ padding: bodyPad }}>{children}</Card>
);

const StatTile = ({ label, value, trend, sub, icon, iconBg, iconColor }) => {
  const down = trend && trend.startsWith('-');
  return (
    <Card bordered style={{ borderColor: DP.border }} bodyStyle={{ padding: 20 }}>
      <Flex vertical gap={6}>
        <Flex justify="space-between" align="flex-start">
          <Text style={{ fontSize: 12, fontWeight: 600, color: DP.textMuted }}>{label}</Text>
          {icon && <IconChip icon={icon} bg={iconBg} color={iconColor} size={30} radius={8} fontSize={15} />}
        </Flex>
        <Flex align="baseline" gap={8}>
          <span style={{ fontSize: 26, fontWeight: 700, color: DP.text, letterSpacing: '-0.01em' }}>{value}</span>
          {trend && (
            <Flex align="center" gap={2} style={{ fontSize: 12, fontWeight: 600, lineHeight: 1,
                    color: down ? DP.error : DP.success }}>
              {down ? <icons.ArrowDownOutlined style={{ fontSize: 10 }} /> : <icons.ArrowUpOutlined style={{ fontSize: 10 }} />}
              {trend.replace(/^[+-]/, '')}
            </Flex>
          )}
        </Flex>
        {sub && <Text style={{ fontSize: 11, color: DP.textDim }}>{sub}</Text>}
      </Flex>
    </Card>
  );
};

const CodeBlock = ({ children, label }) => (
  <div style={{ background: DP.headerBg, border: `1px solid ${DP.border}`, borderRadius: 8, overflow: 'hidden' }}>
    <Flex justify="space-between" align="center" style={{ height: 32, padding: '0 12px', borderBottom: `1px solid ${DP.border}` }}>
      <Text style={{ fontSize: 11, fontWeight: 700, color: DP.textDim, letterSpacing: '0.04em' }}>{label || 'CODE'}</Text>
      <Button size="small" type="text" icon={<icons.CopyOutlined />} style={{ color: DP.textMuted }} onClick={() => copy(children)} />
    </Flex>
    <pre style={{ margin: 0, padding: '14px 16px', overflowX: 'auto', whiteSpace: 'pre-wrap',
                  fontFamily: DP.fontMono, fontSize: 12.5, color: DP.text, lineHeight: 1.7 }}>{children}</pre>
  </div>
);

const KeyPill = ({ value }) => (
  <Flex align="center" gap={8} style={{ background: DP.headerBg, border: `1px solid ${DP.border}`,
    borderRadius: 8, padding: '4px 10px', width: 'fit-content', maxWidth: '100%' }}>
    <Text style={{ fontFamily: DP.fontMono, fontSize: 12, color: DP.textMuted, wordBreak: 'break-all' }}>{value}</Text>
    <Button size="small" type="text" icon={<icons.CopyOutlined />} style={{ color: DP.textMuted }} onClick={() => copy(value)} />
  </Flex>
);

const STATUS_META = {
  active:    { color: DP.success, label: 'Active' },
  exhausted: { color: DP.warning, label: 'Exhausted' },
  available: { color: DP.success, label: 'Available' },
};
const StatusTag = ({ status }) => {
  const s = STATUS_META[status] || { color: DP.textDim, label: status || 'Unknown' };
  return (
    <Flex align="center" gap={6}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: s.color, flexShrink: 0 }} />
      <Text style={{ fontSize: 12.5, color: DP.text, textTransform: STATUS_META[status] ? 'none' : 'capitalize' }}>{s.label}</Text>
    </Flex>
  );
};

/* ── Overview ───────────────────────────────────────────────────────────── */
const CostChart = ({ data }) => {
  const mobile = useIsMobile();
  // Compact ticks and narrow axes so the plot keeps its width on a phone.
  const axis = { tick: { fontSize: 11, fill: DP.textDim }, axisLine: false, tickLine: false, tickFormatter: fmtCompact, width: mobile ? 36 : 56 };
  return (
  <ResponsiveContainer width="100%" height={mobile ? 220 : 280}>
    <LineChart data={data} margin={{ top: 8, right: mobile ? 0 : 16, left: 0, bottom: 0 }}>
      <CartesianGrid stroke={DP.chartGrid} vertical={false} />
      <XAxis dataKey="date" tick={{ fontSize: 11, fill: DP.textDim }} axisLine={{ stroke: DP.border }} tickLine={false} minTickGap={16} />
      <YAxis yAxisId="l" {...axis} />
      <YAxis yAxisId="r" orientation="right" {...axis} />
      <RTooltip contentStyle={{ fontSize: 12, border: `1px solid ${DP.border}`, borderRadius: 8, background: DP.surface }} />
      <Legend wrapperStyle={{ fontSize: 12 }} />
      <Line yAxisId="l" type="monotone" dataKey="requests" name="Requests" stroke={DP.chartBlue} strokeWidth={2} dot={false} />
      <Line yAxisId="r" type="monotone" dataKey="cost" name="Cost (USD)" stroke={DP.chartGreen} strokeWidth={2} dot={false} />
    </LineChart>
  </ResponsiveContainer>
  );
};

const AVATARS = [{ bg: '#FFF2E0', color: '#AE5800' }, { bg: '#E8ECFF', color: '#3355FF' },
  { bg: '#D8EFDA', color: '#1E7C3B' }, { bg: '#F3E8FF', color: '#7733FF' }, { bg: '#E0F6FA', color: '#0093E0' }];
const avatarFor = n => AVATARS[[...n].reduce((s, c) => s + c.charCodeAt(0), 0) % AVATARS.length];

/* ── Shell ──────────────────────────────────────────────────────────────── */
const WorkspaceSwitcher = ({ ws, workspaces, onChange }) => (
  <Dropdown trigger={['click']} disabled={workspaces.length < 2} menu={{
    items: workspaces.map(w => ({ key: w.id, label: w.name })), selectedKeys: [ws.id],
    onClick: ({ key }) => onChange(key) }}>
    <Button block style={{ height: 'auto', padding: '8px 10px', background: DP.headerBg, borderColor: DP.border }}>
      <Flex justify="space-between" align="center" style={{ width: '100%' }}>
        <Space size={6} style={{ minWidth: 0 }}><icons.AppstoreOutlined style={{ fontSize: 12, color: DP.textMuted }} />
          <Text strong style={{ fontSize: 12.5 }} ellipsis>{ws.name}</Text></Space>
        {workspaces.length > 1 && <icons.DownOutlined style={{ fontSize: 10, color: DP.textDim }} />}
      </Flex>
    </Button>
  </Dropdown>
);

/* The account row at the foot of the sidebar, with sign-out. Only for pages with a signed-in person. */
const AccountMenu = ({ user }) => {
  const a = avatarFor(user.name);
  return (
    <Dropdown trigger={['click']} menu={{ items: [{ key: 'out', icon: <icons.LogoutOutlined />, label: 'Sign out' }],
      onClick: () => { window.location.href = '/auth/logout'; } }}>
      <Flex align="center" gap={8} style={{ cursor: 'pointer', minWidth: 0 }}>
        <Avatar style={{ background: a.bg, color: a.color, fontWeight: 700, flex: 'none' }}>{initials(user.name)}</Avatar>
        <div style={{ minWidth: 0 }}><div style={{ fontSize: 12, fontWeight: 700 }}>{user.name}</div>
          <div style={{ fontSize: 11, color: DP.textDim, overflow: 'hidden', textOverflow: 'ellipsis' }}>{user.email}</div></div>
      </Flex>
    </Dropdown>
  );
};

/* The sidebar body, shared by the desktop Sider and the mobile Drawer. onClose shows a close button (drawer only).
   me.user is optional (no account row without it), and so is ws (no workspace switcher without it). */
const SidebarContent = ({ me, ws, nav, badge, footer, onWorkspaceChange, active, onNavSelect, onClose }) => {
  const { portalName } = me.config;
  return (
      <Flex vertical style={{ height: '100%' }}>
        <Flex align="center" gap={10} style={{ padding: '18px 16px' }}>
          <BrandMark name={portalName} />
          <Text strong style={{ fontSize: 13.5, flex: 1, minWidth: 0 }} ellipsis>{portalName}</Text>
          {badge}
          {onClose && <Button type="text" size="small" aria-label="Close navigation" onClick={onClose}
            icon={<icons.CloseOutlined />} style={{ color: DP.textMuted, flex: 'none' }} />}
        </Flex>
        {ws && <div style={{ padding: '0 12px 12px' }}>
          <WorkspaceSwitcher ws={ws} workspaces={me.workspaces} onChange={onWorkspaceChange} />
        </div>}
        <Menu mode="inline" selectedKeys={[active]} style={{ borderInlineEnd: 'none', flex: 1 }}
          items={nav.map(n => ({ key: n.key, icon: n.icon, label: n.label }))} onClick={({ key }) => onNavSelect(key)} />
        {(footer || me.user) && <Flex vertical gap={12} style={{ padding: 16, borderTop: `1px solid ${DP.border}` }}>
          {footer}
          {me.user && <AccountMenu user={me.user} />}
        </Flex>}
      </Flex>
  );
};

/* lg and up: a fixed sidebar. Below lg (tablets, split-screen laptops, phones): a top bar with a menu button that opens the same sidebar in a drawer. */
const DRAWER_BELOW = 992;
const Shell = ({ me, ws, nav, badge, footer, onWorkspaceChange, active, onNavSelect, children }) => {
  const desktop = Grid.useBreakpoint().lg ?? window.innerWidth >= DRAWER_BELOW;
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (desktop) setOpen(false); }, [desktop]);
  const side = { me, ws, nav, badge, footer, active,
    onNavSelect: key => { setOpen(false); onNavSelect(key); },
    onWorkspaceChange: id => { setOpen(false); onWorkspaceChange(id); } };
  const label = nav.find(n => n.key === active)?.label;
  return (
    <Layout style={{ minHeight: '100vh', background: DP.bg, fontFamily: DP.font }}>
      {desktop ? (
        <Layout.Sider width={232} style={{ background: DP.surface, borderRight: `1px solid ${DP.border}` }}>
          <SidebarContent {...side} />
        </Layout.Sider>
      ) : (
        <Drawer open={open} onClose={() => setOpen(false)} placement="left" width={272} closable={false}
          styles={{ body: { padding: 0 } }} rootStyle={{ fontFamily: DP.font }}>
          <SidebarContent {...side} onClose={() => setOpen(false)} />
        </Drawer>
      )}
      <Layout style={{ background: DP.bg, minWidth: 0 }}>
        {!desktop && (
          <Flex align="center" gap={10} style={{ position: 'sticky', top: 0, zIndex: 10, height: 56, padding: '0 12px',
            background: DP.surface, borderBottom: `1px solid ${DP.border}` }}>
            <Button type="text" aria-label="Open navigation" onClick={() => setOpen(true)}
              icon={<icons.MenuOutlined style={{ fontSize: 16 }} />} style={{ color: DP.text, flex: 'none' }} />
            <BrandMark name={me.config.portalName} size={26} />
            <Text strong style={{ fontSize: 13.5, minWidth: 0 }} ellipsis>{me.config.portalName}</Text>
            {badge}
            {label && <Text style={{ fontSize: 12.5, color: DP.textMuted, marginInlineStart: 'auto', flex: 'none' }}>{label}</Text>}
          </Flex>
        )}
        <Layout.Content style={{ padding: mobile ? 16 : 24, minWidth: 0 }}>{children}</Layout.Content>
      </Layout>
    </Layout>
  );
};

/* ── Sign-in ────────────────────────────────────────────────────────────── */
const LoginScreen = ({ portalName, error, title, loginHref }) => {
  const [loading, setLoading] = useState(false);
  return (
    <Flex align="center" justify="center" style={{ minHeight: '100vh', fontFamily: DP.font, padding: 16, boxSizing: 'border-box',
      background: `radial-gradient(1200px 600px at 50% -10%, ${DP.primarySoft} 0%, ${DP.bg} 60%)` }}>
      <Card bordered style={{ width: '100%', maxWidth: 400, borderColor: DP.border, boxShadow: '0 8px 28px rgba(0,0,0,0.06)' }}
        bodyStyle={{ padding: 'clamp(20px, 6vw, 32px)' }}>
        <Flex vertical align="center" gap={20}>
          <Flex align="center" gap={10}>
            <BrandMark name={portalName} size={34} />
            <Text strong style={{ fontSize: 16 }}>{portalName}</Text>
          </Flex>
          <Flex vertical align="center" gap={4} style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: DP.text }}>{title}</div>
            <div style={{ fontSize: 13, color: DP.textMuted, lineHeight: 1.5 }}>
              Use your organization single sign-on to continue.
            </div>
          </Flex>
          {error && <Alert type="error" showIcon message={error} style={{ width: '100%' }} />}
          <Button type="primary" block size="large" loading={loading}
            onClick={() => { setLoading(true); window.location.href = loginHref; }}
            icon={loading ? null : <icons.SafetyCertificateOutlined />}>
            {loading ? 'Signing in…' : 'Log in with SSO'}
          </Button>
        </Flex>
      </Card>
    </Flex>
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
  <Centered><Result status="warning" title="Could not load the portal" subTitle={message}
    extra={<Button onClick={onRetry}>Try again</Button>} /></Centered>
);

/* Remembers the chosen workspace under storageKey. */
const useWorkspace = (storageKey, workspaces) => {
  const [id, setId] = useState(() => { try { return localStorage.getItem(storageKey); } catch { return null; } });
  const ws = workspaces && (workspaces.find(w => w.id === id) || workspaces[0]);
  const choose = next => { try { localStorage.setItem(storageKey, next); } catch {} setId(next); };
  return [ws, choose];
};

const Centered = ({ children }) => <Flex align="center" justify="center" style={{ minHeight: '100vh', fontFamily: DP.font, padding: 16 }}>{children}</Flex>;
