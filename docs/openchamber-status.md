# Plugin status view

The TD-Plugin extension's status view shows what the FueliX plugin configured and the result of its latest
model-discovery check. The view can request a new check without changing configuration. Execution guards are in a
separate extension, described in [`guards.md`](guards.md).

## What it shows

- The plugin version and the report's project directory.
- The model-list source, model counts by provider, and title models.
- The credential source, without the credential.
- The model refresh interval, non-chat model setting, authentication hooks, shell key scrubbing, and batch-tool registration.
- The latest discovery attempt, its outcome, and the latest successful check.
- Shared model-change history with fetch timestamps and complete added/removed model-ID lists.

A second tab, **Jev**, shows estimated token savings from applied Jev enforce decisions: test-output compression and
skill pruning. The estimate sums the character difference Jev reported, at roughly four characters per token.
Reasoning enforcement is excluded, because it has no character difference to measure. The figure is not a billed
token count and not a lifetime total. It covers only the extension host's default OpenCode data directory; records on
another host or in a custom data directory are excluded. The tab reads the plugin's live telemetry while it is open.
OpenChamber can keep the panel mounted when hidden, so reads can continue until the panel is unloaded or the browser
window is hidden. The tab's settings section can turn Jev's skill pruning, failed test/build output compression, and
reasoning budget on, off, or into shadow mode when `options.jev` is absent from the OpenCode configuration; explicit
OpenCode options win and the tab says so. See [Turn Jev on from OpenChamber](jev.md#turn-jev-on-from-openchamber).

Each setting under **What the plugin set up** includes a short explanation below its recorded value. These explain
the credential source, request authentication, automatic checks, model types, provider activation, shell key protection,
and batch tools.

The check calls FueliX's `/v1/models` endpoint. The separate `bun run doctor` command compares the live model list with
the curated catalog. Its results do not appear in this extension.

## Install

Use OpenChamber 2.7.0 or later on web or desktop. Mobile and VS Code do not load extensions.

### Combined package

In **Settings → Extensions**, add:

```text
https://github.com/fsodanogm2dev/td-opencode-plugin#v0.11.2
```

The pinned v0.11.2 release requests report access, a local service for model-check requests, and **Add a plugin to
OpenCode**. OpenChamber loads the plugin and **TD-Plugin extension** from one package. Execution guards live in a
separate extension, so this package does not request guard permissions. The plugin uses its default options.

Remove an existing manual `td-opencode-plugin` entry from your OpenCode configuration before using the combined install.
If the status-only folder extension is installed, remove it first. Neither step removes your FueliX credential.

OpenChamber manages the bundled plugin through its own configuration; it does not write your `opencode.json`. Disabling
or removing the extension removes its managed plugin entry. This works when OpenChamber manages the OpenCode server.
When OpenChamber cannot reach that configuration, it can offer **Add to global config**. That action creates a manual
entry which you must remove yourself when you remove the extension. A remote OpenCode cannot load a local plugin folder.

Mobile and VS Code do not install this package. Sessions in isolated spaces use their own OpenCode and do not load the
host's bundled plugin. Enterprise mode allows bundled plugins only from administrator-approved repositories.

### Extension-only folder with a standalone plugin

For custom plugin options, keep the standalone OpenCode plugin installation and add only the clone's `extension/`
folder. Use plugin version 0.8.2 for shared model history and Check models now. This folder does not install a plugin.

To rebuild the extension during development:

```bash
cd extension
bun install
bun run build
bun run check
```

In OpenChamber, open **Settings → Extensions**, add the absolute path of the clone's `extension/` folder, and review its
permissions. Open **TD-Plugin extension** from the rail while viewing the project you want to inspect.

The built JavaScript ships with both packages. OpenChamber does not compile TypeScript when it installs them.

For a combined folder install from a clone, add the repository root, not `extension/`. To rebuild both components,
install dependencies at the root and in `extension/`, then run `bun run build:all` from the root.

## Reports and permissions

The plugin writes a JSON snapshot under `~/.td-opencode-plugin/status/`. Each project directory has a separate file,
named with the SHA-256 hash of the directory. A location without a project uses `global.json`.

The status view requests file access only to `~/.td-opencode-plugin/status/*.json`. The SDK file permission allows reading
and writing those files; this view only reads them. Its authenticated local service runs with full user privileges and
writes model-check requests. The **Jev** tab reads the plugin's telemetry through this service route
(`GET /jev-summary`); it creates no files. The service refuses the route when `XDG_DATA_HOME` points away from the
default data directory, and the tab reports savings as unavailable in that case. The separate guard extension requests
its own permissions; see [`guards.md`](guards.md).
The combined package also requests permission to load the bundled OpenCode plugin. The extension-only folder leaves
plugin installation under your control.

Reports contain no credentials, request headers, raw configuration, or arbitrary exception messages. Failure reasons
use fixed descriptions. Reports identify the directory and the time they were written.

Reporting is enabled by default. With a standalone plugin, set `options.fuelix.statusReport` to `false` to stop writing reports. This does not
remove reports that already exist. Removing the extension does not remove the plugin's reports.
The separate guard extension writes its own runtime snapshots; this option does not disable them.

## Interpreting the result

A report is a saved snapshot, not proof that the plugin is running. Check its recorded time. Several OpenCode instances
for the same project share a report path; the latest writer supplies the visible snapshot. The extension reads files
on the connected OpenChamber server. A plugin on another machine cannot supply them.

The latest check is one comparison with the list already registered. **No changes in this check** does not erase
earlier history. The shared history survives plugin reloads and is available to new chats that start from an updated
cache. See [`model-history.md`](model-history.md) for timestamps, baseline records, filtering, and retention.

The report is still a saved snapshot. If a plugin stops during discovery, it can say that a check was in progress.

**Reload saved report** reads the file again. It does not contact FueliX. The plugin checks at startup when a key is
available and then at `refreshMinutes` intervals.

**Check models now** runs one check on request. The extension service writes a request file,
`~/.td-opencode-plugin/requests/model-check.json`. Each running plugin (0.8.2 or later) reads it within about 2 seconds
and runs its normal check, with the same key resolution and safety rules. If a check is already running, one more check
follows it. The panel waits up to 45 seconds for the result. If no plugin answers, the saved report stays unchanged. The
request sends no prompt and uses no model. The default interval is 60 minutes; `0` disables periodic discovery.

A rejected or empty discovery result keeps the existing model list. A failed check is not a successful check with no
changes. A provider reload failure is reported separately; it must not be read as proof that new models were applied.

Initial registration from the catalog or cache is not a discovery addition. Model changes refer to models eligible for
registration under the current options, not every non-chat model returned by the API.

The report describes the plugin's registrations. Provider blocks in your OpenCode configuration can override them;
the report does not inspect or verify those overrides.

A missing report can mean the plugin is older, reporting is disabled, the plugin has not started for this project, or
the plugin and OpenChamber use different home directories. The extension cannot determine which condition applies.
Older reports without a history field still show the latest check and their current-run change record.

## Development checks

From the repository root:

```bash
bun run build:all
bun run test
bun run typecheck
bun run extension:typecheck
bun run extension:test
bun run extension:check
```

Plugin tests use fake keys, fetch responses, clocks, and report writers. File-write tests use temporary directories.
Extension tests use fixture reports and a mocked host. Neither test path needs a live FueliX key.
