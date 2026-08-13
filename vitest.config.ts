import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const from = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * Workspace packages publish `dist/` through their `exports` maps, so the
 * `sandboxd` / `sandboxd-admin` / `sbx` binaries are runnable with plain
 * `node` (Node's TypeScript stripping does not rewrite `.js` specifiers to
 * `.ts`, so pointing `exports` at source would leave the binaries unusable).
 *
 * Tests must never depend on a stale build, so they are aliased straight to
 * the TypeScript sources here. `npm run typecheck` still type-checks against
 * the built declarations via project references, which is what keeps the two
 * views honest with each other.
 */
const sourceAliases = {
  "@sandboxd/protocol": from("./packages/protocol/src/index.ts"),
  "@sandboxd/daemon": from("./packages/daemon/src/index.ts"),
  "@sandboxd/client/cli": from("./packages/client/src/cli.ts"),
  "@sandboxd/client": from("./packages/client/src/index.ts"),
};

export default defineConfig({
  resolve: { alias: sourceAliases },
  test: {
    passWithNoTests: true,
    projects: [
      {
        resolve: { alias: sourceAliases },
        test: {
          name: "protocol",
          include: ["packages/protocol/test/**/*.test.ts"],
        },
      },
      {
        resolve: { alias: sourceAliases },
        test: {
          name: "daemon",
          include: ["packages/daemon/test/**/*.test.ts"],
          // The command tests drive real child processes through a real
          // kernel; their waits are bounded but not instant.
          testTimeout: 30_000,
        },
      },
      {
        resolve: { alias: sourceAliases },
        test: {
          name: "opencode-plugin",
          include: ["packages/opencode-plugin/test/**/*.test.ts"],
        },
      },
      {
        resolve: { alias: sourceAliases },
        test: {
          name: "contract",
          include: ["test/contract/**/*.test.ts"],
          testTimeout: 30_000,
        },
      },
      {
        resolve: { alias: sourceAliases },
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
        },
      },
    ],
  },
});
