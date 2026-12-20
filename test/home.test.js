import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultConfig, initConfig, loadConfig, normalizeQuotaOverrides, observeHome, recordDispatch, reviewCounts,
} from '../lib/index.js';

const cli = fileURLToPath(new URL('../bin/octopus-pool', import.meta.url));
const cmd = (home, args, { env = process.env, ...opts } = {}) => spawnSync(
  process.execPath, [cli, ...args, '--home', home],
  { encoding: 'utf8', ...opts, env: { ...env, OCTOPUS_POOL_TELEMETRY_DISABLED: '1' } },
);
const temp = async t => {
  const path = await mkdtemp(join(tmpdir(), 'octopus-pool-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};
const write = async (home, path, text) => {
  const target = join(home, path);
  await mkdir(dirname(target), {recursive:true});
  await writeFile(target, text);
};
const put = (home, path, data) => write(home, path, JSON.stringify(data) + '\n');
const provider = (home, id, extra = {}) => put(home, `registry/interface/${id}/interface.json`,
  { id, role: 'provider', interface_type: 'world', ...extra });
const codex = 'world_provider_codex';
const instance = codex + '_instance';
const now = Date.parse('2026-12-15T12:00:00Z');

async function fixture(t) {
  const home = await temp(t);
  await provider(home, codex);
  await provider(home, instance, { copy_of: codex });
  await provider(home, 'custom_instance', { copy_of: instance });
  await provider(home, 'world_provider_claude_cli', {
    interface_driver_config: { private_config: { opencodex: { adapter: 'claude-cli' } } },
  });
  for (const [id, ee, status, runtime] of [
    ['run_busy', 'ee_project', 'running', instance],
    ['run_pending', 'ee_project', 'idle', 'custom_instance'],
    ['run_idle', 'ee_project', 'idle', instance],
    ['run_elsewhere', 'ee_elsewhere', 'running', instance],
  ]) {
    await put(home, `state/runs/${id}.json`, { id, ee, status, interface_state: { operator: { provider_runtime_interface: runtime } } });
  }
  await put(home, 'state/ee_instances/ee_empty.json', { ee_id: 'ee_empty' });
  await put(home, `interfaces/${instance}/codex-home/app-server-home/sessions/2026/12/15/rollout-a.jsonl`, {
    type: 'event_msg', timestamp: '2026-12-15T11:00:00Z',
    payload: { type: 'token_count', rate_limits: {
      limit_id: 'codex', primary: { used_percent: 25, window_minutes: 10080, resets_at: 1797894298 },
      credits: { balance: 'wrong' }, extraUsage: { used_percent: 100 },
    } },
  });
  const hash = '01'.repeat(32);
  await put(home, 'ledger/blobs/' + hash, {rateLimits: {
    primary: { usedPercent: 20, windowDurationMins: 300 },
    secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1797894298 },
    extraUsage: { usedPercent: 100 },
  } });
  const row = (kind, run, from, to, label, at = now) => ({
    kind, trace: `trace:${run}:cp_wait`, from: { Interface: from }, to: { Interface: to },
    artifact: { id: label + ':ignored', content: Array(32).fill(1) }, recorded_at_unix_ms: at,
  });
  const rows = [
    row('InterfaceOutbound', 'run_pending', 'custom_instance', 'system_door', 'tool.call'),
    row('InterfaceOutbound', 'run_idle', instance, 'system_door', 'tool.call'),
    row('InterfaceArrival', 'run_idle', 'system_door', 'system_worker', 'tool.result'),
    row('InterfaceOutbound', 'run_idle', instance, 'world_operator_chat_test', 'provider.account.rate_limits.updated'),
  ];
  await write(home, 'ledger/movements.jsonl', rows.map(r => JSON.stringify(r)).join('\n') + '\n{"partial":');
  return home;
}

test('reads installed descriptors, copy chains, project load, pending tools, and latest native quota', async t => {
  const home = await fixture(t);
  const status = await observeHome(home, { now });
  assert.equal(status.providers.codex.available, true);
  assert.equal(status.providers.claude.installed, true);
  assert.equal(status.providers.claude.available, false);
  assert.equal(status.providers.antigravity.reason, 'provider_unavailable');
  assert.equal(status.projects.ee_project.active.codex, 2);
  assert.equal(status.projects.ee_elsewhere.active.codex, 1);
  assert.equal(status.projects.ee_empty.active.codex, 0);
  assert.deepEqual(status.projects.ee_project.runs.map(r => [r.run_id, r.phase]), [
    ['run_busy', 'turn_open'], ['run_pending', 'awaiting_tool_result'],
  ]);
  assert.deepEqual(status.quotas.codex, {
    provider_interface_id: instance, source: 'ledger', observed_at_ms: now, rateLimits: {
      session: { usedPercent: 20, windowMinutes: 300 },
      weekly: { usedPercent: 15, windowMinutes: 10080, resetsAt: 1797894298000 },
    },
  });
  await rm(join(home, 'ledger/movements.jsonl'));
  const scoped = await observeHome(home, { ee: 'ee_project', excludeRuns: ['run_busy'], now });
  assert.deepEqual(Object.keys(scoped.projects), ['ee_project']);
  assert.equal(scoped.projects.ee_project.active.codex, 0);
  assert.equal(scoped.quotas.codex.source, 'session_rollout');
  assert.deepEqual(scoped.quotas.codex.rateLimits, { weekly: { usedPercent: 25, windowMinutes: 10080, resetsAt: 1797894298000 } });
});

test('init-config does not overwrite and review tracks unique admitted dispatches across kinds and dates', async t => {
  const home = await temp(t);
  const config = defaultConfig();
  assert.equal((await initConfig(home)).created, true);
  await put(home, 'config/octopus-pool.json', { unavailable_quota_pct: 35 });
  assert.equal((await initConfig(home)).created, false);
  assert.equal((await loadConfig(home)).unavailable_quota_pct, 35);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const record = (kind, ee, runId, at = +start) => recordDispatch(home, {kind, ee, runId, now: at});
  await record('review', 'ee_a', 'run_old', +start - 1);
  await record('research-review', 'ee_a', 'run_old'); // A retry after midnight is not new work.
  await record('eng', 'ee_a', 'run_eng');
  await record('review', 'ee_a', 'run_a');
  await record('research-review', 'ee_a', 'run_a');
  await record('research-review', 'ee_a', 'run_b', +end - 1);
  await record('research-review', 'ee_a', 'run_tomorrow', +end);
  await record('review', 'ee_b', 'run_a');
  assert.deepEqual((await reviewCounts(home, config, now)).counts, { ee_a: 2, ee_b: 1 });
  assert.equal((await readFile(join(home, 'state/octopus-pool/dispatches.jsonl'), 'utf8')).trim().split('\n').length, 8);
});

test('CLI returns exit 2 with reasons, accepts file and stdin overrides, and does not dispatch on pick', async t => {
  const home = await fixture(t);
  const args = ['pick', '--kind', 'eng', '--project', 'ee_project', '--json'];
  const good = cmd(home, args);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).selected.active, 2);
  assert.equal(JSON.parse(good.stdout).selected.agent, 'codex');
  const quotaFile = join(home, 'quotas.json');
  await put(home, 'quotas.json', { codex: { session: {usedPercent: 99}, extraUsage: {usedPercent: 0} } });
  for (const path of [quotaFile, '-']) {
    const result = cmd(home, [...args, '--quotas-file', path], { input: await readFile(quotaFile, 'utf8') });
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).candidates.map(r => r.reason), [
      'provider_not_installed', 'quota_exhausted', 'provider_not_installed', 'provider_not_installed',
    ]);
  }
  const planning = cmd(home, ['pick', '--kind', 'research', '--allow-uninstalled']);
  assert.equal(planning.status, 0, planning.stderr);
  assert.equal(JSON.parse(planning.stdout).available, false);
  assert.equal(cmd(home, [...args, '--typo']).status, 64);
  await assert.rejects(readFile(join(home, 'state/octopus-pool/dispatches.jsonl')), /ENOENT/);
});

