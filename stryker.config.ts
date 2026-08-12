/**
 * An intentionally opt-in mutation suite for the security-sensitive core.
 * Keep this separate from `npm test`: a full mutation run is expected to take
 * minutes, while ordinary unit and contract tests should remain fast.
 */
if (process.env["SANDBOXD_MUTATION_COPY"] !== "1") {
  throw new Error(
    "Stryker must be launched with npm run test:mutation so it runs in a disposable copy",
  );
}

export default {
  testRunner: "vitest",
  vitest: {
    configFile: "vitest.config.ts",
    related: true,
  },
  testFiles: [
    "packages/daemon/test/permissions.test.ts",
    "packages/daemon/test/service.test.ts",
    "packages/daemon/test/targets.test.ts",
    "test/contract/authority.contract.test.ts",
    "test/contract/lifecycle.contract.test.ts",
  ],
  mutate: [
    "packages/daemon/src/operations/envelope.ts",
    "packages/daemon/src/refs/permissions.ts",
    "packages/daemon/src/sandboxes/service.ts",
    "packages/daemon/src/sandboxes/state-machine.ts",
  ],
  // The repository is on TypeScript 7, whose removed compiler helper APIs are
  // not yet understood by Stryker's optional TypeScript checker. Vitest's
  // transformer still handles the TypeScript sources for mutation runs.
  coverageAnalysis: "perTest",
  // In-place mode avoids Stryker's tsconfig rewriting step, which currently
  // calls a compiler API removed by TypeScript 7. The mutation wrapper runs
  // this config only inside a disposable copy; never invoke Stryker directly.
  inPlace: true,
  concurrency: 2,
  reporters: ["clear-text", "html", "json"],
  thresholds: {
    high: 80,
    low: 60,
    break: 60,
  },
};
