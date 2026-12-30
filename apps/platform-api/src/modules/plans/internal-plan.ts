/**
 * The plan of Enigma, the platform's own tenant. It is retired by design, so it is never
 * sold. P0-A09 adds it in a migration; POST /plans refuses this code.
 */
export const INTERNAL_PLAN_CODE = "INTERNAL";
