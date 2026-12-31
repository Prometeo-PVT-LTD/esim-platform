/**
 * The plan of Enigma, the platform's own tenant. It is retired by design, so it is never
 * sold. A migration adds it; POST /plans refuses this code. To recognise the plan, use its
 * isInternal flag, not the code.
 */
export const INTERNAL_PLAN_CODE = "INTERNAL";
