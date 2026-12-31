import type { ReactNode } from "react";

type Tone = "error" | "info" | "success" | "warning";

const TONES: Record<Tone, string> = {
  error: "border-danger/40 bg-danger/10 text-fg",
  info: "border-accent/40 bg-accent/10 text-fg",
  success: "border-success/40 bg-success/10 text-fg",
  warning: "border-warning/40 bg-warning/10 text-fg",
};

/** A short message in a coloured box. Errors are announced to screen readers. */
export function Notice({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`whitespace-pre-line rounded-control border px-4 py-3 text-sm ${TONES[tone]}`}
    >
      {children}
    </div>
  );
}