test('CLI shares review cap between review kinds after record', async t => {
  const home = await temp(t);
  for (const [kind, id] of [['review', 'run_1'], ['research-review', 'run_2']]) {
    const result = cmd(home, ['record', '--kind', kind, '--ee', 'ee', '--run-id', id]);
    assert.equal(result.status, 0, result.stderr);
  }
  const result = cmd(home, ['pick', '--kind', 'review', '--ee', 'ee', '--allow-uninstalled']);
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).candidates.map(r => r.reason), Array(3).fill('daily_cap_reached'));
});

test('quota overrides retain only validated windows', () => {
  assert.deepEqual(normalizeQuotaOverrides({ [codex]: { rateLimits: { weekly: { usedPercent: 20, resetsAt: now }, extraUsage: {} } }, claude: null }), {
    claude: {}, codex: { weekly: { usedPercent: 20, resetsAt: now } },
  });
  assert.throws(() => normalizeQuotaOverrides({codex: {weekly:{usedPercent: '20'}}}), /invalid quota window/);
});

test('quota overrides normalize bucket maps and direct bucket window keys', () => {
  const fiveHours = { usedPercent: 9, resetsAt: now / 1000 + 0.125 };
  const weekly = { usedPercent: 0, resetsAt: null };
  const buckets = { 'gemini-5h': fiveHours, '3p-weekly': weekly };
  const normalized = { ...fiveHours, resetsAt: now + 125 };
  assert.deepEqual(normalizeQuotaOverrides({ antigravity: { buckets } }), {
    antigravity: { buckets: [{ id: 'gemini-5h', ...normalized }, { id: '3p-weekly', ...weekly }] },
  });
  assert.deepEqual(normalizeQuotaOverrides({ antigravity: buckets }), {
    antigravity: { 'gemini-5h': normalized, '3p-weekly': weekly },
  });
  assert.throws(() => normalizeQuotaOverrides({ antigravity: { '3p-weekly': { usedPercent: '0' } } }),
    /invalid quota window: antigravity\.3p-weekly/);
});

