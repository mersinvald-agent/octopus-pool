import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfig, mergeConfig, pickCandidate, projectCaps, quotaMetrics, recommend } from '../lib/index.js';

// Behaviour carried over from orca-pool (nix store build 0szr46i6…-orca-pool-0.1.0).
const now = 1_800_000_000_000;
const available = Object.fromEntries(Object.keys(defaultConfig().providers).map(a => [a, { available: true }]));
const pick = (options = {}) => pickCandidate({ kind: 'eng', now, providers: available, ...options });
const cli = fileURLToPath(new URL('../bin/octopus-pool', import.meta.url));

test('gpt-6.3-astra is capped at xhigh and reports the configured effort', () => {
  const config = mergeConfig({ routes: { hard: { candidates: [{ agent: 'codex', model: 'gpt-6.3-astra', effort: 'max' }] } } });
  const row = pick({ kind: 'hard', config }).selected;
  assert.equal(row.reasoning_effort, 'xhigh');
  assert.equal(row.configured_effort, 'max');
  assert.equal(Object.hasOwn(pick().selected, 'configured_effort'), false);
});

test('scoring weights, target and time floor are configurable and validated', () => {
  const quotas = { codex: { session: { usedPercent: 40, resetsAt: now + 150 * 60000 } } };
  const exclude = ['claude', 'antigravity'];
  const base = pick({ quotas, exclude }).selected;
  assert.equal(base.pace, (59 / 99) / 0.5);
  const config = mergeConfig({ scoring: { w_load: 0, w_quota: 1, target_used_pct: 90 } });
  const tuned = pick({ quotas, exclude, config }).selected;
  assert.equal(tuned.pace, (50 / 90) / 0.5);
  assert.equal(tuned.score, Math.round(tuned.quota_factor * 1e6) / 1e6);
  assert.equal(quotaMetrics({ session: { usedPercent: 0, resetsAt: now + 1 } }, { agent: 'codex', model: 'x' },
    { now, minTimeFraction: 0.01 }).pace, 100);
  for (const scoring of [{ w_load: -1 }, { target_used_pct: 0 }, { target_used_pct: 101 },
    { min_time_fraction: 0 }, { min_time_fraction: 2 }, { typo: 1 }]) {
    assert.throws(() => mergeConfig({ scoring }), /scoring/);
  }
  assert.throws(() => mergeConfig({ scoring: [] }), /invalid scoring/);
});

test('per-EE project overrides change the load cap and review cap only for that EE', () => {
  const config = mergeConfig({ projects: { ee_small: { cap_per_provider: 1, review_daily_cap: 0 } } });
  assert.deepEqual(projectCaps(config, 'ee_small'), { cap: 1, reviewCap: 0 });
  assert.deepEqual(projectCaps(config, 'ee_other'), { cap: 3, reviewCap: 2 });
  const load = { claude: 1, codex: 1, antigravity: 1 };
  assert.equal(pick({ config, ee: 'ee_small', load }).reason, 'at_cap');
  assert.equal(pick({ config, ee: 'ee_other', load }).selected.load_factor, 2 / 3);
  assert.equal(pick({ config, ee: 'ee_small', kind: 'review' }).reason, 'daily_cap_reached');
  assert.deepEqual(pick({ config, ee: 'ee_small', kind: 'review' }).review_daily_cap, { used: 0, cap: 0 });
  for (const projects of [{ ee: { cap_per_provider: 0 } }, { ee: { review_daily_cap: -1 } }, { ee: { typo: 1 } },
    { 'bad id': {} }, { ee: [] }]) {
    assert.throws(() => mergeConfig({ projects }), /project/);
  }
});

