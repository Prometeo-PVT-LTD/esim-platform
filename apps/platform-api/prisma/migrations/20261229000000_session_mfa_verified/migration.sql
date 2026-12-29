-- P0-A04: extra 2FA prompt for the actions marked MFA.
-- When the session last confirmed a 2FA code with POST /auth/mfa. Those actions are allowed
-- for 5 minutes after it. Empty until the first confirmation.
ALTER TABLE "platform_session" ADD COLUMN "mfa_verified_at" TIMESTAMPTZ(6);
