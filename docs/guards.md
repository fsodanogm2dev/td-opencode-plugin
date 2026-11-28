# Execution guards

Execution guards are provided by the separate [OpenChamber guard extension](https://github.com/fsodano/openchamber-guard-extension/blob/main/docs/guards.md).
The extension includes its own OpenCode plugin and keeps existing guard data in `~/.td-opencode-plugin/guards/`.

The published TD-Plugin v0.8.2 release still contains guards. Install the separate extension and confirm that its plugin
is running before updating TD-Plugin to a version without guards. Otherwise, existing active guards stop being enforced.
Both plugins can enforce the same store during the transition.
