"use client";

import { useState } from "react";
import { dateTime } from "../../lib/format";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import type { LinkAnswer } from "./staff";

export const LINK_TEXT = {
  once: "You won't see this link again. Copy it now and send it to them.",
  copied: "Copied.",
  copyFailed: "Couldn't copy. Select the link and copy it yourself.",
  renewed:
    "This email was already invited, so their details were updated and their old link no longer works.",
} as const;

interface Props {
  readonly link: string;
  readonly expiresAt: string;
  readonly renewed?: boolean;
}

/**
 * A setup link, shown this one time: copy it and send it. It lives only in the dialog's memory
 * and is gone when the dialog closes.
 */
export function OneTimeLink({ link, expiresAt, renewed = false }: Props) {
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {renewed && <Notice tone="info">{LINK_TEXT.renewed}</Notice>}
      <Notice tone="warning">{LINK_TEXT.once}</Notice>
      <div className="flex gap-2">
        <input
          readOnly
          aria-label="Setup link"
          value={link}
          onFocus={(event) => event.currentTarget.select()}
          className="min-w-0 flex-1 rounded-control border border-line bg-surface-strong px-3 py-2 font-mono text-xs text-fg"
        />
        <Button variant="secondary" onClick={() => void copyLink()}>
          Copy
        </Button>
      </div>
      {copy && (
        <p role="status" className="text-xs text-muted">
          {copy === "copied" ? LINK_TEXT.copied : LINK_TEXT.copyFailed}
        </p>
      )}
      <p className="text-xs text-muted">
        It works once, until {dateTime(expiresAt)}. They set a password and their authenticator app
        with it.
      </p>
    </div>
  );
}

/** The dialog body around a link: the link, then one button to close it. */
export function LinkAndDone({ answer, onDone }: { answer: LinkAnswer; onDone: () => void }) {
  return (
    <div className="flex flex-col gap-4">
      <OneTimeLink link={answer.link} expiresAt={answer.expiresAt} renewed={answer.renewed} />
      <div className="flex justify-end">
        <Button onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}
