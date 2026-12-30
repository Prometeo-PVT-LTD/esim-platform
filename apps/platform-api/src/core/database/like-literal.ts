/**
 * Prisma's contains and startsWith become LIKE without escaping, so % and _ in the text
 * would act as wildcards. Escapes them, and the backslash itself, so the text is matched as
 * written.
 */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}
