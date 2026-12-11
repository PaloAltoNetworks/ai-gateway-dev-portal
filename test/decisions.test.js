// Unit and integration tests for /v1/decisions client, response parsing, refusal handling,
// graceful fallback paths, and portal/admin console integration.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decisionsEndpoint,
  decisionsConfigFromEnv,
  parseAnswer,
  parseDecisionsResponse,
  callDecisions,
  guideModelSelection,
  evaluateReadiness,
  routeAssistantQuestion,
  READINESS_CHECKS,
} from '../src/shared/decisions.js';
import { createApp } from '../src/portal/server.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig, saveConfig, configToEnv, deployFiles } from '../src/console/config.js';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));

test('decisionsEndpoint normalizes gateway URLs with or without /v1', () => {
  assert.equal(decisionsEndpoint('https://gateway.example.com/v1'), 'https://gateway.example.com/v1/decisions');
  assert.equal(decisionsEndpoint('https://gateway.example.com/v1/'), 'https://gateway.example.com/v1/decisions');
  assert.equal(decisionsEndpoint('https://gateway.example.com'), 'https://gateway.example.com/v1/decisions');
  assert.equal(decisionsEndpoint('https://gateway.example.com/v1/decisions'), 'https://gateway.example.com/v1/decisions');
  assert.equal(decisionsEndpoint(''), '');
});

test('decisionsConfigFromEnv gates cleanly on model slug, key, gateway URL and flag', () => {
  const off = decisionsConfigFromEnv({ GATEWAY_URL: 'https://gw.example.com/v1' });
  assert.equal(off.enabled, false);

  const on = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_ENABLED: 'true',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-decisions-key',
  });
  assert.equal(on.enabled, true);
  assert.equal(on.model, '@typesafe/jev-latest');

  const explicitlyOff = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_ENABLED: 'off',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-decisions-key',
  });
  assert.equal(explicitlyOff.enabled, false);
  assert.equal(explicitlyOff.disabled, true);

  const falseFlag = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_ENABLED: 'false',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-decisions-key',
  });
  assert.equal(falseFlag.enabled, false);
  assert.equal(falseFlag.disabled, true);
});

test('parseAnswer handles Jev shape, OpenAI shape, refusals, and malformed payloads', () => {
  assert.deepEqual(parseAnswer({ type: 'noul', noul: 0.92 }), { type: 'noul', probability: 0.92, yes: true });
  assert.deepEqual(parseAnswer({ type: 'predicate', probability: 0.18 }), { type: 'noul', probability: 0.18, yes: false });
  assert.deepEqual(parseAnswer({ type: 'choice', choice: 'billing', confidence: 0.9, probabilities: { billing: 0.9, other: 0.1 } }), {
    type: 'choice', choice: 'billing', confidence: 0.9, probabilities: { billing: 0.9, other: 0.1 },
  });
  assert.deepEqual(parseAnswer({
    type: 'choice', choice: 'billing',
    probabilities: [{ value: 'billing', probability: 0.85 }, { value: 'other', probability: 0.15 }],
  }), {
    type: 'choice', choice: 'billing', confidence: 0.85, probabilities: { billing: 0.85, other: 0.15 },
  });
  const score = parseAnswer({
    type: 'score', score: 1.4, confidence: 0.75,
    legend: { '0': 'Low', '1': 'Mid', '2': 'High' },
    probabilities: { '0': 0.1, '1': 0.4, '2': 0.5 },
  });
  assert.equal(score.type, 'score');
  assert.equal(score.score, 1.4);
  assert.equal(score.confidence, 0.75);
  assert.deepEqual(score.legend, { '0': 'Low', '1': 'Mid', '2': 'High' });

  // Refusal & malformed cases
  assert.deepEqual(parseAnswer({ type: 'refusal' }), { type: 'refusal', reason: 'refused' });
  assert.deepEqual(parseAnswer({ type: 'noul', noul: 'NaN' }), { type: 'refusal', reason: 'invalid_noul' });
  assert.deepEqual(parseAnswer({ type: 'choice', choice: '' }), { type: 'refusal', reason: 'invalid_choice' });
  assert.deepEqual(parseAnswer({ type: 'score', score: null }), { type: 'refusal', reason: 'invalid_score' });
  assert.deepEqual(parseAnswer(null), { type: 'refusal', reason: 'missing' });
});

