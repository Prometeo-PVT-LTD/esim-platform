"use client";

import { useState } from "react";
import { api, ApiError } from "../../lib/api";
import { timeOnly } from "../../lib/format";
import { TotpEnrollment } from "../setup/TotpEnrollment";
import { Button } from "../ui/Button";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { useAction } from "../../lib/use-action";

export const TWO_FACTOR_TEXT = {
  done: "Your new authenticator app is in use. Other browsers and devices were signed out. You can delete the old entry from your app.",
  expired: "The new key expired before it was confirmed. Start again.",
} as const;

type Reset = { readonly otpauthUri: string; readonly expiresAt: string };

/** Reset your 2FA app: a new key (QR code and text), then a code from it. */
export function TwoFactorCard() {
  const { busy, error, setError, run } = useAction();
  const [reset, setReset] = useState<Reset | null>(null);
  const [done, setDone] = useState(false);

  function start() {
    setDone(false);
    void run(async () => {
      setReset(await api<Reset>("/auth/2fa/reset", { method: "POST" }));
    });
  }

  function confirm(code: string) {
    void run(async () => {
      try {
        await api("/auth/2fa/reset/confirm", { method: "POST", body: { code } });
        setReset(null);
        setDone(true);
      } catch (failure) {
        // Nothing waiting any more (5 minutes passed): back to the start.
        if (failure instanceof ApiError && failure.code === "no_pending_reset") {
          setReset(null);
          throw new Error(TWO_FACTOR_TEXT.expired, { cause: failure });
        }
        throw failure;
      }
    });
  }

  return (
    <GlassCard className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">Two-factor authentication</h2>
        <p className="text-sm text-muted">
          Lost your phone, or moving to a new app? Set up a new key. Your current app keeps working
          until the new one is confirmed.
        </p>
      </div>
      {done && <Notice tone="success">{TWO_FACTOR_TEXT.done}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {reset ? (
        <>
          <Notice tone="info">
            Add this key to your app and enter a code from it before {timeOnly(reset.expiresAt)}.
          </Notice>
          <TotpEnrollment
            otpauthUri={reset.otpauthUri}
            busy={busy}
            onConfirm={confirm}
            submitLabel="Use the new app"
          />
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setReset(null);
              setError(null);
            }}
          >
            Cancel
          </Button>
        </>
      ) : (
        <div>
          <Button variant="secondary" busy={busy} onClick={start}>
            Set up a new authenticator app
          </Button>
        </div>
      )}
    </GlassCard>
  );
}
