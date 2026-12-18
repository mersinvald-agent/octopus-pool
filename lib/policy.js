export const WINDOW_MINUTES = Object.freeze({ session: 300, weekly: 10080, fableWeekly: 10080, monthly: 43200 });
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MAX_EFFORT = new Map([['gemini-4-neon', 'high'], ['claude-fable-5-2', 'xhigh']]);
const tuple = (agent, model, effort) => ({ agent, model, effort });

export function defaultConfig() {
  return {
    schema_version: 1,
    cap_per_provider: 3,
    review_daily_cap_per_project: 2,
    unavailable_quota_pct: 30,
    providers: { codex: 'world_provider_codex', antigravity: 'world_provider_antigravity', claude: 'world_provider_claude_cli' },
    routes: {
      research: { candidates: [tuple('antigravity', 'gemini-4-carbon', 'high')] },
      retrieve: { candidates: [tuple('claude', 'claude-sonnet-5-5', 'high'), tuple('codex', 'gpt-6.2-sol', 'medium')] },
      eng: { candidates: [tuple('claude', 'claude-opus-5-5', 'high'), tuple('codex', 'gpt-6.2-sol', 'high'), tuple('antigravity', 'gemini-4-neon', 'high')] },
      hard: { candidates: [tuple('claude', 'claude-fable-5-2', 'xhigh'), tuple('antigravity', 'gemini-4-neon', 'high'), tuple('codex', 'gpt-6.3-astra', 'high'), tuple('claude', 'claude-opus-5-5', 'xhigh')] },
      review: { daily_cap_group: 'review', candidates: [tuple('antigravity', 'gemini-4-neon', 'high'), tuple('claude', 'claude-fable-5-2', 'xhigh'), tuple('codex', 'gpt-6.2-sol', 'max')] },
      'research-review': { daily_cap_group: 'review', candidates: [tuple('claude', 'claude-fable-5-2', 'high')] },
    },
  };
}

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isId = value => typeof value === 'string' && /^[\w-]+$/.test(value);
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));

export function mergeConfig(input) {
  const defaults = defaultConfig();
  if (!isObject(input)) throw new Error('config must be a JSON object');
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(defaults, key)) throw new Error(`unknown config field: ${key}`);
  }
  for (const key of ['providers', 'routes']) {
    if (Object.hasOwn(input, key) && !isObject(input[key])) throw new Error(`invalid ${key}`);
  }
  const config = {
    ...defaults, ...input,
    providers: { ...defaults.providers, ...input.providers },
    routes: { ...defaults.routes, ...input.routes },
  };
  if (config.schema_version !== 1) throw new Error('expected config schema_version 1');
  for (const [key, min] of [['cap_per_provider', 1], ['review_daily_cap_per_project', 0]]) {
    if (!Number.isSafeInteger(config[key]) || config[key] < min) throw new Error(`invalid ${key}`);
  }
  if (!Number.isFinite(config.unavailable_quota_pct) || config.unavailable_quota_pct < 0 || config.unavailable_quota_pct > 100) {
    throw new Error('invalid unavailable_quota_pct');
  }
  const seen = new Set();
  for (const [agent, provider] of Object.entries(config.providers)) {
    if (!isId(agent) || !isId(provider) || seen.has(provider)) throw new Error(`invalid or duplicate provider for ${agent}`);
    seen.add(provider);
  }
  for (const [kind, route] of Object.entries(config.routes)) {
    if (!isId(kind) || !isObject(route) || !Array.isArray(route.candidates) || !route.candidates.length ||
        (route.daily_cap_group != null && route.daily_cap_group !== 'review') ||
        (defaults.routes[kind]?.daily_cap_group === 'review' && route.daily_cap_group !== 'review')) {
      throw new Error(`invalid route: ${kind}`);
    }
    for (const candidate of route.candidates) {
      if (!isObject(candidate) || !Object.hasOwn(config.providers, candidate.agent) ||
          typeof candidate.model !== 'string' || !candidate.model.trim() || !EFFORTS.includes(candidate.effort)) {
        throw new Error(`invalid candidate in ${kind}`);
      }
    }
  }
  return config;
}