test('parseDecisionsResponse handles both Jev map and OpenAI array shapes, missing answers, and errors', () => {
  const jev = parseDecisionsResponse({
    model: '@typesafe/jev-latest',
    provider: 'typesafe',
    answers: {
      q1: { type: 'noul', noul: 0.8 },
      q2: { type: 'refusal' },
    },
    usage: { input_tokens: 42, output_tokens: 0 },
  }, ['q1', 'q2', 'q3']);
  assert.equal(jev.ok, true);
  assert.equal(jev.answers.q1.yes, true);
  assert.equal(jev.answers.q2.type, 'refusal');
  assert.equal(jev.answers.q3.type, 'refusal');
  assert.deepEqual(jev.refusals, ['q2', 'q3']);

  const openai = parseDecisionsResponse({
    model: 'gpt-6-luna',
    provider: 'openai',
    answers: [
      { type: 'predicate', name: 'refund', probability: 0.95 },
      { type: 'refusal', name: 'dept' },
    ],
  }, ['refund', 'dept']);
  assert.equal(openai.ok, true);
  assert.equal(openai.answers.refund.yes, true);
  assert.deepEqual(openai.refusals, ['dept']);

  const noAnswers = parseDecisionsResponse({ model: 'x' }, ['q1']);
  assert.equal(noAnswers.ok, false);
  assert.equal(noAnswers.code, 'NO_ANSWERS');

  const upstreamErr = parseDecisionsResponse({ error: { message: 'provider error' } }, ['q1']);
  assert.equal(upstreamErr.ok, false);
  assert.equal(upstreamErr.code, 'UPSTREAM_ERROR');
});

test('callDecisions handles 404 unavailable, 401 unauthorized, network failure, and timeout without throwing', async () => {
  const cfg = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-key',
  });
  const req = { state: 'hello', questions: { q1: { type: 'noul', instructions: 'Yes?' } } };

  const notFound = await callDecisions(cfg, req, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 }),
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, 'UNAVAILABLE');

  const unauth = await callDecisions(cfg, req, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Bad key' } }), { status: 401 }),
  });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.code, 'UNAUTHORIZED');

  const netErr = await callDecisions(cfg, req, {
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.code, 'NETWORK');

  const timeoutErr = await callDecisions(cfg, req, {
    fetchImpl: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
  });
  assert.equal(timeoutErr.ok, false);
  assert.equal(timeoutErr.code, 'TIMEOUT');
});

test('guideModelSelection uses /v1/decisions, handles partial refusal, and falls back when unavailable', async () => {
  const cfg = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-key',
  });
  const models = [
    { id: '@anthropic-prod/claude-sonnet-5', provider: 'Anthropic' },
    { id: '@anthropic-prod/claude-haiku-4-5', provider: 'Anthropic' },
    { id: '@openai-prod/gpt-4o', provider: 'OpenAI' },
  ];
  const workspaces = [
    { id: 'ws-quant', name: 'Quant Research', slug: 'ws-quant' },
    { id: 'ws-data', name: 'Data Platform', slug: 'ws-data' },
  ];

  // Happy path from /v1/decisions
  const ok = await guideModelSelection(cfg, {
    useCase: 'Analyze customer PII contracts for compliance',
    models,
    workspaces,
    currentWorkspaceId: 'ws-quant',
  }, {
    fetchImpl: async () => new Response(JSON.stringify({
      provider: 'typesafe',
      answers: {
        recommended_model: {
          type: 'choice',
          choice: '@anthropic-prod/claude-sonnet-5',
          confidence: 0.91,
          probabilities: { '@anthropic-prod/claude-sonnet-5': 0.91, '@openai-prod/gpt-4o': 0.06, '@anthropic-prod/claude-haiku-4-5': 0.03 },
        },
        recommended_workspace: { type: 'choice', choice: 'ws-data', confidence: 0.8 },
        needs_guardrails: { type: 'noul', noul: 0.96 },
        needs_pii_protection: { type: 'noul', noul: 0.94 },
        data_sensitivity: { type: 'score', score: 1.9, confidence: 0.88 },
      },
    }), { status: 200 }),
  });
  assert.equal(ok.source, 'decisions');
  assert.equal(ok.model, '@anthropic-prod/claude-sonnet-5');
  assert.equal(ok.workspace.id, 'ws-data');
  assert.equal(ok.guardrailsRecommended, true);
  assert.equal(ok.piiProtectionRecommended, true);
  assert.equal(ok.sensitivityLabel, 'High');
  assert.deepEqual(ok.refusals, []);

  // Partial refusal: model choice refused, noul answers kept
  const partial = await guideModelSelection(cfg, {
    useCase: 'Low-latency classifier for support tickets',
    models,
    workspaces,
    currentWorkspaceId: 'ws-quant',
  }, {
    fetchImpl: async () => new Response(JSON.stringify({
      provider: 'typesafe',
      answers: {
        recommended_model: { type: 'refusal' },
        recommended_workspace: { type: 'refusal' },
        needs_guardrails: { type: 'noul', noul: 0.82 },
        needs_pii_protection: { type: 'noul', noul: 0.1 },
        data_sensitivity: { type: 'score', score: 0.9 },
      },
    }), { status: 200 }),
  });
  assert.equal(partial.source, 'decisions');
  assert.equal(partial.model, '@anthropic-prod/claude-haiku-4-5'); // fallback picked fast model
  assert.equal(partial.guardrailsRecommended, true);
  assert.equal(partial.piiProtectionRecommended, false);
  assert.deepEqual(partial.refusals, ['recommended_model', 'recommended_workspace']);

  // Fallback when /v1/decisions returns 404
  const fb = await guideModelSelection(cfg, {
    useCase: 'Fast low-latency triage with patient PII',
    models,
    workspaces,
    currentWorkspaceId: 'ws-quant',
  }, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 }),
  });
  assert.equal(fb.source, 'fallback');
  assert.equal(fb.fallbackReason, 'unavailable');
  assert.equal(fb.model, '@anthropic-prod/claude-haiku-4-5');
  assert.equal(fb.piiProtectionRecommended, true);
  assert.equal(fb.guardrailsRecommended, true);
});

