import type { Prisma } from "../../generated/prisma/client.js";
import { hashToken, newRandomToken } from "./random-token.js";
import type { NewStaff } from "./staff-rules.js";

/** How long a setup link works. */
export const INVITE_HOURS = 24;

type Tx = Prisma.TransactionClient;

/** The address the new staff member opens to set their password and 2FA. */
export function setupLink(adminAppOrigin: string, token: string): string {
  return `${adminAppOrigin}/setup/${token}`;
}

/**
 * A new invite for `email`, valid for 24 hours. Only the hash of the token is stored; the
 * token itself is returned once, to be put in the setup link.
 */
export async function createInvite(
  tx: Tx,
  invite: { email: string; roleId: string; invitedById: string | null },
  now: Date,
): Promise<string> {
  const token = newRandomToken();
  await tx.platformInvite.create({
    data: {
      email: invite.email,
      roleId: invite.roleId,
      invitedById: invite.invitedById,
      tokenHash: hashToken(token),
      createdAt: now,
      expiresAt: new Date(now.getTime() + INVITE_HOURS * 3_600_000),
    },
  });
  return token;
}

/** Ends every open (not accepted, not revoked) invite of `email`. */
export async function revokeOpenInvites(tx: Tx, email: string, now: Date): Promise<number> {
  const { count } = await tx.platformInvite.updateMany({
    where: { email, acceptedAt: null, revokedAt: null },
    data: { revokedAt: now },
  });
  return count;
}

/**
 * Creates the staff member as invited (no password, no 2FA yet) with an invite for their
 * email. Returns their id and the setup token.
 */
export async function inviteStaff(
  tx: Tx,
  staff: NewStaff & { roleId: string; invitedById: string | null },
  now: Date,
): Promise<{ userId: string; token: string }> {
  const user = await tx.platformUser.create({
    data: {
      email: staff.email,
      username: staff.username,
      name: staff.name,
      roleId: staff.roleId,
      status: "invited",
      createdAt: now,
      updatedAt: now,
    },
  });
  const token = await createInvite(
    tx,
    { email: staff.email, roleId: staff.roleId, invitedById: staff.invitedById },
    now,
  );
  return { userId: user.id, token };
}
