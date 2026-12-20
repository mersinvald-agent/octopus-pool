import { constants, createReadStream } from 'node:fs';
import { access, appendFile, link, lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { BUCKET_MINUTES, candidateEffort, defaultConfig, getRoute, isId, isObject, mergeConfig, WINDOW_MINUTES } from './policy.js';
import { policyVersion } from './telemetry.js';

export const resolveHome = (path = process.env.OCTOPUS_HOME || join(homedir(), '.octopus')) => resolve(path);
const missing = error => error.code === 'ENOENT';
const json = async path => {
  const content = await readFile(path, 'utf8').catch(error => {
    if (!missing(error)) throw error;
  });
  if (content === undefined) return undefined;
  try { return JSON.parse(content); }
  catch (error) { throw new Error(`invalid JSON in ${path}: ${error.message}`); }
};
const entries = path => readdir(path, { withFileTypes: true }).catch(error => {
  if (missing(error)) return [];
  throw error;
});
const configPath = home => join(home, 'config', 'octopus-pool.json');
const dispatchPath = home => join(home, 'state', 'octopus-pool', 'dispatches.jsonl');

export async function loadConfig(home) {
  const data = await json(configPath(home));
  return data === undefined ? defaultConfig() : mergeConfig(data);
}

export async function initConfig(home) {
  const path = configPath(home);
  await mkdir(join(home, 'config'), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(defaultConfig(), null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, path);
    return { path, created: true };
  } catch (error) {
    if (error.code === 'EEXIST') return { path, created: false };
    throw error;
  } finally { await rm(temp); }
}

async function* lines(path) {
  const info = await stat(path).catch(error => {
    if (!missing(error)) throw error;
  });
  if (!info?.size) return;
  // Bound reads to the observed file length so a busy live log cannot extend a pick.
  const stream = createReadStream(path, { end: info.size - 1 });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try { yield* reader; }
  finally { reader.close(); stream.destroy(); }
}

export async function recordDispatch(home, { kind, ee, runId, agent, model, effort, now = Date.now() }) {
  const config = await loadConfig(home);
  const route = getRoute(config, kind);
  if (!isId(ee) || !isId(runId)) throw new Error('record requires valid --ee and --run-id');
  if (agent !== undefined && !Object.hasOwn(config.providers, agent)) throw new Error(`unknown agent: ${agent}`);
  const matches = route.candidates.filter(candidate => candidate.agent === agent && candidate.model === model);
  const row = {
    recorded_at: new Date(now).toISOString(), kind, ee_id: ee, run_id: runId,
    ...(agent !== undefined ? { agent } : {}), ...(model !== undefined ? { model } : {}),
    effort: effort ?? (matches.length === 1 ? candidateEffort(matches[0]) : 'unknown'),
    policy_version: policyVersion(config),
  };
  await mkdir(join(home, 'state', 'octopus-pool'), { recursive: true });
  await appendFile(dispatchPath(home), JSON.stringify(row) + '\n', { mode: 0o600 });
  return row;
}

export async function reviewCounts(home, config, now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1); // Calendar day, not 24 elapsed hours (DST).
  const first = new Map();
  for await (const line of lines(dispatchPath(home))) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { throw new Error('invalid dispatch log JSON; cannot enforce the review cap'); }
    if (!isId(row?.run_id) || !isId(row.ee_id) || !Number.isFinite(Date.parse(row.recorded_at))) {
      throw new Error('invalid dispatch log row; cannot enforce the review cap');
    }
    if (!Object.hasOwn(config.routes, row.kind) || config.routes[row.kind].daily_cap_group !== 'review') continue;
    const at = Date.parse(row.recorded_at);
    const key = `${row.ee_id}/${row.run_id}`;
    if (!first.has(key) || at < first.get(key).at) first.set(key, { ee: row.ee_id, at });
  }
  const counts = new Map();
  for (const { ee, at } of first.values()) {
    if (at >= +start && at < +end) counts.set(ee, (counts.get(ee) ?? 0) + 1);
  }
  return { start: start.toISOString(), end: end.toISOString(), counts: Object.fromEntries(counts) };
}

