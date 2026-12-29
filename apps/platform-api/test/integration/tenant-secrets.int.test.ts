import { describe } from "vitest";
import { PodmanClient } from "../../src/modules/deploy/podman/podman-client.js";
import { describeTenantSecrets } from "../tenant-secrets-suite.js";
import { podmanSocket } from "./podman-test.js";

// The same rules as the unit tests, against a real Podman. Skipped when PODMAN_SOCKET is
// not set. Each test uses a random slug that starts with "test" and removes only its own names.

describe.skipIf(!podmanSocket)("real Podman", () => {
  describeTenantSecrets("tenant secrets in Podman", () => new PodmanClient(podmanSocket ?? null));
});
