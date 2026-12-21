export const WINDOW_MINUTES = Object.freeze({ session: 300, weekly: 10080, fableWeekly: 10080, monthly: 43200 });
export const BUCKET_MINUTES = Object.freeze({ '3p-5h': 300, '3p-weekly': 10080, 'gemini-5h': 300, 'gemini-weekly': 10080 });
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MAX_EFFORT = new Map([['gemini-4-neon', 'high'], ['claude-fable-5-2', 'xhigh'], ['gpt-6.3-astra', 'xhigh']]);
const PROVIDER_MAX_EFFORT = new Map([['antigravity', new Map([['claude-opus-5-5', 'high']])]]);
const BUCKET_GROUPS = new Map([['Claude and GPT models', '3p'], ['Gemini Models', 'gemini']]);
// These kinds have exactly one allowed route; a config may restate it but not replace it.
const PINNED_KINDS = Object.freeze(['research', 'research-review']);
const PROJECT_FIELDS = Object.freeze({ cap_per_provider: 1, review_daily_cap: 0 });
const tuple = (agent, model, effort) => ({ agent, model, effort });

export function defaultConfig() {
  return {
    schema_version: 1,
    cap_per_provider: 3,
    review_daily_cap_per_project: 2,
    unavailable_quota_pct: 30,
    scoring: { w_load: 0.45, w_quota: 0.55, target_used_pct: 99, min_time_fraction: 0.0001 },
    projects: {},
    providers: { codex: 'world_provider_codex', antigravity: 'world_provider_antigravity', claude: 'world_provider_claude_cli' },
    routes: {
      research: { candidates: [tuple('antigravity', 'gemini-4-neon', 'high')] },
      retrieve: { candidates: [tuple('claude', 'claude-sonnet-5-5', 'high'), tuple('codex', 'gpt-6.2-sol', 'medium')] },
      eng: { candidates: [
        tuple('claude', 'claude-opus-5-5', 'high'),
        tuple('codex', 'gpt-6.2-sol', 'high'),
        tuple('antigravity', 'gemini-4-neon', 'high'),
        tuple('antigravity', 'claude-opus-5-5', 'high'),
      ] },
      hard: { candidates: [tuple('claude', 'claude-fable-5-2', 'xhigh'), tuple('antigravity', 'gemini-4-neon', 'high'), tuple('codex', 'gpt-6.3-astra', 'xhigh'), tuple('claude', 'claude-opus-5-5', 'xhigh')] },
      review: { daily_cap_group: 'review', candidates: [tuple('antigravity', 'gemini-4-neon', 'high'), tuple('claude', 'claude-fable-5-2', 'xhigh'), tuple('codex', 'gpt-6.3-astra', 'xhigh')] },
      'research-review': { daily_cap_group: 'review', candidates: [tuple('claude', 'claude-fable-5-2', 'high')] },
    },
  };
}

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isId = value => typeof value === 'string' && /^[\w-]+$/.test(value);
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const routeKey = candidates => JSON.stringify(candidates.map(({ agent, model, effort }) => [agent, model, effort]));

