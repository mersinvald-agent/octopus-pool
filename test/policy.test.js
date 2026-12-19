import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, mergeConfig, pickCandidate, quotaMetrics } from '../lib/index.js';

const now = 1_800_000_000_000;
const available = Object.fromEntries(Object.keys(defaultConfig().providers).map(a => [a, { available: true }]));
const pick = (options = {}) => pickCandidate({ kind: 'eng', now, providers: available, ...options });
const onlyCodex = ['claude', 'antigravity'];

test('routing table keeps the pinned kinds, efforts and provider IDs', () => {
  const c = defaultConfig();
  assert.deepEqual(Object.fromEntries(Object.entries(c.routes).map(([key, route]) =>
    [key, route.candidates.map(r => r.agent)])), {
    research: ['antigravity'], retrieve: ['claude', 'codex'], eng: ['claude', 'codex', 'antigravity'],
    hard: ['claude', 'antigravity', 'codex', 'claude'], review: ['antigravity', 'claude', 'codex'], 'research-review': ['claude'],
  });
  assert.equal(pick({kind: 'research'}).selected.model, 'gemini-4-carbon');
  assert.equal(pick({kind: 'research-review'}).selected.provider_interface_id, 'world_provider_claude_cli');
  const codexReview = pick({kind: 'review', exclude: onlyCodex}).selected;
  assert.deepEqual([codexReview.model, codexReview.reasoning_effort], ['gpt-6.3-astra', 'xhigh']);
  const codexHard = pick({kind: 'hard', exclude: onlyCodex}).selected;
  assert.deepEqual([codexHard.model, codexHard.reasoning_effort], ['gpt-6.3-astra', 'xhigh']);
});

test('hard filters run in strict order and enumerate every candidate', () => {
  const options = { kind: 'review', providers: {},
    exclude: ['codex', 'claude', 'antigravity'], load: { codex: 3, claude: 3, antigravity: 3 },
    quotas: { codex: { weekly: { usedPercent: 100 } } },
  };
  const expect = (reason, extra = {}) => {
    const result = pick({ ...options, ...extra });
    assert.equal(result.allowed, false);
    assert.equal(result.selected, null);
    assert.equal(result.candidates.length, 3);
    assert.deepEqual(result.candidates.map(row => row.reason), [reason, reason, reason]);
  };
  expect('daily_cap_reached', { reviewUsed: 2 });
  expect('provider_not_installed');
  expect('excluded_agent', { allowUninstalled: true });
  expect('at_cap', { allowUninstalled: true, exclude: [] });

  const result = pick({
    exclude: ['world_provider_claude_cli'], load: { codex: 2, antigravity: 3 },
    quotas: { codex: { weekly: { usedPercent: 99 } } },
  });
  assert.deepEqual(result.candidates.map(row => row.reason), ['excluded_agent', 'quota_exhausted', 'at_cap']);
  assert.equal(pick({kind: 'research', providers: {}, allowUninstalled: true}).selected.available, false);
});

test('clamps only the specified efforts and rejects unusable configuration', () => {
  const config = mergeConfig({ routes: { hard: { candidates: [
    { agent: 'claude', model: 'claude-fable-5-2', effort: 'max' },
    { agent: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
    { agent: 'claude', model: 'claude-opus-5-5', effort: 'max' },
  ] } } });
  assert.deepEqual(pick({ kind: 'hard', config }).candidates.map(r => r.reasoning_effort), ['xhigh', 'high', 'max']);
  assert.throws(() => mergeConfig({ cap_per_provider: 0 }), /invalid cap/);
  assert.throws(() => mergeConfig({ routes: { eng: { candidates: [{ agent: 'codex', effort: 'wat' }] } } }), /invalid candidate/);
  assert.throws(() => mergeConfig({ routes: { review: { candidates: config.routes.eng.candidates } } }), /invalid route/);
});

test('quota pace uses independent bottlenecks and score is rounded after weighting', () => {
  const quotas = { codex: {
    session: { usedPercent: 89, resetsAt: now + 30 * 60000 },
    weekly: { usedPercent: 50 },
    extraUsage: { usedPercent: 100 },
  } };
  const { usable, pace, quota_factor, score, load_factor } = pick({ quotas, exclude: onlyCodex, load: { codex: 1 } }).selected;
  assert.equal(usable, 10);
  assert.equal(pace, 49 / 99);
  assert.equal(quota_factor, (49 / 99) / (1 + 49 / 99));
  assert.equal(load_factor, 2 / 3);
  assert.equal(score, 0.482095);
  const short = quotaMetrics({session: {usedPercent: 98, resetsAt: now + 1}}, {agent:'codex',model:'x'}, {now});
  assert.equal(short.pace, (1 / 99) / 1e-4);
});

test('expired resets reopen quota; missing telemetry ignores extraUsage and uses default/override factor', () => {
  const quotas = { codex: { monthly: { usedPercent: 100, resetsAt: now } } };
  assert.equal(pick({ quotas, exclude: onlyCodex }).selected.pace, 1);
  const opts = { quotas: { codex: { extraUsage: { usedPercent: 100 } } }, exclude: onlyCodex };
  assert.equal(pick(opts).selected.quota_factor, 0.3);
  assert.equal(pick(opts).selected.pace, null);
  assert.equal(pick({ ...opts, config: mergeConfig({ unavailable_quota_pct: 45 }) }).selected.quota_factor, 0.45);
});

test('Fable gets its own weekly window; other Claude models use ordinary weekly', () => {
  const quotas = { claude: { weekly: { usedPercent: 100 }, fableWeekly: { usedPercent: 0 } } };
  const rows = pick({ kind: 'hard', quotas }).candidates;
  assert.equal(rows[0].quota_factor, 0.5);
  assert.equal(rows[3].reason, 'quota_exhausted');
  const result = pick({ kind: 'research-review', reviewUsed: 2 });
  assert.equal(result.candidates[0].reason, 'daily_cap_reached');
});

test('tie order is score > preference > pace > usable > candidate index', () => {
  assert.equal(pick().selected.agent, 'claude'); // Same score, same unknown quota.
  assert.equal(pick({ prefer: 'codex' }).selected.agent, 'codex');
  assert.equal(pick({ prefer: 'claude', quotas: { codex: { weekly: { usedPercent: 0 } } } }).selected.agent, 'codex');

  const options = { exclude: ['antigravity'], config: mergeConfig({ unavailable_quota_pct: 50 }) };
  assert.equal(pick({ ...options, quotas: { codex: { weekly: { usedPercent: 0 } } } }).selected.agent, 'codex');
  const quotas = { claude: { session: { usedPercent: 49.5, resetsAt: now + 150 * 60000 } },
    codex: { session: { usedPercent: 0 } } };
  assert.equal(pick({ ...options, quotas }).selected.agent, 'codex'); // Equal pace, Codex has more usable quota.
  assert.equal(pick({ ...options, quotas, prefer: 'claude' }).selected.agent, 'claude');
});
