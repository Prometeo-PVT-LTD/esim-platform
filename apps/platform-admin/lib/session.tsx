"use client";

import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import { api, ApiError } from "./api";

/** GET /auth/me. */
export interface Me {
  readonly id: string;
  readonly name: string;
  readonly username: string;
  readonly role: string;
  /** requiresMfa: the action needs a fresh 2FA code (or passkey) first. */
  readonly permissions: readonly { code: string; requiresMfa: boolean }[];
  readonly mfaVerifiedUntil: string | null;
}

type State =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly me: Me }
  | { readonly status: "error"; readonly message: string };

interface SessionValue {
  readonly state: State;
  /** Loads /auth/me again (after a change to your own account). */
  readonly reload: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

/** The new state after GET /auth/me, or null to keep the current one. */
async function loadMe(): Promise<State | null> {
  try {
    return { status: "ready", me: await api<Me>("/auth/me") };
  } catch (error) {
    // A 401 has already sent the browser to sign-in; keep showing "loading" meanwhile.
    if (error instanceof ApiError && error.status === 401) return null;
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Loads the signed-in staff member once for every signed-in page. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: "loading" });

  const reload = useCallback(async () => {
    const next = await loadMe();
    if (next) setState(next);
  }, []);

  useEffect(() => {
    let current = true;
    void loadMe().then((next) => {
      if (current && next) setState(next);
    });
    return () => {
      current = false;
    };
  }, []);

  return <SessionContext value={{ state, reload }}>{children}</SessionContext>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession is used outside SessionProvider");
  return value;
}

/** The signed-in staff member. Only for components shown once the session is ready. */
export function useMe(): Me {
  const { state } = useSession();
  if (state.status !== "ready") throw new Error("useMe is used before the session is ready");
  return state.me;
}

/** True if the role holds the permission. The API still checks every action itself. */
export function can(me: Me, code: string): boolean {
  return me.permissions.some((permission) => permission.code === code);
}

/** Roles as people read them. */
export const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  operator: "Operator",
  support: "Support",
  billing: "Billing",
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}
