"use client";

import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { api, ApiError, MESSAGES } from "../../lib/api";
import { answerWithPasskey, PasskeyNotUsed, passkeysSupported } from "../../lib/passkeys";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { PasswordStep } from "./PasswordStep";
import { SecondStep } from "./SecondStep";

/** How long the API keeps the step token between the password and the code. */
export const STEP_MINUTES = 5;

export const SIGN_IN_MESSAGES = {
  rateLimited: "Too many attempts from this network. Wait 15 minutes and try again.",
  stepExpired: "That took too long. Enter your username and password again.",
} as const;

type Step =
  | { readonly kind: "password" }
  | {
      readonly kind: "second";
      readonly mfaToken: string;
      /** When the token stops working (5 minutes after it arrived). */
      readonly expiresAt: number;
      readonly passkey: boolean;
    };

type Message = { readonly tone: "error" | "info"; readonly lines: readonly string[] };

/** The API's message as it is; for 429 also when to try again (about the network, not the account). */
function failure(error: unknown): Message {
  if (error instanceof ApiError) {
    return {
      tone: "error",
      lines: error.status === 429 ? [error.message, SIGN_IN_MESSAGES.rateLimited] : [error.message],
    };
  }
  return { tone: "error", lines: [error instanceof Error ? error.message : MESSAGES.unexpected] };
}

/** True if the person has a passkey: the options request answers 409 no_passkey otherwise. */
async function hasPasskey(mfaToken: string): Promise<boolean> {
  if (!passkeysSupported()) return false;
  try {
    await api("/auth/sign-in/passkey/options", {
      method: "POST",
      body: { mfaToken },
      session: false,
    });
    return true;
  } catch {
    // no_passkey, or anything else: the code still works.
    return false;
  }
}

interface Props {
  /** Sent here because the session ended. */
  readonly ended?: boolean;
}

/**
 * Sign-in: username and password, then a 6-digit code or a passkey. Every refusal shows the
 * API's generic message, so nothing tells whether a username exists.
 */
export function SignInFlow({ ended = false }: Props) {
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(
    ended ? { tone: "info", lines: [MESSAGES.sessionEnded] } : null,
  );

  // The step token works for 5 minutes; after that, start again from the password.
  useEffect(() => {
    if (step.kind !== "second") return;
    const timer = setTimeout(
      () => {
        setStep({ kind: "password" });
        setMessage({ tone: "info", lines: [SIGN_IN_MESSAGES.stepExpired] });
      },
      Math.max(0, step.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [step]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await work();
    } catch (error) {
      setMessage(
        error instanceof PasskeyNotUsed
          ? { tone: "error", lines: [error.message] }
          : failure(error),
      );
    } finally {
      setBusy(false);
    }
  }

  const signedIn = () => window.location.assign("/");

  function password(username: string, secret: string) {
    void run(async () => {
      const { mfaToken } = await api<{ mfaToken: string }>("/auth/sign-in", {
        method: "POST",
        body: { username, password: secret },
        session: false,
      });
      const expiresAt = Date.now() + STEP_MINUTES * 60_000;
      setStep({ kind: "second", mfaToken, expiresAt, passkey: await hasPasskey(mfaToken) });
    });
  }

  function code(mfaToken: string, value: string) {
    void run(async () => {
      await api("/auth/sign-in/code", {
        method: "POST",
        body: { mfaToken, code: value },
        session: false,
      });
      signedIn();
    });
  }

  function passkey(mfaToken: string) {
    void run(async () => {
      // New options each time: a challenge works once.
      const options = await api<PublicKeyCredentialRequestOptionsJSON>(
        "/auth/sign-in/passkey/options",
        { method: "POST", body: { mfaToken }, session: false },
      );
      const response = await answerWithPasskey(options);
      await api("/auth/sign-in/passkey", {
        method: "POST",
        body: { mfaToken, response },
        session: false,
      });
      signedIn();
    });
  }

  function startOver() {
    setStep({ kind: "password" });
    setMessage(null);
  }

  return (
    <GlassCard className="flex flex-col gap-5">
      <div>
        <h1 className="text-xl font-semibold">Sign in</h1>
        <p className="mt-1 text-sm text-muted">
          {step.kind === "password"
            ? "Use your staff username and password."
            : step.passkey
              ? "Enter the code from your authenticator app, or use a passkey."
              : "Enter the code from your authenticator app."}
        </p>
      </div>
      {message && (
        <Notice tone={message.tone}>
          {message.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </Notice>
      )}
      {step.kind === "password" ? (
        <PasswordStep busy={busy} onSubmit={password} />
      ) : (
        <SecondStep
          busy={busy}
          passkey={step.passkey}
          onCode={(value) => code(step.mfaToken, value)}
          onPasskey={() => passkey(step.mfaToken)}
          onStartOver={startOver}
        />
      )}
    </GlassCard>
  );
}
