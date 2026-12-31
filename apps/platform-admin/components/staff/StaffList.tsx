"use client";

import Link from "next/link";
import { useState } from "react";
import { dateTime } from "../../lib/format";
import { can, roleLabel, useMe } from "../../lib/session";
import { useLoad } from "../../lib/use-load";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { GlassCard } from "../ui/GlassCard";
import { Notice } from "../ui/Notice";
import { InviteDialog } from "./InviteDialog";
import { STATUS_BADGES, type StaffSummary } from "./staff";

export const STAFF_TEXT = {
  noAccess: "You don't have permission to see staff.",
} as const;

/** Everyone, including invited and disabled people; invite someone new. */
export function StaffList() {
  const me = useMe();
  if (!can(me, "platform_user.view")) return <Notice tone="error">{STAFF_TEXT.noAccess}</Notice>;
  return <StaffTable canInvite={can(me, "platform_user.create")} />;
}

function StaffTable({ canInvite }: { canInvite: boolean }) {
  const { state, reload } = useLoad<{ staff: StaffSummary[] }>("/staff");
  const [inviting, setInviting] = useState(false);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Staff</h1>
        {canInvite && <Button onClick={() => setInviting(true)}>Invite someone</Button>}
      </div>
      <GlassCard className="overflow-x-auto p-0">
        {state.status === "loading" && <p className="p-6 text-sm text-muted">Loading…</p>}
        {state.status === "error" && (
          <div className="p-6">
            <Notice tone="error">{state.message}</Notice>
          </div>
        )}
        {state.status === "ready" && (
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-muted">
              <tr className="border-b border-line">
                <th className="px-6 py-3 font-medium">Name</th>
                <th className="px-6 py-3 font-medium">Email</th>
                <th className="px-6 py-3 font-medium">Role</th>
                <th className="px-6 py-3 font-medium">Status</th>
                <th className="px-6 py-3 font-medium">Last sign-in</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {state.data.staff.map((person) => (
                <tr key={person.id} className="hover:bg-surface">
                  <td className="px-6 py-3">
                    <Link href={`/staff/${person.id}`} className="font-medium hover:text-accent">
                      {person.name}
                    </Link>
                    <p className="text-xs text-muted">{person.username}</p>
                  </td>
                  <td className="px-6 py-3 text-muted">{person.email}</td>
                  <td className="px-6 py-3">{roleLabel(person.role)}</td>
                  <td className="px-6 py-3">
                    <Badge tone={STATUS_BADGES[person.status].tone}>
                      {STATUS_BADGES[person.status].label}
                    </Badge>
                  </td>
                  <td className="px-6 py-3 text-muted">{dateTime(person.lastLoginAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </GlassCard>
      {inviting && (
        <InviteDialog
          onClose={(invited) => {
            setInviting(false);
            if (invited) void reload();
          }}
        />
      )}
    </div>
  );
}
