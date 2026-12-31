/**
 * The setup link's token, kept only in this tab's memory once the address bar no longer
 * shows it. A reload forgets it, on purpose: the person opens the link again.
 */
let remembered: string | null = null;

export function rememberSetupToken(token: string): void {
  remembered = token;
}

export function rememberedSetupToken(): string | null {
  return remembered;
}
