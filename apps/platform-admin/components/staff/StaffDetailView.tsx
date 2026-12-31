"use client";

import Link from "next/link";
import { type FormEvent, type ReactNode, useState } from "react";
import { api } from "../../lib/api";
import { dateTime } from "../../lib/format";
import { can, roleLabel, useMe } from "../../lib/session";
import { useAction } from "../../lib/use-action";
import { useLoad } from "../../lib/use-load";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Dialog } from "../ui/Dialog";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { TextField } from "../ui/TextField";
import { LinkAndDone } from "./OneTimeLink";
import { RoleSelect } from "./RoleSelect";
import { type LinkAnswer, STATUS_BADGES, type StaffDetail } from "./staff";
import { STAFF_TEXT } from "./StaffList";

export const DETAIL_TEXT = {
  yourself:
    "This is you. Your password, 2FA and passkeys are on Your account. Someone else has to change your role or disable you.",
  needsLink: "They never finished setup and have no working link. Send them a new setup link.",
} as const;

type Open = "edit" | "role" | "link" | "disable" | null;

/** One staff member: their details, and the changes you may make. */
export function StaffDetailView({ id }: { id: string }) {
  const me = useMe();
  if (!can(me, "platform_user.view")) return <Notice tone="error">{STAFF_TEXT.noAccess}</Notice>;
  return <Detail id={id} />;
}

