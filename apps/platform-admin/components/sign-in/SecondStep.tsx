"use client";

import { type FormEvent, useState } from "react";
import { Button } from "../ui/Button";
import { CodeField } from "../ui/CodeField";

interface Props {
  readonly busy: boolean;
  /** Offer "Use a passkey" (only when the person has one and the browser supports it). */
  readonly passkey: boolean;
  readonly onCode: (code: string) => void;
  readonly onPasskey: () => void;
  readonly onStartOver: () => void;
}

/** Step 2: a code from the authenticator app, or a passkey. */
export function SecondStep({ busy, passkey, onCode, onPasskey, onStartOver }: Props) {
  const [code, setCode] = useState("");

  function submit(event: FormEvent) {
    event.preventDefault();
    onCode(code);
    setCode("");
  }

  return (
    <div className="flex flex-col gap-4">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <CodeField value={code} onChange={setCode} autoFocus required />
        <Button type="submit" busy={busy} disabled={code.length !== 6}>
          Sign in
        </Button>
      </form>
      {passkey && (
        <>
          <div className="flex items-center gap-3 text-xs text-muted" aria-hidden="true">
            <span className="h-px flex-1 bg-line" />
            or
            <span className="h-px flex-1 bg-line" />
          </div>
          <Button variant="secondary" disabled={busy} onClick={onPasskey}>
            Use a passkey
          </Button>
        </>
      )}
      <Button variant="ghost" disabled={busy} onClick={onStartOver}>
        Start over
      </Button>
    </div>
  );
}
