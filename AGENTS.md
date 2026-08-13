# Project guidance

- Start with `docs/README.md`. The documents describe the implemented system;
  code, database migrations, and tests are authoritative if behavior differs.
- The SQLite journal is the system of record. Backend state, command streams,
  and telemetry are observations, not substitutes for durable journal truth.
  Preserve the three-phase operation envelope, idempotent replay, fencing, and
  recovery semantics when changing lifecycle behavior.
- `.sandboxd` is reserved daemon state inside a workspace. Repository archives
  must never supply or overwrite it. The fake backend executes guest commands
  as unsandboxed host processes and is test-only; never make it a production
  fallback.
- Real Smol/KVM validation runs as `jmorrell@debian-mbp`; the local Mac is not
  the authoritative KVM environment. `smol-local` requires a digest-pinned
  `linux/amd64` image. The currently documented Node image is
  `docker.io/library/node@sha256:f6d02cf1353049cf3658e6ce9ec03c6877a6479495f122062d195e2279d01055`.
- Telemetry must never contain grants, sturdy refs, environment values, argv or
  output contents, host paths, raw backend/SQLite errors, or archive member
  names. Wide spans carry `main = true`. Live validation uses the persistent
  `otel-desktop-viewer` JSON-RPC API (`searchTraces`, `searchSpans`,
  `searchMetricSummaries`, and `getMetric`) because its DuckDB is writer-locked
  while the viewer runs.
- The fake backend creates real detached host process groups. Test harnesses
  must call `FakeBackend.reapAll()` during disposal so managed commands cannot
  outlive a test run.
- OpenCode invokes every export from a plugin entry module as a plugin. Keep
  `packages/opencode-plugin/src/index.ts` default-only; export testable helpers
  from sibling modules.
