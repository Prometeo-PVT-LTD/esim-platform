// The shapes of the /staff answers, and how statuses and roles are shown.

export const ROLES = ["owner", "operator", "support", "billing"] as const;

export type StaffStatus = "invited" | "active" | "locked" | "disabled";

export interface StaffSummary {
  readonly id: string;
  readonly username: string;
  readonly name: string;
  readonly email: string;
  readonly role: string;
  readonly status: StaffStatus;
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
}

export interface StaffDetail extends StaffSummary {
  readonly lockedUntil: string | null;
  readonly passkeyCount: number;
  /** While invited: when the open setup link ends. The link itself is never shown again. */
  readonly openInvite: { readonly expiresAt: string } | null;
}

/** The only answer that ever holds a setup link. */
export interface LinkAnswer {
  readonly link: string;
  readonly expiresAt: string;
  readonly renewed?: boolean;
}

export const STATUS_BADGES: Record<
  StaffStatus,
  { label: string; tone: "accent" | "success" | "warning" | "danger" }
> = {
  invited: { label: "Invited", tone: "accent" },
  active: { label: "Active", tone: "success" },
  locked: { label: "Locked", tone: "warning" },
  disabled: { label: "Disabled", tone: "danger" },
};
