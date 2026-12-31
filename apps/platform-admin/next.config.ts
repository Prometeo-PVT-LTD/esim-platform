import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  // a self-contained server build, used by the container image
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  poweredByHeader: false,
  // `next dev` would print every request path, and setup links carry a token in theirs
  logging: { incomingRequests: false },
  // the setup page's address holds a token: never send it to another site as a referrer
  async headers() {
    return [
      { source: "/setup", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] },
      { source: "/setup/:token", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] },
    ];
  },
  // stop `next dev` from adding its own instruction files to the repo
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
