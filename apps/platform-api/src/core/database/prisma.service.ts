import { type OnModuleDestroy } from "@nestjs/common";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client.js";

/**
 * The app's database client. DatabaseModule creates it with the connection string from
 * the SecretStore (DATABASE_URL_FILE), never from a plain environment variable. Prisma
 * connects on the first query, so the app starts even while the database is down.
 */
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(connectionString: string) {
    super({ adapter: new PrismaPg({ connectionString }) });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
