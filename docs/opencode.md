# OpenCode integration

The plugin in `packages/opencode-plugin` gives each OpenCode session its own
sandboxd sandbox. OpenCode's standard shell and filesystem tools operate in
the guest, so concurrent sessions never share a mutable checkout.

## Session lifecycle

The plugin associates sandboxes with OpenCode sessions using three bounded
tags:

- `managed-by=opencode`
- `opencode.project-id=<project id>`
- `opencode.session-id=<session id>`

Tags are the durable association; the plugin keeps no authoritative mapping
file. Provisioning is single-flight within a process, and reconnecting plugin
processes discover the sandbox from its tags. More than one matching sandbox
is treated as an error instead of risking a shared working tree.

Sandboxes retain their disk for 30 days after meaningful activity. Maintenance
stops an idle sandbox after 60 seconds to release running-VM and memory
capacity. The next tool call transparently starts it, preserving the working
tree and installed tools. Exiting OpenCode only closes the plugin transport.
Deleting a session through a running OpenCode server or UI destroys its
sandbox and takes the normal final workspace checkpoint.

The standalone `opencode session delete` command does not initialize the
project plugin in OpenCode 1.18.18, so that one-shot command cannot deliver the
deletion hook. Expiry remains the backstop for such retained sandboxes.

## Repository materialization

The first tool call creates the sandbox and uploads the current OpenCode
worktree into `/workspace`. Uploads use validated gzip-compressed ustar,
256 KiB RPC chunks, exact size metadata, and a SHA-256 digest. A failed upload
is retried while the workspace generation remains zero. Reconnecting never
overwrites an initialized workspace.

The upload excludes:

- `node_modules`, so dependencies are installed for the guest platform;
- `.sandboxd`, which is reserved for daemon state;
- symbolic links and special files, which the portable archive format rejects.

Git metadata is included, giving every session an independent branch, index,
and object database. The plugin adds `.sandboxd/` to the guest repository's
local Git exclude without modifying the host checkout. Linked Git worktrees
currently fail before sandbox admission because their `.git` file points to
metadata outside the uploaded tree.

## Tool surface

The plugin replaces OpenCode's `bash`, `read`, `write`, `edit`, `ls`, `glob`,
and `grep` tools. Relative paths resolve beneath `/workspace`; paths escaping
that root or addressing `.sandboxd` are rejected. File reads and atomic writes
use sandboxd's portable file API. Shell and search operations use managed
commands, bounded retained output, structured argv where possible, and command
cancellation when OpenCode aborts a tool call.

`sandboxd_capabilities` is the only additional diagnostic tool. There is no
second sandbox-specific shell alias.

## Local loading

OpenCode 1.18.18 can load the TypeScript entry directly:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "file:///absolute/path/to/sandboxd/packages/opencode-plugin/src/index.ts"
  ]
}
```

Start sandboxd first. The plugin uses `SANDBOXD_STATE_ROOT` and its `dev-grant`
by default. `SANDBOXD_GRANT` supplies an explicit grant, and `SANDBOXD_URL`
selects an explicit WebSocket endpoint instead of the default Unix socket.

The entry module must export only the default plugin function. OpenCode treats
every entry-module export as a plugin and will attempt to invoke named helper
exports.

## Validated journeys

The integration has been exercised through the real OpenCode CLI for standard
shell, read, write, edit, repository upload, Git operation, two-session working
tree isolation, idle stop/resume, and live-server session deletion with a final
checkpoint. The same source passes its plugin suite on Debian, and sandboxd's
full lifecycle plus npm/Wrangler acceptance tests pass against the Smol backend
there. OpenCode itself is not installed on the Debian host, so the composed
OpenCode-to-Smol path has not yet run on that machine.
