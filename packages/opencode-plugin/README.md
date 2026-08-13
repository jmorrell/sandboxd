# sandboxd OpenCode plugin

This package is the OpenCode integration for a running `sandboxd` daemon. It
registers two uniquely named diagnostic tools:

- `sandboxd_capabilities` reports the daemon's capability document.
- `sandboxd_run` provisions one independent sandbox per OpenCode session and
  runs a shell command from `/workspace`.

It also replaces OpenCode's standard `bash`, `read`, `write`, `edit`, `ls`,
`glob`, and `grep` tools. Those tools resolve the sandbox associated with the
current OpenCode session and operate entirely inside its `/workspace`; they do
not read or modify the host checkout.

On first use, the plugin uploads the current OpenCode worktree into the new
sandbox. It excludes `.sandboxd`, `node_modules`, symbolic links, and special
files. Git metadata is copied so each session can branch and commit
independently. Linked Git worktrees are rejected for now because their `.git`
file points to metadata outside the uploaded checkout. Materialization is
retried while the workspace generation is zero, but an initialized workspace
is never overwritten when the plugin reconnects.

The session association lives only in bounded sandbox tags. A later plugin
process discovers the same sandbox from those tags; there is no authoritative
plugin-side JSON mapping. Stopped sandboxes resume on demand. Deleting an
OpenCode session destroys its matching sandbox through the normal final
checkpoint path, while merely exiting OpenCode leaves it retained.

## Load the TypeScript entry locally

OpenCode 1.18.18 can load the TypeScript source directly with its embedded Bun
runtime. Add the absolute entry URL to the `plugin` array in
`~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "file:///Users/jeremymorrell/workspace/sandboxd/packages/opencode-plugin/src/index.ts"
  ]
}
```

Start `sandboxd` first. By default the plugin uses the same state-root and
grant discovery as `sbx`. `SANDBOXD_STATE_ROOT` selects another state root;
`SANDBOXD_GRANT` overrides its `dev-grant` file. Set `SANDBOXD_URL` to connect
to an explicit WebSocket URL instead of the default Unix socket.

The entry imports workspace packages by package name, so run `npm install` at
the repository root before loading it.
