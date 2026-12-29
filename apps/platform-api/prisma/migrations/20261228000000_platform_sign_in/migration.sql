-- Staff sign-in (P0-A01). Additive only.

-- The time-step of the last accepted 2FA code. A code whose step is not greater than this
-- is refused, so a code cannot be used twice. Null until the first accepted code.
ALTER TABLE "platform_user" ADD COLUMN "totp_last_used_step" BIGINT;

-- Null = created by the create-owner command, before any staff member exists.
ALTER TABLE "platform_invite" ALTER COLUMN "invited_by" DROP NOT NULL;
