/**
 * Light or dark. Dark is the default; the choice is remembered in this browser. Storage
 * can be blocked (private windows, strict settings), so every access is guarded and a
 * failure simply means the default.
 */
export type Theme = "dark" | "light";

export const THEME_STORAGE_KEY = "admin-theme";

/**
 * Runs before the page is painted (inline in the root layout), so a light-mode user never
 * sees a dark flash. Kept as a string because it runs outside React.
 */
export const THEME_BOOT_SCRIPT = `try{if(localStorage.getItem("${THEME_STORAGE_KEY}")==="light")document.documentElement.dataset.theme="light"}catch(e){}`;

const listeners = new Set<() => void>();

export function currentTheme(): Theme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function setTheme(theme: Theme): void {
  if (theme === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Not remembered; the switch still works for this page.
  }
  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
