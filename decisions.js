// Stateless client and domain helpers for Prisma AIRS AI Gateway's /v1/decisions endpoint.
//
// Decisions returns typed judgments (noul, choice, score) instead of generated text, with zero output
// tokens. Everything here is gated on a configured decision-model slug (DECISIONS_MODEL) and API key
// (DECISIONS_API_KEY) and falls back cleanly to deterministic local heuristics whenever /v1/decisions
// is unconfigured, unreachable, returns an error, or refuses individual questions.
//
// No state is held between calls: any portal replica or admin console session can call these directly.

const DEFAULT_TIMEOUT_MS = 6_000;
const NOUL_THRESHOLD = 0.5;
const trim = u => String(u || '').replace(/\/+$/, '');

// Normalize a gateway base URL so callers can pass https://gateway.example.com/v1 or https://gateway.example.com.
export function decisionsEndpoint(gatewayUrl) {
  const base = trim(gatewayUrl);
  if (!base) return '';
  if (base.endsWith('/decisions')) return base;
  return base.endsWith('/v1') ? `${base}/decisions` : `${base}/v1/decisions`;
}

// Parse environment variables (user portal) or saved config (admin console) into a decisions config.
// Enabled only when a gateway URL, a decision model slug, and a gateway API key are all present and
// DECISIONS_ENABLED is not explicitly 'off' / 'false' / '0'.
export function decisionsConfigFromEnv(env = {}) {
  const flag = String(env.DECISIONS_ENABLED ?? '').trim().toLowerCase();
  const disabled = ['off', 'false', '0', 'no'].includes(flag);
  const model = String(env.DECISIONS_MODEL || '').trim();
  const apiKey = String(env.DECISIONS_API_KEY || '').trim();
  const gatewayUrl = trim(env.GATEWAY_URL || '');
  const rawTimeout = Number(env.DECISIONS_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 500 && rawTimeout <= 30_000 ? rawTimeout : DEFAULT_TIMEOUT_MS;
  return {
    enabled: !disabled && Boolean(model && apiKey && gatewayUrl),
    disabled,
    gatewayUrl,
    model,
    apiKey,
    timeoutMs,
  };
}

// Clamp a number to [0, 1], returning null when not finite or null/empty.
const unitProb = v => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
};

// Parse one answer entry from either the Jev shape or the OpenAI shape into a uniform record:
//   { type: 'noul', probability, yes }
//   { type: 'choice', choice, confidence, probabilities }
//   { type: 'score', score, confidence, probabilities, legend }
//   { type: 'refusal', reason }
export function parseAnswer(raw) {
  if (!raw || typeof raw !== 'object') return { type: 'refusal', reason: 'missing' };
  const t = String(raw.type || '').toLowerCase();
  if (t === 'refusal') return { type: 'refusal', reason: typeof raw.reason === 'string' ? raw.reason : 'refused' };

  if (t === 'noul' || t === 'predicate') {
    const p = unitProb(raw.noul ?? raw.probability);
    if (p === null) return { type: 'refusal', reason: 'invalid_noul' };
    return { type: 'noul', probability: p, yes: p >= NOUL_THRESHOLD };
  }

  if (t === 'choice') {
    const choice = typeof raw.choice === 'string' && raw.choice.trim() ? raw.choice.trim() : null;
    if (!choice) return { type: 'refusal', reason: 'invalid_choice' };
    const probabilities = normalizeProbMap(raw.probabilities);
    const confidence = unitProb(raw.confidence) ?? probabilities[choice] ?? null;
    return { type: 'choice', choice, confidence, probabilities };
  }

  if (t === 'score') {
    const score = raw.score === null || raw.score === undefined || raw.score === '' ? NaN : Number(raw.score);
    if (!Number.isFinite(score)) return { type: 'refusal', reason: 'invalid_score' };
    const probabilities = normalizeProbMap(raw.probabilities);
    const confidence = unitProb(raw.confidence);
    const legend = raw.legend && typeof raw.legend === 'object' && !Array.isArray(raw.legend) ? raw.legend : null;
    return { type: 'score', score, confidence, probabilities, legend };
  }

  return { type: 'refusal', reason: 'unknown_type' };
}

function normalizeProbMap(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const key = item.value ?? item.label;
      const p = unitProb(item.probability);
      if (key != null && p !== null) out[String(key)] = p;
    }
    return out;
  }
  if (typeof raw === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const p = unitProb(v);
      if (p !== null) out[k] = p;
    }
    return out;
  }
  return {};
}

