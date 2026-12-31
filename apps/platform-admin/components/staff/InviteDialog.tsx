"use client";

import { type FormEvent, useState } from "react";
import { api } from "../../lib/api";
import { roleLabel } from "../../lib/session";
import { useAction } from "../../lib/use-action";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Notice } from "../ui/Notice";
import { TextField } from "../ui/TextField";
import { LinkAndDone } from "./OneTimeLink";
import type { LinkAnswer } from "./staff";
import { RoleSelect } from "./RoleSelect";

interface Props {
  /** Called when the dialog closes; `invited` is true if someone was invited. */
  readonly onClose: (invited: boolean) => void;
}

/** Invite a staff member: their details and role, then their setup link, once. */
export function InviteDialog({ onClose }: Props) {
  const { busy, error, run } = useAction();
  const [username, setUsername] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>("support");
  const [answer, setAnswer] = useState<LinkAnswer | null>(null);

  function invite(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      // Needs a fresh 2FA code: the prompt opens by itself if so.
      setAnswer(
        await api<LinkAnswer>("/staff/invites", {
          method: "POST",
          body: { username: username.trim(), name: name.trim(), email: email.trim(), role },
        }),
      );
    });
  }

  if (answer) {
    return (
      // Escape and clicks outside do nothing here, so the link isn't lost by accident.
      <Dialog title={`${name.trim()} was invited`} onClose={() => {}}>
        <LinkAndDone answer={answer} onDone={() => onClose(true)} />
      </Dialog>
    );
  }

  return (
    <Dialog
      title="Invite a staff member"
      description="They get a setup link to choose a password and set up their authenticator app."
      onClose={() => !busy && onClose(false)}
    >
      <form onSubmit={invite} className="flex flex-col gap-4">
        {error && <Notice tone="error">{error}</Notice>}
        <TextField
          label="Full name"
          required
          maxLength={200}
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <TextField
          label="Username"
          hint="3 to 50 characters: letters, digits, dot, underscore or hyphen."
          required
          maxLength={50}
          autoComplete="off"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
        />
        <TextField
          label="Email"
          type="email"
          required
          maxLength={254}
          autoComplete="off"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <RoleSelect value={role} onChange={setRole} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={() => onClose(false)}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Invite as {roleLabel(role)}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
