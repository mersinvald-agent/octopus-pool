import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../bin/octopus-pool', import.meta.url));
const now = 1797595200000;
const clock = `data:text/javascript,${encodeURIComponent(`Date.now = () => ${now}`)}`;
const codex = 'world_provider_codex';
const antigravity = 'world_provider_antigravity';
const pick = ['pick', '--kind', 'eng', '--ee', 'ee_test', '--json'];
const record = ['record', '--kind', 'eng', '--ee', 'ee_test', '--run-id', 'run_test',
  '--agent', 'codex', '--model', 'gpt-6.2-sol'];
const dispatches = 'state/octopus-pool/dispatches.jsonl';
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function put(home, path, data) {
  const target = join(home, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(data) + '\n');
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'octopus-pool-telemetry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'octopus');
  const ledger = join(root, 'telemetry', 'octopus-pool.jsonl');
  await put(home, `registry/interface/${codex}/interface.json`, { id: codex, role: 'provider', interface_type: 'world' });
  const cmd = (args, env = {}) => {
    const { status, stdout, stderr, error } = spawnSync(
      process.execPath, ['--import', clock, cli, ...args, '--home', home], {
        encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, HOME: root, XDG_STATE_HOME: '', POOL_TELEMETRY_DIR: '',
          OCTOPUS_POOL_TELEMETRY_PATH: ledger, OCTOPUS_POOL_TELEMETRY_DISABLED: '', ...env },
      },
    );
    assert.ifError(error);
    return { status, stdout, stderr };
  };
  return { root, home, ledger, cmd };
}

async function jsonl(path) {
  const text = await readFile(path, 'utf8');
  assert.match(text, /\n$/);
  return text.slice(0, -1).split('\n').map(line => {
    const row = JSON.parse(line);
    assert.equal(line, JSON.stringify(row));
    return row;
  });
}

test('pick emits schema v1 with the selected effort, load and native quota windows in integer milliseconds', async t => {
  const { home, ledger, cmd } = await fixture(t);
  await put(home, 'state/runs/run_active.json', {
    id: 'run_active', ee: 'ee_test', status: 'running',
    interface_state: { operator: { provider_runtime_interface: codex } },
  });
  const resetsAt = 1798152185;
  await put(home, `interfaces/${codex}/codex-home/app-server-home/sessions/2026/12/18/rollout-a.jsonl`, {
    type: 'event_msg', timestamp: '2026-12-18T00:00:00Z',
    payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: 10, window_minutes: 300, resets_at: resetsAt + 0.25 },
      secondary: { used_percent: 17, window_minutes: 10080, resets_at: resetsAt },
      fableWeekly: { usedPercent: 22, resetsAt }, monthly: { usedPercent: 31, resetsAt },
    } },
  });

  const result = cmd(pick);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const selected = JSON.parse(result.stdout).selected;
  const [{ selected_at, ...row }, ...extra] = await jsonl(ledger);
  assert.deepEqual(extra, []);
  assert.match(selected_at, utc);
  assert.equal(selected.reasoning_effort, 'high');
  assert.deepEqual(row, {
    schema_version: 1, event: 'pick', router: 'octopus-pool', scope: 'ee_test', kind: 'eng',
    run_id: null, provider: 'codex', model: 'gpt-6.2-sol', effort: 'high',
    policy_version: '7dd991637df8', active_same_provider: 1,
    pre_quota: { status: 'ok', pace: selected.pace, windows: {
      session: { used_pct: 10, resets_at_ms: 1798152185250 },
      weekly: { used_pct: 17, resets_at_ms: 1798152185000 },
      fableWeekly: { used_pct: 22, resets_at_ms: 1798152185000 },
      monthly: { used_pct: 31, resets_at_ms: 1798152185000 },
    } },
  });
  assert.equal((await stat(dirname(ledger))).mode & 0o777, 0o700);
  assert.equal((await stat(ledger)).mode & 0o777, 0o600);
  await assert.rejects(readFile(join(home, dispatches)), { code: 'ENOENT' });
});

