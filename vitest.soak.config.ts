import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const from = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * The soak suite is deliberately a separate Vitest project. The normal test
 * command stays a quick feedback loop; CI or a scheduled job opts into this
 * config with `npm run test:soak`.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@sandboxd/protocol": from("./packages/protocol/src/index.ts"),
      "@sandboxd/daemon": from("./packages/daemon/src/index.ts"),
      "@sandboxd/client/cli": from("./packages/client/src/cli.ts"),
      "@sandboxd/client": from("./packages/client/src/index.ts"),
    },
  },
  test: {
    include: ["test/soak/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