// Parse a full /v1/decisions response body (Jev map or OpenAI array) against expected question IDs.
// Missing questions become { type: 'refusal', reason: 'missing' }.
// Returns { ok: true, answers, refusals, provider, model, usage } or { ok: false, code, error }.
export function parseDecisionsResponse(body, questionIds = []) {
  if (!body || typeof body !== 'object') return { ok: false, code: 'INVALID_RESPONSE', error: 'Decisions response is not an object' };
  if (body.error) {
    const msg = typeof body.error === 'string' ? body.error : String(body.error.message || 'Decisions error');
    return { ok: false, code: 'UPSTREAM_ERROR', error: msg };
  }
  const rawAnswers = body.answers;
  if (!rawAnswers || (typeof rawAnswers !== 'object')) {
    return { ok: false, code: 'NO_ANSWERS', error: 'Decisions response has no answers field' };
  }

  const byId = {};
  if (Array.isArray(rawAnswers)) {
    rawAnswers.forEach((item, idx) => {
      const key = typeof item?.name === 'string' && item.name ? item.name : (questionIds[idx] ?? `q${idx}`);
      byId[key] = parseAnswer(item);
    });
  } else {
    for (const [k, v] of Object.entries(rawAnswers)) byId[k] = parseAnswer(v);
  }

  const ids = questionIds.length ? questionIds : Object.keys(byId);
  const answers = {};
  const refusals = [];
  for (const id of ids) {
    const ans = byId[id] || { type: 'refusal', reason: 'missing' };
    answers[id] = ans;
    if (ans.type === 'refusal') refusals.push(id);
  }

  return {
    ok: true,
    answers,
    refusals,
    provider: typeof body.provider === 'string' ? body.provider : null,
    model: typeof body.model === 'string' ? body.model : null,
    usage: body.usage && typeof body.usage === 'object' ? body.usage : null,
  };
}

// Low-level stateless call to POST /v1/decisions in the Jev shape (accepted by every gateway provider;
// the AI Gateway translates to OpenAI or Gemini native shapes automatically).
// Never throws: returns { ok: true, ...parsed } or { ok: false, code, status?, error }.
export async function callDecisions(cfg, { state, questions }, { fetchImpl = fetch } = {}) {
  if (!cfg?.enabled) return { ok: false, code: 'DISABLED', error: 'Decisions is not configured' };
  const endpoint = decisionsEndpoint(cfg.gatewayUrl);
  if (!endpoint) return { ok: false, code: 'DISABLED', error: 'Gateway URL is not configured' };

  const questionIds = Object.keys(questions || {});
  if (!questionIds.length) return { ok: false, code: 'NO_QUESTIONS', error: 'At least one question is required' };

  let r;
  try {
    r = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      verbose: false,
      signal: AbortSignal.timeout(cfg.timeoutMs || DEFAULT_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ model: cfg.model, state, questions }),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { ok: false, code: timedOut ? 'TIMEOUT' : 'NETWORK', error: timedOut ? 'Decisions endpoint timed out' : 'Could not reach decisions endpoint' };
  }

  let body;
  try { body = await r.json(); } catch { body = null; }
  if (!r.ok) {
    const msg = String(body?.error?.message || body?.message || `HTTP ${r.status}`);
    const code = r.status === 404 || r.status === 405 || r.status === 501 ? 'UNAVAILABLE'
      : r.status === 401 || r.status === 403 ? 'UNAUTHORIZED'
      : r.status === 429 ? 'RATE_LIMITED'
      : 'UPSTREAM_ERROR';
    return { ok: false, code, status: r.status, error: msg };
  }

  const parsed = parseDecisionsResponse(body, questionIds);
  if (!parsed.ok) return { ...parsed, status: r.status };
  return parsed;
}

/* ── 1. Guided model & workspace selection ────────────────────────────────── */

// Normalize catalog models into concise, bounded criteria for /v1/decisions (choice).
const MODEL_CRITERIA_LIMIT = 24;

function modelKeyOf(m) {
  return String(m?.id || '').trim();
}

