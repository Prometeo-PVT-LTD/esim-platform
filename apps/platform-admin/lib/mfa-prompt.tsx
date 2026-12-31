"use client";

import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/Button";
import { CodeField } from "../components/ui/CodeField";
import { Dialog } from "../components/ui/Dialog";
import { Notice } from "../components/ui/Notice";
import { api, MESSAGES, registerMfaPrompt } from "./api";
import { answerWithPasskey, passkeysSupported } from "./passkeys";

/**
 * The extra 2FA prompt. Actions marked MFA answer 403 mfa_required until a code (or a
 * passkey) is confirmed in this session; the fetch helper then opens this dialog and, once
 * confirmed, repeats the action once. The confirmation covers MFA actions for 5 minutes.
 */
export function MfaPromptProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pending = useRef<((confirmed: boolean) => void) | null>(null);

  useEffect(() => {
    const unregister = registerMfaPrompt(
      () =>
        new Promise<boolean>((resolve) => {
          pending.current = resolve;
          setOpen(true);
        }),
    );
    return () => {
      unregister();
      pending.current?.(false);
      pending.current = null;
    };
  }, []);

  function finish(confirmed: boolean) {
    setOpen(false);
    pending.current?.(confirmed);
    pending.current = null;
  }

  return (
    <>
      {children}
      {open && <MfaDialog onConfirmed={() => finish(true)} onCancel={() => finish(false)} />}
    </>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : MESSAGES.unexpected;
}

interface DialogProps {
  readonly onConfirmed: () => void;
  readonly onCancel: () => void;
}

function MfaDialog({ onConfirmed, onCancel }: DialogProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [passkey, setPasskey] = useState(false);

  // Offer a passkey only if the person has one and this browser can use it.
  useEffect(() => {
    if (!passkeysSupported()) return;
    let current = true;
    api<{ passkeys: unknown[] }>("/auth/passkeys").then(
      ({ passkeys }) => {
        if (current) setPasskey(passkeys.length > 0);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, []);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      onConfirmed();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = code;
    setCode("");
    void run(() => api("/auth/mfa", { method: "POST", body: { code: value } }));
  }

  function choosePasskey() {
    void run(async () => {
      const options = await api<PublicKeyCredentialRequestOptionsJSON>(
        "/auth/mfa/passkey/options",
        { method: "POST" },
      );
      const response = await answerWithPasskey(options);
      await api("/auth/mfa/passkey", { method: "POST", body: { response } });
    });
  }

  return (
    <Dialog
      title="Confirm it's you"
      description={
        passkey
          ? "This action needs a fresh code from your authenticator app, or your passkey."
          : "This action needs a fresh code from your authenticator app."
      }
      onClose={() => {
        if (!busy) onCancel();
      }}
    >
      <div className="flex flex-col gap-4">
        {error && <Notice tone="error">{error}</Notice>}
        <form onSubmit={submit} className="flex flex-col gap-4">
          <CodeField value={code} onChange={setCode} autoFocus required />
          <Button type="submit" busy={busy} disabled={code.length !== 6}>
            Confirm
          </Button>
        </form>
        {passkey && (
          <Button variant="secondary" disabled={busy} onClick={choosePasskey}>
            Use a passkey
          </Button>
        )}
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}
