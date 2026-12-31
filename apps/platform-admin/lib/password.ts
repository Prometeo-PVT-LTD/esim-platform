/** The API's password rule, checked here first for a quicker answer. */
export const PASSWORD_RULE = { min: 12, max: 128 } as const;

/** Characters as people count them (an emoji is one), the same way the API counts. */
export function passwordLength(password: string): number {
  return [...password].length;
}
