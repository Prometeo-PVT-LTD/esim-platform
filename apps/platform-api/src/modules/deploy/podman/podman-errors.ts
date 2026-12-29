/**
 * Errors from the Podman client. Each names the action and the resource (for example
 * "create secret strata-demo-db-url") and never includes a request body or Podman's own
 * text, which could quote one.
 */
export class PodmanError extends Error {
  override readonly name: string = "PodmanError";

  constructor(
    readonly action: string,
    readonly resource: string,
    problem: string,
    /** The HTTP status, when Podman answered. */
    readonly status?: number,
  ) {
    super(`Podman could not ${action} ${resource}: ${problem}`);
  }
}

/** Podman could not be reached. Trying again later may help. */
export class PodmanUnavailableError extends PodmanError {
  override readonly name = "PodmanUnavailableError";
}

/** Podman did not answer in time. The action may still have happened. */
export class PodmanTimeoutError extends PodmanError {
  override readonly name = "PodmanTimeoutError";
}

/** The resource does not exist (404). */
export class PodmanNotFoundError extends PodmanError {
  override readonly name = "PodmanNotFoundError";
}
