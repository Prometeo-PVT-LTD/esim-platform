"use client";

import { useState } from "react";
import { api } from "../../lib/api";
import { dateTime, describeDevice } from "../../lib/format";
import { useLoad } from "../../lib/use-load";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { useAction } from "../../lib/use-action";

export interface OwnSession {
  readonly id: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly current: boolean;
}

/** Your open sessions: end one, or every other one. */
export function SessionsCard() {
  const { state, reload } = useLoad<{ sessions: OwnSession[] }>("/auth/sessions");
  const { busy, error, setError, run } = useAction();
  const [confirmAll, setConfirmAll] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  function end(session: OwnSession) {
    setDone(null);
    void run(async () => {
      await api(`/auth/sessions/${session.id}`, { method: "DELETE" });
      // Ending this session signs this browser out.
      if (session.current) window.location.assign("/sign-in");
      else await reload();
    });
  }

  function endOthers() {
    void run(async () => {
      const { ended } = await api<{ ended: number }>("/auth/sessions?except=current", {
        method: "DELETE",
      });
      setConfirmAll(false);
      setDone(ended === 1 ? "1 other session was ended." : `${ended} other sessions were ended.`);
      await reload();
    });
  }

  const others = state.status === "ready" ? state.data.sessions.filter((s) => !s.current) : [];

  return (
    <GlassCard className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">Sessions</h2>
          <p className="text-sm text-muted">Where you are signed in right now.</p>
        </div>
        {others.length > 0 && (
          <Button variant="secondary" disabled={busy} onClick={() => setConfirmAll(true)}>
            End all other sessions
          </Button>
        )}
      </div>
      {done && <Notice tone="success">{done}</Notice>}
      {error && !confirmAll && <Notice tone="error">{error}</Notice>}
      {state.status === "loading" && <p className="text-sm text-muted">Loading…</p>}
      {state.status === "error" && <Notice tone="error">{state.message}</Notice>}
      {state.status === "ready" && (
        <ul className="divide-y divide-line">
          {state.data.sessions.map((session) => (
            <li key={session.id} className="flex items-center justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-medium">
                  {describeDevice(session.userAgent)}
                  {session.current && <Badge tone="success">This device</Badge>}
                </p>
                <p className="text-xs text-muted">
                  {session.ip ?? "Unknown address"} · last active {dateTime(session.lastUsedAt)} ·
                  signed in {dateTime(session.createdAt)}
                </p>
              </div>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => end(session)}
                aria-label={
                  session.current
                    ? "Sign out of this device"
                    : `End session: ${describeDevice(session.userAgent)}`
                }
              >
                {session.current ? "Sign out" : "End"}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {confirmAll && (
        <ConfirmDialog
          title="End all other sessions?"
          description="Every other browser and device signed in as you is signed out. This one stays signed in."
          confirmLabel="End them"
          danger
          busy={busy}
          error={error}
          onConfirm={endOthers}
          onCancel={() => {
            setConfirmAll(false);
            setError(null);
          }}
        />
      )}
    </GlassCard>
  );
}
