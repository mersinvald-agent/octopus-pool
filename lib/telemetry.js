import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { antigravityBucketWindows, isObject, WINDOW_MINUTES } from './policy.js';

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    const entries = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function policyVersion(config) {
  try {
    return createHash('sha256').update(canonicalJson(config)).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

function telemetryPath() {
  const env = process.env;
  if (env.OCTOPUS_POOL_TELEMETRY_PATH) return env.OCTOPUS_POOL_TELEMETRY_PATH;
  const state = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(env.POOL_TELEMETRY_DIR || join(state, 'pool-telemetry'), 'octopus-pool.jsonl');
}

function quotaSnapshot(rateLimits, pace, candidate) {
  const buckets = antigravityBucketWindows(rateLimits, candidate);
  const entries = buckets ? Object.entries(buckets) : Object.keys(WINDOW_MINUTES).map(name => [name, rateLimits?.[name]]);
  const windows = {};
  for (const [name, window] of entries) {
    if (!Number.isFinite(window?.usedPercent)) continue;
    windows[name] = {
      used_pct: window.usedPercent,
      resets_at_ms: Number.isFinite(window.resetsAt) ? Math.trunc(window.resetsAt) : null,
    };
  }
  return { status: pace === null ? 'unavailable' : 'ok', pace, windows };
}

const isPrivate = stat => stat.uid === process.getuid() && (stat.mode & 0o077) === 0;

export function appendPickTelemetry({
  disabled, scope, kind, runId = null, provider = 'unknown', model = 'unknown', effort,
  version, selectedAt, active, pace = null, rateLimits,
}) {
  if (disabled || process.env.OCTOPUS_POOL_TELEMETRY_DISABLED === '1' || version === null) return;
  try {
    const path = resolve(telemetryPath());
    const line = JSON.stringify({
      schema_version: 1, event: 'pick', router: 'octopus-pool', scope, kind, run_id: runId,
      provider, model, effort, policy_version: version, selected_at: selectedAt,
      active_same_provider: active, pre_quota: quotaSnapshot(rateLimits, pace, { agent: provider, model }),
    }) + '\n';
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const parent = lstatSync(directory);
    if (!parent.isDirectory() || !isPrivate(parent)) return;
    // A FIFO must not block the open before the file type check.
    const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
    const fd = openSync(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const file = fstatSync(fd);
      if (file.isFile() && isPrivate(file)) writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Telemetry errors must not change the CLI result.
  }
}
