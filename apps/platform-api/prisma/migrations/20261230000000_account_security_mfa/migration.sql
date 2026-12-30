-- P0-A02: own-account security actions need a fresh 2FA code or passkey.
-- Changing your password, resetting your 2FA and adding or removing a passkey are
-- marked MFA, so a stolen session alone can't take over the account.
UPDATE "platform_permission"
SET "requires_mfa" = true
WHERE "code" IN (
  'platform_account.password.change',
  'platform_account.2fa.update',
  'platform_account.passkey.add',
  'platform_account.passkey.remove'
);

-- When this passkey last sent a sign-in counter that was not greater than the saved one
-- (a sign the passkey may have been copied). Empty unless that ever happened. The passkey
-- stays registered and is shown as flagged, so its owner can remove it.
ALTER TABLE "platform_passkey" ADD COLUMN "counter_mismatch_at" TIMESTAMPTZ(6);
