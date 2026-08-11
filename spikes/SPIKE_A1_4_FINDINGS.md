# Spike A1.4: image workspace file I/O

Date: 2026-08-11

> Correction (A1.8): this spike passed `image` to `Machine.create()` but used
> `exec()`. On the local target that executes in the base VM, not the OCI
> image. The persistence/file-I/O result remains valid for the base guest;
> A1.8 separately verifies the `/workspace` boundary used by `run(image, …)`.

## Question

When a persistent local machine uses an OCI image, do the public SDK's
`readFile` and `writeFile` methods operate on the same persistent filesystem as
commands run inside that image?

This matters because sandboxd needs to move workspace archives without relying
on host paths or Smol internals.

## Setup

- Host: Debian on Apple Silicon
- SDK: `smolmachines` 1.7.4
- Target: `local`
- Test image: `node:24-bookworm`
- Machine: persistent, with networking enabled

The test used a mutable image tag only to run the spike. The daemon still
requires a digest-pinned image in normal operation.

Run:

```sh
SANDBOXD_MACHINE_IMAGE=node:24-bookworm node spikes/a1-4-image-file-io.mjs
```

## Result

All tested directions worked:

1. A file written with `machine.writeFile()` was immediately readable by a
   command inside the OCI image.
2. A file written by a command inside the image was immediately readable with
   `machine.readFile()`.
3. Both files remained readable inside the image after `stop()` followed by
   `Machine.connect()`.

Observed output:

```json
{
  "sdkWriteVisibleInImage": "sdk-write",
  "imageWriteVisibleToSdk": "image-write",
  "afterRestart": "sdk=sdk-write image=image-write"
}
```

## Decision

Use public SDK file I/O as the backend boundary for workspace archive bytes.
Run the fixed archive/staging utility inside the image, where it sees the same
persistent filesystem. Keep these calls serialized with command execution, as
required by A1.3.

This spike does not prove archive safety, atomic generation switching, or crash
recovery. Those remain daemon responsibilities and need separate tests.