function Detail({ id }: { id: string }) {
  const me = useMe();
  const { state, reload } = useLoad<StaffDetail>(`/staff/${encodeURIComponent(id)}`);
  const { busy, error, setError, run } = useAction();
  const [open, setOpen] = useState<Open>(null);
  const [done, setDone] = useState<string | null>(null);
  const [link, setLink] = useState<LinkAnswer | null>(null);

  function close() {
    setOpen(null);
    setError(null);
  }

  /** Runs a change; on success closes any dialog, says what happened and reloads. */
  function change(work: () => Promise<string | void>) {
    setDone(null);
    void run(async () => {
      const message = await work();
      setOpen(null);
      if (message) setDone(message);
      await reload();
    });
  }

  const back = (
    <Link href="/staff" className="text-sm text-muted hover:text-fg">
      ← All staff
    </Link>
  );

  if (state.status === "loading") return <p className="text-sm text-muted">Loading…</p>;
  if (state.status === "error") {
    return (
      <div className="flex flex-col gap-4">
        {back}
        <Notice tone="error">{state.message}</Notice>
      </div>
    );
  }

  const person = state.data;
  const path = `/staff/${encodeURIComponent(person.id)}`;
  const self = person.id === me.id;
  const badge = STATUS_BADGES[person.status];
  const may = {
    edit: can(me, "platform_user.update"),
    role: !self && can(me, "platform_user.role.change"),
    link: person.status === "invited" && can(me, "platform_user.create"),
    unlock: person.status === "locked" && can(me, "platform_user.unlock"),
    enable: person.status === "disabled" && can(me, "platform_user.enable"),
    disable: !self && person.status !== "disabled" && can(me, "platform_user.disable"),
  };

  return (
    <div className="flex flex-col gap-6">
      {back}
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{person.name}</h1>
        <Badge tone="accent">{roleLabel(person.role)}</Badge>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
      {done && <Notice tone="success">{done}</Notice>}
      {error && !open && <Notice tone="error">{error}</Notice>}
      {self && <Notice tone="info">{DETAIL_TEXT.yourself}</Notice>}
      {person.status === "invited" && !person.openInvite && (
        <Notice tone="warning">{DETAIL_TEXT.needsLink}</Notice>
      )}

      <GlassCard>
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <Fact label="Username">{person.username}</Fact>
          <Fact label="Email">{person.email}</Fact>
          <Fact label="Last sign-in">{dateTime(person.lastLoginAt)}</Fact>
          <Fact label="Added">{dateTime(person.createdAt)}</Fact>
          <Fact label="Passkeys">{person.passkeyCount}</Fact>
          {person.lockedUntil && <Fact label="Locked until">{dateTime(person.lockedUntil)}</Fact>}
          {person.openInvite && (
            <Fact label="Setup link works until">{dateTime(person.openInvite.expiresAt)}</Fact>
          )}
        </dl>
      </GlassCard>

      <div className="flex flex-wrap gap-2">
        {may.edit && (
          <Button variant="secondary" disabled={busy} onClick={() => setOpen("edit")}>
            Edit name or email
          </Button>
        )}
        {may.role && (
          <Button variant="secondary" disabled={busy} onClick={() => setOpen("role")}>
            Change role
          </Button>
        )}
        {may.link && (
          <Button variant="secondary" disabled={busy} onClick={() => setOpen("link")}>
            New setup link
          </Button>
        )}
        {may.unlock && (
          <Button
            variant="secondary"
            busy={busy}
            onClick={() =>
              change(async () => {
                await api(`${path}/unlock`, { method: "POST" });
                return `${person.name} was unlocked and can sign in again.`;
              })
            }
          >
            Unlock
          </Button>
        )}
        {may.enable && (
          <Button
            variant="secondary"
            busy={busy}
            onClick={() =>
              change(async () => {
                await api(`${path}/enable`, { method: "POST" });
                return `${person.name} was enabled.`;
              })
            }
          >
            Enable
          </Button>
        )}
        {may.disable && (
          <Button variant="danger" disabled={busy} onClick={() => setOpen("disable")}>
            Disable
          </Button>
        )}
      </div>

      {open === "edit" && (
        <EditDialog
          person={person}
          busy={busy}
          error={error}
          onCancel={close}
          onSave={(body) =>
            change(async () => {
              const answer = await api<{ link: string | null; staff: StaffDetail }>(path, {
                method: "PATCH",
                body,
              });
              if (answer.link) {
                setLink({ link: answer.link, expiresAt: answer.staff.openInvite?.expiresAt ?? "" });
              }
              return `${person.name}'s details were saved.`;
            })
          }
        />
      )}
      {open === "role" && (
        <RoleDialog
          person={person}
          busy={busy}
          error={error}
          onCancel={close}
          onSave={(role) =>
            change(async () => {
              // Needs a fresh 2FA code: the prompt opens by itself if so.
              await api(`${path}/role`, { method: "PUT", body: { role } });
              return `${person.name} is now ${roleLabel(role)}.`;
            })
          }
        />
      )}
      {open === "link" && (
        <ConfirmDialog
          title="Send a new setup link?"
          description="Their old link stops working, and anything they started on it is cleared."
          confirmLabel="Make a new link"
          busy={busy}
          error={error}
          onCancel={close}
          onConfirm={() =>
            change(async () => {
              // Needs a fresh 2FA code: the prompt opens by itself if so.
              setLink(await api<LinkAnswer>(`${path}/invite`, { method: "POST" }));
            })
          }
        />
      )}
      {open === "disable" && (
        <ConfirmDialog
          title={`Disable ${person.name}?`}
          description="They are signed out everywhere at once and can't sign in until someone enables them. Any setup link stops working."
          confirmLabel="Disable"
          danger
          busy={busy}
          error={error}
          onCancel={close}
          onConfirm={() =>
            change(async () => {
              await api(`${path}/disable`, { method: "POST" });
              return `${person.name} was disabled and signed out everywhere.`;
            })
          }
        />
      )}
      {link && (
        // Escape and clicks outside do nothing here, so the link isn't lost by accident.
        <Dialog title={`New setup link for ${person.name}`} onClose={() => {}}>
          <LinkAndDone answer={link} onDone={() => setLink(null)} />
        </Dialog>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 font-medium">{children}</dd>
    </div>
  );
}

interface DialogProps {
  readonly person: StaffDetail;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
}

function EditDialog({
  person,
  busy,
  error,
  onCancel,
  onSave,
}: DialogProps & { onSave: (body: { name?: string; email?: string }) => void }) {
  const [name, setName] = useState(person.name);
  const [email, setEmail] = useState(person.email);

  function save(event: FormEvent) {
    event.preventDefault();
    // Only what changed is sent.
    const body: { name?: string; email?: string } = {};
    if (name.trim() !== person.name) body.name = name.trim();
    if (email.trim() !== person.email) body.email = email.trim();
    if (Object.keys(body).length === 0) onCancel();
    else onSave(body);
  }

  return (
    <Dialog
      title={`Edit ${person.name}`}
      description={
        person.status === "invited"
          ? "Changing the email of someone invited cancels their link and gives you a new one."
          : undefined
      }
      onClose={() => !busy && onCancel()}
    >
      <form onSubmit={save} className="flex flex-col gap-4">
        {error && <Notice tone="error">{error}</Notice>}
        <TextField
          label="Full name"
          required
          maxLength={200}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <TextField
          label="Email"
          type="email"
          required
          maxLength={254}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RoleDialog({
  person,
  busy,
  error,
  onCancel,
  onSave,
}: DialogProps & { onSave: (role: string) => void }) {
  const [role, setRole] = useState(person.role);

  function save(event: FormEvent) {
    event.preventDefault();
    if (role === person.role) onCancel();
    else onSave(role);
  }

  return (
    <Dialog
      title={`Change ${person.name}'s role`}
      description="It applies from their very next click."
      onClose={() => !busy && onCancel()}
    >
      <form onSubmit={save} className="flex flex-col gap-4">
        {error && <Notice tone="error">{error}</Notice>}
        <RoleSelect value={role} onChange={setRole} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Change role
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