test('evaluateReadiness batches noul checks, handles partial refusal, and falls back cleanly', async () => {
  const cfg = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-key',
  });
  const snapshot = {
    workspace: { id: 'ws-quant', name: 'Quant Research' },
    ssoConfigured: true,
    demoSignIn: false,
    securitySettings: {},
    settings: {},
    keys: [{ id: 'k1', status: 'active', usage_limit: null, expires_at: null }],
  };

  let sentBody;
  const ok = await evaluateReadiness(cfg, snapshot, {
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        provider: 'typesafe',
        answers: {
          missing_budget_cap: { type: 'noul', noul: 0.95 },
          missing_guardrail_policy: { type: 'noul', noul: 0.91 },
          missing_key_expiry: { type: 'refusal' },
          sso_not_ready: { type: 'noul', noul: 0.05 },
        },
      }), { status: 200 });
    },
  });
  assert.equal(Object.keys(sentBody.questions).length, READINESS_CHECKS.length);
  assert.equal(ok.source, 'decisions');
  assert.equal(ok.checks.find(c => c.id === 'missing_budget_cap').status, 'attention');
  assert.equal(ok.checks.find(c => c.id === 'missing_guardrail_policy').status, 'attention');
  assert.equal(ok.checks.find(c => c.id === 'missing_key_expiry').refused, true);
  assert.equal(ok.checks.find(c => c.id === 'sso_not_ready').status, 'ready');
  assert.deepEqual(ok.refusals, ['missing_key_expiry']);

  // Fallback when disabled
  const disabled = await evaluateReadiness({ enabled: false }, snapshot);
  assert.equal(disabled.source, 'fallback');
  assert.equal(disabled.fallbackReason, 'not_configured');
  assert.equal(disabled.checks.find(c => c.id === 'missing_budget_cap').status, 'attention');
  assert.equal(disabled.checks.find(c => c.id === 'missing_guardrail_policy').status, 'attention');
  assert.equal(disabled.checks.find(c => c.id === 'sso_not_ready').status, 'ready');
});

