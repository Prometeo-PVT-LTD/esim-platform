import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorCode } from "../src/core/error-code.js";
import { QueueConnection } from "../src/core/queue/queue-connection.js";

/** Nothing listens on this port. */
const NO_DATABASE = "postgresql://made-up:made-up-password@127.0.0.1:1/made_up";

afterEach(() => vi.restoreAllMocks());

describe("QueueConnection", () => {
  it("lets the API start and stop without a database", async () => {
    const connection = new QueueConnection(NO_DATABASE, "sender");
    await connection.onApplicationBootstrap();
    await connection.onModuleDestroy();
  });

  it("fails with a code only, never the database's own text", async () => {
    const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const connection = new QueueConnection(NO_DATABASE, "sender");
    await expect(connection.ready()).rejects.toThrow(
      /^The job queue could not be reached: ECONNREFUSED$/,
    );
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/made-up|127\.0\.0\.1/);
    await connection.onModuleDestroy();
  });
});

describe("errorCode", () => {
  it("gives a code or a class name, never the message", () => {
    class StrangeError extends Error {}
    expect(errorCode(Object.assign(new Error("secret"), { code: "P2010" }))).toBe("P2010");
    expect(errorCode(Object.assign(new Error("x"), { code: "a secret value" }))).toBe("Error");
    expect(errorCode(new StrangeError("secret"))).toBe("StrangeError");
    expect(errorCode("secret")).toBe("unknown");
  });
});
