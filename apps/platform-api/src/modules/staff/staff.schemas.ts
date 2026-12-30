import { z } from "zod";
import { staffEmailSchema, staffNameSchema, usernameSchema } from "../auth/staff-rules.js";
import { PLATFORM_ROLES } from "../permissions/permission-codes.js";

// Request and response shapes of the /staff endpoints.

export const STAFF_STATUSES = ["invited", "active", "locked", "disabled"] as const;

/** POST /staff/invites. The username, name and email follow the create-owner rules. */
export const inviteBodySchema = z.object({
  username: usernameSchema,
  name: staffNameSchema,
  email: staffEmailSchema,
  role: z.enum(PLATFORM_ROLES),
});

export type InviteBody = z.infer<typeof inviteBodySchema>;

export const staffSummarySchema = z.object({
  id: z.uuid(),
  username: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(PLATFORM_ROLES),
  status: z.enum(STAFF_STATUSES),
  /** Null until the first full sign-in. */
  lastLoginAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

export const staffListResponseSchema = z.object({ staff: z.array(staffSummarySchema) });

export const staffDetailResponseSchema = staffSummarySchema.extend({
  /** Set while locked after too many failed attempts. */
  lockedUntil: z.iso.datetime().nullable(),
  passkeyCount: z.number().int(),
  /** The open setup link's end, while one exists. The link itself is never shown again. */
  openInvite: z.object({ expiresAt: z.iso.datetime() }).nullable(),
});

/** The answer that carries a setup link: the only time the link is ever shown. */
export const inviteResponseSchema = z.object({
  userId: z.uuid(),
  /** Send it to the person. It works once, until expiresAt. */
  link: z.string(),
  expiresAt: z.iso.datetime(),
  /** True when the email was already invited: the old link no longer works. */
  renewed: z.boolean(),
});

export type InviteResponse = z.infer<typeof inviteResponseSchema>;

/** PATCH /staff/{id}: what to change. Usernames are not changed here. */
export const updateBodySchema = z
  .object({ name: staffNameSchema.optional(), email: staffEmailSchema.optional() })
  .refine((body) => body.name !== undefined || body.email !== undefined, {
    message: "give name, email or both",
  });

export type UpdateBody = z.infer<typeof updateBodySchema>;

export const updateResponseSchema = z.object({
  staff: staffDetailResponseSchema,
  /**
   * Set only when the email of someone still invited changed: their old link stopped
   * working and this new one is shown once.
   */
  link: z.string().nullable(),
});

export type UpdateResponse = z.infer<typeof updateResponseSchema>;

/** PUT /staff/{id}/role. */
export const roleBodySchema = z.object({ role: z.enum(PLATFORM_ROLES) });

export type RoleBody = z.infer<typeof roleBodySchema>;
