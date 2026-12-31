"use client";

import { useParams } from "next/navigation";
import { useState } from "react";
import { SetupFlow } from "../../../../components/setup/SetupFlow";
import { rememberSetupToken } from "../../../../lib/setup-token";

/** The setup link. The token is read once and then kept in memory only. */
export default function SetupLinkPage() {
  const params = useParams<{ token: string }>();
  const [token] = useState(() => {
    const value = typeof params.token === "string" ? params.token : null;
    if (value) rememberSetupToken(value);
    return value;
  });
  return <SetupFlow token={token} />;
}
