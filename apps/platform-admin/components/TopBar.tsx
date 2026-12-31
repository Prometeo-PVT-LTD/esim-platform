"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { api } from "../lib/api";
import { can, roleLabel, useMe } from "../lib/session";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { ThemeSwitch } from "./ui/ThemeSwitch";

interface NavItem {
  readonly href: string;
  readonly label: string;
  /** Shown only with this permission. */
  readonly permission?: string;
}

const NAV: readonly NavItem[] = [
  { href: "/", label: "Home" },
  { href: "/staff", label: "Staff", permission: "platform_user.view" },
  { href: "/account", label: "Account" },
];

function isActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/** Signed-in top bar: the app name, links, who is signed in, light/dark and sign-out. */
export function TopBar() {
  const me = useMe();
  const pathname = usePathname();
  const [signingOut, setSigningOut] = useState(false);

  async function signOut() {
    setSigningOut(true);
    // Sign-out always answers 204; even if the call fails, leave for the sign-in page.
    await api("/auth/sign-out", { method: "POST", session: false }).catch(() => undefined);
    window.location.assign("/sign-in");
  }

  return (
    <header className="glass sticky top-4 z-10 mx-4 flex items-center gap-4 px-4 py-2.5 sm:mx-6">
      <span className="text-base font-semibold tracking-tight">Admin</span>
      <nav aria-label="Main" className="flex items-center gap-1">
        {NAV.filter((item) => !item.permission || can(me, item.permission)).map((item) => (
          <Link
            key={item.href}
            href={item.href}
            aria-current={isActive(pathname, item.href) ? "page" : undefined}
            className="rounded-control px-3 py-1.5 text-sm text-muted transition hover:bg-surface hover:text-fg aria-[current=page]:bg-surface-strong aria-[current=page]:text-fg"
          >
            {item.label}
          </Link>
        ))}
      </nav>
      <div className="ml-auto flex items-center gap-3">
        <span className="hidden text-sm sm:inline">{me.name}</span>
        <Badge tone="accent">{roleLabel(me.role)}</Badge>
        <ThemeSwitch />
        <Button variant="ghost" busy={signingOut} onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </header>
  );
}
