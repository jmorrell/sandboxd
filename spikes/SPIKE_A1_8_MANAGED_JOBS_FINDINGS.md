# Spike A1.8: managed jobs across the local image boundary

Date: 2026-08-11

> Superseded for the supported backend by A1.9. `smolmachines` 1.7.7 makes
> persistent image-backed `exec()` run inside the configured OCI image, so the
> copied-toolchain workaround below is retained only as 1.7.4 history.

## Question

Can sandboxd launch a detached Node-based job from its pinned OCI image, then
use ordinary short SDK operations while that job remains alive?

## Corrections to earlier assumptions

For the local target, `Machine.create({ image })` does not make `Machine.exec()`
run inside that image. The official image execution path is
`Machine.run(image, argv)`. A1.4 and A1.7 passed an image at creation but used
`exec()`, so those tests exercised the base VM filesystem and process model,
not commands inside the OCI image.

`Machine.run(image, argv)` sees `/workspace`, but not base-guest `/run` files.
A detached child started inside `run()` is killed when that foreground image
invocation ends. Its last state file can therefore misleadingly remain
`running`; it is not a viable long-running supervisor boundary.

## Working approach

Use the pinned image as a finite toolchain source:

1. `run(image, fixed-bootstrap-argv)` copies Node, npm, Node's dynamic loader,
   and its linked libraries into `/workspace/.sandboxd/toolchain`.
2. A fixed wrapper invokes Node with that private library directory, so the
   binary works even though the base guest does not include the image's loader.
3. Short base-guest `exec()` calls launch the daemon-owned job runner with
   `setsid` and detached standard streams.
4. Job state and immutable output chunks live under
   `/workspace/.sandboxd/jobs`, which is visible to SDK file operations and to
   the base guest.

The full Debian integration suite passed against smolmachines 1.7.4 and
`node:24-bookworm`. Its managed-job case proved that a separate short `exec()`
completes in under one second while a two-second job remains live, and that the
job later records exit code zero.

## Consequences

- `.sandboxd` is a reserved workspace name and must be excluded from workspace
  archives and checkpoints.
- The first command on a machine pays the image/toolchain materialization cost;
  subsequent commands reuse the persistent copy.
- User code shares the workspace and can tamper with runner files. Individual
  cancellation remains cooperative; VM stop/delete is the hard boundary.
- The production image must be digest-pinned. The mutable tag was used only by
  this integration test.
