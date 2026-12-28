import { Global, Module } from "@nestjs/common";
import { SECRET_STORE, type SecretStore } from "../secrets/secret-store.js";
import { PrismaService } from "./prisma.service.js";

/**
 * Provides PrismaService to every module. Imported by both the API and the worker.
 * The database URL is read from the SecretStore, which is asynchronous, so the client is
 * made by a factory.
 */
@Global()
@Module({
  providers: [
    {
      provide: PrismaService,
      inject: [SECRET_STORE],
      useFactory: async (secrets: SecretStore) =>
        new PrismaService(await secrets.get("DATABASE_URL")),
    },
  ],
  exports: [PrismaService],
})
export class DatabaseModule {}
