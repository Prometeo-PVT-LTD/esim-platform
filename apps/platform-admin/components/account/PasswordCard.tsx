"use client";

import { type FormEvent, useState } from "react";
import { api } from "../../lib/api";
import { PASSWORD_RULE } from "../../lib/password";
import { passwordProblem } from "../setup/SetPassword";
import { Button } from "../ui/Button";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { TextField } from "../ui/TextField";
import { useAction } from "../../lib/use-action";

export const PASSWORD_CHANGED =
  "Your password was changed. Other browsers and devices were signed out.";

/** Change your password (needs the current one, and a fresh 2FA code). */
export function PasswordCard({ username }: { username: string }) {
  const { busy, error, setError, run } = useAction();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [done, setDone] = useState(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    setDone(false);
    const problem = passwordProblem(next, repeat);
    if (problem) {
      setError(problem);
      return;
    }
    void run(async () => {
      await api("/auth/password", {
        method: "POST",
        body: { currentPassword: current, newPassword: next },
      });
      setCurrent("");
      setNext("");
      setRepeat("");
      setDone(true);
    });
  }

  return (
    <GlassCard className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">Password</h2>
        <p className="text-sm text-muted">Changing it signs out your other browsers and devices.</p>
      </div>
      {done && <Notice tone="success">{PASSWORD_CHANGED}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={username}
          readOnly
          hidden
        />
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(event) => setCurrent(event.target.value)}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          hint={`${PASSWORD_RULE.min} to ${PASSWORD_RULE.max} characters.`}
          value={next}
          onChange={(event) => setNext(event.target.value)}
        />
        <TextField
          label="Repeat the new password"
          type="password"
          autoComplete="new-password"
          value={repeat}
          onChange={(event) => setRepeat(event.target.value)}
        />
        <div>
          <Button type="submit" busy={busy} disabled={!current || !next || !repeat}>
            Change password
          </Button>
        </div>
      </form>
    </GlassCard>
  );
}