function modelDescription(m) {
  const id = modelKeyOf(m);
  const lower = id.toLowerCase();
  const hints = [];
  if (/opus|o1|o3|pro|sonnet-5|gpt-5|r1|reasoning/.test(lower)) hints.push('strong reasoning and coding');
  if (/sonnet|gpt-4o(?!-mini)|gemini-2\.5-pro|claude-3\.7/.test(lower)) hints.push('balanced coding and document analysis');
  if (/haiku|mini|flash|nano|lite|8b|small/.test(lower)) hints.push('fast low-latency routing and high-volume tasks');
  if (/embed/.test(lower)) hints.push('embeddings and retrieval');
  return `${m.provider || 'Provider'} model ${id}${hints.length ? ` (${hints.join('; ')})` : ''}.`;
}

// Deterministic fallback when /v1/decisions is unavailable or refuses the choice.
export function fallbackModelGuidance({ useCase, models = [], workspaces = [], currentWorkspaceId = null }) {
  const text = String(useCase || '').toLowerCase();
  const list = models.filter(m => modelKeyOf(m));

  const wantsLowLatency = /\b(fast|low[- ]?latency|realtime|real[- ]?time|routing|classifier|triage|cheap|high[- ]?volume|autocomplete)\b/.test(text);
  const wantsCoding = /\b(cod(e|ing)|refactor|debug|typescript|python|sql|repo|pull request|unit test|swe)\b/.test(text);
  const wantsDeepAnalysis = /\b(document|contract|legal|research|complex|long[- ]?context|audit|analysis|summari[sz]e|reason)\b/.test(text);
  const piiSensitive = /\b(pii|ssn|hipaa|pci|phi|customer data|personal data|sensitive|confidential|credit card|patient|employee|payroll|hr|gdpr|secret)\b/.test(text);
  const needsGuardrails = piiSensitive || /\b(public|external|customer[- ]?facing|chatbot|support|untrusted|user[- ]?generated|prod|production|compliance|regulated)\b/.test(text);

  const scoreModel = m => {
    const id = modelKeyOf(m).toLowerCase();
    let s = 1;
    if (/embed/.test(id)) return 0.1;
    if (wantsLowLatency) {
      if (/haiku|mini|flash|nano|lite|small/.test(id)) s += 3;
      else if (/sonnet|gpt-4o/.test(id)) s += 1.5;
    } else if (wantsCoding) {
      if (/sonnet|opus|gpt-4o|gpt-5|coder/.test(id)) s += 3;
      if (/sonnet/.test(id)) s += 0.5;
    } else if (wantsDeepAnalysis) {
      if (/opus|pro|sonnet|gpt-4o|o1|o3/.test(id)) s += 3;
      if (/opus|pro/.test(id)) s += 0.5;
    } else {
      if (/sonnet|gpt-4o(?!-mini)/.test(id)) s += 2;
      else if (/haiku|mini|flash/.test(id)) s += 1.2;
    }
    return s;
  };

  const ranked = [...list].sort((a, b) => scoreModel(b) - scoreModel(a));
  const picked = ranked[0] || null;

  // Suggest a workspace if one's name clearly matches the use case, otherwise keep current.
  let recommendedWorkspace = workspaces.find(w => w.id === currentWorkspaceId) || workspaces[0] || null;
  if (workspaces.length > 1) {
    const tokens = text.split(/[^a-z0-9]+/).filter(t => t.length >= 3);
    let bestWs = null, bestHits = 0;
    for (const w of workspaces) {
      const name = String(w.name || '').toLowerCase();
      const hits = tokens.filter(t => name.includes(t)).length;
      if (hits > bestHits) { bestHits = hits; bestWs = w; }
    }
    if (bestWs && bestHits > 0) recommendedWorkspace = bestWs;
  }

  const sensitivityScore = piiSensitive ? 2 : needsGuardrails ? 1 : 0;
  const sensitivityLabel = sensitivityScore >= 1.5 ? 'High' : sensitivityScore >= 0.75 ? 'Moderate' : 'Low';
  const reasons = [];
  if (wantsLowLatency) reasons.push('Matches a low-latency or high-volume workload.');
  else if (wantsCoding) reasons.push('Strong fit for coding and technical workflows.');
  else if (wantsDeepAnalysis) reasons.push('Well suited for document analysis and deeper reasoning.');
  else if (picked) reasons.push('Balanced default from your workspace catalog.');
  if (piiSensitive) reasons.push('Sensitive or PII data detected: enforce PII redaction and input/output guardrails.');
  else if (needsGuardrails) reasons.push('Guardrails recommended for production or external-facing traffic.');

  return {
    source: 'fallback',
    model: picked ? modelKeyOf(picked) : null,
    provider: picked?.provider || null,
    confidence: picked ? 0.65 : null,
    alternatives: ranked.slice(1, 3).map(m => modelKeyOf(m)),
    workspace: recommendedWorkspace ? { id: recommendedWorkspace.id, name: recommendedWorkspace.name, slug: recommendedWorkspace.slug } : null,
    guardrailsRecommended: needsGuardrails,
    piiProtectionRecommended: piiSensitive,
    sensitivityScore,
    sensitivityLabel,
    refusals: [],
    reasons,
  };
}

