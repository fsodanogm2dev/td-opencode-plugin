# Changelog

## 0.11.3 (beta), 2026-12-07

### Fixed

- The Jev tab's **Save settings** button now works in OpenChamber's sandboxed extension panel.

## 0.11.2 (beta), 2026-12-07

### Changed

- The **Save settings** button in the Jev tab shows a spinner and **Saving…** while a save is in flight, then a brief
  **Saved** confirmation when it succeeds.

## 0.11.1 (beta), 2026-12-07

### Added

- The TD-Plugin extension's **Jev** tab can now configure Jev: set `off`, `shadow`, or `enforce` for skill pruning,
  failed test/build output compression, and the reasoning budget, plus the credential source, and select **Save
  settings**. Explicit `options.jev` in the OpenCode configuration still takes precedence, and the tab shows that.
  Saved settings apply to reporting local plugin instances within about a second, without restarting OpenCode or
  editing OpenCode configuration. See [Turn Jev on from OpenChamber](docs/jev.md#turn-jev-on-from-openchamber).

### Fixed

- The Jev tab reads savings and settings while its panel is on screen, without requiring browser focus and without
  the browser's paint-visibility check, which can report a visible panel as hidden.

## 0.11.0 (beta), 2026-12-04

### Added

- Jev can enforce skill pruning. In `enforce` mode, the plugin removes skills that the request does not need from
  OpenCode's skill catalogue. It keeps every named, attached, and up to `maxSkills` relevant skill, and leaves the
  request unchanged when a decision fails. See [Skill pruning](docs/jev.md#skill-pruning).
- Jev can enforce a reasoning budget on supported models. In `enforce` mode, the plugin scores the turn once and sets
  the matching reasoning effort, then keeps that effort for later requests on the same model in the session. It acts
  on `fuelix-openai` and `fuelix-anthropic` chat models, and on `fuelix` only `gemini-4-neon` and `gemini-4-hydrogen`.
  Explicit model, agent, provider, hook, or request choices win. Reasoning enforcement produces no token-savings
  estimate. See [Reasoning budget](docs/jev.md#reasoning-budget).
- The TD-Plugin extension adds a **Jev** tab with estimated token savings from applied enforced test compression and
  skill pruning. The figures come from character differences, not billed tokens. Reasoning enforcement is excluded
  because it has no character difference to measure.

## 0.10.0 (beta), 2026-12-03

### Added

- Jev can reuse the configured OpenChamber classifier URL and key without copying the key into OpenCode. See
  [Jev setup](docs/jev.md#reuse-the-openchamber-classifier).

### Fixed

- Newly discovered FueliX models absent from `data/fuelix-models.json` now receive full model card metadata (display
  name, context and output limits, base and tiered pricing, input and output modalities, tool and temperature
  capabilities, reasoning modes translated to each FueliX provider protocol, and release date). The plugin matches
  across all built-in OpenCode upstream providers (including prefixed, Bedrock, Vertex, and regional/deployment-suffixed
  IDs), reloads when OpenCode refreshes `models.dev`, and falls back in the background to `docs.fuelix.ai` and
  `models.dev` (cached in plugin storage, with no FueliX key sent) when OpenCode's registry does not yet hold the model.
- `fuelix/muse-wonder-1.0` exposes `minimal`, `low`, `medium`, `high`, and `xhigh` reasoning effort levels and omits
  `max`, which FueliX's Google Cloud Vertex route rejects with HTTP 400.

## 0.9.0 (beta), 2026-11-28

### Changed

- **Breaking:** Execution guards move to a separate OpenChamber extension with its own OpenCode plugin. Install the
  guard extension and confirm its plugin is running before upgrading TD-Plugin, or active guards stop being enforced.
  Existing guard data stays in `~/.td-opencode-plugin/guards/`. The TD-Plugin extension continues to show plugin setup
  and request model checks.
- The model catalog now lists six models that the live FueliX gateway serves but the bundled catalog
  (`data/fuelix-models.json`) did not: `claude-haiku-5-5-ca`, `gemini-4-hydrogen`, `gemini-4-neon`, `gpt-6.2-sol`,
  `gemma-4-saif`, and `mistral-large-4`.

## 0.8.2 (beta), 2026-11-18

### Changed

- The panel header labels the location line **Project**, so it is not read as the plugin's install location. A new
  line quotes the exact plugin version from the report and where the plugin was loaded from: OpenChamber extension,
  git package, npm package, or local folder. The report records only that category (`pluginSource`), never the path.
  Older reports show the version only.

## 0.8.1 (beta), 2026-11-18

### Fixed

- Installing the plugin from git (`github:fsodanogm2dev/td-opencode-plugin#<tag>`) failed in OpenCode with "git dep
  preparation failed". npm prepares a git dependency when the package has a `build` script, and that step fails inside
  OpenCode. The root script is now `build:all`, and a test keeps such scripts out of the root package.

## 0.8.0 (beta), 2026-11-18

Both plugin and extension use version 0.8.0. Update both to use the new button.

### Added

- **Check models now** in the Plugin setup tab runs one model check on request, through the plugin, with the same key
  resolution, drop protection, and history recording as the automatic check. The panel shows the result or the failure
  and keeps the saved models and history visible. **Reload report** is renamed **Reload saved report**.

### Changed

- A failed check now names its cause: timeout, FueliX unreachable, an HTTP status, or an invalid model list. A rejected
  key keeps its own message.

## 0.7.0 (beta), 2026-11-12

This release adds shared model-change history to the TD-Plugin extension. Both plugin and extension use version 0.7.0.

### Added

- Shared, persistent model-change history records additions and removals across unchanged checks, chats, and plugin
  reloads. The panel separates the latest check from earlier changes. Dates refer to proxy-list fetches, not model
  announcements. See [`docs/model-history.md`](docs/model-history.md).

### Fixed

- Guard status messages describe missing confirmation without development-only worktree instructions.

## 0.6.0 (beta), 2026-11-12

This release adds user-controlled execution guards to the TD-Plugin extension. It needs OpenChamber 2.7.0 or later.
Review the local-service permission when updating the extension. Scope and enforcement limits are in
[`docs/guards.md`](docs/guards.md).

### Added

- The TD-Plugin extension manages global guard definitions and session- or request-scoped activations. The plugin
  rejects matching permission-checked actions before execution, including otherwise approved calls. Linked subagents
  inherit guards. Request completion is best effort and retains guards when uncertain. See [`docs/guards.md`](docs/guards.md).

- Plain-text guard drafting, deterministic rule previews, and a command tester. Saving a definition leaves it inactive.
- Enable, release, and delete controls with session scope by default and no default expiry. Saved definitions are global.
- Confirmed guard-store recovery with a private backup and idempotent mutation retries.

### Changed

- The extension is named **TD-Plugin extension**. The combined installer ships the guard service and Work Status section.

## 0.5.2 (beta), 2026-11-12

Documentation release. Adds an OpenChamber installation prompt to `README.md` and `docs/jev.md` that requests the FueliX and TypeSafe Jev API keys through private secret cards (`openchamber_secret`) and stores them in the macOS login Keychain.

## 0.5.1 (beta), 2026-11-12

Patch release. It defaults `jev.baseURL` to the TELUS TypeSafe gateway (`https://typesafe-gateway.k8smos.telus.gizmos.run`), supports `TYPESAFE_BASE_URL` from the server environment, and redacts `gzak_...` gateway keys.

## 0.5.0 (beta), 2026-11-12

This release adds an optional TypeSafe Jev integration for OpenCode V2. Jev is disabled by default. It sends selected
redacted commands, failure excerpts, and shadow-mode requests to TypeSafe, outside FueliX. Review your data policy
before enabling it. Configuration, migration, and limits are in [`docs/jev.md`](docs/jev.md).

### Added

- Direct Jev 1.14.0 decision requests, without a broker or runtime dependency. Key sources are macOS Keychain,
  `/connect` (**TypeSafe**), and `TYPESAFE_API_KEY`.
- Shell safety checks that escalate allowed commands to permission review. Deterministic destructive patterns ask
  without an API call. Upstream failure asks by default; existing permission prompts and denials remain in force.
- Extractive summaries of long failing shell output, with protected log access. Known secret formats are redacted
  before transmission. Output that redaction changes stays unchanged, with no new log, so debugging values remain
  available.
- Skill selection and reasoning observations in shadow mode. They do not change model requests.
- Bounded decision caching, private rotating telemetry without raw text, shell environment scrubbing, and tests.

No measured token or billing savings are claimed. Category routing and context garbage collection are not included.

## 0.4.0 (beta), 2026-11-12

Feature release. It needs OpenCode 2.0.32 or later. The combined extension needs OpenChamber 2.7.0 or later.
For a standalone plugin, change the configuration tag to `#v0.4.0`. For the combined package, use the repository URL in
OpenChamber **Settings → Extensions** and approve the bundled plugin. Remove a previous manual plugin entry first.

### Added

- An optional OpenChamber status extension shows the plugin's recorded configuration, latest model-discovery result,
  and added or removed models. The panel reads credential-free reports from the plugin's own report directory. It does not
  change configuration or trigger discovery. See [`docs/openchamber-status.md`](docs/openchamber-status.md).
- `options.fuelix.statusReport` controls report writing. The default is `true`.
- The repository is also an OpenChamber extension package. One approved installation loads both the plugin and the
  status panel. The standalone OpenCode plugin remains available for custom options.
- Each setup setting has a visible explanation. The panel explains the three request formats and distinguishes
  provider activation from credential validation.
- CI builds and checks both the panel and the bundled server plugin.

### Fixed

- A failed provider reload is retried on the next model-discovery cycle. Reports do not claim that unapplied model
  changes succeeded.

## 0.3.1 (beta), 2026-11-11

Patch release. It needs OpenCode 2.0.32 or later. If you use v0.3.0, change the tag in your configuration to
`#v0.3.1`.

### Fixed

- FueliX OpenAI vision models, including SOL, now advertise PDF input, so OpenCode can attach PDF files to them.

## 0.3.0 (beta), 2026-11-11

Third beta release. It needs OpenCode 2.0.32 or later. If you use v0.2.0, change the tag in your configuration to
`#v0.3.0`.

Known limitation: live batch submission was rejected with HTTP 403. Account access to FueliX batches and live result
collection are not verified. Use the batch tools only after FueliX confirms that your account has batch access.

### Added

- `/fuelix-batch <prompt>` submits one prompt directly to FueliX as a deferred batch. The command uses
  `claude-haiku-5-5-anthropic` with an output limit of 4096 tokens and makes no interactive agent call. It shares the batch
  workflow's protected storage and duplicate-submission checks. Batch discounts depend on FueliX pricing; batching
  does not inherently reduce token counts. FueliX lists batch-enabled deployment aliases in its
  [model inventory](https://docs.fuelix.ai/docs/model-ranch.md#batch-processing).
- Batch workflow for deferred, independent Messages requests. Six ordinary OpenCode tools: `fuelix_batch_submit`,
  `fuelix_batch_list`, `fuelix_batch_inspect`, `fuelix_batch_status`, `fuelix_batch_cancel`, and
  `fuelix_batch_collect`. Status and collection run on demand, with no background worker. The plugin never retries an
  ambiguous submission. Results go to protected files outside the repository. Batch history is stored per session.
  The plugin ships no verified FueliX batch rate card, so the cost of a batch is `unavailable` until you set the optional
  `options.fuelix.batchRates` (prices per million tokens that you checked with FueliX). The plugin then estimates the
  cost when you collect the results. The estimate is not billing. Live batch submission was rejected with HTTP 403;
  account access and live result collection remain unverified. See [`docs/batches.md`](docs/batches.md) and
  [`examples/batch-requests.json`](examples/batch-requests.json).

### Fixed

- `fuelix-anthropic` requests to `POST .../messages` now receive one ephemeral `cache_control` breakpoint when the body
  has none. FueliX has rejected a long prompt with HTTP 400 (`requires a cache_control breakpoint on prompts of 1024
  tokens or more`). The plugin does not count tokens, so short prompts get the marker too. Requests that already have
  a marker, other endpoints, and non-JSON bodies are not changed. One live call through the wrapper chain with a
  synthetic long prompt returned HTTP 200 (see the
  [verification report](docs/reports/2026-11-11-cache-breakpoint-verification.md)). The live check did not cover a
  resumed session, the AI SDK bridge, streaming, or a repeat call that reads the cache. The cause of the missing marker
  in the original failure is not established.

### Changed

- `fuelix-anthropic` uses the AI SDK bridge package `aisdk:@ai-sdk/anthropic`. Stateless generation, such as OpenChamber
  walkthroughs (`POST /api/experimental/generate/text`), now sends `Authorization: Bearer`. Before, it sent `x-api-key`,
  and FueliX answered with HTTP 401.
- The plugin copies missing model metadata from the built-in provider before it registers the models. This keeps the
  AI SDK package on every `fuelix-anthropic` model.

## 0.2.0 (beta), 2026-10-28

Second beta release. It needs OpenCode 2.0.32 or later. If you use v0.1.0, change the tag in your configuration to
`#v0.2.0`.

### Added

- `fuelix-openai/gpt-6.1-terra` in the catalog, with the price and limits from the FueliX inventory.

### Changed

- The README describes how OpenCode updates the plugin: with a pinned tag, change the tag; without a tag, run
  `opencode plugin update github:fsodanogm2dev/td-opencode-plugin`.

### Removed

- td-telemetry events. td-telemetry is deprecated. The plugin ignores a `telemetry` section in its options.

## 0.1.0 (beta), 2026-10-21

First beta release. It needs OpenCode 2.0.32 or later. Install steps are in the [README](README.md#install).

### Added

- FueliX providers `fuelix-openai`, `fuelix-anthropic`, and `fuelix`, with every chat model from `GET /v1/models`.
  Prices, limits, and modalities come from `data/fuelix-models.json`. Your configuration no longer needs the FueliX
  provider blocks.
- One FueliX key for the three providers, from the macOS Keychain, the OpenCode credential store, or `FUELIX_API_KEY`.
  The plugin sets `Authorization: Bearer` on each session request. The key never goes into provider settings, provider
  headers, log lines, or files, and the plugin removes `FUELIX_API_KEY` from agent shell environments.
- Session titles on one low-cost model per provider: `gpt-6-luna`, `claude-haiku-5-5`, and `gemini-3.1-flash-lite`.
  `agents.title.model` in your configuration overrides the choice.
- td-telemetry events from OpenCode and OpenChamber sessions: prompts, model calls with the cost that OpenCode records,
  tools, skills, and subagents. Telemetry needs td-telemetry 0.26.0 or later and Node.js 22.5 or later.
- One warning when old FueliX provider blocks in your configuration still expose a key.
- `scripts/migrate-config.ts` prints your configuration without the FueliX provider blocks. It never writes the file.
- `bun run doctor` compares the live model list with the catalog and checks the title models.

### Known limitations

- OpenCode runs no plugin request hooks for `POST /api/generate` (`ctx.generate.text`). Requests on that path carry
  only the native credential, so some of them fail with HTTP 401. Session traffic is not affected. The README, section
  "FueliX key", lists the cases.
- On `fuelix-anthropic/claude-haiku-4-5`, a new user turn writes a new prompt cache entry instead of reading the entry
  of the previous turn. FueliX serves this model from the Vertex AI global endpoint. The plugin cannot change this.
  Details: [`docs/reports/2026-10-19-usage-accuracy.md`](docs/reports/2026-10-19-usage-accuracy.md), "Other findings".
