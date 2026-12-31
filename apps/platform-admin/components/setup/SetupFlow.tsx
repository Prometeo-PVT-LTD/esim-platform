"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, ApiError, MESSAGES } from "../../lib/api";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { SetPassword } from "./SetPassword";
import { TotpEnrollment } from "./TotpEnrollment";

/** GET /auth/setup/{token}. */
interface SetupInfo {
  readonly username: string;
  readonly name: string;
  readonly step: "password" | "code";
}

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "invalid" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "password"; readonly info: SetupInfo }
  /** otpauthUri is null when the page was reopened after the password: the QR is gone. */
  | { readonly kind: "code"; readonly info: SetupInfo; readonly otpauthUri: string | null }
  | { readonly kind: "done" };

export const SETUP_MESSAGES = {
  qrGone:
    "Your password is set, but 2FA wasn't finished. If the app already shows this account, enter its code. Otherwise ask an owner for a new setup link.",
  noToken:
    "Open the setup link from your invite again. For safety, it isn't kept in the address bar.",
} as const;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : MESSAGES.unexpected;
}

/**
 * The setup link: set a password, add the 2FA app (QR code and key), confirm a first code.
 * The token is used only from memory: the address bar shows /setup once the page loads.
 */
export function SetupFlow({ token }: { token: string | null }) {
  const [state, setState] = useState<State>(
    token ? { kind: "loading" } : { kind: "failed", message: SETUP_MESSAGES.noToken },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    // Take the token out of the address bar and the browser history.
    if (window.location.pathname !== "/setup") window.history.replaceState(null, "", "/setup");
    let current = true;
    api<SetupInfo>(`/auth/setup/${encodeURIComponent(token)}`, { session: false }).then(
      (info) => {
        if (!current) return;
        setState(
          info.step === "password"
            ? { kind: "password", info }
            : { kind: "code", info, otpauthUri: null },
        );
      },
      (failure: unknown) => {
        if (!current) return;
        setState(
          failure instanceof ApiError && failure.status === 404
            ? { kind: "invalid" }
            : { kind: "failed", message: messageOf(failure) },
        );
      },
    );
    return () => {
      current = false;
    };
  }, [token]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      // The link stopped working meanwhile (expired, renewed or used).
      if (failure instanceof ApiError && failure.status === 404) setState({ kind: "invalid" });
      else setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  function setPassword(info: SetupInfo, password: string) {
    void run(async () => {
      try {
        const { otpauthUri } = await api<{ otpauthUri: string }>(
          `/auth/setup/${encodeURIComponent(token ?? "")}/password`,
          { method: "POST", body: { password }, session: false },
        );
        setState({ kind: "code", info, otpauthUri });
      } catch (failure) {
        // Already set (another tab, or a reload): carry on with the code.
        if (failure instanceof ApiError && failure.status === 409) {
          setState({ kind: "code", info, otpauthUri: null });
          return;
        }
        throw failure;
      }
    });
  }

  function confirm(code: string) {
    void run(async () => {
      await api(`/auth/setup/${encodeURIComponent(token ?? "")}/totp`, {
        method: "POST",
        body: { code },
        session: false,
      });
      setState({ kind: "done" });
    });
  }

  return (
    <GlassCard className="flex flex-col gap-5">
      {state.kind === "loading" && (
        <p role="status" className="text-sm text-muted">
          Checking your setup link…
        </p>
      )}

      {state.kind === "invalid" && (
        <>
          <h1 className="text-xl font-semibold">This setup link doesn&apos;t work</h1>
          <p className="text-sm text-muted">
            It may have expired (links work for 24 hours), been replaced by a newer one, or already
            been used. Ask an owner to send you a new link.
          </p>
        </>
      )}

      {state.kind === "failed" && (
        <>
          <h1 className="text-xl font-semibold">Set up your account</h1>
          <Notice tone="error">{state.message}</Notice>
        </>
      )}

      {(state.kind === "password" || state.kind === "code") && (
        <div>
          <h1 className="text-xl font-semibold">Welcome, {state.info.name}</h1>
          <p className="mt-1 text-sm text-muted">
            Your username is <span className="font-mono text-fg">{state.info.username}</span>.{" "}
            {state.kind === "password"
              ? "Step 1 of 2: choose a password."
              : "Step 2 of 2: add two-factor authentication."}
          </p>
        </div>
      )}

      {error && <Notice tone="error">{error}</Notice>}

      {state.kind === "password" && (
        <SetPassword
          username={state.info.username}
          busy={busy}
          onSubmit={(password) => setPassword(state.info, password)}
        />
      )}

      {state.kind === "code" && (
        <>
          {state.otpauthUri === null && <Notice tone="warning">{SETUP_MESSAGES.qrGone}</Notice>}
          <TotpEnrollment
            otpauthUri={state.otpauthUri}
            busy={busy}
            onConfirm={confirm}
            submitLabel="Finish setup"
          />
        </>
      )}

      {state.kind === "done" && (
        <>
          <h1 className="text-xl font-semibold">You&apos;re all set</h1>
          <p className="text-sm text-muted">
            Your account is ready. Sign in with your username, password and a code from the app.
          </p>
          <Link
            href="/sign-in"
            className="inline-flex justify-center rounded-control bg-accent px-4 py-2 text-sm font-medium text-accent-fg hover:brightness-110"
          >
            Go to sign-in
          </Link>
        </>
      )}
    </GlassCard>
  );
}
