import { afterEach } from "vitest";

// Screen tests: remove what each test rendered (only where a DOM exists).
afterEach(async () => {
  if (typeof document === "undefined") return;
  const { cleanup } = await import("@testing-library/react");
  cleanup();
});