export function getRoute(config, kind) {
  if (!Object.hasOwn(config.routes, kind)) throw new Error(`unknown kind: ${kind}`);
  return config.routes[kind];
}

export function candidateEffort({ model, effort }) {
  const max = MAX_EFFORT.get(model);
  return max && EFFORTS.indexOf(effort) > EFFORTS.indexOf(max) ? max : effort;
}

export function quotaMetrics(rateLimits, candidate, { now = Date.now(), unavailablePct = 30 } = {}) {
  const weekly = candidate.agent === 'claude' && candidate.model.includes('fable') ? 'fableWeekly' : 'weekly';
  const metrics = [];
  for (const name of ['session', weekly, 'monthly']) {
    const window = rateLimits?.[name];
    if (!Number.isFinite(window?.usedPercent)) continue;
    const minutes = window.windowMinutes ?? WINDOW_MINUTES[name];
    const durationMs = Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : WINDOW_MINUTES[name] * 60000;
    const resets = Number.isFinite(window.resetsAt);
    const expired = resets && now >= window.resetsAt;
    const used = expired ? 0 : clamp(window.usedPercent, 0, 100);
    const fraction = !resets || expired ? 1 : clamp(Math.max(0, window.resetsAt - now) / durationMs, 1e-4, 1);
    const usable = clamp(99 - used, 0, 99);
    metrics.push({ usable, pace: usable / 99 / fraction });
  }
  if (!metrics.length) return { quota_factor: unavailablePct / 100, usable: null, pace: null };
  const pace = Math.min(...metrics.map(m => m.pace));
  return { quota_factor: pace / (pace + 1), usable: Math.min(...metrics.map(m => m.usable)), pace };
}

export function pickCandidate({
  kind, ee = null, config = defaultConfig(), providers = {}, load = {}, quotas = {}, reviewUsed = 0,
  prefer, exclude = [], allowUninstalled = false, now = Date.now(),
}) {
  const route = getRoute(config, kind);
  const cap = config.cap_per_provider;
  const reviewCap = config.review_daily_cap_per_project;
  const rank = row => [row.score, Number(row.agent === prefer), row.pace ?? -1, row.usable ?? -1, -row.index];
  const better = (left, right) => {
    const a = rank(left), b = rank(right);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
  };
  let selected = null;
  const candidates = route.candidates.map((candidate, index) => {
    const { agent, model } = candidate;
    const provider_interface_id = config.providers[agent];
    const reasoning_effort = candidateEffort(candidate);
    const active = load[agent] ?? 0;
    const provider = providers[agent];
    const available = provider?.available === true;
    const row = { index, agent, model, reasoning_effort, provider_interface_id, active, available };
    const reject = (reason, detail) => ({ ...row, allowed: false, reason, ...(detail ? { detail } : {}) });
    if (route.daily_cap_group && reviewUsed >= reviewCap) return reject('daily_cap_reached');
    if (!allowUninstalled && !available) return reject('provider_not_installed', provider?.reason);
    if (exclude.includes(agent) || exclude.includes(provider_interface_id)) return reject('excluded_agent');
    if (active >= cap) return reject('at_cap');
    const quota = quotaMetrics(quotas[agent], row, { now, unavailablePct: config.unavailable_quota_pct });
    if (quota.usable === 0) return { ...reject('quota_exhausted'), ...quota };
    const load_factor = Math.max(0, cap - active) / cap;
    const scored = {
      ...row, allowed: true, load_factor, ...quota,
      score: Math.round((0.45 * load_factor + 0.55 * quota.quota_factor) * 1e6) / 1e6,
    };
    if (!selected || better(scored, selected)) selected = scored;
    return scored;
  });
  return {
    allowed: selected !== null, kind, ee_id: ee, selected, candidates,
    ...(route.daily_cap_group ? { review_daily_cap: { used: reviewUsed, cap: reviewCap } } : {}),
  };
}
