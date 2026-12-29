import { ConfigError, loadConfig, type PlatformConfig } from "./config/config.js";
import { type DeployConfig, DeployConfigError, loadDeployConfig } from "./config/deploy-config.js";
import { FileSecretStore } from "./secrets/file-secret-store.js";
import { type SecretStore, SecretsError } from "./secrets/secret-store.js";

/** Everything the app needs from its environment, loaded once at startup. */
export interface Settings {
  readonly config: PlatformConfig;
  readonly secrets: SecretStore;
}

/** The worker's settings: the shared ones, plus those for deploying tenants. */
export interface WorkerSettings extends Settings {
  /** Null when none of the deploy settings are set. */
  readonly deploy: DeployConfig | null;
}

/** Thrown when settings or secrets are wrong. Lists every problem; never includes values. */
export class StartupSettingsError extends Error {
  override readonly name = "StartupSettingsError";
}

/** Loads the plain settings and the secrets. Reports the problems of both together. */
export function loadSettings(env: NodeJS.ProcessEnv): Settings {
  const messages: string[] = [];
  let config: PlatformConfig | undefined;
  let secrets: SecretStore | undefined;

  try {
    config = loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    messages.push(error.message);
  }
  try {
    secrets = FileSecretStore.load(env);
  } catch (error) {
    if (!(error instanceof SecretsError)) throw error;
    messages.push(error.message);
  }

  if (!config || !secrets) throw new StartupSettingsError(messages.join("\n"));
  return { config, secrets };
}

/**
 * Loads the shared settings and the worker's own. Reports the problems of all of them
 * together. The API never calls this, so it never sees the Podman socket or the login
 * that creates tenant databases.
 */
export function loadWorkerSettings(env: NodeJS.ProcessEnv): WorkerSettings {
  const messages: string[] = [];
  let settings: Settings | undefined;
  let deploy: DeployConfig | null = null;

  try {
    settings = loadSettings(env);
  } catch (error) {
    if (!(error instanceof StartupSettingsError)) throw error;
    messages.push(error.message);
  }
  try {
    deploy = loadDeployConfig(env);
  } catch (error) {
    if (!(error instanceof DeployConfigError)) throw error;
    messages.push(error.message);
  }

  if (!settings || messages.length > 0) throw new StartupSettingsError(messages.join("\n"));
  return { ...settings, deploy };
}

/**
 * Runs a loader before Nest starts, so a mistake stops the process with one clear message
 * (variable names only, never values) instead of a stack trace.
 */
function loadOrExit<T>(load: (env: NodeJS.ProcessEnv) => T): T {
  try {
    return load(process.env);
  } catch (error) {
    if (error instanceof StartupSettingsError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

/** The API's settings. */
export function loadSettingsOrExit(): Settings {
  return loadOrExit(loadSettings);
}

/** The worker's settings. */
export function loadWorkerSettingsOrExit(): WorkerSettings {
  return loadOrExit(loadWorkerSettings);
}