export function mergeConfig(input) {
  const defaults = defaultConfig();
  if (!isObject(input)) throw new Error('config must be a JSON object');
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(defaults, key)) throw new Error(`unknown config field: ${key}`);
  }
  for (const key of ['providers', 'routes', 'scoring', 'projects']) {
    if (Object.hasOwn(input, key) && !isObject(input[key])) throw new Error(`invalid ${key}`);
  }
  const config = {
    ...defaults, ...input,
    scoring: { ...defaults.scoring, ...input.scoring },
    projects: { ...input.projects },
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
  for (const [key, value] of Object.entries(config.scoring)) {
    if (!Object.hasOwn(defaults.scoring, key)) throw new Error(`unknown scoring field: ${key}`);
    if (!Number.isFinite(value) || value < 0) throw new Error(`invalid scoring.${key}`);
  }
  if (!(config.scoring.target_used_pct > 0 && config.scoring.target_used_pct <= 100)) {
    throw new Error('invalid scoring.target_used_pct');
  }
  if (!(config.scoring.min_time_fraction > 0 && config.scoring.min_time_fraction <= 1)) {
    throw new Error('invalid scoring.min_time_fraction');
  }
  for (const [ee, project] of Object.entries(config.projects)) {
    if (!isId(ee) || !isObject(project)) throw new Error(`invalid project: ${ee}`);
    for (const [key, value] of Object.entries(project)) {
      if (!Object.hasOwn(PROJECT_FIELDS, key) || !Number.isSafeInteger(value) || value < PROJECT_FIELDS[key]) {
        throw new Error(`invalid projects.${ee}.${key}`);
      }
    }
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
  for (const kind of PINNED_KINDS) {
    const pinned = defaults.routes[kind].candidates;
    const configured = routeKey(config.routes[kind].candidates);
    if (kind === 'research' && configured === routeKey([tuple('antigravity', 'gemini-4-carbon', 'high')])) {
      config.routes[kind] = { ...config.routes[kind], candidates: pinned };
    } else if (configured !== routeKey(pinned)) {
      const [{ agent, model, effort }] = pinned;
      throw new Error(`${kind} requires ${agent} / ${model} / ${effort}`);
    }
  }
  return config;
}

export function getRoute(config, kind) {
  if (!Object.hasOwn(config.routes, kind)) throw new Error(`unknown kind: ${kind}`);
  return config.routes[kind];
}

export function projectCaps(config, ee) {
  const project = ee != null && Object.hasOwn(config.projects ?? {}, ee) ? config.projects[ee] : {};
  return {
    cap: project.cap_per_provider ?? config.cap_per_provider,
    reviewCap: project.review_daily_cap ?? config.review_daily_cap_per_project,
  };
}

export function candidateEffort({ agent, model, effort }) {
  const max = PROVIDER_MAX_EFFORT.get(agent)?.get(model) ?? MAX_EFFORT.get(model);
  return max && EFFORTS.indexOf(effort) > EFFORTS.indexOf(max) ? max : effort;
}

export function antigravityBucketWindows(rateLimits, { agent, model }) {
  if (agent !== 'antigravity') return undefined;
  const prefix = /^(claude|gpt)-/.test(model) ? '3p' : /^gemini-/.test(model) ? 'gemini' : undefined;
  if (!prefix) return {};
  const windows = {};
  for (const bucket of rateLimits?.buckets ?? []) {
    if (!Number.isFinite(bucket?.usedPercent)) continue;
    const idPrefix = /^(3p|gemini)-/.exec(bucket.id)?.[1];
    if ((idPrefix ?? BUCKET_GROUPS.get(bucket.group)) !== prefix) continue;
    const name = Object.hasOwn(BUCKET_MINUTES, bucket.id) ? bucket.id :
      Object.keys(BUCKET_MINUTES).find(key => key.startsWith(prefix + '-') && BUCKET_MINUTES[key] === bucket.windowMinutes);
    if (name) windows[name] = bucket;
  }
  for (const name of [`${prefix}-5h`, `${prefix}-weekly`]) {
    if (Number.isFinite(rateLimits?.[name]?.usedPercent)) windows[name] = rateLimits[name];
  }
  // Only Gemini models use the legacy Antigravity windows.
  if (prefix === 'gemini' && Object.keys(windows).length === 0) return undefined;
  return windows;
}

export function quotaMetrics(rateLimits, candidate, {
  now = Date.now(), unavailablePct = 30, targetUsedPct = 99, minTimeFraction = 1e-4,
} = {}) {
  const weekly = candidate.agent === 'claude' && candidate.model.includes('fable') ? 'fableWeekly' : 'weekly';
  const buckets = antigravityBucketWindows(rateLimits, candidate);
  const windows = buckets ? Object.entries(buckets) : ['session', weekly, 'monthly'].map(name => [name, rateLimits?.[name]]);
  const defaults = buckets ? BUCKET_MINUTES : WINDOW_MINUTES;
  const metrics = [];
  for (const [name, window] of windows) {
    if (!Number.isFinite(window?.usedPercent)) continue;
    const minutes = window.windowMinutes;
    const durationMs = (Number.isFinite(minutes) && minutes > 0 ? minutes : defaults[name]) * 60000;
    const resets = Number.isFinite(window.resetsAt);
    const expired = resets && now >= window.resetsAt;
    const used = expired ? 0 : clamp(window.usedPercent, 0, 100);
    const fraction = !resets || expired ? 1 : clamp(Math.max(0, window.resetsAt - now) / durationMs, minTimeFraction, 1);
    const usable = clamp(targetUsedPct - used, 0, targetUsedPct);
    metrics.push({ usable, pace: usable / targetUsedPct / fraction });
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
  const { cap, reviewCap } = projectCaps(config, ee);
  const scoring = { ...defaultConfig().scoring, ...config.scoring };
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
    const active = load?.[agent] ?? 0;
    const provider = providers[agent];
    const available = provider?.available === true;
    const row = {
      index, agent, model, reasoning_effort,
      ...(reasoning_effort !== candidate.effort ? { configured_effort: candidate.effort } : {}),
      provider_interface_id, active, available,
    };
    const reject = (reason, detail) => ({ ...row, allowed: false, reason, ...(detail ? { detail } : {}) });
    if (route.daily_cap_group && reviewUsed >= reviewCap) return reject('daily_cap_reached');
    if (!allowUninstalled && !available) return reject('provider_not_installed', provider?.reason);
    if (exclude.includes(agent) || exclude.includes(provider_interface_id)) return reject('excluded_agent');
    if (active >= cap) return reject('at_cap');
    const quota = quotaMetrics(quotas[agent], row, {
      now, unavailablePct: config.unavailable_quota_pct,
      targetUsedPct: scoring.target_used_pct, minTimeFraction: scoring.min_time_fraction,
    });
    if (quota.usable === 0) return { ...reject('quota_exhausted'), ...quota };
    const load_factor = Math.max(0, cap - active) / cap;
    const scored = {
      ...row, allowed: true, load_factor, ...quota,
      score: Math.round((scoring.w_load * load_factor + scoring.w_quota * quota.quota_factor) * 1e6) / 1e6,
    };
    if (!selected || better(scored, selected)) selected = scored;
    return scored;
  });
  const result = {
    allowed: selected !== null, kind, ee_id: ee, selected, candidates,
    ...(route.daily_cap_group ? { review_daily_cap: { used: reviewUsed, cap: reviewCap } } : {}),
  };
  if (!selected) {
    const reasons = new Set(candidates.map(row => row.reason));
    result.reason = reasons.size === 1 ? [...reasons][0] : 'all_candidates_exhausted_or_capped';
    if (candidates.length === 1) {
      result.required_agent = candidates[0].agent;
      result.required_provider = candidates[0].provider_interface_id;
    }
  }
  return result;
}

// One compact pick per configured kind, without preference or exclusions, for status views.
export function recommend({ config = defaultConfig(), ...options }) {
  return Object.fromEntries(Object.keys(config.routes).map(kind => {
    const { selected, reason, required_provider, review_daily_cap } = pickCandidate({ ...options, config, kind });
    const row = selected ? {
      allowed: true, agent: selected.agent, model: selected.model, reasoning_effort: selected.reasoning_effort,
      provider_interface_id: selected.provider_interface_id, score: selected.score,
    } : { allowed: false, reason, ...(required_provider ? { required_provider } : {}) };
    return [kind, review_daily_cap ? { ...row, review_daily_cap } : row];
  }));
}
