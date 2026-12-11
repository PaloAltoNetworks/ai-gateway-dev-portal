// Every Setup step renders. A step that throws while rendering leaves the whole page blank, and nothing
// else in the suite runs the page's components: 1.21.1 shipped a Service account step that read a variable
// only the Sign-in step defines, and #scm, the first step, came up empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compilePage } from '../src/portal/server.js';

const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const html = read('../src/ui/setup.html').replace('/* @app-css */', () => read('../src/ui/app.css'))
  .replace('/* @shared */', () => read('../src/ui/shared.jsx')).replace('/* @console */', () => read('../src/ui/console.jsx'));
const page = compilePage(html, 'src/ui/setup.html')('n');
const code = [...page.matchAll(/<script nonce="n">\n([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');

// A React that only records what would render: function components are called with their props, so a
// ReferenceError or TypeError in a render body throws here as it would in the browser. Effects do not run.
const Fragment = Symbol('Fragment');
const React = {
  Fragment,
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length > 1 ? children : children[0] } }),
  forwardRef: render => props => render(props, null),
  cloneElement: (el, props) => ({ ...el, props: { ...el.props, ...props } }),
  isValidElement: x => !!x && typeof x === 'object' && 'type' in x && 'props' in x,
  useState: init => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {}, useLayoutEffect: () => {},
  useRef: init => ({ current: init ?? null }),
  useMemo: fn => fn(), useCallback: fn => fn,
  useId: () => ':r0:',
};
const render = node => {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach(render);
  if (typeof node.type === 'function') return render(node.type(node.props));
  render(node.props?.children);
  // Props that hold elements, such as StepFrame's actions and Alert's action.
  for (const [k, v] of Object.entries(node.props || {})) if (k !== 'children' && v && typeof v === 'object') render(v);
};

const location = { hash: '', search: '', pathname: '/setup', href: 'http://localhost/setup' };
const window = { location, history: { replaceState() {} }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
const document = { getElementById: () => ({}), documentElement: { dataset: {} }, addEventListener() {}, removeEventListener() {} };
const ReactDOM = { createRoot: () => ({ render() {} }) };
const STEPS = ['ScmStep', 'TenantStep', 'GatewayStep', 'SsoStep', 'PeopleStep', 'KeyAdminStep', 'ServiceKeysStep', 'ReviewStep'];
const steps = new Function('React', 'ReactDOM', 'window', 'document', 'location', 'localStorage', 'fetch',
  `${code}\nreturn { ${STEPS.join(', ')} };`)(
  React, ReactDOM, window, document, location, { getItem: () => null, setItem() {} }, () => new Promise(() => {}));

const empty = { values: {}, steps: {} };
const saved = {
  setupDone: true,
  values: {
    scm: { clientId: 'portal@1234567890.iam.panserviceaccount.com', tsgId: '1234567890', hasSecret: true },
    sso: { issuer: 'https://idp.example.com/realms/example', clientId: 'portal', hasSecret: true, backchannelUrl: 'http://idp.example.svc:8080/realms/example' },
    portal: { publicUrl: 'https://portal.example.com' },
    gateway: { url: 'https://gateway.example.com/v1' },
  },
  steps: { scm: true, tenant: true, gateway: true, sso: true },
};

for (const name of STEPS) {
  test(`setup: ${name} renders with nothing saved and with a saved setup`, () => {
    for (const setup of [empty, saved]) {
      assert.doesNotThrow(() => render(React.createElement(steps[name], { setup, reload() {}, go() {}, doc: p => p })), `${name}`);
    }
  });
}