// Recommend the best governed model, workspace, and guardrail/PII posture using /v1/decisions
// (choice + score + noul), falling back cleanly when unavailable or refused.
export async function guideModelSelection(cfg, { useCase, models = [], workspaces = [], currentWorkspaceId = null }, opts = {}) {
  const cleanUseCase = String(useCase || '').trim();
  const base = fallbackModelGuidance({ useCase: cleanUseCase, models, workspaces, currentWorkspaceId });
  if (!cleanUseCase || !models.length) return base;
  if (!cfg?.enabled) return { ...base, fallbackReason: 'not_configured' };

  const candidates = models.filter(m => modelKeyOf(m)).slice(0, MODEL_CRITERIA_LIMIT);
  const modelCriteria = Object.fromEntries(candidates.map(m => [modelKeyOf(m), modelDescription(m)]));

  const questions = {
    recommended_model: {
      type: 'choice',
      instructions: 'Select the best catalog model for this developer use case, balancing capability, latency, and cost.',
      criteria: modelCriteria,
    },
    needs_guardrails: {
      type: 'noul',
      instructions: 'Should AI Gateway guardrails be enforced for this use case (e.g., customer-facing, production, regulated, or untrusted input)?',
    },
    needs_pii_protection: {
      type: 'noul',
      instructions: 'Does this use case involve sensitive data, PII, credentials, financial records, or regulated personal information requiring PII protection?',
    },
    data_sensitivity: {
      type: 'score',
      instructions: 'How sensitive is the data handled by this use case?',
      criteria: [
        'Low: public or synthetic data with no personal or confidential information.',
        'Moderate: internal business data or production prompts that benefit from standard guardrails.',
        'High: PII, regulated, financial, healthcare, or confidential customer data requiring strict guardrails and PII redaction.',
      ],
    },
  };

  if (workspaces.length > 1) {
    questions.recommended_workspace = {
      type: 'choice',
      instructions: 'Which workspace best matches this developer use case?',
      criteria: Object.fromEntries(workspaces.slice(0, 12).map(w => [w.id, `Workspace "${w.name}" (${w.slug || w.id}).`])),
    };
  }

  const res = await callDecisions(cfg, { state: cleanUseCase, questions }, opts);
  if (!res.ok) return { ...base, fallbackReason: res.code.toLowerCase() };

  const a = res.answers;
  const modelAns = a.recommended_model;
  const chosenId = modelAns?.type === 'choice' && modelCriteria[modelAns.choice] ? modelAns.choice : base.model;
  const chosenObj = candidates.find(m => modelKeyOf(m) === chosenId) || null;

  // Alternatives ranked by choice probabilities when available.
  let alternatives = base.alternatives;
  if (modelAns?.type === 'choice' && Object.keys(modelAns.probabilities).length) {
    alternatives = Object.entries(modelAns.probabilities)
      .filter(([id]) => id !== chosenId && modelCriteria[id])
      .sort((x, y) => y[1] - x[1])
      .slice(0, 2)
      .map(([id]) => id);
  }

  const wsAns = a.recommended_workspace;
  const chosenWs = wsAns?.type === 'choice' ? workspaces.find(w => w.id === wsAns.choice) || base.workspace : base.workspace;

  const guardrailsRecommended = a.needs_guardrails?.type === 'noul' ? a.needs_guardrails.yes : base.guardrailsRecommended;
  const piiProtectionRecommended = a.needs_pii_protection?.type === 'noul' ? a.needs_pii_protection.yes : base.piiProtectionRecommended;
  const sensitivityScore = a.data_sensitivity?.type === 'score' ? Math.round(a.data_sensitivity.score * 100) / 100 : base.sensitivityScore;
  const sensitivityLabel = sensitivityScore >= 1.5 ? 'High' : sensitivityScore >= 0.75 ? 'Moderate' : 'Low';

  const reasons = [];
  if (modelAns?.type === 'choice') {
    const pct = modelAns.confidence != null ? ` (${Math.round(modelAns.confidence * 100)}% confidence)` : '';
    reasons.push(`Selected by /v1/decisions${pct}.`);
  } else {
    reasons.push('Model choice was refused by /v1/decisions; using catalog fallback.');
  }
  if (piiProtectionRecommended) reasons.push('Flagged for PII protection and sensitive-data guardrails.');
  else if (guardrailsRecommended) reasons.push('Flagged for AI Gateway guardrails before production traffic.');

  const allRefused = res.refusals.length === Object.keys(questions).length;
  return {
    source: allRefused ? 'fallback' : 'decisions',
    ...(allRefused && { fallbackReason: 'all_refused' }),
    provider: chosenObj?.provider || base.provider,
    decisionsProvider: res.provider,
    model: chosenId,
    confidence: modelAns?.type === 'choice' ? modelAns.confidence : base.confidence,
    alternatives,
    workspace: chosenWs ? { id: chosenWs.id, name: chosenWs.name, slug: chosenWs.slug } : null,
    guardrailsRecommended,
    piiProtectionRecommended,
    sensitivityScore,
    sensitivityLabel,
    refusals: res.refusals,
    reasons,
  };
}

