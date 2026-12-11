// PostgreSQL integration tests for billing (docs/integration-tests.md).
// Never part of `npm test`: the default vitest.config.mts includes only
// modules/, lib/ and scripts/, and integration/guard.ts refuses to run unless
// the operator names the garvit-dev branch and its endpoint explicitly.
//
//   ARRIVEWHOLE_INTEGRATION=garvit-dev INTEGRATION_EXPECTED_ENDPOINT=<garvit-dev compute endpoint id> \
//     npx vitest run --config vitest.integration.config.mts
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["integration/**/*.int.test.ts"],
    // Runs before any test module is imported, so before lib/db creates a client.
    setupFiles: ["integration/guard.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
