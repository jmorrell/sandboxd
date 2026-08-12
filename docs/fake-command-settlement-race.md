# Fake command settlement hold race (resolved)

Status: resolved on 2026-08-12. This was a fake-backend test-seam defect.
Production `smol-local` behavior and the live Debian integration suite were
unaffected.

## Symptom

The fake-backend test occasionally observed `canceled` after enabling the
“stream will not settle” seam:

```text
FAIL packages/daemon/test/commands.test.ts
  cancellation (§9.4)
  stays `cancel_requested` when the stream will not settle (§9.4)

Expected: cancel_requested
Received: canceled
```

It reproduced under broader suite history or host load but usually passed in
isolation.

## Intended behavior

`FakeBackend.setStreamSettleHold(true)` models a management plane that cannot
prove terminal command state after signaling. The cancel operation must:

1. durably mark the command `cancel_requested`;
2. signal TERM and then KILL;
3. exhaust its bounded wait without observing terminal state;
4. resolve with the still-truthful `cancel_requested` row.

The seam therefore has to withhold both sources of terminal truth used by the
command pump: the durable runner state and proof that the runner process is
gone.

## Root cause

The fake had two independent gaps:

1. `#snapshotJobStates()` scanned the obsolete `<disk>/run/sbx/jobs` path.
   Managed jobs actually live at `JOB_ROOT`, currently
   `<disk>/workspace/.sandboxd/jobs`. The snapshot map was therefore empty and
   every `state.json` read continued to observe the live file.
2. After eight quiet polls, `CommandService.#poll()` probes the runner with
   `/bin/kill -0 <pid>`. Every `/bin/kill` exec was exempt from the hold. Once
   the runner exited, that probe independently proved terminal state even if a
   running `state.json` snapshot had been frozen correctly.

The normal test advances the injected cancellation clock quickly enough to
finish before the real-time background poll observes either condition. Under
host load, enough real time elapsed for the poll to win, which explains why
the failure appeared suite-history dependent. No cross-test process or
teardown leak was required.

## Fix

- `#snapshotJobStates()` now resolves the shared `JOB_ROOT` constant through
  the fake guest-to-host path mapping, preventing path drift.
- While the settlement hold is active, exact process-liveness probes
  (`/bin/kill -0 <pid>`) report the runner as still live. TERM and KILL signal
  execs remain operational, so the seam withholds observation rather than
  disabling cancellation.
- Frozen snapshots are still returned until the hold is released.

This keeps the fault at the backend semantic boundary; production command
service behavior is unchanged.

## Regression and validation

The cancellation regression now waits three real seconds after
`cancel_requested` before advancing the injected clock. That deliberately lets
the background pump reach its quiet-poll liveness path and asserts that it
still cannot terminalize the command.

The assertion failed deterministically before the fix and passes afterward.
Validation completed after the change:

- focused settlement regression: passed;
- complete `packages/daemon/test/commands.test.ts`: 25/25 passed;
- lint with warnings denied: passed;
- typecheck: passed;
- authoritative single-worker full run
  (`npm test -- --reporter=dot --maxWorkers=1`): 1,125 passed, 9 skipped,
  0 failed in 802.24 seconds.