/* ── 2. Admin onboarding / guardrail readiness checks ─────────────────────── */

export const READINESS_CHECKS = Object.freeze([
  {
    id: 'missing_budget_cap',
    label: 'Budget caps',
    passLabel: 'Budget caps set',
    failLabel: 'Missing budget cap',
    severity: 'warning',
    question: 'Is this workspace or tenant missing a monthly budget or usage cap on active API keys for production use?',
    remediation: 'Set monthly credit or token limits on active API keys in Strata Cloud Manager.',
  },
  {
    id: 'missing_guardrail_policy',
    label: 'Guardrail policy',
    passLabel: 'Guardrail policy present',
    failLabel: 'Missing guardrail policy',
    severity: 'warning',
    question: 'Is this workspace missing a configured guardrail or security policy for production AI traffic?',
    remediation: 'Attach input and output guardrails to the workspace or default config in Strata Cloud Manager.',
  },
  {
    id: 'missing_key_expiry',
    label: 'Key expiration',
    passLabel: 'Key expiration configured',
    failLabel: 'Keys without expiration',
    severity: 'info',
    question: 'Do active API keys lack an expiration date or rotation policy for production hygiene?',
    remediation: 'Set an expiration window or rotation period on user and service keys.',
  },
  {
    id: 'sso_not_ready',
    label: 'Sign-in & identity',
    passLabel: 'Sign-in configured',
    failLabel: 'Sign-in incomplete',
    severity: 'danger',
    question: 'Is production SSO sign-in or directory identity mapping still incomplete or using a local demo provider?',
    remediation: 'Configure a production OIDC identity provider and verify directory sync before deploying.',
  },
]);

// Deterministic fallback evaluator for workspace/tenant readiness.
export function fallbackReadiness(snapshot = {}) {
  const keys = Array.isArray(snapshot.keys) ? snapshot.keys : [];
  const activeKeys = keys.filter(k => k.status === 'active');
  const sec = snapshot.securitySettings || {};
  const settings = snapshot.settings || {};

  const missingBudgetCap = activeKeys.length > 0 && activeKeys.some(k => !k.usage_limit && !k.usage_limits?.credit_limit);
  const hasGuardrail = Boolean(
    sec.guardrails?.length ||
    sec.default_guardrails?.length ||
    sec.input_guardrails?.length ||
    sec.output_guardrails?.length ||
    sec.guardrail_id ||
    sec.policy_id ||
    (typeof sec.enabled === 'boolean' && sec.enabled) ||
    Object.keys(sec).length > 0
  );
  const missingGuardrailPolicy = !hasGuardrail;
  const missingKeyExpiry = activeKeys.length > 0 && activeKeys.every(k => !k.expires_at) && !(Number(settings.user_api_key_ttl) > 0);
  const ssoNotReady = Boolean(!snapshot.ssoConfigured || snapshot.demoSignIn);

  const flags = {
    missing_budget_cap: missingBudgetCap,
    missing_guardrail_policy: missingGuardrailPolicy,
    missing_key_expiry: missingKeyExpiry,
    sso_not_ready: ssoNotReady,
  };

  const checks = READINESS_CHECKS.map(c => ({
    id: c.id,
    label: c.label,
    status: flags[c.id] ? 'attention' : 'ready',
    badge: flags[c.id] ? c.failLabel : c.passLabel,
    severity: flags[c.id] ? c.severity : 'success',
    probability: null,
    remediation: flags[c.id] ? c.remediation : null,
    refused: false,
  }));

  const readyCount = checks.filter(c => c.status === 'ready').length;
  return {
    source: 'fallback',
    workspace: snapshot.workspace || null,
    overall: readyCount === checks.length ? 'ready' : checks.some(c => c.status === 'attention' && c.severity === 'danger') ? 'blocked' : 'attention',
    readyCount,
    totalCount: checks.length,
    checks,
    refusals: [],
  };
}