test('research and research-review stay pinned to their single route', () => {
  const pinned = defaultConfig().routes;
  assert.doesNotThrow(() => mergeConfig({ routes: { research: pinned.research } }));
  const previous = { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'high' };
  const config = mergeConfig({ routes: { research: { candidates: [previous] } } });
  assert.deepEqual(config.routes.research, pinned.research);
  for (const candidates of [
    [{ agent: 'claude', model: 'claude-opus-5-5', effort: 'high' }],
    [{ ...previous, effort: 'medium' }],
    [...pinned.research.candidates, previous],
  ]) {
    assert.throws(() => mergeConfig({ routes: { research: { candidates } } }),
      /research requires antigravity \/ gemini-4-neon \/ high/);
  }
  assert.throws(() => mergeConfig({ routes: { 'research-review': { daily_cap_group: 'review', candidates: [
    { agent: 'claude', model: 'claude-fable-5-2', effort: 'xhigh' }] } } }), /research-review requires claude/);
  // Custom local kinds (e.g. qwen4 routes) and overrides of other default kinds remain free.
  const local = mergeConfig({ providers: { qwen4: 'world_provider_custom' }, routes: {
    retrieve: { candidates: [{ agent: 'qwen4', model: 'custom-model', effort: 'none' }] },
    private: { candidates: [{ agent: 'qwen4', model: 'custom-model', effort: 'none' }] },
  } });
  assert.equal(local.routes.retrieve.candidates[0].agent, 'qwen4');
});

test('refusals carry one aggregate reason and the required provider for single-candidate routes', () => {
  const single = pick({ kind: 'research', providers: {} });
  assert.equal(single.reason, 'provider_not_installed');
  assert.equal(single.required_agent, 'antigravity');
  assert.equal(single.required_provider, 'world_provider_antigravity');
  const mixed = pick({ exclude: ['claude'], load: { codex: 3, antigravity: 3 }, providers: { ...available, antigravity: {} } });
  assert.equal(mixed.reason, 'all_candidates_exhausted_or_capped');
  assert.equal(Object.hasOwn(mixed, 'required_provider'), false);
  assert.equal(Object.hasOwn(pick(), 'reason'), false);
});

test('recommend returns one compact pick per configured kind', () => {
  const rows = recommend({ now, providers: available, ee: 'ee_x', reviewUsed: 2 });
  assert.deepEqual(Object.keys(rows), Object.keys(defaultConfig().routes));
  assert.deepEqual(rows.research, {
    allowed: true, agent: 'antigravity', model: 'gemini-4-neon', reasoning_effort: 'high',
    provider_interface_id: 'world_provider_antigravity', score: 0.615,
  });
  assert.deepEqual(rows['research-review'], {
    allowed: false, reason: 'daily_cap_reached', required_provider: 'world_provider_claude_cli',
    review_daily_cap: { used: 2, cap: 2 },
  });
});

test('CLI status includes recommendations; usage errors exit 64 and policy refusals stay exit 2', async t => {
  const home = await mkdtemp(join(tmpdir(), 'octopus-pool-parity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const target = join(home, 'registry/interface/world_provider_codex/interface.json');
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify({ id: 'world_provider_codex', role: 'provider', interface_type: 'world' }));
  const run = args => spawnSync(process.execPath, [cli, ...args, '--home', home],
    { encoding: 'utf8', env: { ...process.env, OCTOPUS_POOL_TELEMETRY_DISABLED: '1' } });
  const status = run(['status', '--ee', 'ee_x', '--json']);
  assert.equal(status.status, 0, status.stderr);
  const body = JSON.parse(status.stdout);
  assert.deepEqual(Object.keys(body.recommendations), ['ee_x']);
  const { agent, model, reasoning_effort } = body.recommendations.ee_x.eng;
  assert.deepEqual([agent, model, reasoning_effort], ['codex', 'gpt-6.2-sol', 'high']);
  assert.equal(body.recommendations.ee_x.research.reason, 'provider_not_installed');
  const table = run(['status', '--ee', 'ee_x']);
  assert.match(table.stdout, /^ {2}hard: codex gpt-6\.3-astra xhigh score=/m);
  for (const args of [['bogus'], ['pick', '--kind', 'eng', '--typo'], ['pick'], ['pick', '--kind', 'nope'],
    ['pick', '--kind', 'eng', '--prefer', 'nobody'], ['pick', '--kind', 'eng', '--ee', 'a', '--project', 'b'],
    ['record', '--kind', 'review', '--ee', 'ee_x'], ['record', '--kind', 'nope', '--ee', 'ee_x', '--run-id', 'r']]) {
    const result = run(args);
    assert.equal(result.status, 64, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '');
  }
  assert.equal(run(['pick', '--kind', 'research', '--ee', 'ee_x']).status, 2);
  await writeFile(join(home, 'bad.json'), '{');
  assert.equal(run(['pick', '--kind', 'eng', '--quotas-file', join(home, 'bad.json')]).status, 1);
});
