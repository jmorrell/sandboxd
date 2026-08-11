# Spike A2: long-running process seam

> Superseded by `SPIKE_A1_7_FINDINGS.md`. The internal background primitive
> described here exists, but A1.7 found that the public non-streaming `exec()`
> already supports the PoC's fixed, fully redirected `setsid ... &` launcher.

Date: 2026-08-11

## Question

Can sandboxd start Wrangler or another durable guest process without holding
the one public `execStream` operation open and blocking every other machine
call?

## What exists

The guest agent already has internal background execution:

- bare-VM background execution starts a child, redirects its stdio to
  `/dev/null`, forgets it, and returns its PID;
- image background execution uses `crun exec --detach` in the image's
  persistent container and also returns only a PID;
- the Rust host client can invoke both operations.

The agent has no background-job record, output spool, status/wait request, or
cancel request. Its PID tracking exists only to reap zombies. Machine console
logs are not per-job output.

## Public SDK gap

`smolmachines` 1.7.4 does not expose either internal background operation.
The Node `Machine` API, N-API binding, and embedded runtime expose foreground
`exec`, `run`, and streaming calls only. Adding a `background` property to a
sandboxd request would therefore do nothing useful.

## Original decision (superseded)

Make one small upstream SDK addition before implementing preview services:
expose the existing background start as `Machine.spawn(...)` (exact name can
change) and return the PID. This needs embedded-runtime, N-API, and TypeScript
plumbing, but no guest-protocol change.

That primitive is not a complete job API. Build one fixed, daemon-owned guest
supervisor on top of it with:

- generated job IDs and process groups;
- bounded stdout/stderr spool files;
- state and exit-code files;
- fixed start, status, wait/poll, cancel, and bounded-log operations.

Use public file I/O for state and logs. Do not turn this into SSH, PTY support,
or a general process manager. A machine stop still ends all running jobs; the
daemon must mark them interrupted and may restart only services whose policy
explicitly says to restart.

Until `Machine.spawn` exists and the supervisor contract is tested,
long-running services and preview remain unsupported capabilities.
