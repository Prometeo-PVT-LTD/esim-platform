import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Screen tests say `// @vitest-environment jsdom` at the top; the rest run in Node.
    include: ["test/**/*.test.{ts,tsx}"],
    // The integration test needs a database and runs only with `pnpm test:integration`.
    exclude: ["test/integration/**", "node_modules/**"],
    setupFiles: ["test/setup.ts"],
  },
});
