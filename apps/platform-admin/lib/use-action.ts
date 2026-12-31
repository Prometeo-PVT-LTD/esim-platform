"use client";

import { useState } from "react";
import { ApiError, isMfaCancelled, MESSAGES } from "./api";

/**
 * Runs one action at a time for a card: busy while it runs, the API's message if it fails,
 * nothing at all if the person cancelled the 2FA prompt.
 */
/**
 * The text to show for a failed action: the API's message as it is, plus, for a form the API
 * turned down (422), one line per field it named ("Username: must be at least 3 characters").
 */
export function describeFailure(failure: unknown): string {
  if (!(failure instanceof Error)) return MESSAGES.unexpected;
  const problems = failure instanceof ApiError ? problemsOf(failure.details) : [];
  return [failure.message, ...problems].join("\n");
}

function problemsOf(details: unknown): string[] {
  const list = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(list)) return [];
  return list.flatMap((problem: unknown) => {
    const { path, message } = (problem ?? {}) as { path?: unknown; message?: unknown };
    if (typeof message !== "string") return [];
    const field = typeof path === "string" && path ? path : "";
    return [field ? `${field.charAt(0).toUpperCase()}${field.slice(1)}: ${message}` : message];
  });
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(work: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (failure) {
      if (!isMfaCancelled(failure)) {
        setError(describeFailure(failure));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, setError, run };
}
