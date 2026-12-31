import ssh2 from "ssh2";

// The check of an SFTP key. It uses the same parser as the SFTP connection (ssh2), so a key that
// is accepted here can be used there. The texts are fixed: they never hold a part of the key.

export const SSH_KEY_PROBLEMS = {
  notAKey:
    "Must be one complete private key in OpenSSH format, from its BEGIN line to its END line",
  publicKey: "This is a public key; please provide the private key",
  twoKeys: "There is more than one key here; please provide only one",
  passphrase: "This key is protected by a passphrase; please provide a key without one",
  wrongFormat:
    'This key format is not supported; please provide a key that starts with "BEGIN OPENSSH PRIVATE KEY". To convert yours, make a copy of the key file and run this on the copy, because it changes the file itself: ssh-keygen -p -N "" -f <copy>',
} as const;

/** The whole key, on lines of plain text, with nothing around it. */
const ONE_BLOCK =
  /^-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----\n[\x20-\x7e\n]+\n-----END \1-----$/;
const PRIVATE_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const PUBLIC_KEY =
  /^(?:(?:ssh|ecdsa|sk-ssh|sk-ecdsa)-[a-z0-9@.-]+ |-----BEGIN (?:[A-Z0-9]+ )*PUBLIC KEY-----|---- BEGIN SSH2 PUBLIC KEY ----)/;

/** What is wrong with a private key, or null. The key has "\n" line ends and is trimmed. */
export function sshKeyProblem(text: string): string | null {
  const count = text.match(PRIVATE_BEGIN)?.length ?? 0;
  if (count === 0 && PUBLIC_KEY.test(text)) return SSH_KEY_PROBLEMS.publicKey;
  // The parser would silently take the first one.
  if (count > 1) return SSH_KEY_PROBLEMS.twoKeys;

  const kind = ONE_BLOCK.exec(text)?.[1];
  if (!kind) return SSH_KEY_PROBLEMS.notAKey;
  if (kind === "ENCRYPTED PRIVATE KEY") return SSH_KEY_PROBLEMS.passphrase;
  if (kind === "PRIVATE KEY") return SSH_KEY_PROBLEMS.wrongFormat;

  const key = parse(text);
  if (key instanceof Error && key.message.includes("no passphrase given")) {
    return SSH_KEY_PROBLEMS.passphrase;
  }
  // The parser reads this older format only from some programs, so it is always refused.
  if (kind === "EC PRIVATE KEY") return SSH_KEY_PROBLEMS.wrongFormat;
  if (key instanceof Error) return SSH_KEY_PROBLEMS.notAKey;
  return key.isPrivateKey() && canSign(key) ? null : SSH_KEY_PROBLEMS.notAKey;
}

function parse(text: string): ssh2.ParsedKey | Error {
  try {
    return ssh2.utils.parseKey(text);
  } catch {
    return new Error("The parser failed");
  }
}

/** The parser accepts some keys with a part missing. Such a key cannot make a good signature. */
function canSign(key: ssh2.ParsedKey): boolean {
  const algorithm = key.type === "ssh-rsa" ? "sha256" : undefined;
  try {
    // It returns an error instead of throwing it.
    const signature: unknown = key.sign("test", algorithm);
    return Buffer.isBuffer(signature) && key.verify("test", signature, algorithm) === true;
  } catch {
    return false;
  }
}
