# Spike A1.9: `smolmachines` 1.7.7 rebaseline

Date: 2026-08-11

## Question

Does 1.7.7 remove the 1.7.4 image boundary that forced sandboxd to copy the
Node/npm toolchain into `/workspace/.sandboxd/toolchain`?

## Setup

- SDK: `smolmachines` 1.7.7, exact npm dependency
- Target: `local`
- Image: `node:24-bookworm` for the disposable probe
- Host used for the rebaseline: macOS Apple Silicon

The production daemon still requires a digest-pinned image. The mutable tag is
used only for integration measurement.

## Results

1. `Machine.create({ image })` makes later `exec()` calls execute inside the
   configured persistent OCI image.
2. Creation records the image but does not pull it. An immediate `exec()` fails
   with `image not found`; `await machine.pullImage(image)` is required first.
   The digest returned by `pullImage()` identifies Smol's flattened cached
   image and is not necessarily a registry manifest digest. Production pins
   must come from the OCI registry metadata.
3. A file written with `writeFile()` was visible to image-backed `exec()`, and a
   file written by `exec()` was visible to `readFile()`.
4. Files under `/workspace` remained visible after `stop()` and
   `Machine.connect()`. A test that used `/run` correctly failed after restart
   because `/run` is memory-backed.
5. The lifecycle, SDK-timeout, and detached managed-job integration cases pass
   with Node invoked directly from the image. A short management command still
   completes while a detached job remains live.

Observed file-I/O result:

```json
{
  "sdkWriteVisibleInImage": "sdk-write",
  "imageWriteVisibleToSdk": "image-write",
  "afterRestart": "sdk=sdk-write image=image-write"
}
```

## Decisions

- Pin the daemon to `smolmachines` 1.7.7.
- Pull the daemon-selected image during backend creation and compensate with
  deletion if the pull fails.
- Run the fixed guest runner, Node, npm, and Wrangler directly inside the
  persistent image.
- Remove the copied toolchain and its dynamic-loader wrapper.
- Keep `.sandboxd` reserved for daemon runtime and job state.
- Keep `fork: false` for milestone one. Repeated/batched fork is a separate
  post-milestone performance and lifecycle spike.

The local arm64 acceptance run used the registry manifest
`docker.io/library/node@sha256:7e4b2953088599075c288871d109e23bc7a33384b96ca443a7cfb7b5c318b099`.
The deterministic fixture pins Wrangler 4.121.0 and passed workspace upload,
guest-only `npm ci`, `wrangler dev`, and loopback response verification.

The `debian-mbp` x86_64 acceptance run used
`docker.io/library/node@sha256:f6d02cf1353049cf3658e6ce9ec03c6877a6479495f122062d195e2279d01055`.
All four real-backend tests passed there: persistent lifecycle, SDK timeout
recovery, short management calls during a detached job, and repository upload
through guest-only `npm ci` to a reachable Wrangler preview. The full run took
149 seconds.
