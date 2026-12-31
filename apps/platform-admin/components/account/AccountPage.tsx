"use client";

import { can, useMe } from "../../lib/session";
import { PasskeysCard } from "./PasskeysCard";
import { PasswordCard } from "./PasswordCard";
import { SessionsCard } from "./SessionsCard";
import { TwoFactorCard } from "./TwoFactorCard";

/** Your own account: sessions, passkeys, password and 2FA. */
export function AccountPage() {
  const me = useMe();
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Your account</h1>
        <p className="mt-1 text-sm text-muted">
          Signed in as <span className="font-mono text-fg">{me.username}</span>
        </p>
      </div>
      <SessionsCard />
      <PasskeysCard />
      <div className="grid gap-6 lg:grid-cols-2">
        {can(me, "platform_account.password.change") && <PasswordCard username={me.username} />}
        {can(me, "platform_account.2fa.update") && <TwoFactorCard />}
      </div>
    </div>
  );
}
