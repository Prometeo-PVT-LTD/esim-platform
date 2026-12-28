/**
 * The platform's own secrets. Each is passed as the path of a file, in the *_FILE variable
 * of the same name. Platform-only names: they are not part of packages/contracts.
 */
export const PLATFORM_SECRET_FILES = [
  "DATABASE_URL_FILE",
  "STAFF_JWT_SIGNING_KEY_FILE",
  "SUPPORT_TOKEN_SIGNING_KEY_FILE",
  "ENCRYPTION_KEY_FILE",
] as const;

export type PlatformSecretFileName = (typeof PLATFORM_SECRET_FILES)[number];

/** A platform secret's name: its *_FILE variable without "_FILE", e.g. "ENCRYPTION_KEY". */
export type PlatformSecretName = PlatformSecretFileName extends `${infer Name}_FILE` ? Name : never;

/** Nest injection token for the SecretStore. */
export const SECRET_STORE = Symbol("SECRET_STORE");

/**
 * Where the app gets and keeps secret values. The rest of the app uses only this
 * interface. A secret is always referred to by its name; the *_secret_ref columns hold
 * these names, never the values.
 *
 * All methods are asynchronous, because a store for tenant secrets (part 2, in
 * modules/secrets) will talk to Podman or a vault.
 */
export interface SecretStore {
  /** The secret's value. Rejects if the secret does not exist. */
  get(name: string): Promise<string>;
  /** Stores a new secret under this name. */
  put(name: string, value: string): Promise<void>;
  /** Replaces the value of an existing secret. */
  rotate(name: string, value: string): Promise<void>;
  /** Removes the secret. */
  delete(name: string): Promise<void>;
}

/** Thrown when secrets are missing or invalid. Names variables and paths, never values. */
export class SecretsError extends Error {
  override readonly name = "SecretsError";

  constructor(readonly problems: readonly string[]) {
    super(`Invalid secrets. Fix these settings:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/** Thrown by a store that cannot do the requested change, such as the read-only file store. */
export class UnsupportedSecretOperationError extends Error {
  override readonly name = "UnsupportedSecretOperationError";

  constructor(operation: "put" | "rotate" | "delete") {
    super(`${operation} is not supported by this store`);
  }
}
