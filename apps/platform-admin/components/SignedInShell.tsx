"use client";

import type { ReactNode } from "react";
import { useSession } from "../lib/session";
import { TopBar } from "./TopBar";
import { Notice } from "./ui/Notice";

/** Waits for /auth/me, then shows the top bar and the page. */
export function SignedInShell({ children }: { children: ReactNode }) {
  const { state } = useSession();

  if (state.status === "loading") {
    return (
      <p role="status" className="p-8 text-center text-sm text-muted">
        Loading…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <div className="mx-auto max-w-md p-8">
        <Notice tone="error">{state.message}</Notice>
      </div>
    );
  }
  return (
    <div className="min-h-screen pb-12">
      <TopBar />
      <main className="mx-auto mt-8 w-full max-w-5xl px-4 sm:px-6">{children}</main>
    </div>
  );
}
