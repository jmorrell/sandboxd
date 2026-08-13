# Testing and validation

sandboxd uses several test layers because no single backend can exercise every
failure mode truthfully.

## Fast local gate

`npm test` runs the protocol, daemon, client, backend-neutral contract, and
property/model suites. `npm run lint` runs Oxlint with the bundled anti-slop
rules and treats warnings as failures. `npm run typecheck` checks production
and test TypeScript projects.

The fake backend is deterministic and does not require KVM, but its guest
commands are real, unsandboxed host processes. Tests must always dispose their
harnesses so `FakeBackend.reapAll()` can kill both job-runner and managed
command process groups. The fake backend is test-only and must never become a
production fallback.

Contract tests under `test/contract/` run against the fake backend and the live
Smol adapter. Failure injection covers states that are difficult to induce
reliably through the public Smol SDK, including dropped responses, staged-file
corruption, stuck command settlement, and delete timeouts.

## Live Smol integration

The authoritative KVM target is `jmorrell@debian-mbp`. Run the deterministic
suite first, then:

```sh
SANDBOXD_IT=1 \
SANDBOXD_MACHINE_IMAGE=<linux/amd64-image@sha256:digest> \
npm run test:integration
```

The integration suite constructs `SmolLocalBackend` explicitly. It verifies
machine lifecycle and recovery, structured guest commands, workspace and
checkpoint persistence, repository upload, a fresh guest `npm ci`, Wrangler,
network egress, and loopback ingress. Tests use unique machine names and clean
up in `finally` blocks, but an interrupted run can leave a persistent machine
for manual inspection.

Image preparation has deterministic tests for Dockerfile selection, Buildx
arguments, digest resolution, and fallback behavior. A real image build also
requires Docker Buildx and write access to a registry; the Debian runtime only
needs the resulting digest-pinned image.

## Property, mutation, and soak tests

Fast property/model tests use `fast-check` for permission, lifecycle,
idempotency, and concurrency invariants. A failure prints its seed and shrunk
counterexample so it can be replayed.

Mutation and soak tests are opt-in:

```sh
npm run test:mutation:dry
npm run test:mutation
SANDBOXD_SOAK=1 npm run test:soak
```

The mutation runner copies the repository before invoking Stryker; mutants
must never modify the developer's working tree. Soak tests use the fake backend
unless a job explicitly opts into disposable live infrastructure.

## Telemetry validation

The telemetry smoke scripts export to a running `otel-desktop-viewer` and then
query its JSON-RPC API. See [telemetry.md](telemetry.md) for configuration,
expected signals, and viewer queries.
