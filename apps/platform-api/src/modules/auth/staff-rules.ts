import { z } from "zod";

// The rules for a staff member's username, name and email, in one place: used by the
// create-owner command now and by staff invites later.

export const USERNAME_RULE = {
  minLength: 3,
  maxLength: 50,
  /** ASCII letters and digits, dot, underscore and hyphen; starts with a letter or digit. */
  pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
} as const;

export const STAFF_NAME_MAX_LENGTH = 200;
export const STAFF_EMAIL_MAX_LENGTH = 254;

/** Case-insensitive: the column is citext, so "Ana" and "ana" are the same username. */
export const usernameSchema = z
  .string()
  .trim()
  .min(USERNAME_RULE.minLength, `must be at least ${USERNAME_RULE.minLength} characters`)
  .max(USERNAME_RULE.maxLength, `must be at most ${USERNAME_RULE.maxLength} characters`)
  .regex(
    USERNAME_RULE.pattern,
    "may only use a-z, A-Z, 0-9, dot, underscore and hyphen, and must start with a letter or digit",
  );

export const staffNameSchema = z
  .string()
  .trim()
  .min(1, "must not be empty")
  .max(STAFF_NAME_MAX_LENGTH, `must be at most ${STAFF_NAME_MAX_LENGTH} characters`);

export const staffEmailSchema = z
  .string()
  .trim()
  .max(STAFF_EMAIL_MAX_LENGTH, `must be at most ${STAFF_EMAIL_MAX_LENGTH} characters`)
  .pipe(z.email("is not a valid email address"));

export const newStaffSchema = z.object({
  email: staffEmailSchema,
  username: usernameSchema,
  name: staffNameSchema,
});

export type NewStaff = z.infer<typeof newStaffSchema>;
