"use client";

import { type FormEvent, useState } from "react";
import { groupKey, keyOf } from "../../lib/otpauth";
import { Button } from "../ui/Button";
import { CodeField } from "../ui/CodeField";
import { QrCode } from "../ui/QrCode";

interface Props {
  /** The new secret as an otpauth:// address; null when it can no longer be shown. */
  readonly otpauthUri: string | null;
  readonly busy: boolean;
  readonly onConfirm: (code: string) => void;
  readonly submitLabel?: string;
}

/**
 * Adds a new 2FA secret to an authenticator app: a QR code (made here, in the browser) and
 * the same key as text, then a first code to prove it works. Used by setup and 2FA reset.
 */
export function TotpEnrollment({ otpauthUri, busy, onConfirm, submitLabel = "Confirm" }: Props) {
  const [code, setCode] = useState("");
  const key = otpauthUri ? keyOf(otpauthUri) : null;

  function submit(event: FormEvent) {
    event.preventDefault();
    onConfirm(code);
    setCode("");
  }

  return (
    <div className="flex flex-col gap-5">
      {otpauthUri && (
        <div className="flex flex-col items-center gap-3">
          <QrCode value={otpauthUri} label="QR code for your authenticator app" />
          <p className="text-center text-sm text-muted">
            Scan this with your authenticator app (for example Google Authenticator, 1Password or
            Authy).
          </p>
          {key && (
            <div className="w-full text-center">
              <p className="text-xs text-muted">Can&apos;t scan? Enter this key instead:</p>
              <p className="mt-1 select-all break-all font-mono text-sm tracking-wider">
                {groupKey(key)}
              </p>
            </div>
          )}
        </div>
      )}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <CodeField value={code} onChange={setCode} label="Code from the app" autoFocus required />
        <Button type="submit" busy={busy} disabled={code.length !== 6}>
          {submitLabel}
        </Button>
      </form>
    </div>
  );
}