test('API-key custom providers require owner-only environment.json and fail closed without cloud fallback', async t => {
  const home = await temp(t);
  await provider(home, 'world_provider_custom', {
    interface_driver_config: {
      transport: {
        base_url: '',
        base_url_env: 'OCTOPUS_PROVIDER_CUSTOM_BASE_URL',
        auth_env_key: 'OCTOPUS_PROVIDER_CUSTOM_API_KEY',
      },
      private_config: {
        opencodex: {
          adapter: 'openai-chat',
          credential_owner_interface: 'world_provider_custom',
          model_env: 'OCTOPUS_PROVIDER_CUSTOM_MODEL',
        },
      },
    },
  });
  await put(home, 'config/octopus-pool.json', {
    schema_version: 1,
    providers: { qwen4: 'world_provider_custom' },
    routes: {
      private: { candidates: [{ agent: 'qwen4', model: 'custom-model', effort: 'none' }] },
      simple: { candidates: [{ agent: 'qwen4', model: 'custom-model', effort: 'none' }] },
    },
  });
  const env = { ...process.env };
  delete env.OCTOPUS_PROVIDER_CUSTOM_API_KEY;
  delete env.OCTOPUS_PROVIDER_CUSTOM_BASE_URL;
  delete env.OCTOPUS_PROVIDER_CUSTOM_MODEL;

  // Missing environment.json fails closed with zero cloud fallback.
  const missingPick = cmd(home, ['pick', '--kind', 'private', '--json'], { env });
  assert.equal(missingPick.status, 2, missingPick.stderr);
  const missingBody = JSON.parse(missingPick.stdout);
  assert.equal(missingBody.allowed, false);
  assert.equal(missingBody.candidates[0].detail, 'provider_credential_missing');

  // World-readable environment.json fails closed as insecure.
  const ownerDir = join(home, 'interfaces', 'world_provider_custom');
  const envFile = join(ownerDir, 'environment.json');
  await mkdir(ownerDir, { recursive: true });
  await chmod(ownerDir, 0o700);
  const secretSentinel = 'test-sentinel-never-echo-998877';
  await writeFile(envFile, JSON.stringify({
    schema_version: 1,
    interface: 'world_provider_custom',
    values: {
      OCTOPUS_PROVIDER_CUSTOM_API_KEY: secretSentinel,
      OCTOPUS_PROVIDER_CUSTOM_BASE_URL: 'https://igw.home.lan.mkl.dev/v1',
      OCTOPUS_PROVIDER_CUSTOM_MODEL: 'qwen/qwen4-35b-a3b',
    },
  }) + '\n');
  await chmod(envFile, 0o644);
  const insecurePick = cmd(home, ['pick', '--kind', 'private', '--json'], { env });
  assert.equal(insecurePick.status, 2, insecurePick.stderr);
  assert.equal(JSON.parse(insecurePick.stdout).candidates[0].detail, 'provider_environment_insecure');

  // Strict 0600 permissions mark provider available and never leak the secret value.
  await chmod(envFile, 0o600);
  const okPick = cmd(home, ['pick', '--kind', 'private', '--json'], { env });
  assert.equal(okPick.status, 0, okPick.stderr);
  assert.equal(okPick.stdout.includes(secretSentinel), false);
  assert.equal(okPick.stderr.includes(secretSentinel), false);
  const okBody = JSON.parse(okPick.stdout);
  assert.equal(okBody.selected.agent, 'qwen4');
  assert.equal(okBody.selected.provider_interface_id, 'world_provider_custom');
  assert.equal(okBody.selected.model, 'custom-model');
  assert.equal(okBody.selected.reasoning_effort, 'none');
});

