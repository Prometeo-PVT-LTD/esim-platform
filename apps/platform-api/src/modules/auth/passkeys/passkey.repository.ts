import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../core/database/prisma.service.js";
import type { Prisma } from "../../../generated/prisma/client.js";

/** Most passkeys one person may have. */
export const MAX_PASSKEYS = 10;

/** A passkey as its owner sees it. Never the public key. */
export interface PasskeyView {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  /** When its sign-in counter last didn't move forward (it may have been copied); null if never. */
  readonly flaggedAt: string | null;
}

export interface NewPasskey {
  readonly userId: string;
  readonly credentialId: string;
  readonly publicKey: Uint8Array;
  readonly signCount: number;
  readonly name: string;
}

const VIEW_SELECT = {
  id: true,
  name: true,
  createdAt: true,
  lastUsedAt: true,
  counterMismatchAt: true,
} as const;

function viewOf(
  row: Prisma.PlatformPasskeyGetPayload<{ select: typeof VIEW_SELECT }>,
): PasskeyView {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    flaggedAt: row.counterMismatchAt?.toISOString() ?? null,
  };
}

/** The platform_passkey table. */
@Injectable()
export class PasskeyRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** A person's passkeys, oldest first. */
  async listOwn(userId: string): Promise<PasskeyView[]> {
    const rows = await this.prisma.platformPasskey.findMany({
      where: { platformUserId: userId },
      select: VIEW_SELECT,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(viewOf);
  }

  /** The credential ids of a person's passkeys, so the browser won't register one twice. */
  async credentialIdsOf(userId: string): Promise<string[]> {
    const rows = await this.prisma.platformPasskey.findMany({
      where: { platformUserId: userId },
      select: { credentialId: true },
    });
    return rows.map((row) => row.credentialId);
  }

  async countOwn(tx: Prisma.TransactionClient | PrismaService, userId: string): Promise<number> {
    return tx.platformPasskey.count({ where: { platformUserId: userId } });
  }

  async create(tx: Prisma.TransactionClient, passkey: NewPasskey, now: Date) {
    return tx.platformPasskey.create({
      data: {
        platformUserId: passkey.userId,
        credentialId: passkey.credentialId,
        publicKey: Buffer.from(passkey.publicKey),
        signCount: BigInt(passkey.signCount),
        name: passkey.name,
        createdAt: now,
      },
      select: { id: true, credentialId: true, name: true },
    });
  }

  /** Deletes one of the person's own passkeys. Null when it isn't theirs or doesn't exist. */
  async deleteOwn(
    tx: Prisma.TransactionClient,
    userId: string,
    id: string,
  ): Promise<{ credentialId: string; name: string } | null> {
    const row = await tx.platformPasskey.findFirst({
      where: { id, platformUserId: userId },
      select: { id: true, credentialId: true, name: true },
    });
    if (!row) return null;
    await tx.platformPasskey.delete({ where: { id: row.id } });
    return { credentialId: row.credentialId, name: row.name };
  }

  /** One of the person's own passkeys by its credential id, with what a sign-in check needs. */
  async findOwnByCredentialId(userId: string, credentialId: string) {
    return this.prisma.platformPasskey.findFirst({
      where: { platformUserId: userId, credentialId },
      select: { id: true, credentialId: true, name: true, publicKey: true, signCount: true },
    });
  }

  /**
   * Records a successful use: last_used_at, and the counter if it moved forward (a device
   * that always reports 0 keeps the saved value). Only if the counter is still the one the
   * check was made against, so two uses at the same moment can't both pass.
   */
  async markUsed(
    tx: Prisma.TransactionClient,
    passkey: { id: string; storedCount: bigint; newCount: number },
    now: Date,
  ): Promise<boolean> {
    const next = BigInt(passkey.newCount);
    const { count } = await tx.platformPasskey.updateMany({
      where: { id: passkey.id, signCount: passkey.storedCount },
      data: {
        lastUsedAt: now,
        signCount: next > passkey.storedCount ? next : passkey.storedCount,
      },
    });
    return count === 1;
  }

  /** Flags a passkey whose counter didn't move forward. It stays registered. */
  async flagCounterMismatch(id: string, now: Date): Promise<void> {
    await this.prisma.platformPasskey.update({ where: { id }, data: { counterMismatchAt: now } });
  }
}
