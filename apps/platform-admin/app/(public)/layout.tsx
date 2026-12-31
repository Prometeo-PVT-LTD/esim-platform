import type { ReactNode } from "react";
import { ThemeSwitch } from "../../components/ui/ThemeSwitch";

/** Sign-in and setup: one card in the middle, on the soft moving gradient. */
export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden px-4 py-10">
      <div className="aurora" aria-hidden="true" />
      <div className="absolute right-4 top-4">
        <ThemeSwitch />
      </div>
      <main className="w-full max-w-md">
        <p className="mb-6 text-center text-lg font-semibold tracking-tight">Admin</p>
        {children}
      </main>
    </div>
  );
}