test('file and Octopus ledger buckets route Opus and Gemini independently and report their selected windows', async t => {
  const opus = 'claude-opus-5-5';
  const neon = 'gemini-4-neon';
  const geminiFiveHourReset = now + 300 * 60000 + 250;
  const geminiWeeklyReset = now + 10080 * 60000;
  for (const source of ['override', 'ledger']) {
    await t.test(source, async t => {
      const { home, ledger, cmd } = await fixture(t);
      await put(home, `registry/interface/${antigravity}/interface.json`, {
        id: antigravity, role: 'provider', interface_type: 'world',
      });
      const status = ['status', '--ee', 'ee_test', '--json'];
      const oldStatus = cmd(status);
      assert.equal(oldStatus.status, 0, oldStatus.stderr);
      assert.equal(JSON.parse(oldStatus.stdout).quotas.antigravity, null);
      const args = [...pick, '--exclude-agent', 'codex'];
      const missing = cmd([...args, '--no-telemetry']);
      assert.equal(missing.status, 0, missing.stderr);
      const oldPick = JSON.parse(missing.stdout).selected;
      assert.deepEqual([oldPick.model, oldPick.quota_factor, oldPick.pace], [neon, 0.3, null]);

      const path = join(home, 'buckets.json');
      const flags = source === 'override' ? ['--quotas-file', path] : [];
      const save = async rateLimits => {
        if (source === 'override') {
          await put(home, 'buckets.json', { [antigravity]: { rateLimits } });
        } else {
          const hash = '01'.repeat(32);
          await put(home, 'ledger/blobs/' + hash, { rateLimits });
          await put(home, 'ledger/movements.jsonl', {
            kind: 'InterfaceOutbound', from: { Interface: antigravity }, recorded_at_unix_ms: now,
            artifact: { id: 'provider.account.rate_limits.updated:test', content: Array(32).fill(1) },
          });
        }
      };
      for (const [thirdPartyUsed, geminiUsed, expected] of [[0, 18, opus], [99, 18, neon], [0, 100, opus]]) {
        await save({
          provider: 'antigravity',
          session: { usedPercent: 18, windowMinutes: 300, resetsAt: geminiFiveHourReset },
          weekly: { usedPercent: geminiUsed, windowMinutes: 10080, resetsAt: geminiWeeklyReset },
          buckets: [
            { id: 'gemini-weekly', group: 'Gemini Models', usedPercent: geminiUsed, windowMinutes: 10080,
              resetsAt: geminiWeeklyReset },
            { id: 'gemini-5h', group: 'Gemini Models', usedPercent: 18, windowMinutes: 300,
              resetsAt: geminiFiveHourReset / 1000 },
            { id: '3p-weekly', group: 'Claude and GPT models', usedPercent: thirdPartyUsed, windowMinutes: 10080,
              resetsAt: null },
            { id: '3p-5h', group: 'Claude and GPT models', usedPercent: 0, windowMinutes: 300, resetsAt: null },
          ],
        });
        const result = cmd([...pick, ...flags]);
        assert.equal(result.status, 0, result.stderr);
        const { selected, candidates } = JSON.parse(result.stdout);
        const hosted = candidates.find(row => row.agent === 'antigravity' && row.model === opus);
        const gemini = candidates.find(row => row.model === neon);
        assert.deepEqual([selected.agent, selected.model, selected.reasoning_effort], ['antigravity', expected, 'high']);
        assert.equal(hosted.allowed, thirdPartyUsed < 99);
        assert.equal(gemini.allowed, geminiUsed < 99);
        if (hosted.allowed) assert.deepEqual([hosted.pace, hosted.quota_factor], [1, 0.5]);
        else assert.equal(hosted.reason, 'quota_exhausted');
        if (gemini.allowed) assert.equal(gemini.pace, 81 / 99);
        else assert.equal(gemini.reason, 'quota_exhausted');
      }
      const observed = cmd([...status, ...flags]);
      assert.equal(observed.status, 0, observed.stderr);
      const snapshot = JSON.parse(observed.stdout).quotas.antigravity;
      assert.equal(snapshot.source, source);
      assert.equal(snapshot.rateLimits.buckets.find(bucket => bucket.id === '3p-weekly').resetsAt, null);
      assert.equal(snapshot.rateLimits.buckets.find(bucket => bucket.id === 'gemini-5h').resetsAt, geminiFiveHourReset);
      const table = cmd(['status', '--ee', 'ee_test', ...flags]);
      assert.equal(table.status, 0, table.stderr);
      assert.match(table.stdout, /3p-weekly 0% used/);
      assert.doesNotMatch(table.stdout, /undefined% used/);

      const rows = await jsonl(ledger);
      const thirdParty = {
        status: 'ok', pace: 1, windows: {
          '3p-5h': { used_pct: 0, resets_at_ms: null },
          '3p-weekly': { used_pct: 0, resets_at_ms: null },
        },
      };
      assert.deepEqual(rows.map(row => [row.schema_version, row.provider, row.model, row.pre_quota]), [
        [1, 'antigravity', opus, thirdParty],
        [1, 'antigravity', neon, { status: 'ok', pace: 81 / 99, windows: {
          'gemini-5h': { used_pct: 18, resets_at_ms: geminiFiveHourReset },
          'gemini-weekly': { used_pct: 18, resets_at_ms: geminiWeeklyReset },
        } }],
        [1, 'antigravity', opus, thirdParty],
      ]);
    });
  }
});

