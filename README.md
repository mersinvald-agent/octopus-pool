# octopus-pool

Pick an Octopus provider, model and reasoning effort using project load and account quota pace. Runs on macOS and Linux with Node.js 24+, no runtime packages, and no Orca CLI or service.

Install on either OS (ensure `~/.local/bin` is on `PATH`):

```sh
mkdir -p "$HOME/.local/bin" "$HOME/dev" && git clone https://github.com/mersinvald-agent/octopus-pool.git "$HOME/dev/octopus-pool" && ln -s "$HOME/dev/octopus-pool/bin/octopus-pool" "$HOME/.local/bin/octopus-pool"
```

Update with `git -C "$HOME/dev/octopus-pool" pull --ff-only`.

```sh
octopus-pool status --ee ee_project_example --json
octopus-pool pick --kind eng --ee ee_project_example --exclude-run run_caller --json
# Once Octopus has admitted a review dispatch:
octopus-pool record --kind review --ee ee_project_example --run-id run_id --agent codex
octopus-pool init-config
```

- Home resolution: `--home`, then `OCTOPUS_HOME`, then `~/.octopus`. `--project` aliases `--ee`. A pick without either uses `OCTOPUS_EE_ID` or `ee_existence`; status without either includes all projects.
- `pick` returns a candidate with exit 0, or all rejection reasons with exit 2 (refusals also carry an aggregate `reason`, plus `required_agent`/`required_provider` for single-candidate routes). `--json` includes the selected candidate and all evaluated rows on success. Config, I/O and home-state errors exit 1; CLI usage errors (unknown command, flag or kind, missing `--kind`, invalid `--prefer`) exit 64, so exit 2 always means a policy refusal. `--prefer` breaks score ties and must name a configured agent, and repeatable `--exclude-agent` / `--exclude-provider` and `--exclude-run` exclude dispatch targets and the caller's own load, respectively. `--allow-uninstalled` is for planning only.
- `status` includes `recommendations`: one compact pick per configured kind for each listed EE.
- `research` uses Antigravity `gemini-4-neon` at `high`. The router upgrades the previous single-candidate `gemini-4-carbon` route in memory when it reads an existing config.
- Review and research-review share a per-project cap of two unique run IDs per local calendar day. `record` appends to `state/octopus-pool/dispatches.jsonl`; retries for the same project/run count only once, on the date of the first review record. Picks are snapshots, not reservations: serialize pick → create → record if dispatchers must enforce a hard cap across concurrent dispatches.
- `init-config` writes defaults to `config/octopus-pool.json` without overwriting. Config overrides defaults at the field, `scoring` key, provider-map entry, project entry or complete route entry level. Routes specify ordered `{agent, model, effort}` candidates; the default kinds are research, retrieve, eng, hard, review and research-review, and custom kinds (for example local-model routes) may be added. `research` and `research-review` are pinned to their single default route.
- `scoring` (`w_load` 0.45, `w_quota` 0.55, `target_used_pct` 99, `min_time_fraction` 0.0001) tunes the score; `projects` maps an EE ID to `cap_per_provider` and/or `review_daily_cap` overrides.
- Default Claude CLI routes use `claude-opus-5-6` (`eng` at `high`, `hard` fallback at `xhigh`) and `claude-sonnet-5-6` (`retrieve` at `high`).
- The default `eng` route lists Antigravity Claude Opus 5.5 after Gemini Neon. Both use `high`.
- The router caps Gemini Neon at `high` and Claude Fable and GPT-6.3 Astra at `xhigh`. The `high` cap for Claude Opus 5.5 applies only to Antigravity. A capped row reports `configured_effort`.

## What it reads

The router resolves installed provider families from `registry/interface` descriptors and their `copy_of` chains, and reads the project/run records and relevant turn/tool movements for project load. Availability is a local observation, not a guarantee that a provider will accept the next call. For the Claude CLI adapter specifically it requires a `claude` executable on `PATH` and a prior successful Claude turn in this Home's ledger; after a new install, make a successful Claude turn in Octopus before routing to it. The router does not open credentials, call account APIs, start providers, or modify any Octopus runs or ledger rows.

Quotas are the newest matching native ledger snapshot or retained account token-count snapshot from Octopus-owned provider session rollouts. Status reports the source and observation time, not a new account query. Reset times are applied at pick time. Missing quota data is not a rejection; it gets the configured quota factor (default 0.30). Credits and `extraUsage` never affect routing.

Use `--quotas-file quota.json` or `--quotas-file -` on status or pick to replace the observed windows for specific providers.
The file maps agent or provider-interface IDs to window maps or `null` for unavailable quotas. Other providers keep their observed quotas.
Standard windows are `session`, `weekly`, `fableWeekly`, and `monthly`. Optional `resetsAt` is Unix milliseconds. Optional `windowMinutes` is the window length.

Antigravity Claude and GPT models use `3p-5h` and `3p-weekly`. Antigravity Gemini models use `gemini-5h` and `gemini-weekly`.
The router reads these buckets from ledger snapshots and quota overrides. Overrides accept a `buckets` array with `id` fields, a `buckets` map keyed by ID, or window keys directly.
Bucket reset times can use Unix seconds or milliseconds. If a reset time is null or absent, the pace calculation uses the full window length.
Legacy snapshots supply `session` and `weekly` windows when no bucket data exists. Gemini can also use these windows when its buckets are missing.

```json
{
  "codex": { "session": { "usedPercent": 22, "windowMinutes": 300 } },
  "world_provider_claude_cli": { "fableWeekly": { "usedPercent": 48, "resetsAt": 1797894298000 } },
  "antigravity": {
    "buckets": [
      { "id": "3p-5h", "usedPercent": 0, "resetsAt": null },
      { "id": "3p-weekly", "usedPercent": 0, "resetsAt": null }
    ]
  }
}
```

## Telemetry

Successful `pick` and `record` commands append schema v1 JSONL to `~/.local/state/pool-telemetry/octopus-pool.jsonl`.
An Antigravity pick with bucket data for its model reports those bucket IDs in `pre_quota.windows`.
If set, `XDG_STATE_HOME` replaces `~/.local/state`, and `POOL_TELEMETRY_DIR` replaces the telemetry directory.
`OCTOPUS_POOL_TELEMETRY_PATH` overrides the full path.
The telemetry file and its parent directory must be private and owned by the user who runs the command.
Telemetry write failures leave the command result unchanged.

Use `--no-telemetry` on either command or set `OCTOPUS_POOL_TELEMETRY_DISABLED=1` to skip telemetry.
`record` still writes to the dispatch log and adds `effort` and `policy_version` to each entry.
Use `--effort` or `--reasoning-effort` to record the actual effort.
If omitted, `record` uses the effort of a unique candidate that matches the kind, agent, and model, or records `unknown`.

## Library and tests

Import `defaultConfig`, `observeHome` and `pickCandidate` from this package (or `./lib/index.js` in the checkout). `pickCandidate` is a pure scoring function when passed an explicit `now` and normalized load/quotas. See the tests for executable examples. Run `npm test` (no install step or dependencies).
