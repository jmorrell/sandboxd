# Spike A1.7: foreground concurrency and shell detachment

Date: 2026-08-11

> Correction (A1.8): the image variant still called `exec()`, so it tested the
> base VM even when `image` was supplied at creation. Detachment from
> `exec()` remains valid. Detachment inside `run(image, …)` does not survive
> the end of that foreground image invocation.

## Questions

1. Does using non-streaming `Machine.exec()` allow concurrent foreground
   operations?
2. Can a long-running process outlive a completed `exec()` without a new SDK
   API?

Test scripts:

- `a1-5-minimal-concurrent-execstream.mjs`
- `a1-6-minimal-concurrent-exec.mjs`
- `a1-7-shell-detach.mjs`

Tests ran on Debian with `smolmachines` 1.7.4, target `local`, both with the
bare guest and with `node:24-bookworm`.

## Foreground calls still serialize

Disabling streaming does not add concurrency. Two non-streaming `exec()`
calls behave like two `execStream()` calls: a trivial second command waits
for the first command's three-second sleep to finish. The image run measured
about 2.8 seconds from starting the second call after a 250 ms head start.

The Node API has no interactive or TTY option. Those flags belong to the
`smol` CLI and select different `AgentClient` methods; they do not change the
embedded Node runtime's per-machine handle lock.

## A detached process can outlive `exec()`

A fixed shell launcher works:

```sh
setsid sh -c 'echo running; sleep 10; echo finished' \
  >/tmp/job.log 2>&1 </dev/null & echo $!
```

On the image path:

- the launching `exec()` returned in 17 ms;
- after 1.5 seconds, `/proc/<pid>/stat` showed a sleeping process;
- its parent was PID 1;
- its PID, process group, and session IDs were equal because of `setsid`;
- a later SDK `exec()` could inspect it and terminate the process group.

Plain `&` and `nohup ... &` also survived, provided all three standard streams
were detached, but `setsid` gives sandboxd the process-group boundary it needs
for cancellation.

## Decision

Do not request a new SDK background-start method for this PoC. Launch one
fixed daemon-owned guest supervisor through a short, non-streaming `exec()`
using `setsid`, fixed redirections, and a validated returned PID. No caller
text is interpolated into the shell program.

The supervisor must write bounded logs and durable state inside the guest.
Machine stop or daemon exit still kills it; recovery detects the new boot and
starts a new supervisor. Foreground SDK operations remain serialized, but the
detached supervisor does not occupy that queue.
