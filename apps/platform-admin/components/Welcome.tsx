"use client";

import Link from "next/link";
import { can, useMe } from "../lib/session";
import { GlassCard } from "./ui/GlassCard";

/** The home page for part 1: who you are and where to go. Tenant screens come later. */
export function Welcome() {
  const me = useMe();
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">Welcome, {me.name}</h1>
      <div className="grid gap-4 sm:grid-cols-2">
        {can(me, "platform_user.view") && (
          <Link href="/staff" className="block">
            <GlassCard className="h-full transition hover:bg-surface-strong">
              <h2 className="font-medium">Staff</h2>
              <p className="mt-1 text-sm text-muted">Invite people and manage their access.</p>
            </GlassCard>
          </Link>
        )}
        <Link href="/account" className="block">
          <GlassCard className="h-full transition hover:bg-surface-strong">
            <h2 className="font-medium">Your account</h2>
            <p className="mt-1 text-sm text-muted">Sessions, passkeys, password and 2FA.</p>
          </GlassCard>
        </Link>
      </div>
    </div>
  );
}
