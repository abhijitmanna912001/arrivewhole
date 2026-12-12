import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Mirrors "paths": { "@/*": ["./*"] } in tsconfig.json.
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // integration/ contributes only its offline unit tests. The PostgreSQL tests
    // there run through vitest.integration.config.mts alone, never from here.
    include: ["modules/**/*.test.ts", "lib/**/*.test.ts", "scripts/**/*.test.ts", "integration/**/*.unit.test.ts"],
  },
});
