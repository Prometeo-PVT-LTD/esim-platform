"use client";

import { useState } from "react";
import { SetupFlow } from "../../../components/setup/SetupFlow";
import { rememberedSetupToken } from "../../../lib/setup-token";

/**
 * /setup: what the address bar shows once a setup link has loaded. The token comes from
 * memory; after a reload it is gone (on purpose) and the link must be opened again.
 */
export default function SetupPage() {
  const [token] = useState(rememberedSetupToken);
  return <SetupFlow token={token} />;
}
