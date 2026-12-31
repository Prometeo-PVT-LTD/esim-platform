import type { ReactNode } from "react";
import { SignedInShell } from "../../components/SignedInShell";
import { MfaPromptProvider } from "../../lib/mfa-prompt";
import { SessionProvider } from "../../lib/session";

export default function SignedInLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <MfaPromptProvider>
        <SignedInShell>{children}</SignedInShell>
      </MfaPromptProvider>
    </SessionProvider>
  );
}
