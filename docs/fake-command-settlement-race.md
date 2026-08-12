# Fake command settlement hold is still racy

Status: unresolved test-harness issue discovered during the OpenTelemetry final
validation on 2026-08-12. Production `smol-local` behavior and the live Debian
integration suite are unaffected.

## Symptom

The deterministic fake-backend test occasionally observes `canceled` after it
has enabled the “stream will not settle” seam:

```text
FAIL packages/daemon/test/commands.test.ts
  cancellation (§9.4)
  stays `cancel_requested` when the stream will not settle (§9.4)

Expected: cancel_requested
Received: canceled
packages/daemon/test/commands.test.ts:313
```

The failure reproduced in the authoritative single-worker full run:

```sh
npm test -- --reporter=dot --maxWorkers=1
```

Result: 1,124 passed, 9 skipped, 1 failed in 772.96 seconds.

The entire command file subsequently passes when isolated:

```sh
npx vitest run packages/daemon/test/commands.test.ts --reporter=dot
```

Result: 25/25 passed in 127.08 seconds.

The default parallel full run also showed related command timing failures under
host load. Those disappeared in isolation, but this exact settlement failure
survived once with a single Vitest worker.

## Intended behavior

`FakeBackend.setStreamSettleHold(true)` models a management plane that cannot
prove terminal command state after signaling. The cancel operation should:

1. durably mark the command `cancel_requested`;
2. signal TERM and then KILL;
3. exhaust its bounded wait without observing terminal state;
4. resolve with the still-truthful `cancel_requested` row.

The current fake implements this by:

- holding subsequent non-utility exec streams; and
- copying every existing `run/sbx/jobs/<id>/state.json` into
  `#heldJobStates`, then returning the frozen bytes from `readFile()` until the
  hold is released.

See `packages/daemon/src/backend/fake.ts` around `setStreamSettleHold`,
`#snapshotJobStates`, and `readFile`.

## Observed race

Despite the frozen snapshot, `CommandService.#poll()` sometimes observes the
runner's terminal `canceled` state and commits it before `cancel()` resolves.
The failure requires broader suite history/load and has not reproduced when
the command file runs alone.

Relevant code:

- `packages/daemon/test/commands.test.ts`, the test beginning near line 291;
- `packages/daemon/src/backend/fake.ts`, `setStreamSettleHold()` and
  `#snapshotJobStates()`;
- `packages/daemon/src/commands/service.ts`, `#poll()`, `#escalate()`, and
  `#waitForTerminal()`.

Likely areas to investigate:

- a state read admitted immediately before the hold is enabled whose promise
  continuation runs after cancellation;
- the job runner replacing `state.json` between fake snapshot enumeration and
  the snapshot read;
- a read path that bypasses the cached absolute path;
- asynchronous work from a preceding test surviving teardown and perturbing
  the shared timing/seam.

## Recommended next approach

Replace the filesystem-snapshot approximation with an explicit fake backend
fault at the semantic boundary. For example, let `FakeBackend.readFile()` pin
the first job-state value per command after the hold is enabled and coordinate
that activation with any read already admitted. A generation/token on reads
would make it possible to prove that no post-hold terminal snapshot can escape.

An alternative is a command-service test seam that makes terminal observation
unavailable directly, but that is less desirable because the production
service should remain tested solely through backend behavior.

Add a stress regression that repeats this exact case many times in one process
and asserts there are no pending command pumps or teardown rejections after
each iteration.

## Validation context

The instrumentation work itself is otherwise green:

- lint: passed with `--deny-warnings`;
- typecheck: passed;
- telemetry viewer smoke: passed, 26 spans and all 19 required metric streams;
- real-time session rotation smoke: passed with 30.003 s, 30.008 s, and
  11.2 s session segments;
- Debian Smol/KVM integration: 8/8 passed in 371.76 seconds, including full
  acceptance and repository/npm/Wrangler journeys.