test('routeAssistantQuestion routes developer questions via /v1/decisions and falls back on refusal/outage', async () => {
  const cfg = decisionsConfigFromEnv({
    GATEWAY_URL: 'https://gw.example.com/v1',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-key',
  });

  const ok = await routeAssistantQuestion(cfg, { question: 'My prompt got blocked with 446 PII guardrail error' }, {
    fetchImpl: async () => new Response(JSON.stringify({
      provider: 'typesafe',
      answers: {
        route: { type: 'choice', choice: 'guardrail_troubleshooting', confidence: 0.94, probabilities: { guardrail_troubleshooting: 0.94 } },
        needs_escalation: { type: 'noul', noul: 0.15 },
      },
    }), { status: 200 }),
  });
  assert.equal(ok.source, 'decisions');
  assert.equal(ok.route, 'guardrail_troubleshooting');
  assert.equal(ok.needsEscalation, false);

  // All refused -> falls back to local routing
  const refused = await routeAssistantQuestion(cfg, { question: 'How do I rotate my expired API key?' }, {
    fetchImpl: async () => new Response(JSON.stringify({
      provider: 'typesafe',
      answers: { route: { type: 'refusal' }, needs_escalation: { type: 'refusal' } },
    }), { status: 200 }),
  });
  assert.equal(refused.source, 'fallback');
  assert.equal(refused.fallbackReason, 'all_refused');
  assert.equal(refused.route, 'access_key_request');

  // Outage -> falls back cleanly
  const outage = await routeAssistantQuestion(cfg, { question: 'We need an urgent admin budget increase for production' }, {
    fetchImpl: async () => new Response('Bad Gateway', { status: 502 }),
  });
  assert.equal(outage.source, 'fallback');
  assert.equal(outage.route, 'admin_escalation');
  assert.equal(outage.needsEscalation, true);
});

test('configToEnv includes DECISIONS_* only when enabled with model and apiKey', () => {
  const cfg = emptyConfig();
  cfg.scm = { clientId: 'c', clientSecret: 's', tsgId: '1' };
  cfg.gateway = { url: 'https://gw.example.com/v1', portalName: 'AI User Portal' };
  cfg.portal = { publicUrl: 'https://portal.example.com', sessionSecret: 'test-session-secret-0123456789abcdef', deliveryKey: '' };
  cfg.sso = { issuer: 'https://idp.example.com', clientId: 'cid', clientSecret: 'csec', emailClaim: 'email' };

  const without = configToEnv(cfg);
  assert.ok(!without.some(e => e.name.startsWith('DECISIONS_')));

  cfg.decisions = { enabled: true, model: '@typesafe/jev-latest', apiKey: 'test-decisions-secret' };
  const withDec = configToEnv(cfg);
  assert.equal(withDec.find(e => e.name === 'DECISIONS_ENABLED')?.value, 'on');
  assert.equal(withDec.find(e => e.name === 'DECISIONS_MODEL')?.value, '@typesafe/jev-latest');
  assert.equal(withDec.find(e => e.name === 'DECISIONS_API_KEY')?.secret, true);

  // Generated deploy templates (Docker, Kubernetes, Linux) all carry DECISIONS_* when enabled.
  const dockerEnv = deployFiles(cfg, 'docker').files.find(f => f.name === 'portal.env').content;
  assert.ok(dockerEnv.includes('DECISIONS_ENABLED=on'));
  assert.ok(dockerEnv.includes('DECISIONS_MODEL=@typesafe/jev-latest'));
  assert.ok(dockerEnv.includes('DECISIONS_API_KEY=test-decisions-secret'));

  const k8sYaml = deployFiles(cfg, 'kubernetes').files.find(f => f.name === 'portal.yaml').content;
  assert.ok(k8sYaml.includes('DECISIONS_ENABLED: "on"'));
  assert.ok(k8sYaml.includes('DECISIONS_MODEL: "@typesafe/jev-latest"'));
  assert.ok(k8sYaml.includes('DECISIONS_API_KEY: "test-decisions-secret"'));

  const linuxEnv = deployFiles(cfg, 'linux').files.find(f => f.name === 'portal.env').content;
  assert.ok(linuxEnv.includes("DECISIONS_ENABLED='on'"));
  assert.ok(linuxEnv.includes("DECISIONS_MODEL='@typesafe/jev-latest'"));
  assert.ok(linuxEnv.includes("DECISIONS_API_KEY='test-decisions-secret'"));
});

