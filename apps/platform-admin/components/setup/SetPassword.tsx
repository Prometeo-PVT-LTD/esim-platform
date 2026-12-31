"use client";

import { type FormEvent, useState } from "react";
import { PASSWORD_RULE, passwordLength } from "../../lib/password";
import { Button } from "../ui/Button";
import { TextField } from "../ui/TextField";

export const PASSWORD_MESSAGES = {
  tooShort: `Use at least ${PASSWORD_RULE.min} characters.`,
  tooLong: `Use at most ${PASSWORD_RULE.max} characters.`,
  mismatch: "The two passwords don't match.",
} as const;

/** The first problem with a new password, checked here before the API checks it again. */
export function passwordProblem(password: string, repeat: string): string | null {
  const length = passwordLength(password);
  if (length < PASSWORD_RULE.min) return PASSWORD_MESSAGES.tooShort;
  if (length > PASSWORD_RULE.max) return PASSWORD_MESSAGES.tooLong;
  if (password !== repeat) return PASSWORD_MESSAGES.mismatch;
  return null;
}

interface Props {
  readonly username: string;
  readonly busy: boolean;
  readonly onSubmit: (password: string) => void;
  readonly submitLabel?: string;
}

/** A new password, typed twice. */
export function SetPassword({ username, busy, onSubmit, submitLabel = "Continue" }: Props) {
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    const found = passwordProblem(password, repeat);
    setProblem(found);
    if (!found) onSubmit(password);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      {/* Lets password managers save the new password under the right username. */}
      <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
      <TextField
        label="New password"
        type="password"
        autoComplete="new-password"
        hint={`${PASSWORD_RULE.min} to ${PASSWORD_RULE.max} characters. A long phrase is easiest to remember.`}
        autoFocus
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      <TextField
        label="Repeat the password"
        type="password"
        autoComplete="new-password"
        value={repeat}
        onChange={(event) => setRepeat(event.target.value)}
      />
      {problem && (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      )}
      <Button type="submit" busy={busy} disabled={!password || !repeat}>
        {submitLabel}
      </Button>
    </form>
  );
}
