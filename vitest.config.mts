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
    include: ["modules/**/*.test.ts", "lib/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});
