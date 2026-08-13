# Milestone-one acceptance suite

The acceptance gate combines deterministic fake-backend contracts with the
real `smol-local` integration. Run both; neither is a substitute for the
other:

```sh
npm test
SANDBOXD_IT=1 SANDBOXD_MACHINE_IMAGE=<name@sha256:...> npm run test:integration
```

The real target is Debian with `/dev/kvm`. `SANDBOXD_MACHINE_IMAGE` must be the
architecture-appropriate digest-pinned Node image manifest. The integration
suite deletes its machines in `finally` blocks and uses unique machine names,
but an interrupted test may leave a persistent smol machine for the operator
to inspect and remove.

`image-prepare.test.ts` separately proves `.sandbox/Dockerfile` precedence,
root Dockerfile fallback, the constrained Buildx invocation,
registry-manifest digest selection, pinned fallback behavior, and
`.sandboxd`/Dockerfile validation. A real prepared-image run additionally
requires a Buildx host and a writable registry repository; the Debian KVM host
only needs the returned digest.

## Coverage map

| SPEC §12 requirement | Real smol proof | Deterministic/failure proof |
|---|---|---|
| 1. Authentication and capabilities | `sandboxd real acceptance` | `rpc-session.test.ts` |
| 2. Daemon-owned profile, disk, image, port, capacity | `sandboxd real acceptance` | `lifecycle.contract.test.ts`, `service.test.ts` |
| 3. Structured argv, streams, replay, host isolation | `sandboxd real acceptance` | `commands.contract.test.ts` |
| 4. Managed-job limit and serialized SDK calls | `runs short control calls while a detached managed job remains live` | `commands.test.ts` aggregate limits |
| 5. Deadline, cancel, stop boundary, exit 124 | `uses the SDK timeout and leaves the machine usable` | `commands.test.ts` cancellation/timeouts/stop-order |
| 6. Workspace generations, archive validation, checkpoint/restore/restart | `sandboxd real acceptance` | workspace and archive-validation daemon tests |
| 7. Preview and public guest egress | `repository materialization and Wrangler preview` | preview RPC/service tests |
| 8. Replay and parameter conflict | `sandboxd real acceptance` | envelope and authority contract tests |
| 9. Restart reconciliation and GC | `sandboxd real acceptance` | `recovery.contract.test.ts`, `maintenance.test.ts` |
| 10. Safe/discard destroy, cancellation, idempotence | `sandboxd real acceptance` | lifecycle/service/command tests |
| 11. Owner, permission, expiry, and fencing | `sandboxd real acceptance` | `authority.contract.test.ts`, sturdy-ref tests |
| 12. Same contracts on fake; no fallback | real suite constructs `SmolLocalBackend` explicitly | all files under `test/contract/`; backend-selection tests |

The failure-oriented side intentionally owns cases that cannot be induced
reliably against the public smol SDK: dropped responses, exact crash points,
staging-file corruption, stuck stream settlement, delete timeouts, and missing
machine records. The real side owns isolation, persistence, reconnect, image,
network, and ingress claims.
