# sandboxd OpenCode plugin

This package is an early integration surface between OpenCode and a running
`sandboxd` daemon. It currently registers one uniquely named diagnostic tool,
`sandboxd_capabilities`. The tool connects to the daemon, authenticates with
the local development grant, and returns the daemon's capability document.
It does not replace any OpenCode built-in tools.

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
