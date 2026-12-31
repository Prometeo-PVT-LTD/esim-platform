"use client";

import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { type FormEvent, useState } from "react";
import { api } from "../../lib/api";
import { dateTime } from "../../lib/format";
import { createPasskey, passkeysSupported } from "../../lib/passkeys";
import { can, useMe } from "../../lib/session";
import { useLoad } from "../../lib/use-load";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Dialog } from "../ui/Dialog";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { TextField } from "../ui/TextField";
import { useAction } from "../../lib/use-action";

export interface Passkey {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  /** Set when its sign-in counter went backwards: it may have been copied. */
  readonly flaggedAt: string | null;
}

export const PASSKEY_TEXT = {
  flagged:
    "This passkey's counter went backwards on {date}, which can mean it was copied. If you don't recognise this, remove it.",
  unsupported: "This browser can't create passkeys. Try a recent Chrome, Safari, Edge or Firefox.",
  added: "Passkey added. You can now use it instead of the code.",
} as const;

/** Your passkeys: add one with a name, remove one, see flagged ones. */
export function PasskeysCard() {
  const me = useMe();
  const { state, reload } = useLoad<{ passkeys: Passkey[] }>("/auth/passkeys");
  const { busy, error, setError, run } = useAction();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState<Passkey | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const supported = passkeysSupported();

  function add(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      // Needs a fresh 2FA code: the prompt opens by itself if so.
      const options = await api<PublicKeyCredentialCreationOptionsJSON>("/auth/passkeys/options", {
        method: "POST",
      });
      const response = await createPasskey(options);
      await api("/auth/passkeys", { method: "POST", body: { response, name: name.trim() } });
      setAdding(false);
      setName("");
      setDone(PASSKEY_TEXT.added);
      await reload();
    });
  }

  function remove(passkey: Passkey) {
    void run(async () => {
      await api(`/auth/passkeys/${passkey.id}`, { method: "DELETE" });
      setRemoving(null);
      setDone(`"${passkey.name}" was removed.`);
      await reload();
    });
  }

  function close() {
    setAdding(false);
    setRemoving(null);
    setError(null);
  }

  const canAdd = can(me, "platform_account.passkey.add");
  const canRemove = can(me, "platform_account.passkey.remove");

  return (
    <GlassCard className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">Passkeys</h2>
          <p className="text-sm text-muted">
            Use Touch ID, Windows Hello or a security key instead of the 6-digit code. Your
            authenticator app always stays as the backup.
          </p>
        </div>
        {canAdd && supported && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setDone(null);
              setAdding(true);
            }}
          >
            Add a passkey
          </Button>
        )}
      </div>
      {canAdd && !supported && <Notice tone="info">{PASSKEY_TEXT.unsupported}</Notice>}
      {done && <Notice tone="success">{done}</Notice>}
      {error && !adding && !removing && <Notice tone="error">{error}</Notice>}
      {state.status === "loading" && <p className="text-sm text-muted">Loading…</p>}
      {state.status === "error" && <Notice tone="error">{state.message}</Notice>}
      {state.status === "ready" && state.data.passkeys.length === 0 && (
        <p className="text-sm text-muted">You have no passkeys yet.</p>
      )}
      {state.status === "ready" && state.data.passkeys.length > 0 && (
        <ul className="divide-y divide-line">
          {state.data.passkeys.map((passkey) => (
            <li key={passkey.id} className="flex items-center justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-medium">
                  {passkey.name}
                  {passkey.flaggedAt && <Badge tone="danger">Flagged</Badge>}
                </p>
                <p className="text-xs text-muted">
                  Added {dateTime(passkey.createdAt)} · last used{" "}
                  {passkey.lastUsedAt ? dateTime(passkey.lastUsedAt) : "never"}
                </p>
                {passkey.flaggedAt && (
                  <p className="mt-1 text-xs text-danger">
                    {PASSKEY_TEXT.flagged.replace("{date}", dateTime(passkey.flaggedAt))}
                  </p>
                )}
              </div>
              {canRemove && (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setDone(null);
                    setRemoving(passkey);
                  }}
                  aria-label={`Remove passkey ${passkey.name}`}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <Dialog
          title="Add a passkey"
          description="Give it a name you'll recognise, such as the device it's on."
          onClose={() => !busy && close()}
        >
          <form onSubmit={add} className="flex flex-col gap-4">
            {error && <Notice tone="error">{error}</Notice>}
            <TextField
              label="Name"
              placeholder="MacBook Touch ID"
              maxLength={100}
              required
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" busy={busy} disabled={!name.trim()}>
                Continue
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {removing && (
        <ConfirmDialog
          title={`Remove "${removing.name}"?`}
          description="It can no longer be used to sign in. You can add it again later."
          confirmLabel="Remove"
          danger
          busy={busy}
          error={error}
          onConfirm={() => remove(removing)}
          onCancel={close}
        />
      )}
    </GlassCard>
  );
}
