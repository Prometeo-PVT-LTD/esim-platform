import {
  browserSupportsWebAuthn,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";

/**
 * The browser side of passkeys. The API gives the options and checks the answer; this only
 * asks the device (Touch ID, Windows Hello, a security key…).
 */

export const PASSKEY_NOT_USED =
  "The passkey wasn't used: it was cancelled, timed out, or isn't on this device. Try again, or use a code.";

/** Thrown when the device prompt is cancelled or fails. Nothing was sent to the API. */
export class PasskeyNotUsed extends Error {
  override readonly name = "PasskeyNotUsed";

  constructor() {
    super(PASSKEY_NOT_USED);
  }
}

export function passkeysSupported(): boolean {
  try {
    return browserSupportsWebAuthn();
  } catch {
    return false;
  }
}

/** Signs with a passkey for the given options (sign-in, or the extra 2FA prompt). */
export async function answerWithPasskey(options: PublicKeyCredentialRequestOptionsJSON) {
  try {
    return await startAuthentication({ optionsJSON: options });
  } catch {
    throw new PasskeyNotUsed();
  }
}

/** Creates a new passkey on this device for the given options. */
export async function createPasskey(options: PublicKeyCredentialCreationOptionsJSON) {
  try {
    return await startRegistration({ optionsJSON: options });
  } catch {
    throw new PasskeyNotUsed();
  }
}