test('tracks suffixed tool results, parallel calls per door, completed running records, and composer predictions', async t => {
  const home = await temp(t);
  await provider(home, codex);
  await provider(home, instance, { copy_of: codex });
  for (const [id, ee] of [
    ['run_parallel_wait', 'ee_work'],
    ['run_back_to_turn', 'ee_work'],
    ['run_done_on_disk_running', 'ee_work'],
    ['run_maint_busy', 'ee_maint'],
    ['run_maint_done', 'ee_maint'],
  ]) {
    await put(home, `state/runs/${id}.json`, {
      id, ee, status: 'running', interface_state: { operator: { provider_runtime_interface: instance } },
    });
  }
  const row = (kind, run, from, to, label) => ({
    kind, trace: `trace:${run}:cp_wait`, from: { Interface: from }, to: { Interface: to },
    artifact: { id: `${label}:hash`, content: Array(32).fill(2) }, recorded_at_unix_ms: now,
  });
  const rows = [
    // Two parallel calls to the same door; only one returned (with a retry Arrival before Outbound).
    row('InterfaceOutbound', 'run_parallel_wait', instance, 'system_worker', 'provider.transport.dispatch'),
    row('InterfaceOutbound', 'run_parallel_wait', instance, 'system_memory_a', 'tool.call'),
    row('InterfaceOutbound', 'run_parallel_wait', instance, 'system_memory_a', 'tool.call'),
    row('InterfaceArrival', 'run_parallel_wait', 'system_memory_a', 'system_worker', 'memory.read__a.result'),
    row('InterfaceArrival', 'run_parallel_wait', 'system_memory_a', 'system_worker', 'memory.read__a.result'),
    row('InterfaceOutbound', 'run_parallel_wait', 'system_memory_a', instance, 'memory.read__a.result'),
    // Both parallel calls returned, turn still open.
    row('InterfaceOutbound', 'run_back_to_turn', instance, 'system_worker', 'provider.transport.dispatch'),
    row('InterfaceOutbound', 'run_back_to_turn', instance, 'system_memory_b', 'tool.call'),
    row('InterfaceOutbound', 'run_back_to_turn', instance, 'system_memory_b', 'tool.call'),
    row('InterfaceOutbound', 'run_back_to_turn', 'system_memory_b', instance, 'memory.read__b.result'),
    row('InterfaceOutbound', 'run_back_to_turn', 'system_memory_b', instance, 'memory.search__b.result'),
    // Turn completed in ledger even though run record stays status=running on disk.
    row('InterfaceOutbound', 'run_done_on_disk_running', instance, 'system_worker', 'provider.transport.dispatch'),
    row('InterfaceOutbound', 'run_done_on_disk_running', instance, 'system_workspace_c', 'tool.call'),
    row('InterfaceOutbound', 'run_done_on_disk_running', 'system_workspace_c', instance, 'workspace.exec__c.result'),
    row('InterfaceOutbound', 'run_done_on_disk_running', instance, 'world_operator_chat', 'turn.completed'),
    // Maintenance composer prediction: one in-flight, one completed.
    row('InterfaceOutbound', 'run_maint_busy', 'system_client_maintenance', instance, 'provider.composer_prediction.request'),
    row('InterfaceOutbound', 'run_maint_done', 'system_client_maintenance', instance, 'provider.composer_prediction.request'),
    row('InterfaceOutbound', 'run_maint_done', instance, 'system_client_maintenance', 'provider.composer_prediction.result'),
  ];
  await write(home, 'ledger/movements.jsonl', rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const status = await observeHome(home, { now });
  assert.equal(status.projects.ee_work.active.codex, 2);
  assert.deepEqual(
    status.projects.ee_work.runs.map(r => [r.run_id, r.phase]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['run_back_to_turn', 'turn_open'],
      ['run_parallel_wait', 'awaiting_tool_result'],
    ],
  );
  assert.equal(status.projects.ee_maint.active.codex, 1);
  assert.deepEqual(status.projects.ee_maint.runs.map(r => [r.run_id, r.phase]), [
    ['run_maint_busy', 'turn_open'],
  ]);
});

test('does not count runs paused on operator input, approval, or elicitation requests until resumed', async t => {
  const home = await temp(t);
  await provider(home, codex);
  await provider(home, instance, { copy_of: codex });
  for (const [id, status] of [
    ['run_waiting_input', 'idle'],
    ['run_waiting_approval', 'running'],
    ['run_resumed_input', 'idle'],
    ['run_resumed_resolved', 'idle'],
  ]) {
    await put(home, `state/runs/${id}.json`, {
      id, ee: 'ee_work', status, interface_state: { operator: { provider_runtime_interface: instance } },
    });
  }
  const row = (kind, run, from, to, label) => ({
    kind, trace: `trace:${run}:cp_wait`, from: { Interface: from }, to: { Interface: to },
    artifact: { id: `${label}:hash`, content: Array(32).fill(3) }, recorded_at_unix_ms: now,
  });
  const rows = [
    // Waiting for human answer -> must not consume active concurrency.
    row('InterfaceOutbound', 'run_waiting_input', instance, 'system_worker', 'provider.transport.dispatch'),
    row('InterfaceOutbound', 'run_waiting_input', instance, 'world_operator_chat', 'operator.user_input.request'),
    // Waiting for human approval -> must not consume active concurrency.
    row('InterfaceOutbound', 'run_waiting_approval', instance, 'system_worker', 'turn.started'),
    row('InterfaceOutbound', 'run_waiting_approval', instance, 'world_operator_chat', 'operator.approval.request'),
    // Human replied -> back to active turn_open.
    row('InterfaceOutbound', 'run_resumed_input', instance, 'system_worker', 'provider.transport.dispatch'),
    row('InterfaceOutbound', 'run_resumed_input', instance, 'world_operator_chat', 'operator.user_input.request'),
    row('InterfaceOutbound', 'run_resumed_input', 'world_operator_chat', instance, 'operator.user_input.response'),
    // Provider emitted turn.operator_request.resolved -> back to active turn_open.
    row('InterfaceOutbound', 'run_resumed_resolved', instance, 'system_worker', 'turn.started'),
    row('InterfaceOutbound', 'run_resumed_resolved', instance, 'world_operator_chat', 'operator.elicitation.request'),
    row('InterfaceOutbound', 'run_resumed_resolved', instance, 'world_operator_chat', 'turn.operator_request.resolved'),
  ];
  await write(home, 'ledger/movements.jsonl', rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const status = await observeHome(home, { now });
  assert.equal(status.projects.ee_work.active.codex, 2);
  assert.deepEqual(
    status.projects.ee_work.runs.map(r => [r.run_id, r.phase]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['run_resumed_input', 'turn_open'],
      ['run_resumed_resolved', 'turn_open'],
    ],
  );
});