const windowNames = [...Object.keys(WINDOW_MINUTES), ...Object.keys(BUCKET_MINUTES)];
function cleanWindow(raw, normalizeResetUnits, overridePath) {
  if (raw == null) return undefined;
  const usedPercent = raw.usedPercent ?? raw.used_percent;
  const windowMinutes = raw.windowMinutes ?? raw.windowDurationMins ?? raw.window_minutes;
  const resetsAt = raw.resetsAt === undefined ? raw.resets_at : raw.resetsAt;
  const validMinutes = Number.isFinite(windowMinutes) && windowMinutes > 0;
  const validReset = Number.isFinite(resetsAt);
  if (overridePath && (!Number.isFinite(usedPercent) ||
      (windowMinutes != null && !validMinutes) || (resetsAt != null && !validReset))) {
    throw new Error(`invalid quota window: ${overridePath}`);
  }
  if (!Number.isFinite(usedPercent)) return undefined;
  // Codex reports epoch seconds. Antigravity can report epoch milliseconds.
  const resetMs = normalizeResetUnits && validReset ?
    Math.trunc(resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : resetsAt;
  return {
    usedPercent,
    ...(validMinutes ? { windowMinutes } : {}),
    ...(validReset || resetsAt === null ? { resetsAt: resetMs } : {}),
  };
}

export function nativeWindows(payload, overrideKey) {
  const raw = payload?.rateLimits ?? payload?.rate_limits ?? payload;
  if (overrideKey && raw !== null && !isObject(raw)) throw new Error(`invalid quota override: ${overrideKey}`);
  const overridePath = name => overrideKey && `${overrideKey}.${name}`;
  const limits = {};
  for (const name of windowNames) {
    const window = cleanWindow(raw?.[name], !overrideKey || Object.hasOwn(BUCKET_MINUTES, name), overridePath(name));
    if (window) limits[name] = window;
  }
  for (const key of overrideKey ? [] : ['primary', 'secondary']) {
    const window = cleanWindow(raw?.[key], true);
    if (!window) continue;
    // Codex primary can be a weekly-only plan. Do not call it a session based on position.
    const length = window.windowMinutes;
    const name = length === undefined ? (key === 'primary' ? 'session' : 'weekly') :
      length <= 1440 ? 'session' : length <= 10080 ? 'weekly' : 'monthly';
    if (!limits[name] || window.usedPercent > limits[name].usedPercent) limits[name] = window;
  }
  const bucketArray = Array.isArray(raw?.buckets);
  if (bucketArray || isObject(raw?.buckets)) {
    const buckets = [];
    for (const [key, bucket] of Object.entries(raw.buckets)) {
      const window = cleanWindow(bucket, true, overridePath(`buckets.${key}`));
      if (!window) continue;
      const id = bucketArray ? bucket.id : key;
      buckets.push({
        ...(typeof id === 'string' ? { id } : {}),
        ...(typeof bucket.group === 'string' ? { group: bucket.group } : {}),
        ...window,
      });
    }
    if (buckets.length) limits.buckets = buckets;
  } else if (overrideKey && raw?.buckets != null) {
    throw new Error(`invalid quota buckets: ${overrideKey}`);
  }
  return limits;
}

export function normalizeQuotaOverrides(data, config = defaultConfig()) {
  if (!isObject(data)) throw new Error('quota override must map agents or provider interface IDs to quota windows');
  const result = new Map();
  for (const [key, value] of Object.entries(data)) {
    const agent = Object.keys(config.providers).find(agent => key === agent || config.providers[agent] === key);
    if (!agent) throw new Error(`unknown quota provider: ${key}`);
    if (result.has(agent)) throw new Error(`duplicate quota override: ${agent}`);
    result.set(agent, nativeWindows(value, key));
  }
  return Object.fromEntries(result);
}

async function inventory(home, config) {
  const descriptors = new Map();
  const root = join(home, 'registry', 'interface');
  for (const entry of await entries(root)) {
    if (!entry.isDirectory() || !isId(entry.name)) continue;
    const path = join(root, entry.name, 'interface.json');
    const descriptor = await json(path);
    if (descriptor?.id === entry.name && descriptor.interface_type === 'world' && descriptor.role === 'provider') {
      descriptors.set(entry.name, descriptor);
    }
  }
  const agents = new Map(Object.entries(config.providers).map(([agent, id]) => [id, agent]));
  function family(id) {
    const seen = new Set();
    while (descriptors.has(id) && !seen.has(id)) {
      if (agents.has(id)) return agents.get(id);
      seen.add(id);
      id = descriptors.get(id).copy_of;
    }
    return undefined;
  }
  return { family, descriptors };
}

function providerOf(run, family) {
  const states = Object.entries(run.interface_state ?? {});
  const ids = [
    ...states.map(([, s]) => s?.provider_runtime_interface),
    ...states.map(([, s]) => s?.run_authoring_binding?.provider_interface),
    ...states.map(([id]) => id),
    ...Object.values(run.checkpoints ?? {}).flatMap(cp => [
      cp?.interface_binding?.interface, ...(cp?.outbound_interface_bindings ?? []).map(b => b.interface),
    ]),
  ];
  return ids.find(id => family(id));
}

const rateLabels = new Set(['account.rate_limits', 'provider.account.rate_limits', 'provider.account.rate_limits.updated']);
const stopLabels = new Set(['turn.completed', 'turn.interrupted.result', 'turn.error', 'turn.control.failed']);
const operatorRequestLabels = new Set(['operator.user_input.request', 'operator.approval.request', 'operator.elicitation.request']);
const operatorResponseLabels = new Set(['operator.user_input.response', 'operator.approval.response', 'operator.elicitation.response']);

function adjustPending(pending, door, delta) {
  const next = (pending.get(door) ?? 0) + delta;
  if (next > 0) pending.set(door, next);
  else pending.delete(door);
}

async function scanLedger(home, { family, byTrace, remember, succeeded }) {
  const blobs = join(home, 'ledger', 'blobs');
  const loaded = new Map();
  for await (const line of lines(join(home, 'ledger', 'movements.jsonl'))) {
    if (!/account\.rate_limits|turn\.(started|completed|error|interrupted\.result|control\.failed|operator_request\.resolved)|operator\.(user_input|approval|elicitation)\.(request|response)|provider\.transport\.dispatch|provider\.composer_prediction\.(request|result)|tool\.call|\.result[:"]/.test(line)) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; } // A concurrent append can leave a partial line.
    if (!['InterfaceOutbound', 'InterfaceArrival'].includes(m.kind)) continue;
    const label = m.artifact?.id?.split(':', 1)[0];
    const from = m.from?.Interface;
    const to = m.to?.Interface;
    const agent = family(from);
    if (agent && label === 'turn.completed') succeeded.add(agent);
    if (agent && rateLabels.has(label)) {
      const bytes = m.artifact.content;
      if (!Array.isArray(bytes) || bytes.length !== 32 ||
          !bytes.every(x => Number.isInteger(x) && x >= 0 && x <= 255)) continue;
      const hash = Buffer.from(bytes).toString('hex');
      if (!loaded.has(hash)) loaded.set(hash, nativeWindows(await json(join(blobs, hash))));
      remember(agent, loaded.get(hash), m.recorded_at_unix_ms, 'ledger', from);
    }
    const traceParts = typeof m.trace === 'string' ? m.trace.split(':', 3) : [];
    const current = byTrace.get(traceParts.slice(0, 2).join(':'));
    if (!current) continue;
    if (from === current.provider && (label === 'turn.started' || label === 'provider.transport.dispatch')) {
      current.open = true;
      current.awaitingOperator = false;
      current.sawLifecycle = true;
    }
    if (m.kind === 'InterfaceOutbound' && to === current.provider && label === 'provider.composer_prediction.request') {
      current.open = true;
      current.awaitingOperator = false;
      current.sawLifecycle = true;
    }
    if (m.kind === 'InterfaceOutbound' && from === current.provider && operatorRequestLabels.has(label)) {
      current.awaitingOperator = true;
      current.sawLifecycle = true;
    }
    if ((operatorResponseLabels.has(label) && (to === current.provider || m.kind === 'InterfaceArrival')) ||
        (from === current.provider && label === 'turn.operator_request.resolved')) {
      current.awaitingOperator = false;
      current.sawLifecycle = true;
    }
    if (from === current.provider && (stopLabels.has(label) || label === 'provider.composer_prediction.result')) {
      current.open = false;
      current.awaitingOperator = false;
      current.pending.clear();
      current.sawLifecycle = true;
    }
    if (m.kind === 'InterfaceOutbound' && label === 'tool.call' && from === current.provider) {
      current.awaitingOperator = false;
      adjustPending(current.pending, to, 1);
    }
    if ((m.kind === 'InterfaceOutbound' && from !== current.provider && to === current.provider && label?.endsWith('.result') && label !== 'tool.result') ||
        (m.kind === 'InterfaceArrival' && label === 'tool.result')) {
      adjustPending(current.pending, from, -1);
    }
  }
}

async function rollouts(dir, depth = 0) {
  if (depth > 3) return [];
  const found = [];
  for (const entry of await entries(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && /^\d+$/.test(entry.name)) found.push(...await rollouts(path, depth + 1));
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) found.push(path);
  }
  return found;
}

async function scanRollouts(home, { family, descriptors, remember }) {
  for (const interfaceId of descriptors.keys()) {
    const agent = family(interfaceId);
    if (!agent) continue;
    for (const appHome of ['app-server-home', 'opencodex-app-server-home']) {
      const dir = join(home, 'interfaces', interfaceId, 'codex-home', appHome, 'sessions');
      // File names are chronological by their year/month/day prefixes.
      const files = (await rollouts(dir)).sort().reverse().slice(0, 8);
      for (const path of files) {
        let hasQuota = false;
        for await (const line of lines(path)) {
          if (!line.includes('"rate_limits"') || !line.includes('"token_count"')) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
          const raw = event.payload.rate_limits;
          // Only use the base account bucket, not add-on/credits/model buckets.
          if (raw?.limit_id != null && raw.limit_id !== agent) continue;
          const windows = nativeWindows(raw);
          if (Object.keys(windows).length) {
            remember(agent, windows, Date.parse(event.timestamp), 'session_rollout', interfaceId);
            hasQuota = true;
          }
        }
        if (hasQuota) break;
      }
    }
  }
}

async function hasExecutable(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = join(directory, name);
    const executable = await access(path, constants.X_OK).then(() => true, () => false);
    if (executable && (await stat(path).catch(error => { if (!missing(error)) throw error; }))?.isFile()) return true;
  }
  return false;
}

function requiredPrivateEnvKeys(descriptor) {
  const driver = descriptor?.interface_driver_config;
  const transport = driver?.transport;
  const opencodex = driver?.private_config?.opencodex;
  const keys = [];
  if (typeof transport?.auth_env_key === 'string' && transport.auth_env_key.trim()) {
    keys.push(transport.auth_env_key.trim());
  }
  if (typeof transport?.base_url_env === 'string' && transport.base_url_env.trim() &&
      !(typeof transport?.base_url === 'string' && transport.base_url.trim())) {
    keys.push(transport.base_url_env.trim());
  }
  if (typeof opencodex?.model_env === 'string' && opencodex.model_env.trim() &&
      !(typeof opencodex?.model_env_slug === 'string' && opencodex.model_env_slug.trim())) {
    keys.push(opencodex.model_env.trim());
  }
  return [...new Set(keys)];
}

async function checkPrivateEnvironment(home, id, descriptor) {
  const required = requiredPrivateEnvKeys(descriptor);
  if (!required.length) return null;
  const hasEnv = key => typeof process.env[key] === 'string' && process.env[key].trim().length > 0;
  if (required.every(hasEnv)) return null;
  const owner = descriptor?.interface_driver_config?.private_config?.opencodex?.credential_owner_interface || id;
  if (!isId(owner)) return 'provider_environment_invalid';
  const ownerDir = join(home, 'interfaces', owner);
  const dirInfo = await lstat(ownerDir).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (!dirInfo) return 'provider_credential_missing';
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory() ||
      (process.platform !== 'win32' && (dirInfo.mode & 0o077) !== 0)) {
    return 'provider_environment_insecure';
  }
  const envFile = join(ownerDir, 'environment.json');
  const fileInfo = await lstat(envFile).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (!fileInfo) return 'provider_credential_missing';
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile() || fileInfo.nlink !== 1 ||
      (process.platform !== 'win32' && (fileInfo.mode & 0o077) !== 0)) {
    return 'provider_environment_insecure';
  }
  let doc;
  try { doc = JSON.parse(await readFile(envFile, 'utf8')); }
  catch { return 'provider_environment_invalid'; }
  if (!isObject(doc) || doc.schema_version !== 1 || doc.interface !== owner || !isObject(doc.values)) {
    return 'provider_environment_invalid';
  }
  for (const key of required) {
    const val = doc.values[key];
    if (!hasEnv(key) && !(typeof val === 'string' && val.trim().length > 0)) {
      return 'provider_credential_missing';
    }
  }
  return null;
}

