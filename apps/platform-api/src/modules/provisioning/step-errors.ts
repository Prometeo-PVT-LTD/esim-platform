import { DeployNotConfiguredError } from "../../core/config/deploy-config.js";
import { TenantDatabaseError } from "../deploy/database/tenant-database.js";
import { DeployError } from "../deploy/deploy-adapter.js";
import { InvalidImageVersionError } from "../deploy/image-version.js";
import { PodmanError } from "../deploy/podman/podman-errors.js";
import { TenantNotRemovableError } from "../deploy/removal-guard.js";
import { TenantSecretError } from "../secrets/podman-secret-store.js";
import { InvalidTenantRefError } from "../secrets/tenant-ref.js";

/** A step failed. The message is saved, logged and shown to staff: never put a secret in it. */
export class StepError extends Error {
  override readonly name: string = "StepError";
}

/**
 * A problem that a retry cannot fix, such as a wrong password or an IP that is not allowed.
 * The job waits for a person at once. Not for timeouts or connection errors.
 */
export class NeedsPersonError extends StepError {
  override readonly name = "NeedsPersonError";
}

/** Our own errors. Each writes its message itself and keeps secrets out of it. */
const SAFE_ERRORS = [
  StepError,
  DeployError,
  DeployNotConfiguredError,
  InvalidImageVersionError,
  InvalidTenantRefError,
  PodmanError,
  TenantDatabaseError,
  TenantNotRemovableError,
  TenantSecretError,
] as const;

const MAX_LENGTH = 1000;

/**
 * What may be saved, logged and audited about a failed step. Any other error can quote a
 * password, a URL or a request, so only the name of its class is kept.
 */
export function safeStepError(error: unknown): string {
  if (SAFE_ERRORS.some((type) => error instanceof type)) {
    // The database cannot store a NUL character.
    return (error as Error).message.replaceAll("\u0000", "").slice(0, MAX_LENGTH);
  }
  const name = error instanceof Error ? error.constructor.name : "";
  return `Unexpected error (${/^\w{1,60}$/.test(name) ? name : "unknown type"})`;
}