// Evaluate tenant/workspace config state with batched `noul` checks via /v1/decisions.
export async function evaluateReadiness(cfg, snapshot = {}, opts = {}) {
  const base = fallbackReadiness(snapshot);
  if (!cfg?.enabled) return { ...base, fallbackReason: 'not_configured' };

  const activeKeys = (Array.isArray(snapshot.keys) ? snapshot.keys : []).filter(k => k.status === 'active');
  const state = {
    workspace: snapshot.workspace || null,
    ssoConfigured: Boolean(snapshot.ssoConfigured),
    demoSignIn: Boolean(snapshot.demoSignIn),
    jwtEnabled: Boolean(snapshot.jwtEnabled),
    directoryConnected: snapshot.directoryConnected || null,
    securitySettings: snapshot.securitySettings || {},
    workspaceSettings: snapshot.settings || {},
    activeKeySummary: {
      total: activeKeys.length,
      withBudgetCap: activeKeys.filter(k => Boolean(k.usage_limit || k.usage_limits?.credit_limit)).length,
      withRateLimit: activeKeys.filter(k => Boolean(k.rate_limit || k.rate_limits?.length)).length,
      withExpiry: activeKeys.filter(k => Boolean(k.expires_at)).length,
    },
  };

  const questions = Object.fromEntries(READINESS_CHECKS.map(c => [c.id, { type: 'noul', instructions: c.question }]));
  const res = await callDecisions(cfg, { state, questions }, opts);
  if (!res.ok) return { ...base, fallbackReason: res.code.toLowerCase() };

  const checks = READINESS_CHECKS.map((c, idx) => {
    const ans = res.answers[c.id];
    const fb = base.checks[idx];
    if (ans?.type !== 'noul') {
      return { ...fb, refused: true };
    }
    const flagged = ans.yes;
    return {
      id: c.id,
      label: c.label,
      status: flagged ? 'attention' : 'ready',
      badge: flagged ? c.failLabel : c.passLabel,
      severity: flagged ? c.severity : 'success',
      probability: ans.probability,
      remediation: flagged ? c.remediation : null,
      refused: false,
    };
  });

  const allRefused = res.refusals.length === READINESS_CHECKS.length;
  const readyCount = checks.filter(c => c.status === 'ready').length;
  return {
    source: allRefused ? 'fallback' : 'decisions',
    ...(allRefused && { fallbackReason: 'all_refused' }),
    decisionsProvider: res.provider,
    workspace: snapshot.workspace || null,
    overall: readyCount === checks.length ? 'ready' : checks.some(c => c.status === 'attention' && c.severity === 'danger') ? 'blocked' : 'attention',
    readyCount,
    totalCount: checks.length,
    checks,
    refusals: res.refusals,
  };
}

/* ── 3. In-console AI assistant question routing ──────────────────────────── */