export async function observeHome(home, { config = defaultConfig(), ee, excludeRuns = [], now = Date.now() } = {}) {
  const { family, descriptors } = await inventory(home, config);
  const byTrace = new Map();
  const projects = new Map();
  const project = id => {
    if (!projects.has(id)) projects.set(id, {
      active: Object.fromEntries(Object.keys(config.providers).map(agent => [agent, 0])),
      runs: [],
    });
    return projects.get(id);
  };
  for (const entry of await entries(join(home, 'state', 'ee_instances'))) {
    const id = entry.name.slice(0, -5);
    if (entry.isFile() && entry.name.endsWith('.json') && isId(id) && (!ee || ee === id)) project(id);
  }
  for (const entry of await entries(join(home, 'state', 'runs'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const run = await json(join(home, 'state', 'runs', entry.name));
    if (!isId(run?.ee) || !isId(run.id) || (ee && run.ee !== ee) || excludeRuns.includes(run.id)) continue;
    project(run.ee);
    const provider = providerOf(run, family);
    if (provider) byTrace.set(`trace:${run.id}`, { run, provider, open: false, awaitingOperator: false, sawLifecycle: false, pending: new Map() });
  }
  const telemetry = new Map();
  const succeeded = new Set();
  const remember = (agent, rateLimits, at, source, provider_interface_id) => {
    if (!Object.keys(rateLimits).length || !Number.isFinite(at) || at < (telemetry.get(agent)?.observed_at_ms ?? -Infinity)) return;
    telemetry.set(agent, { source, provider_interface_id, observed_at_ms: at, rateLimits });
  };
  await scanLedger(home, { family, byTrace, remember, succeeded });
  await scanRollouts(home, { family, descriptors, remember });
  for (const { run, provider, open, awaitingOperator, sawLifecycle, pending } of byTrace.values()) {
    const agent = family(provider);
    const phase = pending.size || (!sawLifecycle && run.status === 'awaiting_tool_result') ? 'awaiting_tool_result' :
      (open && !awaitingOperator) || (!sawLifecycle && ['turn_open', 'running'].includes(run.status)) ? 'turn_open' : null;
    if (!phase) continue;
    const row = project(run.ee);
    row.active[agent]++;
    row.runs.push({ run_id: run.id, agent, provider_interface_id: provider, phase });
  }
  const providers = new Map();
  for (const [agent, id] of Object.entries(config.providers)) {
    const installed = descriptors.has(id);
    let reason = installed ? null : 'provider_unavailable';
    if (installed && descriptors.get(id).interface_driver_config?.private_config?.opencodex?.adapter === 'claude-cli') {
      if (!await hasExecutable('claude')) reason = 'claude_executable_not_found';
      else if (!succeeded.has(agent)) reason = 'claude_authentication_not_observed';
    }
    if (installed && reason === null) {
      reason = await checkPrivateEnvironment(home, id, descriptors.get(id));
    }
    providers.set(agent, { provider_interface_id: id, installed, available: reason === null, reason });
  }
  if (ee) project(ee);
  return {
    providers: Object.fromEntries(providers),
    projects: Object.fromEntries(projects),
    quotas: Object.fromEntries(Object.keys(config.providers).map(agent => [agent, telemetry.get(agent) ?? null])),
    review: await reviewCounts(home, config, now),
  };
}
