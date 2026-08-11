# A1 spike #3 findings — execStream failure-mode map

Run 2026-08-10 on debian-mbp against smolmachines **1.7.4** and re-verified
where noted against **1.7.0** (`~/spike-a1-pin`). Probe scripts:
[a1-3-execstream.mjs](a1-3-execstream.mjs),
[a1-3b-exec-concurrency.mjs](a1-3b-exec-concurrency.mjs),
[a1-3c-cancel-paths.mjs](a1-3c-cancel-paths.mjs).

## Facts (extending SPEC.md §3)

- **F11 — one operation at a time per machine.** While an `execStream` is
  live, *every* other Machine operation on that machine queues behind it:
  plain `exec`, a second `execStream`, `writeFile`, `readFile`, `stop()`,
  `delete()`, and even the generator's own `.return()`. Verified on both
  1.7.4 and 1.7.0 (so A0's persist2 "exec while httpd streams" result was an
  artifact — most plausibly its httpd exited immediately and freed the
  queue). Consequence: **per-machine command concurrency is exactly 1** on
  the local target, and there is **no host-side way to interrupt a live
  stream**.
- **F12 — the SDK's own `ExecOptions.timeout` (seconds) is the only working
  in-flight bound.** On expiry the guest process is killed in-guest, the
  stream ends with `{kind: "exit", exitCode: 124}`, the queue is released,
  and the machine remains healthy. (1.7.4; assumed 1.7.0 — not re-verified.)
- **F13 — exit codes are the only death signal.** Signal death surfaces as
  `128+n` (`kill -9 $$` → 137); guest per-process OOM kill → 137 with the
  VM surviving (`state()` still `running`, next exec fine). The SDK reports
  no separate signal/timeout discriminator, so exit 124 from a timeout is
  indistinguishable from a user command exiting 124 except by wall-clock
  comparison against the armed deadline.
- **F14 — `ExecEvent` has a fourth variant** `{kind: "error", message}`
  (e.g. exec on a stopped machine: "invalid vm state: expected started, got
  not started"). `data` on stdout/stderr events is a **string** (UTF-8
  decoded), not bytes — binary-output fidelity is a question for the
  workspace/transfer path, not the spool.
- **F15 — `stop()` and `delete()` both block indefinitely** (>20 s observed)
  while a stream is live, and the stream survives the attempt. With no live
  stream, `delete()` returns in ~70 ms. Confirms and strengthens F4/rev-2:
  never call either with a live stream; a daemon restart is the only forced
  teardown.
- **F16 — the §9.2 shim mechanics work in-guest**: busybox `setsid` exists,
  `/run/sbx` is writable, `/proc/sys/kernel/random/boot_id` is readable, the
  handshake line arrives first on stdout. But the pidfile has no milestone-one
  consumer (F11 means nothing can exec a kill while the command runs).

## Consequences for SPEC.md (proposed amendments, for review)

1. **§6.4 smol-local claims**: `process.signals: false` (spec currently
   says `true` — unsupportable per F11), `limits.
   maxConcurrentCommandsPerSandbox: 1`. FakeBackend keeps `signals: true`
   and concurrency 8, so the §9.4/§9.6 logic stays exercised by the
   contract suite; §16 [TL-12] already requires capability-scoped behavior.
2. **§9.4 cancellation on smol-local**: `cancel` records `cancel_requested`
   truthfully but cannot signal a running guest process. Every launch passes
   the SDK `timeout` = effective `timeoutSeconds` as the hard bound; a
   canceled command terminalizes when it exits or the SDK timeout fires
   (`canceled`/`timeout` per recorded cause). The SIGTERM→SIGKILL escalation
   remains specced for backends advertising `signals: true` (FakeBackend
   now; a future guest supervisor per §15.5 would restore it for smol).
3. **§9.4 stop-order on smol-local**: "cancel all running commands" cannot
   shorten anything; stop waits its bound and otherwise fails truthfully
   (unchanged rev-2 semantics — just with the escalation stage inert).
4. **Timeout ambiguity**: exit 124 is classified `timeout` only when the
   Clock deadline had been reached; otherwise it is a user exit code.
   Documented, imperfect, honest.
5. **§16 steps 15/17**: the SIGTERM-ignoring/SIGKILL branches run on
   backends with `signals: true` (FakeBackend); on smol-local the
   cancellation-truth step asserts the weaker capability-scoped contract.
6. **§9.2 shim**: keep the handshake (launch-failed vs running is still
   load-bearing); drop the pidfile write on smol-local until a consumer
   exists (a supervisor would reintroduce it).

## Open questions pushed to later spikes

- Whether `smolvm-agent` (present in the guest image) offers a control
  channel that restores in-flight signaling (§15.5 evaluation).
- Binary-output fidelity of `execStream` string decoding (matters for §10.2
  `getWorkspace` if implemented over exec rather than `readFile`).
- 1.7.0 vs 1.7.4: no behavioral difference found in these probes; pin the
  newer 1.7.4 unless the remaining step-5 work surfaces a reason not to.