export const ASSISTANT_ROUTES = Object.freeze({
  quickstart_sdk: {
    id: 'quickstart_sdk',
    label: 'Quickstart & SDK help',
    criteria: 'Questions about making a first API call, curl/OpenAI SDK setup, base URL, model slugs, streaming, or code examples.',
    nextAction: { label: 'Open Getting started', href: '#start' },
    guidance: 'Point your OpenAI-compatible SDK or curl request at the gateway URL with a catalog model ID (`@provider/model`).',
  },
  access_key_request: {
    id: 'access_key_request',
    label: 'Access & API key request',
    criteria: 'Requests for a new API key, key rotation, expired key, JWT token, workspace membership, or permissions to call a model.',
    nextAction: { label: 'Open API keys', href: '#keys' },
    guidance: 'Check your active keys or short-lived JWT token on API keys. Your admin manages key creation and workspace membership.',
  },
  guardrail_troubleshooting: {
    id: 'guardrail_troubleshooting',
    label: 'Guardrail troubleshooting',
    criteria: 'Questions about blocked prompts or responses, PII redaction, guardrail denials, content filters, or 403/446 policy blocks.',
    nextAction: { label: 'Open Overview', href: '#overview' },
    guidance: 'Guardrails evaluate prompts and responses before/after model calls. Review which workspace policy triggered and remove sensitive fields or request a policy exception.',
  },
  admin_escalation: {
    id: 'admin_escalation',
    label: 'Admin escalation',
    criteria: 'Account-wide changes, SSO/OIDC failures, budget limit increases, new provider onboarding, billing, or incidents requiring an administrator.',
    nextAction: { label: 'Review Catalog', href: '#catalog' },
    guidance: 'This requires an AI Gateway administrator in Strata Cloud Manager or the Admin console (for budget changes, SSO, or provider setup).',
  },
});

const ROUTE_IDS = Object.keys(ASSISTANT_ROUTES);

export function fallbackRouteQuestion(question = '') {
  const q = String(question || '').toLowerCase();
  let route = 'quickstart_sdk';
  if (/\b(guardrail|blocked|denied|pii|redact|policy|filter|446|safety|jailbreak|prompt injection|compliance)\b/.test(q)) {
    route = 'guardrail_troubleshooting';
  } else if (/\b(key|token|jwt|rotate|expired|revoke|access|workspace|member|permission|401|403|unauthorized)\b/.test(q)) {
    route = 'access_key_request';
  } else if (/\b(admin|escalat|budget|quota|limit increase|billing|sso|oidc|okta|entra|keycloak|new provider|onboard|outage|incident)\b/.test(q)) {
    route = 'admin_escalation';
  }
  const urgent = /\b(prod|production|outage|down|urgent|blocked|incident|p0|p1|sev1)\b/.test(q);
  const needsEscalation = route === 'admin_escalation' || urgent;
  const meta = ASSISTANT_ROUTES[route];
  return {
    source: 'fallback',
    route,
    label: meta.label,
    confidence: 0.65,
    probabilities: {},
    needsEscalation,
    guidance: meta.guidance,
    nextAction: meta.nextAction,
    refusals: [],
  };
}

// Route a developer question via /v1/decisions (choice + noul) before invoking heavier LLM flows.
export async function routeAssistantQuestion(cfg, { question, context = {} }, opts = {}) {
  const clean = String(question || '').trim();
  const base = fallbackRouteQuestion(clean);
  if (!clean) return base;
  if (!cfg?.enabled) return { ...base, fallbackReason: 'not_configured' };

  const criteria = Object.fromEntries(ROUTE_IDS.map(id => [id, ASSISTANT_ROUTES[id].criteria]));
  const questions = {
    route: {
      type: 'choice',
      instructions: 'Route this developer question to the single best support category before invoking a heavier LLM workflow.',
      criteria,
    },
    needs_escalation: {
      type: 'noul',
      instructions: 'Does this question require human administrator intervention or urgent escalation?',
    },
  };

  const state = context && Object.keys(context).length ? { question: clean, context } : clean;
  const res = await callDecisions(cfg, { state, questions }, opts);
  if (!res.ok) return { ...base, fallbackReason: res.code.toLowerCase() };

  const routeAns = res.answers.route;
  const chosenRoute = routeAns?.type === 'choice' && ASSISTANT_ROUTES[routeAns.choice] ? routeAns.choice : base.route;
  const meta = ASSISTANT_ROUTES[chosenRoute];
  const needsEscalation = res.answers.needs_escalation?.type === 'noul'
    ? res.answers.needs_escalation.yes
    : base.needsEscalation;
  const allRefused = res.refusals.length === Object.keys(questions).length;

  return {
    source: allRefused ? 'fallback' : 'decisions',
    ...(allRefused && { fallbackReason: 'all_refused' }),
    decisionsProvider: res.provider,
    route: chosenRoute,
    label: meta.label,
    confidence: routeAns?.type === 'choice' ? routeAns.confidence : base.confidence,
    probabilities: routeAns?.type === 'choice' ? routeAns.probabilities : {},
    needsEscalation,
    guidance: meta.guidance,
    nextAction: meta.nextAction,
    refusals: res.refusals,
  };
}
