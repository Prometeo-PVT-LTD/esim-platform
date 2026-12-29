import type { AppEnv } from "../../core/config/config.js";

/** A release tag (v1.2.3) or a 7-character commit hash. Neither ever moves to another image. */
const FIXED = /^(?:v(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}|[0-9a-f]{7})$/;
/** These move with every build, so nobody could tell what a live tenant runs. */
const MOVING = ["dev", "latest"];

/** Thrown for an image version that may not be deployed. */
export class InvalidImageVersionError extends Error {
  override readonly name = "InvalidImageVersionError";
}

/** Checks a tenant image version before it is used in an image name. */
export function checkImageVersion(version: string, appEnv: AppEnv): void {
  if (FIXED.test(version)) return;
  if (MOVING.includes(version)) {
    if (appEnv === "development") return;
    throw new InvalidImageVersionError(
      `The image version ${version} is allowed only when APP_ENV is development`,
    );
  }
  throw new InvalidImageVersionError(
    "The image version must be a release (v1.2.3) or a 7-character commit hash",
  );
}
