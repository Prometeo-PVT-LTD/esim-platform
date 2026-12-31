import { defineConfig } from "vitest/config";

// Needs a database: run by `pnpm test:integration` only, never by `pnpm test`.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.int.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
