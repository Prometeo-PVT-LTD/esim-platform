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

/** A new invite: its id, the token for the setup link (shown once) and when it ends. */
export interface NewInvite {
  readonly inviteId: string;
  readonly token: string;
  readonly expiresAt: Date;
}

/**
 * A new invite for `email`, valid for 24 hours. Only the hash of the token is stored; the
 * token itself is returned once, to be put in the setup link.
 */
export async function createInvite(
  tx: Tx,
  invite: { email: string; roleId: string; invitedById: string | null },
  now: Date,
): Promise<NewInvite> {
  const token = newRandomToken();
  const expiresAt = new Date(now.getTime() + INVITE_HOURS * 3_600_000);
  const row = await tx.platformInvite.create({
    data: {
      email: invite.email,
      roleId: invite.roleId,
      invitedById: invite.invitedById,
      tokenHash: hashToken(token),
      createdAt: now,
      expiresAt,
    },
    select: { id: true },
  });
  return { inviteId: row.id, token, expiresAt };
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
 * email. Returns their id and the new invite.
 */
export async function inviteStaff(
  tx: Tx,
  staff: NewStaff & { roleId: string; invitedById: string | null },
  now: Date,
): Promise<NewInvite & { userId: string }> {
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
  const invite = await createInvite(
    tx,
    { email: staff.email, roleId: staff.roleId, invitedById: staff.invitedById },
    now,
  );
  return { ...invite, userId: user.id };
}

/**
 * A new link for a staff member who is still invited: ends their open invites, clears an
 * unfinished password and 2FA secret (setup starts again from the password step) and
 * creates a new invite for `email` and `roleId`, which must already be the person's own.
 * Returns the new invite and how many open invites were ended.
 */
export async function renewInvite(
  tx: Tx,
  staff: { userId: string; email: string; roleId: string; invitedById: string | null },
  now: Date,
): Promise<NewInvite & { revokedInvites: number }> {
  const revokedInvites = await revokeOpenInvites(tx, staff.email, now);
  await tx.platformUser.update({
    where: { id: staff.userId },
    data: { passwordHash: null, totpSecretEnc: null, totpLastUsedStep: null, updatedAt: now },
  });
  const invite = await createInvite(
    tx,
    { email: staff.email, roleId: staff.roleId, invitedById: staff.invitedById },
    now,
  );
  return { ...invite, revokedInvites };
}