test('record preserves dispatch fields and emits a joinable pick with explicit or resolved effort', async t => {
  const { home, ledger, cmd } = await fixture(t);
  await put(home, 'config/octopus-pool.json', { routes: {
    ambiguous: { candidates: [
      { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
      { agent: 'codex', model: 'gpt-6.2-sol', effort: 'max' },
    ] },
    capped: { candidates: [{ agent: 'antigravity', model: 'gemini-4-neon', effort: 'max' }] },
  } });
  const outputs = [];
  for (const [kind, run, agent, model, flags, effort] of [
    ['eng', 'run_1', 'codex', 'gpt-6.2-sol', [], 'high'],
    ['eng', 'run_2', 'codex', 'gpt-6.2-sol', ['--effort', 'xhigh'], 'xhigh'],
    ['eng', 'run_3', 'codex', 'gpt-6.2-sol', ['--reasoning-effort', 'medium'], 'medium'],
    ['ambiguous', 'run_4', 'codex', 'gpt-6.2-sol', [], 'unknown'],
    ['capped', 'run_5', 'antigravity', 'gemini-4-neon', [], 'high'],
    ['review', 'run_6', undefined, undefined, [], 'unknown'],
  ]) {
    const result = cmd(['record', '--kind', kind, '--ee', 'ee_test', '--run-id', run,
      ...(agent ? ['--agent', agent, '--model', model] : []), ...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const row = JSON.parse(result.stdout);
    assert.match(row.recorded_at, utc);
    assert.match(row.policy_version, /^[a-f0-9]{12}$/);
    assert.deepEqual(row, {
      recorded_at: row.recorded_at, kind, ee_id: 'ee_test', run_id: run,
      ...(agent ? { agent, model } : {}), effort, policy_version: row.policy_version,
    });
    outputs.push(row);
  }
  assert.deepEqual(await jsonl(join(home, dispatches)), outputs);
  assert.deepEqual(await jsonl(ledger), outputs.map(row => ({
    schema_version: 1, event: 'pick', router: 'octopus-pool', scope: row.ee_id, kind: row.kind,
    run_id: row.run_id, provider: row.agent ?? 'unknown', model: row.model ?? 'unknown', effort: row.effort,
    policy_version: row.policy_version, selected_at: row.recorded_at,
    pre_quota: { status: 'unavailable', pace: null, windows: {} },
  })));
});

test('policy version hashes the effective config with sorted keys and ordered candidates', async t => {
  const { home, cmd } = await fixture(t);
  const configPath = 'config/octopus-pool.json';
  const version = () => {
    const result = cmd([...record, '--no-telemetry']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).policy_version;
  };
  const original = version();
  await put(home, configPath, { providers: { codex }, unavailable_quota_pct: 30 });
  assert.equal(version(), original);
  const candidates = [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }];
  await put(home, configPath, { routes: { eng: { candidates } } });
  const custom = version();
  assert.notEqual(custom, original);
  const reordered = candidates.map(({ agent, model, effort }) => ({ effort, model, agent }));
  await put(home, configPath, { routes: { eng: { candidates: reordered } } });
  assert.equal(version(), custom);
  await put(home, configPath, { routes: { eng: { candidates: reordered.reverse() } } });
  assert.notEqual(version(), custom);
});

test('telemetry path follows file, directory, XDG and home overrides in order', async t => {
  const { root, ledger, cmd } = await fixture(t);
  const pool = join(root, 'shared');
  const xdg = join(root, 'state');
  for (const [env, path] of [
    [{ POOL_TELEMETRY_DIR: pool, XDG_STATE_HOME: xdg }, ledger],
    [{ OCTOPUS_POOL_TELEMETRY_PATH: '', POOL_TELEMETRY_DIR: pool, XDG_STATE_HOME: xdg }, join(pool, 'octopus-pool.jsonl')],
    [{ OCTOPUS_POOL_TELEMETRY_PATH: '', XDG_STATE_HOME: xdg }, join(xdg, 'pool-telemetry', 'octopus-pool.jsonl')],
    [{ OCTOPUS_POOL_TELEMETRY_PATH: '' }, join(root, '.local', 'state', 'pool-telemetry', 'octopus-pool.jsonl')],
  ]) {
    assert.equal(cmd(pick, env).status, 0);
    const [row, ...extra] = await jsonl(path);
    assert.equal(row.event, 'pick');
    assert.deepEqual(extra, []);
  }
});

test('both disable controls suppress pick and record telemetry while preserving the dispatch log', async t => {
  const { home, ledger, cmd } = await fixture(t);
  for (const [flags, env] of [[['--no-telemetry'], {}], [[], { OCTOPUS_POOL_TELEMETRY_DISABLED: '1' }]]) {
    for (const args of [pick, record]) {
      const result = cmd([...args, ...flags], env);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
    }
  }
  assert.equal((await jsonl(join(home, dispatches))).length, 2);
  await assert.rejects(stat(dirname(ledger)), { code: 'ENOENT' });
});

test('refused picks and invalid records do not emit telemetry', async t => {
  const { ledger, cmd } = await fixture(t);
  assert.equal(cmd([...pick, '--exclude-agent', 'codex']).status, 2);
  assert.equal(cmd(['record', '--kind', 'eng']).status, 64);
  await assert.rejects(stat(dirname(ledger)), { code: 'ENOENT' });
});

test('symlinks, unwritable paths and nonprivate files or directories fail open', async t => {
  const { root, ledger, cmd } = await fixture(t);
  const dir = dirname(ledger);
  await mkdir(dir, { mode: 0o700 });
  const target = join(root, 'target');
  await writeFile(target, 'original\n', { mode: 0o600 });
  await symlink(target, ledger);
  const aliasedDir = join(root, 'alias');
  await symlink(dir, aliasedDir);
  const publicDir = join(root, 'public');
  await mkdir(publicDir);
  await chmod(publicDir, 0o755);
  const publicFile = join(dir, 'public.jsonl');
  await writeFile(publicFile, 'original\n');
  await chmod(publicFile, 0o644);
  const unwritable = join(root, 'unwritable');
  await mkdir(unwritable);
  await chmod(unwritable, 0o500);
  t.after(() => chmod(unwritable, 0o700).catch(() => {}));

  const paths = [ledger, join(target, 'octopus-pool.jsonl'), join(aliasedDir, 'octopus-pool.jsonl.new'),
    join(publicDir, 'octopus-pool.jsonl'), publicFile];
  if (process.getuid() !== 0) paths.push(join(unwritable, 'octopus-pool.jsonl'));
  for (const [args, status] of [
    [pick, 0], [record, 0], [[...pick, '--exclude-agent', 'codex'], 2],
    [['pick', '--kind', 'missing'], 64], [['record', '--kind', 'eng'], 64],
  ]) {
    const baseline = cmd([...args, '--no-telemetry']);
    assert.equal(baseline.status, status, baseline.stderr);
    for (const path of paths) {
      assert.deepEqual(cmd(args, { OCTOPUS_POOL_TELEMETRY_PATH: path }), baseline, path);
    }
  }
  for (const path of [target, publicFile]) assert.equal(await readFile(path, 'utf8'), 'original\n');
  for (const path of [join(dir, 'octopus-pool.jsonl.new'), join(publicDir, 'octopus-pool.jsonl'),
    join(unwritable, 'octopus-pool.jsonl')]) await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('qwen4 local picks for private, simple, tool-use and retrieve retain their routing results', async t => {
  const { home, ledger, cmd } = await fixture(t);
  const id = 'world_provider_qwen4';
  const kinds = ['private', 'simple', 'tool-use', 'retrieve'];
  const model = 'qwen/qwen4-35b-a3b';
  await put(home, `registry/interface/${id}/interface.json`, { id, role: 'provider', interface_type: 'world' });
  await put(home, 'config/octopus-pool.json', {
    providers: { qwen4: id },
    routes: Object.fromEntries(kinds.map(kind => [kind, { candidates: [{ agent: 'qwen4', model, effort: 'none' }] }])),
  });
  for (const kind of kinds) {
    const args = ['pick', '--kind', kind, '--ee', 'ee_test', '--json'];
    const result = cmd(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result, cmd([...args, '--no-telemetry']));
    const body = JSON.parse(result.stdout);
    assert.deepEqual(body.selected, {
      index: 0, agent: 'qwen4', model, reasoning_effort: 'none', provider_interface_id: id, active: 0,
      available: true, allowed: true, load_factor: 1, quota_factor: 0.3, usable: null, pace: null, score: 0.615,
    });
    assert.deepEqual(body.candidates, [body.selected]);
  }
  assert.deepEqual((await jsonl(ledger)).map(row => [row.kind, row.provider, row.effort, row.pre_quota]),
    kinds.map(kind => [kind, 'qwen4', 'none', { status: 'unavailable', pace: null, windows: {} }]));
});