test('end-to-end: user portal /guide and /assistant/route work with /v1/decisions and degrade cleanly when unavailable', async () => {
  const mock = await startMockMgmtPlane();
  const app = createApp({
    ...mock.env,
    GATEWAY_URL: `${mock.url}/v1`,
    SESSION_SECRET: 'test-decisions-session-secret-0123456789abcdef',
    DEV_LOGIN_EMAIL: 'sarah.chen@example.com',
    DECISIONS_ENABLED: 'on',
    DECISIONS_MODEL: '@typesafe/jev-latest',
    DECISIONS_API_KEY: 'test-decisions-key',
  });
  const base = await listen(app);
  const publicOrigin = 'http://localhost:3000';
  try {
    const cookie = (await fetch(`${base}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const headers = { cookie, 'content-type': 'application/json', origin: publicOrigin };

    // Model guidance via mock /v1/decisions
    const g1 = await fetch(`${base}/api/w/ws-quant/guide`, {
      method: 'POST', headers,
      body: JSON.stringify({ useCase: 'Fast low-latency triage for customer PII tickets' }),
    });
    assert.equal(g1.status, 200);
    const guide1 = await g1.json();
    assert.equal(guide1.source, 'decisions');
    assert.equal(guide1.model, '@anthropic-prod/claude-haiku-4-5');
    assert.equal(guide1.piiProtectionRecommended, true);

    // Assistant routing via mock /v1/decisions
    const a1 = await fetch(`${base}/api/assistant/route`, {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'Why was my prompt blocked by a PII guardrail?', workspaceId: 'ws-quant' }),
    });
    assert.equal(a1.status, 200);
    const route1 = await a1.json();
    assert.equal(route1.source, 'decisions');
    assert.equal(route1.route, 'guardrail_troubleshooting');

    // Now simulate a customer gateway that lacks /v1/decisions (404)
    mock.state.decisionsUnavailable = true;
    const g2 = await fetch(`${base}/api/w/ws-quant/guide`, {
      method: 'POST', headers,
      body: JSON.stringify({ useCase: 'Coding assistant for Python refactoring' }),
    });
    assert.equal(g2.status, 200);
    const guide2 = await g2.json();
    assert.equal(guide2.source, 'fallback');
    assert.equal(guide2.fallbackReason, 'unavailable');
    assert.ok(guide2.model);

    // Cross-site POST is refused
    const xsite = await fetch(`${base}/api/assistant/route`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', origin: 'https://evil.example.com' },
      body: JSON.stringify({ question: 'hello' }),
    });
    assert.equal(xsite.status, 403);
  } finally {
    await new Promise(r => app.close(r));
    await mock.close();
  }
});

test('end-to-end: admin console readiness checks and decisions settings save/evaluate/fallback', async () => {
  const mock = await startMockMgmtPlane();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-decisions-'));
  const configPath = path.join(dir, 'config.json');
  const cfg = emptyConfig();
  cfg.scm = { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID };
  cfg.gateway = { url: `${mock.url}/v1`, portalName: 'AI User Portal' };
  cfg.endpoints = mock.endpoints;
  cfg.steps = { scm: new Date().toISOString(), gateway: new Date().toISOString() };
  cfg.setupDone = true;
  saveConfig(configPath, cfg);

  const consoleServer = createAdminConsole({ configPath, token: 'test-launch-code-0123456789abcdef' });
  const base = await listen(consoleServer);
  try {
    const sess = await (await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ code: 'test-launch-code-0123456789abcdef' }),
    })).json();
    const headers = { authorization: `Bearer ${sess.session}`, 'content-type': 'application/json', origin: base };

    // Before configuring Decisions: readiness uses fallback
    const r1 = await (await fetch(`${base}/api/readiness`, { headers })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.source, 'fallback');
    assert.equal(r1.checks.length, READINESS_CHECKS.length);

    // Enable Decisions in Settings
    const saved = await (await fetch(`${base}/api/settings/decisions`, {
      method: 'POST', headers,
      body: JSON.stringify({ enabled: true, model: '@typesafe/jev-latest', apiKey: 'test-decisions-key' }),
    })).json();
    assert.equal(saved.ok, true);
    assert.equal(saved.decisions.enabled, true);

    // Now readiness runs via /v1/decisions
    const r2 = await (await fetch(`${base}/api/readiness?workspace=ws-quant`, { headers })).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.source, 'decisions');
    assert.equal(r2.checks.find(c => c.id === 'missing_guardrail_policy').status, 'attention');

    // In-console assistant routing works too
    const routed = await (await fetch(`${base}/api/assistant/route`, {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'How do I set up SSO with Okta?' }),
    })).json();
    assert.equal(routed.ok, true);
    assert.equal(routed.source, 'decisions');
    assert.equal(routed.route, 'admin_escalation');
  } finally {
    await new Promise(r => consoleServer.close(r));
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
