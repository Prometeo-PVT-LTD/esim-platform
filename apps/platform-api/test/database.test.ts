import { Test } from "@nestjs/testing";
import { describe, expect, it, vi } from "vitest";
import { DatabaseModule } from "../src/core/database/database.module.js";
import { PrismaService } from "../src/core/database/prisma.service.js";
import { SecretStoreModule } from "../src/core/secrets/secret-store.module.js";
import type { SecretStore } from "../src/core/secrets/secret-store.js";

/** A store holding only a made-up database URL. Nothing listens there. */
function fakeStore(): SecretStore & { get: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(async () => "postgresql://made-up:made-up@127.0.0.1:1/made_up"),
    put: vi.fn(),
    rotate: vi.fn(),
    delete: vi.fn(),
  };
}

describe("DatabaseModule", () => {
  it("makes the database client with DATABASE_URL from the SecretStore", async () => {
    const store = fakeStore();
    const module = await Test.createTestingModule({
      imports: [SecretStoreModule.forRoot(store), DatabaseModule],
    }).compile();

    // Prisma's constructor returns a wrapper, so "instanceof" is false; check what Nest uses.
    const prisma = module.get(PrismaService);
    expect(typeof prisma.onModuleDestroy).toBe("function");
    expect(typeof prisma.$queryRaw).toBe("function");
    expect(store.get).toHaveBeenCalledWith("DATABASE_URL");
    await module.close();
  });

  it("starts without connecting: the database is only reached on the first query", async () => {
    // The URL points at a closed port, so connecting at startup would fail here.
    const module = await Test.createTestingModule({
      imports: [SecretStoreModule.forRoot(fakeStore()), DatabaseModule],
    }).compile();
    await module.init();
    await module.close();
  });
});
