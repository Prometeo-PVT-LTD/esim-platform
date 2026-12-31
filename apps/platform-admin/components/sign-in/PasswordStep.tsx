"use client";

import { type FormEvent, useState } from "react";
import { Button } from "../ui/Button";
import { TextField } from "../ui/TextField";

interface Props {
  readonly busy: boolean;
  readonly onSubmit: (username: string, password: string) => void;
}

/** Step 1: username and password. */
export function PasswordStep({ busy, onSubmit }: Props) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit(username.trim(), password);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <TextField
        label="Username"
        name="username"
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        required
        autoFocus
        value={username}
        onChange={(event) => setUsername(event.target.value)}
      />
      <TextField
        label="Password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      <Button type="submit" busy={busy} disabled={!username.trim() || !password}>
        Continue
      </Button>
    </form>
  );
}
